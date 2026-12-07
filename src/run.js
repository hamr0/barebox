// run.js — one-call sandboxed run (M2.5 integration seam).
//
// `run()` wraps the low-level parts (`createProxy` + `addAgent` + `launch`,
// which stay public): one agent, one sandbox, one audit log, exit code out.
// The caller never touches sockets, ask files, or the hold queue.
//
// What `mode` does: it picks the agent's bareguard letters (see policy.js).
// Every request is one `gate.check()`; the hold queue is the gate's human
// channel. Until rwxmap lands, each HTTP method is one tool: GET/HEAD are `r`,
// POST/PUT/PATCH/DELETE are `x`, any other method is denied in every mode.
//   - `ask`   holds r only; w and x ask.
//   - `auto`  holds r and w; x asks.
//   - `trust` holds r, w and x; nothing asks.
//   - the card/payment FLOOR asks in every mode, trust included: a body of
//     <= 64 KB holding a card number (`flags.cardLike`), or a path naming a
//     payment destination (`flags.paymentPath`: /checkout, /payment,
//     /orders, /purchase). Bodies over 64 KB stream through unchecked for
//     cards (known gap). Known payment DOMAINS are B2 (they need rwxmap).
//
// A passed `onAsk` answers parked requests with no files involved; when it is
// absent the file checkpoint runs (`<runtime>/asks` + `<runtime>/answers`,
// answered from a second terminal with `sbx pending/approve/deny`).
//
// `asks` is the collected ask records in park order: the queue reports
// every park and decision through `onEvent`, so no log is re-parsed and no
// wrapper re-collects. `audit` is the JSONL audit log path, kept after
// return, in the kept dir (`kept`; the caller's own `runtime` unless told otherwise). The run
// ends one way however it ends (the command exits, a limit kills it, `signal` aborts it): asks
// refused, the agent stopped, the proxy closed, the live dir removed, one audit end line.
import fs from 'node:fs';
import { createProxy } from './proxy.js';
import { createRuntime, endRuntime, keptDir, runtimePaths } from './runtime.js';
import { launch } from './launcher.js';
import { upperIsEmpty, emptyDir, DEFAULT_IGNORE } from './overlay.js';
import { MODES, gateFor } from './policy.js';
import { loadSecrets } from './secrets.js';
import { openPorts } from './ports.js';
import { probeLimits, resolveLimits, unitName, watchScope, readBack } from './limits.js';

// How long the agent gets after SIGTERM before SIGKILL, and how long a refused ask's answer gets to reach the agent first.
const GRACE_MS = 5000;
const REFUSAL_READ_MS = 150;
// bwrap's own message line (`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`); whether the box
// really never started is decided by bwrap's status fd (no `exit-code` document), not by this line.
const BOX_ERROR = /^bwrap: /;

/**
 * How a run ended, in words: the first half of the end line.
 *
 * @param {{ how: 'exit'|'signal'|'limit', signal: string|null, exit: number }} r a run's result
 * @returns {string} `exit N`, `stopped by SIGINT (agent exit N)` or `killed by the memory limit (exit N)`
 */
export function endText({ how, signal, exit }) {
  if (how === 'signal') return `stopped by ${signal ?? 'a stop request'} (agent exit ${exit})`;
  return how === 'limit' ? `killed by the memory limit (exit ${exit})` : `exit ${exit}`;
}

/**
 * Every host-side descendant of a process (children, recursively), from `/proc/<pid>/task/*\/children`.
 * Never includes `pid` itself: SIGTERM to the sandbox's own bwrap would end the box with SIGKILL
 * (`--die-with-parent`) before the agent's own handler could run.
 *
 * @param {number|undefined} pid the spawned child
 * @returns {number[]} the pids, parents before their children
 */
