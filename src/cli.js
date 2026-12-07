#!/usr/bin/env -S node --max-semi-space-size=1
// sbx — second-terminal CLI for the hold queue (M2.5 file channel):
// sbx pending | approve <id> | deny <id> [reason]
// Reads `<runtime>/asks/<id>.json`, answers by atomically writing
// `<runtime>/answers/<id>.json` (tmp file + rename, so the proxy never sees
// a partial). The runtime comes from SBX_RUNTIME only; there is no
// cwd-relative default.
//
// Settings (mode, holdTimeoutSec, heldBodyMaxMB, localLlm) come from the one config file, see config.js;
// a flag beats the file, the file beats the default (holdTimeoutSec unset: wait with a terminal, 180 s then deny without). A bad file is a usage-class error (exit 2).
//
// With a terminal (stdin and stderr TTYs, no --json) `sbx run` asks each hold in place (prompt.js);
// `--name <n>` names the sandbox (agent name + runtime dir, runtime.js namedRuntime) and
// pending/approve/deny take `--name` instead of SBX_RUNTIME (both together: exit 2).
//
// sbx run [--mode ask|auto|trust] [--profile <name>] [--hold <seconds|never>] [--name <n>] [--json] [--overlay] [--port <n>]... -- <cmd> [...]
// Runs one sandboxed agent start-to-finish in this process (project = cwd).
// Two folders per run (M19): the live runtime dir (sockets, asks, answers, held bodies) is
// SBX_RUNTIME when set, else a short temp dir (printed to stderr so a second terminal can
// approve from it); it goes when the run ends. The kept dir (`<agent>-<profile>-<run id>` under
// the config `runsDir`, default `<tmpdir>/barebox-<uid>`) holds the audit and the undo layer, which is
// opt-in (--overlay; the project is read-only without it). Every ending (the command exits, a limit kills it,
// SIGINT/SIGHUP/SIGTERM) runs the same end path and prints one end line; a stop exits 128 + the
// signal (130, 129, 143), a second Ctrl-C skips the 5 s wait. With --json, stdout
// carries JSON lines only (`{"ev":"ask",...}` per parked ask,
// `{"ev":"decided","id","decision","reason"}` when each one ends (answered,
// timed out, or its client went away), then `{"ev":"done","exit":N}`); the
// agent's own output goes to stderr there so the stream stays parseable. Without --json the same events print as
// human-readable lines. The process exit code mirrors the agent's (usage
// errors stay exit 2). SBX_UNSAFE_TEST_ALLOW_LOOPBACK=1 is a TEST-ONLY opt-in
// (fixtures live on 127.0.0.1); production never sets it. SBX_UNSAFE_TEST_USERNS_FILE is the same
// kind of TEST-ONLY opt-in: it points the AppArmor-restriction read (`apparmorRestricted`) at a fixture file.
//
// `--port <n>` (repeatable, M20) opens the box's port n on the host's 127.0.0.1 (the same number, else the next free
// one, ten tries) so a dev server inside shows in your browser; it needs socat 1.8.0+. One line per port at the start
// (with --json one `{"ev":"port","box","host","url"}` event). Ten busy ports in a row, or an older socat: exit 2.
//
// sbx diff --run <kept dir> | --name <n> [--agent <name>] | commit (same, --skip-conflicts) | rollback
// Reviews the M4 tracing paper of one run's kept dir (`--run`), or the newest of a name (`--name`):
// `diff` lists added/modified/deleted paths (`A`/`M`/`D`, conflicts flagged),
// `commit` presses the paper down (refusing on conflicts unless
// --skip-conflicts), `rollback` throws it away. Exit 1 on refusal or when no
// overlay exists for the agent. SBX_RUNTIME no longer finds a run for these three.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import os from 'node:os';
import { loadConfig, resolveConfig } from './config.js';
import { loadLabels } from './labels.js';
import { MODES } from './policy.js';
import { run as sandboxRun, endText } from './run.js';
import { hitLine, startLine } from './limits.js';
import { createTerminalPrompt, paint, ANSI, effectLines, floorTail, keyTail, askUrl } from './prompt.js';
import { DEFAULT_POLL_MS, writeTmpFile } from './holds.js';
import { assertPortSupport } from './ports.js';
import { diffOverlay, commitOverlay, rollbackOverlay } from './overlay.js';
import { assertAgentName, createRuntime, endRuntime, isInside, keptDir, keptParent, namedRuntime, newestKept, hostNode, runtimePaths, runtimeLive, safe, shellQuote } from './runtime.js';

