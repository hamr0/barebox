// limits.js — M18: a size limit per sandbox. One owner for all of it: the
// defaults, the "can we set limits here" check, the systemd wrap, the watch
// while the box runs and the read-back after.
//
// The sandbox runs in a systemd user scope (`systemd-run --user --scope`), so
// the scope holds the agent and all its children while the proxy stays outside.
// No synchronous child processes anywhere in here: the proxy lives in the
// same process and a sync client would deadlock it.
import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

const SYSTEM_PATH = '/usr/bin:/bin';
const PREFLIGHT_MS = 5000;
const POLL_MS = 50;

/**
 * @typedef {{ memoryMB: number, swapMB: number, programs: number }} Limits the three numbers of one sandbox
 */

/**
 * @typedef {{ memory: boolean, processes: number }} LimitsHit `memory`: the memory limit killed something; `processes`: forks the process limit refused
 */

/** Test seams: `systemctl` (its real result would need a real OOM kill) and `systemdRun` (the preflight, to fake an old systemd). @type {{ systemctl: (args: string[], env: NodeJS.ProcessEnv) => Promise<string>, systemdRun: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ ok: boolean, stdout: string, stderr: string }> }} */
export const seams = {
  systemctl: (args, env) => run1('systemctl', args, env, 10000).then((r) => r.stdout),
  systemdRun: (args, env) => run1('systemd-run', args, env, PREFLIGHT_MS),
};

/**
 * Run one command with a timeout, never throwing.
 *
 * @param {string} cmd @param {string[]} args @param {NodeJS.ProcessEnv} env @param {number} timeout ms
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string }>}
 */