function descendants(pid) {
  /** @type {number[]} */
  const out = [];
  const todo = pid === undefined ? [] : [pid];
  for (let p = todo.pop(); p !== undefined; p = todo.pop()) {
    let tasks;
    try { tasks = fs.readdirSync(`/proc/${p}/task`); } catch { continue; }
    for (const t of tasks) {
      let kids;
      try { kids = fs.readFileSync(`/proc/${p}/task/${t}/children`, 'utf8'); } catch { continue; }
      for (const k of kids.split(' ').filter(Boolean).map(Number)) { out.push(k); todo.push(k); }
    }
  }
  return out;
}

/** @param {Iterable<number>} pids @param {NodeJS.Signals} sig */
function signalAll(pids, sig) {
  for (const p of pids) { try { process.kill(p, sig); } catch {} }
}

/**
 * A collected ask record: the parked ask plus how it was decided.
 *
 * @typedef {object} AskRecord
 * @property {string} id hold id (`h<n>`)
 * @property {string} agent agent name (its socket)
 * @property {string} method HTTP method
 * @property {string} url full URL
 * @property {string} rule hold-reason string
 * @property {string} letter the matched rwx letter, `'x'` when the ask names none
 * @property {string} [bodyPreview] request body preview
 * @property {boolean} [truncated] body preview truncation flag
 * @property {string|null} [expiresAt] ISO-8601 UTC deadline, or null
 * @property {string} [decision] `'allow'` | `'deny'`, once decided
 * @property {string} [reason] decision reason, once decided
 */

