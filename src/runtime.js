// runtime.js — the single writer of the runtime folder layout.
//
// Every path both sides agree on lives here: the proxy socket, the hold
// queue's ask/answer files, the certificates dir, the CA bundle, the audit
// log, and the overlay record. Import layout from here; no other module
// names these paths. (The sandbox launcher used to import them from the
// TLS proxy just to get a filename.)
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
// Linux sun_path: 108 bytes including the NUL.
const MAX_SOCK_PATH = 107;

/**
 * Check an agent name before it reaches the filesystem.
 *
 * @param {string} name agent name
 * @returns {void} throws on `../` and friends
 */
export function assertAgentName(name) {
  if (!AGENT_RE.test(name || '')) {
    throw new Error(`bad agent name ${JSON.stringify(name)}: must match ${AGENT_RE}`);
  }
}

/**
 * Resolve symlinks through the nearest existing ancestor: socket paths may
 * not exist yet, so `realpathSync` on the full path would throw. Walks up
 * to the first existing ancestor, resolves that, then re-attaches the rest.
 *
 * @param {string} p any path, existing or not
 * @returns {string} the real (symlink-free) spelling of `p`
 */
export function realPathOf(p) {
  const abs = path.resolve(p);
  let cur = abs;
  /** @type {string[]} */
  const rest = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path.basename(cur));
    cur = parent;
  }
  const real = fs.realpathSync(cur);
  return rest.length ? path.join(real, ...rest) : real;
}

/**
 * True when `p` is `base` or lives under it, compared as real (symlink-free)
 * paths, so a symlinked spelling cannot smuggle a path out.
 *
 * @param {string} base container path
 * @param {string} p path to test
 * @returns {boolean} containment on real paths
 */
export function isInside(base, p) {
  const realB = realPathOf(base);
  const realP = realPathOf(p);
  if (realP === realB) return true;
  const prefix = realB.endsWith(path.sep) ? realB : realB + path.sep;
  return realP.startsWith(prefix);
}

/**
 * Where the host's node sits and what of it to bind so it runs inside the sandbox. An exec in a
 * `bin/` dir (nvm, fnm, toolcache, distro) has its install one dir up, where npm and the global
 * CLIs live; any other layout is its own dir. Never `/`, `$HOME` or an ancestor of it: binding
 * that would hand the sandbox the whole host or every user's home, so it is `refused` and
 * neither bound nor put on PATH.
 *
 * @param {string} execPath absolute path of the node executable
 * @param {string} home the sandbox $HOME
 * @param {string} [proj] the project dir, already visible inside
 * @returns {{dir: string, bin: string|null, bind: string|null, refused: string|null}} `dir` the install folder; `bin` the PATH entry (null when refused); `bind` the dir to bind read-only (null when refused or already under `/usr`, `$HOME` or the project); `refused` a short reason or null
 */
export function hostNode(execPath, home, proj) {
  const bin = path.dirname(execPath);
  const dir = path.basename(bin) === 'bin' ? path.dirname(bin) : bin;
  if (isInside(dir, home)) { // `/` is inside-of-everything: it lands here too
    return { dir, bin: null, bind: null, refused: 'it contains $HOME or is /' };
  }
  const visible = ['/usr', home, ...(proj ? [proj] : [])].some((r) => isInside(r, dir));
  return { dir, bin, bind: visible ? null : dir, refused: null };
}

/**
 * The host's top-level `/bin`, `/sbin`, `/lib` and `/lib64`, as bwrap args that mirror them
 * inside the sandbox. On a merged-/usr host they are symlinks into `/usr` (`/bin -> usr/bin`),
 * recreated as the same links; a real directory (a non-merged distro) is bound read-only;
 * a missing path is skipped. Without them `#!/bin/sh` scripts and Node's `exec` fail.
 *
 * @param {string} [prefix] prepended to each path when looking at the host (tests point it at a fake root); the inside paths are always `/bin` etc.
 * @returns {{args: string[], bound: string[]}} `args` the bwrap args, to go right after the `/usr` bind; `bound` the real directories bound (they are sandbox roots, so the masks apply under them)
 */
export function usrLinks(prefix = '') {
  const args = [];
  const bound = [];
  for (const p of ['/bin', '/sbin', '/lib', '/lib64']) {
    let st;
    try { st = fs.lstatSync(prefix + p); } catch { continue; }
    if (st.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(prefix + p), p);
    else if (st.isDirectory()) { args.push('--ro-bind', prefix + p, p); bound.push(p); }
  }
  return { args, bound };
}

/**
 * Create a short-lived runtime dir: a short `sbx-` temp dir, keeping unix
 * socket paths under the ~108-char limit.
 *
 * @returns {string} the new runtime dir
 */
export function createRuntime() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
}

