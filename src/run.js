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
// return — the caller owns the runtime dir (including temp-dir cleanup).
import fs from 'node:fs';
import { createProxy } from './proxy.js';
import { createRuntime, runtimePaths } from './runtime.js';
import { launch } from './launcher.js';
import { diffOverlay } from './overlay.js';
import { MODES, gateFor } from './policy.js';
import { loadSecrets } from './secrets.js';
import { probeLimits, resolveLimits, unitName, watchScope, readBack } from './limits.js';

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
 * @property {string} [runtime] runtime dir (created when absent: a short `sbx-*` temp dir, keeping unix socket paths under the ~108-char limit)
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
 * @property {boolean} [overlay] when true, mount a per-run overlay upper over the project (M4 tracing paper) instead of binding it read-only; the result's `diff` lists the run's changes for commit/rollback
 * @property {string[]} [overlayIgnore] path segments invisible to the overlay (default `node_modules`; see overlay.js Q3)
 * @property {{ memoryMB?: number, swapMB?: number, programs?: number }|null} [limits] M18: the sandbox's size limits, the config `limits` shape (`memoryMB` may not exceed the host's RAM: the run rejects before run() makes any runtime dir; `sbx run` makes its own first); missing values take the defaults (memory `min(4096, half the host's RAM)` MB, swap 2048 MB, 2000 processes); `null` runs unlimited. Set in a systemd user scope; where the host cannot, the run goes ahead unlimited and the result says why
 * @property {(info: { applied: boolean, reason?: string, limits?: import('./limits.js').Limits }) => void} [onLimits] called once before the sandbox starts with whether limits are applied (the numbers, or the reason they are off)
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
 * @param {string|null} [opts.runtime] runtime dir (created when absent: a short `sbx-*` temp dir, keeping unix socket paths under the ~108-char limit)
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
 * @param {boolean} [opts.overlay] when true, mount a per-run overlay upper over the project instead of binding it read-only; the result's `diff` lists the run's changes for commit/rollback
 * @param {{ memoryMB?: number, swapMB?: number, programs?: number }|null} [opts.limits] M18 size limits; see {@link RunOptions}
 * @param {((info: { applied: boolean, reason?: string, limits?: import('./limits.js').Limits }) => void)|null} [opts.onLimits] called once before the sandbox starts; see {@link RunOptions}
 * @param {string[]} [opts.overlayIgnore] path segments invisible to the overlay (default `node_modules`; see overlay.js Q3)
 * @returns {Promise<{ exit: number, asks: AskRecord[], audit: string, diff: import('./overlay.js').OverlayChange[], runtime: string, hosts: { allowed: string[], refused: string[] }, limits: { applied: boolean, reason?: string, hit: import('./limits.js').LimitsHit } }>} the agent process exit code, the collected ask records, the JSONL audit log path, the run's overlay diff (M4), the runtime dir addressing it, the hosts a person allowed or `unknown: 'deny'` refused (M14), and the limits (M18: whether they applied, why not, and which were hit)
 * @when Reach for this to HARNESS-ONLY run one sandboxed agent start-to-finish in a single call: it starts the proxy, sandboxes the command, answers holds, and returns the exit code with the ask and audit trail (plus the overlay diff once M4 exists).
 * @fails Rejects on a missing/unreadable `proj`, an empty `command`, a bad `mode`, a misshapen `onAsk`, a `secrets` entry with no value (a `fromEnv` variable missing from this process's environment; the message names the secret, never a value), a proxy that never becomes ready, a `launch` that throws (uncommitted overlay changes, a runtime inside the project — the proxy is closed first), or an overlay diff that cannot be read. The agent's own nonzero exit is returned as `exit`, never thrown.
 * @example
 * import { run } from "barebox";
 * const { exit, asks, audit } = await run({ proj: "/tmp/proj", command: ["bash", "-c", "echo hi"] });
 */
export async function run({ proj, command, mode = 'auto', onAsk = null,
  onEvent = null, runtime = null, agent = 'agent', timeoutMs, heldBodyMaxBytes,
  allowLocal = [], floor = null, hosts = null, labels = null, unsafeTestOnly = null, stdout = null, stderr = null,
  overlay = false, overlayIgnore, secrets = null, env = null, limits, onLimits = null }) {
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
  // Short temp dir: agent socket paths inherit it and cap at ~108 chars.
  const rt = runtime ?? createRuntime();
  const audit = runtimePaths(rt).audit;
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

  const proxy = createProxy({
    runtime: rt, logFile: audit, allowLocal, ...(floor ? { floor } : {}),
    hosts: { allow: hosts?.allow, deny: hosts?.deny, unknown: mode === 'trust' ? 'allow' : (hosts?.unknown ?? 'ask') },
    unsafeTestOnly, secrets: loaded,
    ...(labels ? { labels } : {}),
    gateFor: (name, { humanChannel, tools }) => gateFor({ agent: name, mode, auditPath: audit, humanChannel, tools }),
    hold: { onAsk, timeoutMs, maxBody: heldBodyMaxBytes, onEvent: holdOnEvent },
  });
  try {
    await proxy.ready;
  } catch (e) {
    await proxy.close().catch(() => {});
    throw e;
  }
  /** @type {string|undefined} */
  let sock;
  // `addAgent` and `launch` run INSIDE the try: a synchronous throw there
  // (a broken socket folder, uncommitted overlay changes, a runtime inside
  // the project) must still close the proxy — otherwise its listening
  // sockets keep this process alive forever.
  /** @type {number} */
  let exit;
  /** @type {import('./limits.js').LimitsHit} */
  let hit = { memory: false, processes: 0 };
  let hostsSeen = { allowed: /** @type {string[]} */ ([]), refused: /** @type {string[]} */ ([]) };
  try {
    sock = proxy.addAgent(agent);
    const child = launch({
      runtime: rt, agent, proj, command,
      socket: sock, caFile: proxy.caFile,
      overlay, overlayIgnore, maskDirs: labels?.dirs ?? [],
      limits: applied, limitsNoExpand: probed.noExpand,
      env: { ...env, placeholders: Object.fromEntries(loaded.map((s) => [s.name, s.placeholder])) },
    });
    const out = stdout ?? process.stdout;
    const err = stderr ?? process.stderr;
    child.stdout?.on('data', (c) => { try { out.write(c); } catch {} });
    child.stderr?.on('data', (c) => { try { err.write(c); } catch {} });
    const unit = unitName(agent);
    const watch = applied ? watchScope(child.pid, unit) : null;
    try {
      exit = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => resolve(code ?? 1));
      });
    } finally {
      const seen = await watch?.stop();
      if (seen) hit = await readBack(unit, seen);
    }
  } finally {
    // The sandbox is gone: end the agent's holds as client gone now, not
    // as 'proxy closing' if close() beats the sockets' async 'close'.
    if (sock) proxy.removeAgent(agent);
    hostsSeen = proxy.hostsReport();
    await proxy.close();
  }
  // M2.5 item 4: the result carries the M4 diff. Without overlay there is no
  // upper, so nothing to review — an empty diff, never null.
  /** @type {import('./overlay.js').OverlayChange[]} */
  let diff = [];
  if (overlay) {
    try {
      diff = diffOverlay({ runtime: rt, agent });
    } catch (e) {
      const err = /** @type {Error & {exit?: number}} */ (e instanceof Error ? e : new Error(String(e)));
      err.exit = exit;
      throw new Error(`run: overlay diff failed after exit ${exit}: ${err.message}`);
    }
  }
  return { exit, asks: [...seen.values()], audit, diff, runtime: rt, hosts: hostsSeen,
    limits: { applied: applied !== null, ...(reason ? { reason } : {}), hit } };
}