/**
 * Options for {@link run}.
 *
 * @typedef {object} RunOptions
 * @property {string} proj project directory, bound read-only inside the sandbox
 * @property {string[]} command argv to run inside, for example `["bash", "-c", "echo hi"]`
 * @property {string} [mode] `ask` | `auto` (default) | `trust`; see the mode comment at the top of this file
 * @property {import('./holds.js').OnAsk} [onAsk] ask seam; when present no files are involved, otherwise the file checkpoint runs
 * @property {import('./holds.js').OnEvent} [onEvent] event callback: `{ type: 'ask' }` on park, `{ type: 'decided' }` on settle or abandon (also feeds `asks`)
 * @property {string} [runtime] the live runtime dir (sockets, asks, answers, held bodies, certs; created when absent: a short `sbx-*` temp dir, keeping unix socket paths under the ~108-char limit). When the run ends, a dir the run made is removed; a dir you pass keeps its place and loses the contents of `socks/`, `asks/`, `answers/` and `held/`
 * @property {boolean} [ownsRuntime] true when the caller just made `runtime` for this run alone (as `sbx run` does), so it is removed at the end like one the run made itself (default: true only when `runtime` is absent)
 * @property {string} [kept] the kept dir: where the audit (`gate.jsonl`) and the undo layer stay after the run (see `keptDir`). Default: `runtime` when you pass one, else a new `<tmpdir>/barebox-<uid>/<agent>-default-<run id>` dir
 * @property {AbortSignal} [signal] aborting it ends the run cleanly: every held and waiting ask is refused as `sbx ended`, the agent's processes get SIGTERM, SIGKILL after 5 s, then the agent and the proxy are removed and the result comes back with `how: 'signal'`. A string abort reason `SIGINT`, `SIGHUP` or `SIGTERM` is reported as the result's `signal`
 * @property {AbortSignal} [hurry] aborting it during the 5 s wait sends SIGKILL at once (`sbx` does this on a second Ctrl-C)
 * @property {string} [agent] agent name (default `'agent'`)
 * @property {number|string} [timeoutMs] hold deadline in ms, or `'never'` (default 120000)
 * @property {number} [heldBodyMaxBytes] cap on a held request's body, in bytes (default 52428800); over it the request is denied
 * @property {{ matcher: any, tools: Record<string, any>, dirs?: string[] }} [labels] the loaded label files (`loadLabels`); their folders are masked from the sandbox
 * @property {string[]} [allowLocal] exact `host:port` pairs (for example a local model server) that may pass the wall's private/loopback check (the `localLlm` setting)
 * @property {{ pay?: string[], send?: string[] }} [floor] the config `floor` key (M11): hosts, `*.domain` or `"METHOD host/path"` entries that ask in every mode, `trust` included (see `createProxy`)
 * @property {{ allow?: string[], deny?: string[], unknown?: 'ask'|'deny' }} [hosts] the config `hosts` key (M14): `deny` hosts are refused before DNS in every mode; `allow` hosts never get the first-contact ask; any other host asks once (`unknown` `ask`, the default) or is refused (`deny`). `trust` lets other hosts through, a `deny` host still refused (see `createProxy`)
 * @property {object} [unsafeTestOnly] TEST-ONLY escape hatch, forwarded to the proxy (see `createProxy`): everything under it weakens the sandbox wall
 * @property {NodeJS.WritableStream} [stdout] where the agent's stdout goes (default process.stdout)
 * @property {NodeJS.WritableStream} [stderr] where the agent's stderr goes (default process.stderr)
 * @property {Record<string, { fromEnv?: string, value?: string, hosts: string[] }>} [secrets] keys the agent never holds (M5), the config `secrets` shape: the sandbox gets a random placeholder under each NAME; the proxy swaps in the real value on an allowed request to one of its `hosts` (see `createProxy`). A `fromEnv` variable missing from this process's environment rejects the run, naming the secret
 * @property {{ pass?: string[], set?: Record<string, string> }} [env] the sandbox's environment (M5), the config `env` shape: the host environment never reaches it except a short default list (`TERM`, `LANG`, `LC_*`, `TZ`, ...), the host variables named in `pass` and the values in `set` (see `launch`)
 * @property {boolean} [overlay] when true, mount a per-run overlay upper over the project (M4 tracing paper) instead of binding it read-only; the result's `changed` says whether the layer holds anything (review with `diffOverlay` or `sbx diff`)
 * @property {string[]} [overlayIgnore] path segments invisible to the overlay (default `node_modules`; see overlay.js Q3)
 * @property {{ memoryMB?: number, swapMB?: number, programs?: number }|null} [limits] M18: the sandbox's size limits, the config `limits` shape (`memoryMB` may not exceed the host's RAM: the run rejects before run() makes any runtime dir; `sbx run` makes its own first); missing values take the defaults (memory `min(4096, half the host's RAM)` MB, swap 2048 MB, 2000 processes); `null` runs unlimited. Set in a systemd user scope; where the host cannot, the run goes ahead unlimited and the result says why
 * @property {(info: { applied: boolean, reason?: string, limits?: import('./limits.js').Limits }) => void} [onLimits] called once before the sandbox starts with whether limits are applied (the numbers, or the reason they are off)
 * @property {number[]} [ports] M20, used by `sbx run --port`: box ports to open from the host. Each opens on the host's `127.0.0.1` at the same number or the next free one (ten tries); the box's own server stays on the number asked for. Rejects when ten in a row are busy (error `code` `SBX_PORTS_BUSY`)
 * @property {(list: { box: number, host: number, url: string }[]) => void} [onPorts] called once the host ports are open, before the sandbox starts, with where each opened
 */