/**
 * The folder all kept dirs live in: the config `runsDir` (a leading `~/` is the home dir), else `<tmpdir>/barebox-<uid>`.
 *
 * @param {string|null} [parent] the config `runsDir`
 * @param {NodeJS.ProcessEnv} [env] environment `~` is read from (default `process.env`)
 * @returns {string} the parent folder (not created)
 */
export function keptParent(parent = null, env = process.env) {
  if (parent === null) return path.join(os.tmpdir(), `barebox-${process.getuid?.()}`);
  return parent.startsWith('~/') ? path.join(env.HOME || os.homedir(), parent.slice(2)) : parent;
}

/**
 * The newest kept dir of a named sandbox that still has its undo layer: `<name>-<profile>-<run id>`
 * under the parent, with `overlay/<name>` inside (the folder name alone cannot tell agent `a`
 * with profile `b-c` from agent `a-b` with profile `c`).
 *
 * @param {string} name the `--name` value
 * @param {string|null} [parent] the config `runsDir`
 * @param {NodeJS.ProcessEnv} [env] environment `~` is read from (default `process.env`)
 * @returns {string|null} the kept dir, or null when there is none
 */
export function newestKept(name, parent = null, env = process.env) {
  assertAgentName(name);
  const root = keptParent(parent, env);
  let names;
  try { names = fs.readdirSync(root); } catch { return null; }
  const re = new RegExp(`^${name}-[a-z0-9][a-z0-9-]*-(\\d{8}T\\d{4}Z)-[0-9a-f]{4}$`);
  const found = [];
  for (const n of names) {
    const m = re.exec(n);
    const dir = path.join(root, n);
    if (!m || !fs.existsSync(path.join(dir, 'overlay', name))) continue;
    found.push({ dir, stamp: m[1], mtime: fs.statSync(dir).mtimeMs });
  }
  found.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : b.mtime - a.mtime));
  return found[0]?.dir ?? null;
}

/**
 * Make one run's kept dir: where the audit and the undo layer stay after the run ends. The live
 * runtime dir (sockets, asks, held bodies, certs) goes with the run; this one is what remains.
 * Named `<agent>-<profile>-<run id>`, the run id being the UTC minute (`YYYYMMDDTHHMMZ`) and 4
 * hex characters, for example `agent-default-20261206T0904Z-3f2a`. Created `0700`; the parent is
 * made owner-only too and refused when another uid owns it (`ensurePrivateDir`, the check
 * `namedRuntime` uses).
 *
 * @param {object} o
 * @param {string} o.agent agent name (`agent` without `--name`)
 * @param {string} [o.profile] profile name (default `default`)
 * @param {string|null} [o.parent] the config `runsDir`, absolute or a leading `~/` (default `<tmpdir>/barebox-<uid>`)
 * @param {NodeJS.ProcessEnv} [o.env] environment `~` is read from (default `process.env`)
 * @param {Date} [o.now] the clock (default now)
 * @returns {string} the new kept dir
 * @throws {Error} on a bad agent name or a parent owned by another uid
 */
export function keptDir({ agent, profile = 'default', parent = null, env = process.env, now = new Date() }) {
  assertAgentName(agent);
  const root = keptParent(parent, env);
  ensurePrivateDir(root);
  const stamp = `${now.toISOString().replace(/[-:]/g, '').slice(0, 13)}Z`;
  for (let tries = 0; ; tries++) {
    const dir = path.join(root, `${agent}-${profile}-${stamp}-${crypto.randomBytes(2).toString('hex')}`);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      return dir;
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'EEXIST' || tries >= 8) throw e;
    }
  }
}

/**
 * Remove what only the running sandbox needed from its live runtime dir, once the run is over.
 * A dir `sbx` made itself (`createRuntime`) goes entirely; any other (`--name`, `SBX_RUNTIME`, a
 * caller's own) keeps its place and loses the contents of `socks/`, `asks/`, `answers/` and `held/`.
 *
 * @param {string} runtime the live runtime dir
 * @param {boolean} owned true when the run made the dir itself
 * @returns {void}
 */
export function endRuntime(runtime, owned) {
  if (owned) {
    fs.rmSync(runtime, { recursive: true, force: true });
    return;
  }
  const p = runtimePaths(runtime);
  for (const dir of [p.socksDir, p.asksDir, p.answersDir, p.heldDir]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  }
}

/**
 * The runtime dir of a named sandbox (`sbx run --name <n>`): the name replaces
 * a `SBX_RUNTIME` path for every command. `$XDG_RUNTIME_DIR/barebox/<n>` when
 * that variable names an existing dir you own, else
 * `<tmpdir>/sbx-<uid>/<n>`. The one function that maps a name to a dir.
 *
 * @param {string} name sandbox name (the agent-name rules)
 * @param {NodeJS.ProcessEnv} [env] environment to read `XDG_RUNTIME_DIR` from
 * @param {{ create?: boolean }} [opts] `create`: make the parent and runtime dirs owner-only (0700); off, nothing is touched
 * @returns {string} the runtime dir
 * @throws {Error} on a bad name, a socket path over the 107-byte cap, or a foreign-owned parent
 */