// Seconds a held request waits when no one is at a terminal and neither --hold nor holdTimeoutSec is set.
const HOLD_NO_TERMINAL_SEC = 180;
const USAGE = 'usage: sbx [--help] | run [--mode ask|auto|trust] [--profile <name>] [--hold <seconds|never>] [--name <n>] [--json] [--overlay] [--port <n>]... -- <cmd> [...] | pending [--name <n>] | approve <id> [--name <n>] | deny <id> [reason] [--name <n>] | diff|rollback --run <kept dir> | --name <n> | commit --run <kept dir> | --name <n> [--skip-conflicts]  (pending/approve/deny: --name replaces SBX_RUNTIME; diff/commit/rollback find a run by --run <kept dir> or by --name <n> (that name\'s newest run), never by SBX_RUNTIME; --agent stays for them)';

/** Hold ids the CLI accepts: `h<n>` only. Anything else is a usage error, never a path. */
const HOLD_ID_RE = /^h\d+$/;

// Exit codes: 0 ok, 1 unknown id / refused / run failure, 2 usage.
// `sbx run` mirrors the agent's exit code instead (usage errors stay 2).
//
// Every line `sbx` prints goes through `out` (stdout) or `err` (stderr):
// both sanitize, so agent-chosen bytes (paths, URLs, reasons) can never
// smuggle terminal control into the approver's terminal.
function out(line) {
  console.log(safe(line));
}
function err(line) {
  console.error(safe(line));
}
/** Usage error on stderr, exit 2. @returns {never} */
function usage() {
  err(USAGE);
  process.exit(2);
}
/**
 * The runtime a command addresses: `--name` (via `namedRuntime`) or
 * `SBX_RUNTIME`, never both, never neither. Only `sbx run` creates the dirs.
 *
 * @param {string|undefined} name the `--name` value
 * @param {boolean} [create] make the named dirs (run only)
 * @returns {string} runtime dir
 */
function needRuntime(name, create = false) {
  if (name !== undefined) {
    if (process.env.SBX_RUNTIME) {
      err('give --name or SBX_RUNTIME, not both');
      process.exit(2);
    }
    let dir;
    try {
      dir = namedRuntime(name, process.env, { create });
    } catch (e) {
      err(e instanceof Error ? e.message : String(e));
      process.exit(2);
    }
    if (!create && !fs.existsSync(dir)) {
      err(`no sandbox named ${name} (start one with 'sbx run --name ${name} -- …')`);
      process.exit(1);
    }
    return dir;
  }
  const runtime = process.env.SBX_RUNTIME;
  if (!runtime) usage();
  return runtime;
}
/**
 * The kept dir a review command addresses: `--run <dir>`, or `--name <n>` (that name's newest
 * run under the `runsDir` parent). Never `SBX_RUNTIME`.
 *
 * @param {{ run?: string, name?: string }} v the parsed flags
 * @returns {string} the kept dir
 */