/**
 * Run one sandboxed agent start-to-finish in a single call.
 *
 * @param {object} opts
 * @param {string} opts.proj project directory, bound read-only inside the sandbox
 * @param {string[]} opts.command argv to run inside, for example `["bash", "-c", "echo hi"]`
 * @param {string} [opts.mode] `ask` | `auto` (default) | `trust`; see the mode comment at the top of this file
 * @param {import('./holds.js').OnAsk|null} [opts.onAsk] ask seam; when present no files are involved, otherwise the file checkpoint runs
 * @param {import('./holds.js').OnEvent|null} [opts.onEvent] event callback: `{ type: 'ask' }` on park, `{ type: 'decided' }` on settle or abandon (also feeds `asks`)
 * @param {string|null} [opts.runtime] the live runtime dir; see {@link RunOptions}
 * @param {boolean} [opts.ownsRuntime] remove `runtime` at the end; see {@link RunOptions}
 * @param {string|null} [opts.kept] the kept dir (audit and undo layer); see {@link RunOptions}
 * @param {AbortSignal|null} [opts.signal] abort to end the run cleanly; see {@link RunOptions}
 * @param {AbortSignal|null} [opts.hurry] abort to skip the 5 s wait; see {@link RunOptions}
 * @param {string} [opts.agent] agent name (default `'agent'`)
 * @param {number|string} [opts.timeoutMs] hold deadline in ms, or `'never'` (default 120000)
 * @param {number} [opts.heldBodyMaxBytes] cap on a held request's body, in bytes (default 52428800); over it the request is denied
 * @param {{ matcher: any, tools: Record<string, any>, dirs?: string[] }|null} [opts.labels] the loaded label files (`loadLabels`); their folders are masked from the sandbox
 * @param {string[]} [opts.allowLocal] exact `host:port` pairs (for example a local model server) that may pass the wall's private/loopback check (the `localLlm` setting)
 * @param {{ pay?: string[], send?: string[] }|null} [opts.floor] the config `floor` key (M11): hosts, `*.domain` or `"METHOD host/path"` entries that ask in every mode, `trust` included (see `createProxy`)
 * @param {{ allow?: string[], deny?: string[], unknown?: 'ask'|'deny' }|null} [opts.hosts] the config `hosts` key (M14); see {@link RunOptions}
 * @param {object|null} [opts.unsafeTestOnly] TEST-ONLY escape hatch, forwarded to the proxy (see `createProxy`)
 * @param {NodeJS.WritableStream|null} [opts.stdout] where the agent's stdout goes (default process.stdout)
 * @param {NodeJS.WritableStream|null} [opts.stderr] where the agent's stderr goes (default process.stderr)
 * @param {Record<string, { fromEnv?: string, value?: string, hosts: string[] }>|null} [opts.secrets] keys the agent never holds (M5), the config `secrets` shape; see {@link RunOptions}
 * @param {{ pass?: string[], set?: Record<string, string> }|null} [opts.env] the sandbox's environment (M5), the config `env` shape; see {@link RunOptions}
 * @param {boolean} [opts.overlay] when true, mount a per-run overlay upper over the project instead of binding it read-only; the result's `changed` says whether the layer holds anything (review with `diffOverlay` or `sbx diff`)
 * @param {{ memoryMB?: number, swapMB?: number, programs?: number }|null} [opts.limits] M18 size limits; see {@link RunOptions}
 * @param {((info: { applied: boolean, reason?: string, limits?: import('./limits.js').Limits }) => void)|null} [opts.onLimits] called once before the sandbox starts; see {@link RunOptions}
 * @param {string[]} [opts.overlayIgnore] path segments invisible to the overlay (default `node_modules`; see overlay.js Q3)
 * @param {number[]} [opts.ports] M20 box ports to open from the host; see {@link RunOptions}
 * @param {((list: { box: number, host: number, url: string }[]) => void)|null} [opts.onPorts] called once the host ports are open; see {@link RunOptions}
 * @returns {Promise<{ exit: number, how: 'exit'|'signal'|'limit', signal: string|null, graceMs: number, asksRefused: number, asks: AskRecord[], audit: string, changed: boolean, runtime: string, kept: string, hosts: { allowed: string[], refused: string[], refusedMore: number }, limits: { applied: boolean, reason?: string, hit: import('./limits.js').LimitsHit }, boxError: string|null }>} the agent process exit code, how the run ended (`exit`: the command ended; `signal`: `signal` aborted it; `limit`: the memory limit killed it), the signal name when one was given, ms from SIGTERM to the agent's end, how many asks were refused at the stop, the collected ask records, the JSONL audit log path, whether the undo layer holds any change (`changed`; the list is `diffOverlay`), the live runtime dir (gone when the run made it), the kept dir (audit and undo layer), the hosts a person allowed or `unknown: 'deny'` refused (M14; `refused` holds at most 100 names, `refusedMore` counts the refusals past them), the limits (M18: whether they applied, why not, and which were hit), and `boxError` (the last `bwrap: ` line the box wrote to stderr, set only when bwrap's status fd reported no exit of the command, else null: the box never started, so nothing of the agent ran; the stderr you get is not changed)
 * @when Reach for this to HARNESS-ONLY run one sandboxed agent start-to-finish in a single call: it starts the proxy, sandboxes the command, answers holds, and returns the exit code with the ask and audit trail (plus whether the undo layer changed).
 * @fails Rejects on a missing/unreadable `proj`, an empty `command`, a bad `mode`, a misshapen `onAsk`, a `secrets` entry with no value (a `fromEnv` variable missing from this process's environment; the message names the secret, never a value), a proxy that never becomes ready, a `launch` that throws (uncommitted overlay changes, a runtime inside the project — the proxy is closed first), or an undo layer that cannot be read at the end. The agent's own nonzero exit is returned as `exit`, never thrown.
 * @example
 * import { run } from "barebox";
 * const { exit, asks, audit } = await run({ proj: "/tmp/proj", command: ["bash", "-c", "echo hi"] });
 */