export function namedRuntime(name, env = process.env, { create = false } = {}) {
  assertAgentName(name);
  const me = /** @type {number} */ (process.getuid?.());
  const xdg = env.XDG_RUNTIME_DIR;
  let usable = false;
  try {
    usable = !!xdg && path.isAbsolute(xdg) && fs.statSync(xdg).isDirectory() && fs.statSync(xdg).uid === me;
  } catch {}
  const parent = usable
    ? path.join(/** @type {string} */ (xdg), 'barebox')
    : path.join(os.tmpdir(), `sbx-${me}`);
  const runtime = path.join(parent, name);
  const sock = path.join(runtime, 'socks', `${name}.sock`);
  if (sock.length > MAX_SOCK_PATH) {
    throw new Error(`sandbox name ${name} makes the socket path too long (${sock.length} > ${MAX_SOCK_PATH}): use a shorter name or a shorter TMPDIR`);
  }
  if (create) {
    ensurePrivateDir(parent);
    ensurePrivateDir(runtime);
  }
  return runtime;
}

/**
 * Create a temp dir inside the runtime tree: `mkdtemp` is a runtime-layout
 * writer, so it lives here, not in `overlay.js`. Used for the merged-view
 * mount (`merged`) and the walker manifest dir (`walk`).
 *
 * @param {string} scratch overlay record dir (`overlay/<agent>`)
 * @param {string} prefix dir prefix (`merged`, `walk`)
 * @returns {string} the new dir
 */
export function runtimeTempDir(scratch, prefix) {
  return fs.mkdtempSync(path.join(scratch, `${prefix}-`));
}

/**
 * Make a runtime dir owner-only whatever the umask: `mode` is masked by
 * the umask and doesn't apply to an existing dir, hence the `chmod`. An
 * existing dir you own is tightened to 0700; one you don't own (`/tmp`,
 * root-owned, shared) is refused, since it can't be made private.
 *
 * @param {string} dir dir to create or fix up
 * @returns {void}
 * @throws {Error} when the dir exists and is owned by another uid
 */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = fs.statSync(dir).uid;
  const me = /** @type {number} */ (process.getuid?.());
  if (owner !== me) {
    throw new Error(`runtime dir ${dir} is owned by uid ${owner}, not you (uid ${me}): use a dir of your own, e.g. ${path.join(dir, 'sbx')}`);
  }
  fs.chmodSync(dir, 0o700);
}