function needKept(v) {
  if (v.run !== undefined && v.name !== undefined) {
    err('give --run or --name, not both');
    process.exit(2);
  }
  if (v.run !== undefined) {
    const dir = path.resolve(v.run);
    if (!fs.existsSync(dir)) {
      err(`no run at ${dir}`);
      process.exit(1);
    }
    return dir;
  }
  if (v.name === undefined) {
    err('say which run: --run <kept dir> (the end line of sbx run prints it), or --name <n> for that name\'s newest run (SBX_RUNTIME no longer finds a run)');
    process.exit(2);
  }
  let parent = null;
  try {
    assertAgentName(v.name);
    parent = loadConfig().runsDir ?? null;
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  const dir = newestKept(v.name, parent);
  if (!dir) {
    err(`no run of sandbox ${v.name} with an undo layer under ${keptParent(parent)} (start one with 'sbx run --name ${v.name} -- …')`);
    process.exit(1);
  }
  return dir;
}
/**
 * @param {string[]} rest argv after the subcommand
 * @param {object} [opts]
 * @param {boolean} [opts.skipConflicts] this command accepts `--skip-conflicts` (commit only)
 * @returns {{ runtime: string, agent: string, skipConflicts: boolean }} `runtime` is the kept dir
 */
function overlayArgs(rest, { skipConflicts = false } = {}) {
  /** @type {{ run?: string, name?: string, agent?: string, 'skip-conflicts'?: boolean }} */
  let flagValues;
  try {
    ({ values: flagValues } = parseArgs({
      args: rest,
      options: {
        run: { type: 'string' },
        name: { type: 'string' },
        agent: { type: 'string' },
        'skip-conflicts': { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    usage();
  }
  const runtime = needKept(flagValues);
  // The run's one overlay names the agent (a named run's folder is not `agent`).
  let only;
  try {
    const found = fs.readdirSync(path.join(runtime, 'overlay'));
    if (found.length === 1) only = found[0];
  } catch {}
  const agent = flagValues.agent ?? flagValues.name ?? only ?? 'agent';
  const skip = flagValues['skip-conflicts'] ?? false;
  if (skip && !skipConflicts) usage();
  try {
    assertAgentName(agent);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  return { runtime, agent, skipConflicts: skip };
}
/**
 * @param {string[]} rest argv after the subcommand
 * @returns {{ runtime: string, positionals: string[] }}
 */
function decideArgs(rest) {
  /** @type {string[]} */
  let positionals;
  /** @type {{ name?: string }} */
  let values;
  try {
    ({ positionals, values } = parseArgs({ args: rest, options: { name: { type: 'string' } }, strict: true, allowPositionals: true }));
  } catch {
    usage();
  }
  return { runtime: needRuntime(values.name), positionals };
}
/** Overlay failure on stderr, exit 1 (`process.exit` is already `never`). @param {unknown} e @returns {never} */
function fail(e) {
  err(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

/** Change status to its letter. @param {string} s @returns {string} */
const letter = (/** @type {string} */ s) => (s === 'added' ? 'A' : s === 'deleted' ? 'D' : 'M');

const COMMANDS = { run, diff, commit, rollback, pending, approve, deny };
const [cmd, ...args] = process.argv.slice(2);
if (!cmd || cmd === '--help' || cmd === '-h') {
  if (!cmd) usage();
  out(USAGE);
  process.exit(0);
}
if (!Object.hasOwn(COMMANDS, /** @type {string} */ (cmd))) usage();
await COMMANDS[/** @type {keyof typeof COMMANDS} */ (cmd)](args);

/**
 * Library errors speak of runtimes and agents; for a named sandbox say what
 * the user can do with the name.
 *
 * @param {string|undefined} name the `--name` value
 * @param {string} msg the error message
 * @returns {string} message in terms of the sandbox
 */
function named(name, msg) {
  if (name === undefined) return msg;
  const pid = /is in use by pid (\d+)/.exec(msg);
  if (pid) return `sandbox ${name} is already running (pid ${pid[1]}): pick another --name, or wait for it to end`;
  if (msg.includes('uncommitted overlay changes')) {
    return `sandbox ${name} has uncommitted changes: review with 'sbx diff --name ${name}', then 'sbx commit --name ${name}' or 'sbx rollback --name ${name}'`;
  }
  return msg;
}

/**
 * One sandboxed run in this process. Reports every parked ask from the
 * queue's events (same process, so nothing is polled and no ask is missed),
 * then the agent's exit code.
 *
 * @param {string[]} args argv after `run`
 * @returns {Promise<void>} sets `process.exitCode` (mirrors the agent)
 */
async function run(args) {
  const sep = args.indexOf('--');
  if (sep < 0) usage();
  const flags = args.slice(0, sep);
  const command = args.slice(sep + 1);
  /** @type {{ name?: string, mode?: string, profile?: string, hold?: string, json?: boolean, overlay?: boolean, port?: string[] }} */
  let values;
  try {
    ({ values } = parseArgs({
      args: flags,
      options: {
        name: { type: 'string' },
        mode: { type: 'string' },
        profile: { type: 'string' },
        hold: { type: 'string' },
        json: { type: 'boolean' },
        overlay: { type: 'boolean' },
        port: { type: 'string', multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch {
    usage();
  }
  if (values.mode !== undefined && !MODES.includes(values.mode)) usage();
  /** @type {import('./config.js').Settings} */
  let cfg;
  try {
    cfg = resolveConfig({ mode: values.mode, profile: values.profile, hold: values.hold });
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  const { mode } = cfg;
  /** @type {ReturnType<typeof loadLabels>} */
  let labels;
  try {
    labels = loadLabels(cfg);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
  if (!command.length) usage();
  // M20: each --port is a whole number 1-65535 (a repeat is one port); an old socat is refused before anything starts.
  const ports = [...new Set((values.port ?? []).map((v) => (/^\d{1,5}$/.test(v) ? Number(v) : 0)))];
  if (ports.some((p) => p < 1 || p > 65535)) usage();
  if (ports.length) {
    try { assertPortSupport(); } catch (e) { err(e instanceof Error ? e.message : String(e)); process.exit(2); }
  }
  const json = values.json ?? false;
  // A person at this terminal (stdin and stderr are TTYs, not --json) answers
  // holds here; the file channel stays on, so `sbx approve` still works too.
  const interactive = !json && !!process.stdin.isTTY && !!process.stderr.isTTY;
  // No --hold and no holdTimeoutSec: wait for the person at a terminal, else deny after 180 s.
  const hold = cfg.holdTimeoutSec ?? (interactive ? 'never' : HOLD_NO_TERMINAL_SEC);
  const timeoutMs = hold === 'never' ? 'never' : Number(hold) * 1000;
  // The undo layer is opt-in (`--overlay`); an explicit one on a bubblewrap older than 0.11.0 fails loudly in `run()`.
  const overlay = values.overlay ?? false;
  const name = values.name;
  if (name !== undefined) {
    try { assertAgentName(name); } catch (e) { err(e instanceof Error ? e.message : String(e)); process.exit(2); }
  }
  // Every check that can exit comes before the kept dir is made, so a refused run leaves nothing behind.
  const namedRt = name !== undefined ? needRuntime(name, true) : null;
  /** @type {string} */
  let kept;
  try {
    kept = keptDir({ agent: name ?? 'agent', profile: values.profile ?? 'default', parent: cfg.runsDir ?? null });
  } catch (e) {
    err(`run failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  // A dir `sbx` makes itself goes when the run ends; `--name` and SBX_RUNTIME keep theirs.
  const ownsRuntime = name === undefined && !process.env.SBX_RUNTIME;
  const runtime = namedRt ?? (process.env.SBX_RUNTIME || createRuntime());
  const node = hostNode(process.execPath, process.env.HOME || '/root', process.cwd());
  if (node.refused) err(`barebox: not exposing Node at ${node.dir} (${node.refused}); the sandbox uses /usr/bin/node if present`);
  // Agent-controlled bytes, sanitized before they reach a terminal or a JSON consumer.
  const clean = (o, keys) => {
    const c = { ...o };
    for (const k of keys) if (c[k] != null) c[k] = safe(c[k]);
    return c;
  };
  const errColor = !!process.stderr.isTTY && !process.env.NO_COLOR;
  const prompt = interactive
    ? createTerminalPrompt({
      input: process.stdin,
      output: process.stderr,
      color: errColor,
      answer: (id, decision, reason) => writeAnswer(runtimePaths(runtime), id, decision, reason),
    })
    : null;
  const prompted = new Set(); // holds the prompt showed: their answer is shown there too
  const emitAsk = (rec) => {
    const h = values.profile !== undefined ? { ...rec, profile: values.profile } : rec;
    if (prompt?.ask(h)) { prompted.add(h.id); return; }
    const c = clean(h, ['id', 'agent', 'method', 'url', 'rule', 'bodyPreview', 'profile']);
    if (json) out(JSON.stringify({ ev: 'ask', ...c }));
    else out(`ask ${c.id} ${c.agent} ${c.method} ${askUrl(h)} rule=${c.rule}${floorTail(h)}${keyTail(h)}${c.profile !== undefined ? ` profile=${c.profile}` : ''}`);
  };
  const emitDecided = (e) => {
    if (!json && prompted.delete(e.id)) return;
    const c = clean(e, ['id', 'decision', 'reason']);
    if (json) out(JSON.stringify({ ev: 'decided', id: c.id, decision: c.decision, reason: c.reason }));
    else out(`decided ${c.id} ${c.decision}${c.reason ? ` (${c.reason})` : ''}`);
  };
  if (name !== undefined && errColor) {
    // Colored line: only the dynamic name is sanitized; `err` would strip the escapes.
    const n = safe(name);
    console.error(`sandbox ${paint(true, ANSI.bold, n)}${ANSI.dim} (answer from another terminal: sbx approve --name ${n} <id>)${ANSI.reset}`);
  } else err(name !== undefined
    ? `sandbox ${name} (answer from another terminal: sbx approve --name ${name} <id>)`
    : `runtime ${runtime} (answer with: SBX_RUNTIME=${shellQuote(runtime)} sbx approve <id>)`);
  if (values.profile !== undefined) err(`profile ${safe(values.profile)} (mode ${mode})`);
  // M14: hosts on neither list ask when a person is here, else are refused; `trust` lets them through.
  const hostsUnknown = cfg.hosts?.unknown ?? (interactive ? 'ask' : 'deny');
  err(`hosts: ${cfg.hosts?.allow?.length ?? 0} allowed, ${cfg.hosts?.deny?.length ?? 0} denied in config; other hosts ${
    mode === 'trust' ? 'pass (trust)' : hostsUnknown === 'ask' ? 'ask on first contact'
      : cfg.hosts?.unknown ? 'are refused' : 'are refused (no terminal)'}`);
  /** @type {Awaited<ReturnType<typeof sandboxRun>> | null} */
  let result = null;
  // Stop requests (M19): Ctrl-C, a closed terminal and `kill` end the run through the same path as
  // the command's own exit. A second Ctrl-C while it ends skips the wait for the agent.
  const stop = new AbortController();
  const hurry = new AbortController();
  /** @type {Record<string, number>} */
  const SIGNUM = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
  const onStop = (/** @type {string} */ sig) => () => {
    if (!stop.signal.aborted) {
      err('sbx: stopping the agent (up to 5 s; Ctrl-C again to kill it now)');
      stop.abort(sig);
      return;
    }
    if (sig === 'SIGINT' && !hurry.signal.aborted) {
      err('sbx: second Ctrl-C: not waiting for the agent, killing it now');
      hurry.abort();
    }
  };
  const handlers = Object.keys(SIGNUM).map((sig) => /** @type {const} */ ([sig, onStop(sig)]));
  for (const [sig, fn] of handlers) process.on(sig, fn);
  try {
    // SBX_OVERLAY_IGNORE extends the M4 ignore list (Q3) as comma names.
    const extraIgnore = (process.env.SBX_OVERLAY_IGNORE ?? '').split(',')
      .map((s) => s.trim()).filter(Boolean);
    result = await sandboxRun({
      runtime, ownsRuntime, kept, signal: stop.signal, hurry: hurry.signal, proj: process.cwd(), command, mode, timeoutMs,
      ...(name !== undefined ? { agent: name } : {}),
      allowLocal: cfg.localLlm, floor: cfg.floor, hosts: { ...cfg.hosts, unknown: hostsUnknown }, labels, secrets: cfg.secrets, env: cfg.env,
      ...(cfg.heldBodyMaxMB ? { heldBodyMaxBytes: cfg.heldBodyMaxMB * 1048576 } : {}),
      unsafeTestOnly: { allowLoopback: process.env.SBX_UNSAFE_TEST_ALLOW_LOOPBACK === '1' },
      overlay,
      ports,
      onPorts: (list) => {
        for (const p of list) {
          if (json) out(JSON.stringify({ ev: 'port', box: p.box, host: p.host, url: p.url }));
          else err(`port ${p.box}: ${p.url} (${p.host === p.box ? '' : `${p.box} was busy; `}the page runs in your browser, outside the box)`);
        }
      },
      ...(cfg.limits ? { limits: cfg.limits } : {}),
      onLimits: (info) => {
        if (json) out(JSON.stringify({ ev: 'limits', ...info }));
        else err(startLine(info));
      },
      ...(extraIgnore.length ? { overlayIgnore: ['node_modules', ...extraIgnore] } : {}),
      onEvent: (e) => {
        if (e.type === 'ask') emitAsk(e.ask);
        else { prompt?.decided(e); emitDecided(e); }
      },
      // With --json stdout is a pure event stream: agent output goes to
      // stderr so a parser never trips over it.
      ...(json ? { stdout: process.stderr, stderr: process.stderr } : {}),
    });
  } catch (e) {
    prompt?.close();
    // Nothing started that needs the dirs: a runtime `sbx` made goes, an empty kept dir goes (one with an audit stays).
    if (ownsRuntime) { try { endRuntime(runtime, true); } catch {} }
    try { fs.rmdirSync(kept); } catch {}
    err(`run failed: ${named(name, e instanceof Error ? e.message : String(e))}`);
    // Ten busy ports in a row is a usage problem, found before the box starts.
    process.exitCode = /** @type {any} */ (e)?.code === 'SBX_PORTS_BUSY' ? 2 : 1;
    return;
  } finally {
    for (const [sig, fn] of handlers) process.off(sig, fn);
  }
  prompt?.close();
  endLines(result, { json, undo: overlay });
  // A stop exits 128 + the signal; otherwise the agent's own code.
  process.exitCode = result.how === 'signal' && result.signal && SIGNUM[result.signal] ? 128 + SIGNUM[result.signal] : result.exit;
}

/**
 * Whether the kernel restricts unprivileged user namespaces through AppArmor (Ubuntu 24.04 and later). Read only, to word an error.
 *
 * @returns {boolean} true only when the setting reads `1`; a missing file or any error is false
 */
function apparmorRestricted() {
  try {
    return fs.readFileSync(process.env.SBX_UNSAFE_TEST_USERNS_FILE ?? '/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1';
  } catch { return false; }
}

/**
 * The end line, in one place: how the run ended, what stays and where, and how to review it.
 * Printed once, for every way a run ends (the command exits, a limit kills it, a stop request).
 *
 * @param {Awaited<ReturnType<typeof sandboxRun>>} result what `run()` returned
 * @param {{ json: boolean, undo: boolean }} o `json`: event lines on stdout; `undo`: the run had an undo layer
 * @returns {void}
 */
function endLines(result, { json, undo }) {
  const { exit, how, signal, kept, asksRefused } = result;
  // The kernel refused to start the box: nothing of the agent ran. Said once, by this function (a stop by signal says only the stop).
  const boxError = how === 'signal' ? null : result.boxError;
  const cleared = isInside(os.tmpdir(), kept);
  const review = `sbx diff --run ${shellQuote(kept)}`;
  if (json) {
    out(JSON.stringify({ ev: 'done', exit, how, signal, kept, clearedOnReboot: cleared, asksRefused, changed: result.changed, boxError }));
    out(JSON.stringify({ ev: 'limits', ...result.limits }));
  } else {
    out(`done ${endText(result)}`);
    if (asksRefused) err(`${asksRefused} waiting ask(s) refused: sbx ended`);
    if (result.limits.applied) err(hitLine(result.limits.hit));
  }
  if (boxError) {
    err(`sbx: the sandbox could not start: ${boxError}`);
    if (apparmorRestricted()) err('sbx: Ubuntu\'s AppArmor blocks unprivileged sandboxes here (kernel.apparmor_restrict_unprivileged_userns=1); one-time fix: https://github.com/hamr0/barebox/blob/main/docs/wiki/guide.md#ubuntu-2404');
  }
  const { allowed, refused, refusedMore } = result.hosts;
  if (json) {
    if (allowed.length || refused.length) out(JSON.stringify({ ev: 'hosts', allowed, refused, refusedMore }));
  } else {
    if (allowed.length) out(`hosts allowed this run (add to hosts.allow): ${JSON.stringify(allowed)}`);
    if (refused.length) out(`hosts refused (not in hosts.allow): ${JSON.stringify(refused)}${refusedMore > 0 ? ` +${refusedMore} more refusals (see the audit)` : ''}`);
    err(`kept: ${kept}${cleared ? ' (cleared on reboot)' : ''}`);
    if (undo && !boxError) err(result.changed ? `undo: changes waiting — review with: ${review}` : 'undo: no changes');
  }
}

/** @param {string[]} rest @returns {Promise<void>} */
async function diff(rest) {
  const { runtime, agent } = overlayArgs(rest);
  let changes;
  try {
    changes = diffOverlay({ runtime, agent });
  } catch (e) {
    fail(e);
  }
  if (!changes.length) {
    out('no changes');
    return;
  }
  for (const c of changes) {
    out(`${letter(c.status)} ${c.path}${c.conflict ? ` (CONFLICT: ${c.reason})` : ''}`);
  }
}

/** @param {string[]} rest @returns {Promise<void>} */
async function commit(rest) {
  const { runtime, agent, skipConflicts } = overlayArgs(rest, { skipConflicts: true });
  let res;
  try {
    res = commitOverlay({ runtime, agent, onConflict: skipConflicts ? 'skip' : 'refuse' });
  } catch (e) {
    // Refusal is the product working, not a crash: name every conflict and
    // how to proceed on stderr, and exit 1 (never 0 — nothing was committed).
    if (e instanceof Error && /** @type {{code?: string}} */ (e).code === 'SBX_CONFLICT') {
      for (const c of /** @type {{conflicts: {path: string, reason: string}[]}} */ (/** @type {unknown} */ (e)).conflicts) {
        err(`conflict: ${c.path} (${c.reason})`);
      }
      err('commit refused: resolve the conflicts, or re-run with --skip-conflicts to commit the rest');
      process.exit(1);
    }
    fail(e);
  }
  for (const p of res.committed) out(`committed ${p}`);
  for (const s of res.skipped) out(`skipped (conflict): ${s.path} (${s.reason})`);
  if (!res.committed.length && !res.skipped.length) out('nothing to commit');
}

/** @param {string[]} rest @returns {Promise<void>} */
async function rollback(rest) {
  const { runtime, agent } = overlayArgs(rest);
  let res;
  try {
    res = rollbackOverlay({ runtime, agent });
  } catch (e) {
    fail(e);
  }
  if (!res.exact) {
    if (res.discarded.length) {
      out(`discarded ${res.discarded.length} entries, exact list unavailable: ${res.why}`);
    } else {
      out(`discarded (could not list: ${res.why})`);
    }
  } else if (!res.discarded.length) {
    out('nothing to discard');
    return;
  }
  for (const c of res.discarded) {
    out(c.status === 'unknown' ? `discarded ${c.path}` : `discarded ${letter(c.status)} ${c.path}`);
  }
}

/** @param {string[]} rest @returns {Promise<void>} */
async function pending(rest) {
  const { runtime } = decideArgs(rest);
  const paths = runtimePaths(runtime);
    let names = [];
    try {
      names = fs.readdirSync(paths.asksDir);
    } catch {}
    const items = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        items.push(JSON.parse(fs.readFileSync(path.join(paths.asksDir, name), 'utf8')));
      } catch {
        // Being written; the next run sees it.
      }
    }
    if (!items.length) {
      out('nothing held');
      process.exit(0);
    }
    if (!(await runtimeLive(runtime))) {
      err(`no live proxy on ${runtime}: ${items.length} stale ask(s) can't be decided (cleared at the next start)`);
      process.exit(1);
    }
    for (const h of items) {
      // Live wait from the ask file's mtime (the payload's waitingSec is 0 at park).
      let waiting = 0;
      try {
        const st = fs.statSync(paths.askFile(h.id));
        waiting = Math.max(0, Math.round((Date.now() - st.mtimeMs) / 1000));
      } catch {}
      // Agent-controlled bytes (URL, rule, body preview): sanitized before
      // they reach the approver's terminal (see `safe`).
      const body = safe(h.bodyPreview).replace(/\s+/g, ' ').slice(0, 200);
      out(`${safe(h.id)} ${safe(h.agent)} ${safe(h.method)} ${askUrl(h)} (${waiting}s) rule=${safe(h.rule)}${floorTail(h)}${keyTail(h)} body=${body}`);
      for (const line of effectLines(h.effect, false)) out(line);
    }
    process.exit(0);
}

/**
 * @param {string[]} rest command args (`<id> [reason]`)
 * @returns {Promise<{ id: string, reason: string, paths: ReturnType<typeof runtimePaths> }>}
 */
async function answerTarget(rest) {
  const { runtime, positionals } = decideArgs(rest);
  const [id, ...ids] = positionals;
  // The id goes straight into `asks/<id>.json` and `answers/<id>.json`:
  // anything but `h<n>` is rejected here (exit 2) before any file is
  // touched, so `sbx approve ../asks/h9` cannot write outside `answers/`.
  if (id === undefined) usage();
  if (!HOLD_ID_RE.test(id)) {
    err(`bad hold id ${JSON.stringify(id)} (want h<n>, e.g. h1)`);
    process.exit(2);
  }
  const paths = runtimePaths(runtime);
  try {
    fs.readFileSync(paths.askFile(id), 'utf8');
  } catch {
    err(`unknown ${id}`);
    process.exit(1);
  }
  if (!(await runtimeLive(runtime))) {
    err(`no live proxy on ${runtime}: nothing reads answers`);
    process.exit(1);
  }
  return { id, reason: ids.join(' ') || 'denied by user', paths };
}

/**
 * The one writer of answer files (`sbx approve`, `sbx deny`, the terminal prompt).
 * The first answer wins: the file is created exclusively (hard link of a 0600
 * tmp file), so a second answer for the same id writes nothing.
 *
 * @param {ReturnType<typeof runtimePaths>} paths runtime paths
 * @param {string} id hold id
 * @param {'allow'|'deny'} decision the answer
 * @param {string} [reason] deny reason
 * @returns {boolean} true when written, false when the hold was already answered
 */
function writeAnswer(paths, id, decision, reason) {
  const final = paths.answerFile(id);
  const tmp = writeTmpFile(final, JSON.stringify(decision === 'allow' ? { decision } : { decision, reason }));
  try {
    fs.linkSync(tmp, final);
    return true;
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EEXIST') return false;
    throw e;
  } finally {
    fs.unlinkSync(tmp);
  }
}

/** @param {string} id hold id @returns {never} */
function alreadyAnswered(id) {
  err(`${id} already answered`);
  process.exit(1);
}

/**
 * After our answer is linked, learn what the proxy did with it. The proxy
 * writes `answers/<id>.stale` before it consumes an answer for a hold it no
 * longer has, so once our answer file is gone the marker is the whole truth.
 * Bounded at 4 poll intervals; a proxy that has not read it by then is
 * reported, not guessed at.
 *
 * @param {ReturnType<typeof runtimePaths>} paths runtime paths
 * @param {string} id hold id
 * @returns {Promise<'settled'|'stale'|'unread'>} the outcome
 */
async function outcomeOf(paths, id) {
  const end = Date.now() + 4 * DEFAULT_POLL_MS;
  while (fs.existsSync(paths.answerFile(id))) {
    if (Date.now() > end) return 'unread';
    await new Promise((r) => setTimeout(r, 10));
  }
  try {
    fs.unlinkSync(paths.staleFile(id));
    return 'stale';
  } catch {
    return 'settled';
  }
}

/**
 * @param {ReturnType<typeof runtimePaths>} paths runtime paths
 * @param {string} id hold id
 * @param {'allow'|'deny'} decision the answer
 * @param {string} [reason] deny reason
 * @returns {Promise<void>} resolves when the answer settled the hold (or the proxy has not read it yet); exits 1 otherwise
 */
async function answerHold(paths, id, decision, reason) {
  if (!writeAnswer(paths, id, decision, reason)) alreadyAnswered(id);
  const outcome = await outcomeOf(paths, id);
  if (outcome === 'stale') {
    err(`${id} already decided`);
    process.exit(1);
  }
  if (outcome === 'unread') err(`${id}: answer written, the proxy has not read it yet`);
  out(`${decision === 'allow' ? 'approved' : 'denied'} ${id}`);
}

/** @param {string[]} rest @returns {Promise<void>} */
async function approve(rest) {
  const { id, paths } = await answerTarget(rest);
  await answerHold(paths, id, 'allow');
}

/** @param {string[]} rest @returns {Promise<void>} */
async function deny(rest) {
  const { id, reason, paths } = await answerTarget(rest);
  await answerHold(paths, id, 'deny', reason);
}