export async function run({ proj, command, mode = 'auto', onAsk = null,
  onEvent = null, runtime = null, kept = null, ownsRuntime, signal = null, hurry = null, agent = 'agent', timeoutMs, heldBodyMaxBytes,
  allowLocal = [], floor = null, hosts = null, labels = null, unsafeTestOnly = null, stdout = null, stderr = null,
  overlay = false, overlayIgnore, secrets = null, env = null, limits, onLimits = null, ports = [], onPorts = null }) {
  if (typeof proj !== 'string' || !proj) throw new Error('run: proj must be a non-empty string');
  if (!fs.existsSync(proj)) throw new Error(`run: proj does not exist: ${proj}`);
  if (!Array.isArray(command) || !command.length) {
    throw new Error('run: command must be a non-empty argv array');
  }
  if (onAsk != null && typeof onAsk !== 'function') {
    throw new Error('run: onAsk must be a function');
  }
  // Mode first: bad input throws before any runtime dir is created.
  if (!MODES.includes(mode)) {
    throw new Error(`run: mode must be ${MODES.join('|')}, got ${JSON.stringify(mode)}`);
  }
  // Once per run: the placeholders are fresh per run. A secret without a value throws here, before any runtime dir.
  const loaded = loadSecrets(secrets ?? {});
  // M18: undefined means the defaults (safe by default), null means unlimited. A refused value throws here, before run() makes any runtime dir (`sbx run` makes its own first).
  const wanted = limits === null ? null : resolveLimits(limits ?? {});
  // The kept dir holds the audit and the undo layer; a caller's own runtime dir is its kept dir unless told otherwise.
  const keep = kept ?? (runtime ?? keptDir({ agent }));
  // Short temp dir: agent socket paths inherit it and cap at ~108 chars.
  const rt = runtime ?? createRuntime();
  // A dir that is also the kept dir is never removed.
  const owned = (ownsRuntime ?? runtime === null) && rt !== keep;
  const audit = runtimePaths(keep).audit;
  const probed = wanted ? await probeLimits() : { reason: 'not requested', noExpand: false };
  const reason = probed.reason;
  const applied = wanted && !reason ? wanted : null;
  onLimits?.(applied ? { applied: true, limits: applied } : { applied: false, reason: /** @type {string} */ (reason) });

  // Outcomes are reported, never reconstructed: the queue's `onEvent`
  // builds the ask records in park order, for both channels alike.
  /** @type {Map<string, AskRecord>} */
  const seen = new Map();
  /** @param {import('./holds.js').HoldEvent} e */
  const recordEvent = (e) => {
    if (e.type === 'ask') {
      seen.set(e.ask.id, { ...e.ask });
    } else if (e.type === 'decided') {
      const prev = seen.get(e.id);
      if (prev) seen.set(e.id, { ...prev, decision: e.decision, reason: e.reason });
    }
  };
  const holdOnEvent = onEvent
    ? (/** @type {import('./holds.js').HoldEvent} */ e) => { recordEvent(e); onEvent(e); }
    : recordEvent;

  // A dir this run made goes at once when the proxy cannot start; a caller's own dir is never touched here.
  const proxy = (() => {
    try {
      return createProxy({
        runtime: rt, logFile: audit, allowLocal, ...(floor ? { floor } : {}),
        hosts: { allow: hosts?.allow, deny: hosts?.deny, unknown: mode === 'trust' ? 'allow' : (hosts?.unknown ?? 'ask') },
        unsafeTestOnly, secrets: loaded,
        ...(labels ? { labels } : {}),
        gateFor: (name, { humanChannel, tools }) => gateFor({ agent: name, mode, auditPath: audit, humanChannel, tools }),
        hold: { onAsk, timeoutMs, maxBody: heldBodyMaxBytes, onEvent: holdOnEvent },
      });
    } catch (e) {
      if (owned) endRuntime(rt, true);
      throw e;
    }
  })();
  try {
    await proxy.ready;
  } catch (e) {
    await proxy.close().catch(() => {});
    if (owned) endRuntime(rt, true);
    throw e;
  }
  /** @type {string|undefined} */
  let sock;
  // `addAgent` and `launch` run INSIDE the try: a synchronous throw there
  // (a broken socket folder, uncommitted overlay changes, a runtime inside
  // the project) must still close the proxy — otherwise its listening
  // sockets keep this process alive forever.
  /** @type {number|undefined} */
  let exit;
  /** @type {'exit'|'signal'|'limit'} */
  let how = 'exit';
  /** The stop sequence: refuse asks, SIGTERM, grace, SIGKILL. @type {Promise<void>|null} */
  let stopping = null;
  let asksRefused = 0;
  let graceMs = 0;
  /** bwrap's last own stderr line, kept only when the box never started (no `exit-code` on the status fd: the Ubuntu 24.04 AppArmor case). @type {string|null} */
  let boxError = null;
  /** @type {import('./limits.js').LimitsHit} */
  let hit = { memory: false, processes: 0 };
  /** @type {Awaited<ReturnType<typeof openPorts>>|null} */
  let opened = null;
  let hostsSeen = { allowed: /** @type {string[]} */ ([]), refused: /** @type {string[]} */ ([]), refusedMore: 0 };
  // The abort's reason, when the caller named a signal (`sbx` passes `SIGINT`, `SIGHUP`, `SIGTERM`).
  const stoppedBy = () => (typeof signal?.reason === 'string' && /^SIG[A-Z0-9]+$/.test(signal.reason) ? signal.reason : null);
  try {
    proxy.note({ ev: 'start', note: 'start', kept: keep, mode, undo: overlay });
    sock = proxy.addAgent(agent);
    // Host side first (before the abort check: no await may sit between that check and the abort listener): a
    // busy run of ports fails here, before the box exists.
    if (ports.length) {
      opened = await openPorts({ runtime: rt, ports });
      for (const p of opened.list) proxy.note({ ev: 'port', note: 'port', box: p.box, host: p.host });
      onPorts?.(opened.list);
    }
    if (signal?.aborted) {
      // Stopped while starting: nothing was launched, so there is nothing to wait for.
      how = 'signal';
      asksRefused = await proxy.refuseHolds();
    } else {
      const child = launch({
        ports: opened,
        runtime: rt, kept: keep, agent, proj, command,
        socket: sock, caFile: proxy.caFile,
        overlay, overlayIgnore, maskDirs: labels?.dirs ?? [],
        limits: applied, limitsNoExpand: probed.noExpand,
        env: { ...env, placeholders: Object.fromEntries(loaded.map((s) => [s.name, s.placeholder])) },
      });
      const out = stdout ?? process.stdout;
      const err = stderr ?? process.stderr;
      child.stdout?.on('data', (c) => { try { out.write(c); } catch {} });
      // The forwarding is unchanged; each complete line is also checked once for a `bwrap: ` message.
      let errTail = '';
      let bwrapLine = null;
      const spot = (line) => { if (BOX_ERROR.test(line)) bwrapLine = line; };
      child.stderr?.on('data', (c) => {
        try { err.write(c); } catch {}
        const lines = (errTail + c).split('\n');
        errTail = (lines.pop() ?? '').slice(-1024);
        lines.forEach(spot);
      });
      // bwrap's status fd: it holds an `exit-code` document only when the command ran. Always read, so it never blocks.
      let status = '';
      child.stdio[3]?.on('data', (c) => { status += c; });
      // One promise for the child's end, made at once: a stop that waits for it later cannot miss the event.
      // 'close' comes after every stdio stream (the status fd too) has ended, so `status` is complete here.
      const ended = new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
          spot(errTail);
          boxError = status.includes('"exit-code"') ? null : bwrapLine;
          resolve(code ?? 1);
        });
      });
      const unit = unitName(agent);
      const watch = applied ? watchScope(child.pid, unit) : null;
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let graceTimer;
      const onAbort = () => {
        if (child.exitCode !== null || child.signalCode !== null) return; // it ended on its own first
        how = 'signal';
        stopping = (async () => {
          // 1. The agent is still alive: every ask, parked or waiting, ends now, as `sbx ended`, and it sees that.
          asksRefused = await proxy.refuseHolds();
          if (asksRefused) await new Promise((r) => setTimeout(r, REFUSAL_READ_MS));
          // 2. SIGTERM to everything inside, never to bwrap itself (its --die-with-parent would SIGKILL the box first).
          const t0 = Date.now();
          const set = new Set(descendants(child.pid));
          if (set.size) signalAll(set, 'SIGTERM');
          else child.kill('SIGTERM'); // nothing runs inside yet: the box is still starting
          const kill = () => {
            clearTimeout(graceTimer);
            const all = new Set([...set, ...descendants(child.pid)]);
            if (all.size) signalAll(all, 'SIGKILL'); else child.kill('SIGKILL');
          };
          // 3. After the grace, SIGKILL; a second stop request skips the grace.
          graceTimer = setTimeout(kill, GRACE_MS);
          if (hurry?.aborted) kill(); else hurry?.addEventListener('abort', kill, { once: true });
          await ended.catch(() => {});
          graceMs = Date.now() - t0;
        })();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        exit = await ended;
        await stopping;
      } finally {
        clearTimeout(graceTimer);
        signal?.removeEventListener('abort', onAbort);
        const seen = await watch?.stop();
        if (seen) hit = await readBack(unit, seen);
      }
    }
  } finally {
    // The sandbox is gone: end the agent's holds as client gone now, not
    // as 'sbx ended' if close() beats the sockets' async 'close'.
    if (sock) proxy.removeAgent(agent);
    opened?.close();
    hostsSeen = proxy.hostsReport();
    if (how === 'exit' && hit.memory) how = 'limit';
    const endHow = exit === undefined && how !== 'signal' ? 'error' : how;
    proxy.note({ ev: 'end', note: `end ${endHow}`, kept: keep, how: endHow, exit: exit ?? null, signal: how === 'signal' ? stoppedBy() : null, limit: hit, graceMs, asksRefused });
    await proxy.close();
    try { endRuntime(rt, owned); } catch {}
    // The kernel leaves a mode-000 work/work in the overlay's scratch dir, which `rm -rf` cannot remove.
    if (overlay) {
      try { emptyDir(runtimePaths(keep).overlay(agent).work); } catch {}
    }
  }
  // The end only asks whether the undo layer holds anything (one shallow readdir); the list is `sbx diff`.
  let changed = false;
  if (overlay) {
    try {
      changed = !upperIsEmpty(runtimePaths(keep).overlay(agent).upper, new Set(overlayIgnore ?? DEFAULT_IGNORE));
    } catch (e) {
      throw new Error(`run: undo layer unreadable after exit ${exit}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { exit: exit ?? 1, how, signal: how === 'signal' ? stoppedBy() : null, graceMs, asksRefused,
    asks: [...seen.values()], audit, changed, boxError, runtime: rt, kept: keep, hosts: hostsSeen,
    limits: { applied: applied !== null, ...(reason ? { reason } : {}), hit } };
}