/** @param {string} owner owner file path @returns {unknown} the pid it names, or 'unknown' when missing, empty or garbage */
function pidOf(owner) {
  try {
    return JSON.parse(fs.readFileSync(owner, 'utf8'))?.pid ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/** @param {unknown} pid @returns {boolean} true when a process with that pid is alive */
function isPidAlive(pid) {
  if (typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return /** @type {{code?: string}} */ (e)?.code === 'EPERM';
  }
}

/** @param {string} runtime runtime dir @param {unknown} pid the holder @returns {Error} the one in-use error */
function inUseError(runtime, pid) {
  return new Error(
    `runtime ${runtime} is in use by pid ${String(pid)} (one proxy per runtime: use another SBX_RUNTIME, or leave it unset for a fresh one)`);
}

/**
 * The abstract-socket name of a runtime's claim lock. Hashes the real path,
 * device and inode, so a symlinked path finds the same lock and a recreated
 * dir gets a new one.
 *
 * @param {string} runtime runtime dir
 * @returns {string} the abstract socket name
 */
export function lockName(runtime) {
  const real = fs.realpathSync(runtime);
  const st = fs.statSync(real);
  return '\0barebox-' + crypto.createHash('sha256')
    .update(`${real}\0${st.dev}\0${st.ino}`).digest('hex').slice(0, 32);
}

/**
 * True when a live proxy owns the runtime: something answers on its lock.
 * Never binds, so it can never steal the claim from a proxy that's starting.
 * A runtime that doesn't exist is not live.
 *
 * @param {string} runtime runtime dir
 * @returns {Promise<boolean>} whether the lock connects
 */
export function runtimeLive(runtime) {
  let name;
  try {
    name = lockName(runtime);
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const sock = net.connect(name);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
  });
}

/**
 * Claim one runtime for one live proxy: the single enforcer of "one proxy
 * owns a runtime". The claim is an abstract unix socket the proxy binds for
 * as long as it lives (Linux). The kernel frees it when the process dies,
 * SIGKILL included, so a claim is never stale: nothing is judged, taken
 * over or deleted by hand. The name hashes the real path, device and inode,
 * so a symlinked path finds the same lock and a recreated dir gets a new one.
 * The bind result is synchronous (`server.listening` right after `listen`),
 * so a second claim, in this process or another, throws before the caller
 * touches the runtime. The lock is `unref`'d: it never keeps a process alive.
 * The owner file `{"pid"}` is written by the lock holder only, to name it in
 * the in-use message.
 *
 * @param {string} runtime runtime dir to claim
 * @returns {() => void} `release()`: unlinks the owner file only when it holds our pid, then closes the lock; idempotent per claim
 */
export function claimRuntime(runtime) {
  ensurePrivateDir(runtime);
  const real = fs.realpathSync(runtime);
  const owner = runtimePaths(real).owner;
  const name = lockName(runtime);
  const server = net.createServer((c) => c.destroy());
  server.on('error', () => {});
  server.listen(name);
  if (!server.listening) {
    const pid = pidOf(owner);
    if (isPidAlive(pid)) throw inUseError(runtime, pid);
    throw new Error(`runtime ${runtime} could not be locked: no live owner is recorded (another proxy may be starting, or this process cannot bind unix sockets)`);
  }
  server.unref();
  const tmp = `${owner}.tmp-${crypto.randomBytes(8).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, owner);
  } catch (e) {
    server.close();
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (pidOf(owner) === process.pid) {
      try { fs.unlinkSync(owner); } catch {}
    }
    server.close();
  };
}

/**
 * Strip terminal control before printing agent-controlled bytes (ask URLs,
 * rules, body previews, overlay paths): an escape sequence smuggled into a
 * preview could otherwise rewrite the approver's terminal line before
 * approval, and bidi controls in an agent-chosen filename could flip how a
 * reviewed path reads.
 *
 * @param {unknown} s value to print
 * @returns {string} printable text with no VT sequences, C0/C1 controls, or bidi controls
 */
export function safe(s) {
  return stripVTControlCharacters(String(s ?? ''))
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

/**
 * Quote a path for pasting into a shell: safe spellings come back
 * unchanged, anything else is single-quoted with `'` escaped.
 *
 * @param {string} s path to quote
 * @returns {string} shell-safe spelling
 */
export function shellQuote(s) {
  if (/^[A-Za-z0-9_\/.,:@%+=-]+$/.test(s)) return s;
  return `'` + s.replace(/'/g, `'\\''`) + `'`;
}

/**
 * Every path in a runtime dir. The one place that names them.
 *
 * @param {string} runtime runtime dir
 * @returns {{ socksDir: string, socket: (agent: string) => string, asksDir: string, answersDir: string, askFile: (id: string) => string, answerFile: (id: string) => string, staleFile: (id: string) => string, heldDir: string, heldFile: (id: string) => string, certsDir: string, caBundle: string, audit: string, owner: string, overlay: (agent: string) => { base: string, upper: string, work: string, manifest: string } }} layout
 */
export function runtimePaths(runtime) {
  const asksDir = path.join(runtime, 'asks');
  const answersDir = path.join(runtime, 'answers');
  const heldDir = path.join(runtime, 'held');
  const socksDir = path.join(runtime, 'socks');
  return {
    owner: path.join(runtime, 'owner'),
    asksDir,
    answersDir,
    askFile: (id) => path.join(asksDir, `${id}.json`),
    answerFile: (id) => path.join(answersDir, `${id}.json`),
    // The proxy's note that an answer for `id` arrived after the hold settled; written before the answer is consumed.
    staleFile: (id) => path.join(answersDir, `${id}.stale`),
    heldDir,
    // A held request's body, spooled to disk while it waits for a decision.
    heldFile: (id) => path.join(heldDir, id),
    /**
     * The one path both sides agree on: the proxy listens here, the
     * launcher binds it into the sandbox.
     */
    socksDir,
    socket: (agent) => {
      assertAgentName(agent);
      const p = path.join(socksDir, `${agent}.sock`);
      if (p.length > MAX_SOCK_PATH) {
        throw new Error(`agent socket path too long (${p.length} > ${MAX_SOCK_PATH}): ${p}`);
      }
      return p;
    },
    certsDir: path.join(runtime, 'certs'),
    caBundle: path.join(runtime, 'ca-bundle.pem'),
    // The one audit file, in bareguard's shape: every agent's gate and the runtime's own `sbx` gate append here (one atomic line per write).
    audit: path.join(runtime, 'gate.jsonl'),
    overlay: (agent) => {
      const base = path.join(runtime, 'overlay', agent);
      return {
        base,
        upper: path.join(base, 'upper'),
        work: path.join(base, 'work'),
        manifest: path.join(base, 'manifest.json'),
      };
    },
  };
}