function run1(cmd, args, env, timeout) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env, timeout, encoding: 'utf8' }, (e, stdout, stderr) => {
      resolve({ ok: !e, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * The limits a sandbox gets: the config's values over the defaults. An explicit
 * value is used as given; the half-of-RAM cap applies to the default memory only. An explicit
 * `memoryMB` above the host's RAM is refused; when RAM cannot be read it is kept.
 *
 * @param {{ memoryMB?: number, swapMB?: number, programs?: number }} [given] the config `limits` key
 * @param {string} [meminfo] text of `/proc/meminfo` (default: read it)
 * @returns {Limits} defaults: memory `min(4096, half the host's RAM)` MB, swap 2048 MB, 2000 processes
 * @throws {Error} `limits.memoryMB <N> is more than this host's RAM (<M> MB)`
 */
export function resolveLimits(given = {}, meminfo) {
  let memoryMB = given.memoryMB;
  const kb = Number(/^MemTotal:\s+(\d+)\s+kB/m.exec(meminfo ?? readFileSync('/proc/meminfo', 'utf8'))?.[1]);
  const known = Number.isFinite(kb) && kb > 0;
  if (memoryMB === undefined) memoryMB = known ? Math.min(4096, Math.floor(kb / 1024 / 2)) : 4096;
  else if (known && memoryMB > Math.floor(kb / 1024)) throw new Error(`limits.memoryMB ${memoryMB} is more than this host's RAM (${Math.floor(kb / 1024)} MB)`);
  return { memoryMB, swapMB: given.swapMB ?? 2048, programs: given.programs ?? 2000 };
}

/**
 * The environment systemd-run and systemctl get: nothing but PATH and the
 * user runtime dir (they need it to find the user manager).
 *
 * @param {NodeJS.ProcessEnv} [from] where XDG_RUNTIME_DIR is read (default `process.env`)
 * @returns {NodeJS.ProcessEnv}
 */
function sysEnv(from = process.env) {
  return { PATH: SYSTEM_PATH, ...(from.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: from.XDG_RUNTIME_DIR } : {}) };
}

/**
 * Can this host set limits? The cheap file checks first, then a real scope that runs `true`
 * (it must finish within 5 s). systemd-run expands `$NAME`, `${NAME}` and `$$` in the command it
 * starts unless given `--expand-environment=no`, which the agent's command must not suffer; a
 * systemd too old to know the flag (before 254) does no expansion, so the preflight retries without it.
 *
 * @param {NodeJS.ProcessEnv} [env] environment to read (default `process.env`)
 * @returns {Promise<{ reason: string|null, noExpand: boolean }>} `reason` is null when limits work, else why they are off; `noExpand` says to pass the flag
 */
export async function probeLimits(env = process.env) {
  const dir = env.XDG_RUNTIME_DIR;
  if (!dir) return { reason: 'no XDG_RUNTIME_DIR (no systemd user session)', noExpand: false };
  if (!existsSync(`${dir}/bus`)) return { reason: `no user bus at ${dir}/bus`, noExpand: false };
  const probe = (/** @type {string[]} */ flag) => seams.systemdRun(['--user', '--scope', '-q', ...flag, '--', '/usr/bin/true'], sysEnv(env));
  let r = await probe(['--expand-environment=no']);
  let noExpand = r.ok;
  if (!r.ok && /unrecognized option|unknown option/i.test(r.stderr)) {
    r = await probe([]);
    noExpand = false;
  }
  if (r.ok) return { reason: null, noExpand };
  return { reason: r.stderr.split('\n').find((l) => l.trim())?.trim() || `systemd-run did not finish within ${PREFLIGHT_MS / 1000} s`, noExpand: false };
}

/**
 * The systemd unit a sandbox runs in. The agent name already matches AGENT_RE,
 * which is safe in a unit name.
 *
 * @param {string} agent @returns {string} unit name without `.scope`
 */
export const unitName = (agent) => `barebox-${agent}-${process.pid}`;

/**
 * What to spawn so bwrap runs inside the limited scope. The `env -i` keeps the
 * systemd variables out of bwrap's environment (it is `/proc/1/environ` inside).
 *
 * @param {object} o
 * @param {string} o.agent agent name
 * @param {Limits} o.limits the numbers
 * @param {string} o.bwrap absolute path of bwrap
 * @param {string[]} o.args bwrap's arguments
 * @param {NodeJS.ProcessEnv} [o.from] where XDG_RUNTIME_DIR is read (default `process.env`)
 * @param {boolean} [o.noExpand] pass `--expand-environment=no` (see {@link probeLimits}): without it systemd-run would expand dollar signs in the command
 * @returns {{ cmd: string, args: string[], env: NodeJS.ProcessEnv }}
 */
export function wrapSpawn({ agent, limits, bwrap, args, from, noExpand = false }) {
  return {
    cmd: 'systemd-run',
    args: ['--user', '--scope', '-q', ...(noExpand ? ['--expand-environment=no'] : []), `--unit=${unitName(agent)}`,
      `--description=barebox sandbox ${agent} (memory and process limits)`,
      '-p', `MemoryMax=${limits.memoryMB}M`, '-p', `MemorySwapMax=${limits.swapMB}M`,
      '-p', `TasksMax=${limits.programs}`,
      '--', '/usr/bin/env', '-i', `PATH=${SYSTEM_PATH}`, bwrap, ...args],
    env: sysEnv(from),
  };
}

/** @param {string} text a cgroup `*.events` file @returns {number} its `max` counter */
const maxCount = (text) => Number(/^max\s+(\d+)/m.exec(text)?.[1] ?? 0);

/**
 * Watch one running sandbox: poll its scope's `pids.events` every 50 ms and
 * keep the largest `max` seen (the cgroup dir vanishes at exit).
 * For the first ms bwrap is still in the parent's cgroup, so nothing is read
 * until its cgroup path ends in the scope's unit.
 *
 * @param {number|undefined} pid the child's pid (systemd-run execs in place, so it is bwrap's)
 * @param {string} unit the unit name from {@link unitName}
 * @returns {{ stop: () => Promise<{ pids: number }> }} `stop` ends the polling and returns the counter
 */
export function watchScope(pid, unit) {
  const seen = { pids: 0 };
  let busy = false;
  const poll = async () => {
    if (busy || pid === undefined) return;
    busy = true;
    try {
      const rel = /^0::(.*)$/m.exec(await readFile(`/proc/${pid}/cgroup`, 'utf8'))?.[1];
      if (!rel?.endsWith(`/${unit}.scope`)) return;
      const dir = `/sys/fs/cgroup${rel}`;
      seen.pids = Math.max(seen.pids, maxCount(await readFile(`${dir}/pids.events`, 'utf8')));
    } catch {} finally { busy = false; }
  };
  const timer = setInterval(poll, POLL_MS);
  return { stop: async () => { clearInterval(timer); await poll(); return { ...seen }; } };
}

/**
 * After the box exited: was it killed by the memory limit? Reads the unit's
 * `Result` (`oom-kill`), then clears that one failed unit.
 *
 * @param {string} unit the unit name from {@link unitName}
 * @param {{ pids: number }} seen the watch's counter
 * @param {NodeJS.ProcessEnv} [from] where XDG_RUNTIME_DIR is read (default `process.env`)
 * @returns {Promise<LimitsHit>}
 */
export async function readBack(unit, seen, from) {
  const env = sysEnv(from);
  let killed = false;
  try {
    killed = (await seams.systemctl(['--user', 'show', `${unit}.scope`, '-p', 'Result', '--value'], env)).trim() === 'oom-kill';
    if (killed) await seams.systemctl(['--user', 'reset-failed', `${unit}.scope`], env);
  } catch {}
  return { memory: killed, processes: seen.pids };
}

/**
 * The end line's text.
 *
 * @param {LimitsHit} hit
 * @returns {string} `limits: none hit` or `limit hit: memory (killed), processes (N refused)`
 */
export function hitLine(hit) {
  const list = [...(hit.memory ? ['memory (killed)'] : []), ...(hit.processes ? [`processes (${hit.processes} refused)`] : [])];
  return list.length ? `limit hit: ${list.join(', ')}` : 'limits: none hit';
}

/**
 * The start line's text.
 *
 * @param {{ applied: boolean, reason?: string, limits?: Limits }} info
 * @returns {string}
 */
export const startLine = (info) => info.applied && info.limits
  ? `limits: memory ${info.limits.memoryMB} MB${info.limits.swapMB === 0 ? ', no swap,' : ` + ${info.limits.swapMB} MB swap,`} ${info.limits.programs} processes`
  : `limits: off (${info.reason})`;
