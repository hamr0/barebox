// barebox's one config file: `${XDG_CONFIG_HOME:-$HOME/.config}/barebox/config.json`.
// Only the CLI reads it; library callers (`run`, `createProxy`) pass options.
// Later modules add keys here, not a second file. The sandbox never sees it
// (the launcher masks the directory this file lives in).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MODES } from './policy.js';
import { AGENT_RE } from './runtime.js';
import { floorList } from './lists.js';
import { hostMatcher } from 'bareguard';

const DEFAULTS = { mode: 'auto', localLlm: [], labels: [], tenants: {} };

/** One `host:port` (host without a colon, port 1-65535). @param {unknown} v @returns {boolean} */
const isHostPort = (v) => {
  if (typeof v !== 'string') return false;
  const m = /^([^\s:/@]+):(\d{1,5})$/.exec(v);
  return m !== null && Number(m[2]) >= 1 && Number(m[2]) <= 65535;
};

/** An absolute http(s) URL. @param {unknown} v @returns {boolean} */
const isHttpUrl = (v) => {
  if (typeof v !== 'string') return false;
  try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; }
};

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_LIKE = /KEY|TOKEN|SECRET|PASSWORD/i;
/** A plain object. @param {unknown} v @returns {boolean} */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** `env`: `{ pass?: names, set?: name -> string }`. @param {unknown} v @returns {string|null} */
const checkEnv = (v) => {
  if (!isObj(v)) return 'must be an object of { pass?, set? }';
  const o = /** @type {Record<string, any>} */ (v);
  for (const k of Object.keys(o)) if (k !== 'pass' && k !== 'set') return `has unknown field "${k}"`;
  if (o.pass !== undefined) {
    if (!Array.isArray(o.pass) || !o.pass.every((n) => typeof n === 'string' && NAME_RE.test(n))) {
      return 'env.pass must be an array of variable names';
    }
    const bad = o.pass.find((n) => SECRET_LIKE.test(n));
    if (bad !== undefined) return `env.pass: "${bad}" looks like a secret; use "secrets" for it`;
  }
  if (o.set !== undefined) {
    if (!isObj(o.set) || !Object.entries(o.set).every(([n, x]) => NAME_RE.test(n) && typeof x === 'string')) {
      return 'env.set must be an object of variable name -> string';
    }
  }
  return null;
};

/** `secrets`: NAME -> `{ fromEnv | value, hosts }`. @param {unknown} v @returns {string|null} */
const checkSecrets = (v) => {
  if (!isObj(v)) return 'must be an object of NAME -> { fromEnv or value, hosts }';
  for (const [name, s] of Object.entries(/** @type {Record<string, any>} */ (v))) {
    if (!NAME_RE.test(name)) return `secret name "${name}" is not a variable name`;
    if (!isObj(s)) return `secret ${name} must be an object`;
    for (const k of Object.keys(s)) if (!['fromEnv', 'value', 'hosts'].includes(k)) return `secret ${name} has unknown field "${k}"`;
    if ((s.fromEnv === undefined) === (s.value === undefined)) return `secret ${name} needs exactly one of fromEnv or value`;
    if (s.fromEnv !== undefined && (typeof s.fromEnv !== 'string' || !NAME_RE.test(s.fromEnv))) return `secret ${name}: fromEnv must be a variable name`;
    if (s.value !== undefined && (typeof s.value !== 'string' || s.value === '')) return `secret ${name}: value must be a non-empty string`;
    if (!Array.isArray(s.hosts) || !s.hosts.length
      || !s.hosts.every((h) => typeof h === 'string' && /^[^\s:/@]+$/.test(h))) {
      return `secret ${name}: hosts must be a non-empty array of hostnames (no scheme, no port)`;
    }
  }
  return null;
};

/** @param {unknown} v @returns {string|null} the error for a `floor` value, or null */
const checkFloor = (/** @type {any} */ v) => {
  if (!isObj(v)) return 'must be an object of { pay?, send? }, each an array of hosts, "*.domain" or "METHOD host/path"';
  for (const [k, list] of Object.entries(v)) {
    if (k !== 'pay' && k !== 'send') return `has unknown field "${k}"`;
    if (!Array.isArray(list)) return `floor.${k} must be an array`;
    for (const [i, e] of list.entries()) {
      if (typeof e !== 'string') return `floor.${k}[${i}] must be a string`;
      try { floorList({ [k]: [e] }); } catch (err) { return `floor.${k}[${i}]: ${err instanceof Error ? err.message : String(err)}`; }
    }
  }
  return null;
};

/** @param {unknown} v @returns {string|null} the error for a `hosts` value, or null */
const checkHosts = (/** @type {any} */ v) => {
  if (!isObj(v)) return 'must be an object of { allow?, deny?, unknown? }';
  for (const [k, list] of Object.entries(v)) {
    if (k === 'unknown') {
      if (list !== 'ask' && list !== 'deny') return 'hosts.unknown must be "ask" or "deny"';
    } else if (k === 'allow' || k === 'deny') {
      if (!Array.isArray(list)) return `hosts.${k} must be an array`;
      for (const [i, e] of list.entries()) {
        if (typeof e !== 'string') return `hosts.${k}[${i}] must be a string`;
        try { hostMatcher([e]); } catch (err) { return `hosts.${k}[${i}]: ${err instanceof Error ? err.message : String(err)}`; }
      }
    } else return `has unknown field "${k}"`;
  }
  return null;
};

/** Upper bounds of `limits` (M18): systemd takes 64-bit counts, so a typo like `1e20` must fail here, not in systemd-run. `programs`: the kernel's pid_max ceiling. */
const LIMIT_MAX = { memoryMB: 1048576, swapMB: 1048576, programs: 4194304 };

/** `limits` (M18): `{ memoryMB?, swapMB?, programs? }`, `memoryMB` and `programs` positive integers, `swapMB` a whole number, 0 (no swap) or more; `memoryMB` and `swapMB` at most 1048576 (1 TB), `programs` at most 4194304. (`memoryMB` above the host's RAM is refused later, by `resolveLimits`.) @param {unknown} v @returns {string|null} */
const checkLimits = (v) => {
  if (!isObj(v)) return 'must be an object of { memoryMB?, swapMB?, programs? }';
  for (const [k, n] of Object.entries(/** @type {Record<string, any>} */ (v))) {
    if (k !== 'memoryMB' && k !== 'swapMB' && k !== 'programs') return `has unknown field "${k}"`;
    if (k === 'swapMB' ? !Number.isInteger(n) || n < 0 : !Number.isInteger(n) || n <= 0) return `limits.${k} must be ${k === 'swapMB' ? 'a whole number, 0 or more' : 'a positive integer'}`;
    if (n > LIMIT_MAX[k]) return `limits.${k} must be at most ${LIMIT_MAX[k]}`;
  }
  return null;
};

/** Keys a profile may set; each reuses the validator of the same top-level key. */
const PROFILE_KEYS = ['mode', 'hosts', 'secrets'];

/** `profiles`: name -> `{ mode?, hosts?, secrets? }`. @param {unknown} v @returns {string|null} */
const checkProfiles = (v) => {
  if (!isObj(v)) return 'must be an object of name -> { mode?, hosts?, secrets? }';
  for (const [name, p] of Object.entries(/** @type {Record<string, any>} */ (v))) {
    if (!AGENT_RE.test(name)) return `profile name ${JSON.stringify(name)} must match ${AGENT_RE}`;
    if (!isObj(p)) return `profile "${name}" must be an object`;
    for (const [k, val] of Object.entries(p)) {
      if (!PROFILE_KEYS.includes(k)) return `profile "${name}": key "${k}" is not allowed (only ${PROFILE_KEYS.join(', ')})`;
      const bad = KEYS[/** @type {'mode'|'hosts'|'secrets'} */ (k)](val);
      if (bad) return `profile "${name}": key "${k}" ${bad}`;
    }
  }
  return null;
};

/** Validators by key; each returns an error string or null. */
const KEYS = {
  mode: (v) => (MODES.includes(v) ? null : `must be one of ${MODES.join(', ')}`),
  holdTimeoutSec: (v) => (v === 'never' || (Number.isInteger(v) && v > 0)
    ? null : 'must be a positive integer or "never"'),
  runsDir: (v) => (typeof v === 'string' && (path.isAbsolute(v) || v.startsWith('~/')) && v.length > 2 && !v.includes('\0')
    ? null : 'must be an absolute path, or a path starting with "~/"'),
  heldBodyMaxMB: (v) => (Number.isInteger(v) && v > 0 ? null : 'must be a positive integer'),
  localLlm: (v) => (Array.isArray(v) && v.every(isHostPort)
    ? null : 'must be an array of "host:port" strings (port 1-65535)'),
  labels: (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '')
    ? null : 'must be an array of folder paths (strings)'),
  tenants: (v) => (v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.values(v).every((a) => Array.isArray(a) && a.length > 0 && a.every(isHttpUrl))
    ? null : 'must be an object of vendor -> non-empty array of http(s) URLs'),
  floor: checkFloor,
  hosts: checkHosts,
  env: checkEnv,
  secrets: checkSecrets,
  limits: checkLimits,
  profiles: checkProfiles,
};

/**
 * Where the config file lives.
 *
 * @param {NodeJS.ProcessEnv} [env] environment to read (default `process.env`)
 * @returns {string} absolute path of `config.json`
 */
export function configPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  return path.join(base, 'barebox', 'config.json');
}

/**
 * @typedef {{ mode: string, holdTimeoutSec?: number|string, localLlm: string[], labels: string[], tenants: Record<string, string[]>, heldBodyMaxMB?: number, runsDir?: string, floor?: { pay?: string[], send?: string[] }, hosts?: { allow?: string[], deny?: string[], unknown?: 'ask'|'deny' }, env?: { pass?: string[], set?: Record<string, string> }, secrets?: Record<string, { fromEnv?: string, value?: string, hosts: string[] }>, limits?: { memoryMB?: number, swapMB?: number, programs?: number } }} Settings the effective settings of one run (`heldBodyMaxMB` absent means the library default)
 */

/**
 * Read the config file over the defaults. No file means defaults.
 *
 * @param {NodeJS.ProcessEnv} [env] environment to read (default `process.env`)
 * @returns {Settings & { profiles?: Record<string, Partial<Pick<Settings, 'mode'|'hosts'|'secrets'>>> }} the file's settings over the defaults
 * @throws {Error} naming the file (and the key) on invalid JSON, an unknown key or a bad value
 */
export function loadConfig(env = process.env) {
  const file = configPath(env);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return { ...DEFAULTS };
    throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`${file}: invalid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`${file}: must be a JSON object`);
  }
  for (const [k, v] of Object.entries(data)) {
    if (!Object.hasOwn(KEYS, k)) throw new Error(`${file}: unknown key "${k}"`);
    const bad = KEYS[/** @type {keyof typeof KEYS} */ (k)](v);
    if (bad) throw new Error(`${file}: key "${k}" ${bad}`);
  }
  return { ...DEFAULTS, ...data };
}

/**
 * Lay one profile over the top-level settings: the profile's `mode`, `hosts.allow`,
 * `hosts.unknown` and `secrets` replace the top level's when set; `hosts.deny` is
 * the union, so a profile can add a deny but never remove one. Inputs are not changed.
 *
 * @param {ReturnType<typeof loadConfig>} top the file's settings without `profiles`
 * @param {NonNullable<ReturnType<typeof loadConfig>['profiles']>[string]} p one validated profile
 * @returns {Settings} the settings the run uses
 */
function withProfile(top, p) {
  const out = { ...top };
  if (p.mode !== undefined) out.mode = p.mode;
  if (p.secrets !== undefined) out.secrets = p.secrets;
  if (p.hosts !== undefined) {
    out.hosts = { ...top.hosts, ...p.hosts };
    const deny = [...new Set([...(top.hosts?.deny ?? []), ...(p.hosts.deny ?? [])])];
    if (deny.length) out.hosts.deny = deny;
  }
  return out;
}

/**
 * Settings for one `sbx run`: a CLI flag beats the file, the file beats the default.
 * With `flags.profile`, that profile is laid over the top level first: `mode`,
 * `hosts.allow`, `hosts.unknown` and `secrets` are replaced when the profile
 * sets them, `hosts.deny` is the union. The result has no `profiles` key.
 *
 * @param {object} [flags] values given on the command line
 * @param {string} [flags.mode] `--mode`
 * @param {string} [flags.profile] `--profile`: a name under `profiles`
 * @param {string} [flags.hold] `--hold` (`"never"` or a positive integer of seconds, as typed)
 * @param {NodeJS.ProcessEnv} [env] environment to read (default `process.env`)
 * @returns {Settings} effective settings, no `profiles` key
 * @throws {Error} as {@link loadConfig}
 */
export function resolveConfig(flags = {}, env = process.env) {
  const { profiles = {}, ...top } = loadConfig(env);
  let cfg = top;
  if (flags.profile !== undefined) {
    if (!Object.hasOwn(profiles, flags.profile)) {
      const names = Object.keys(profiles);
      throw new Error(`unknown profile ${JSON.stringify(flags.profile)}; ${names.length ? `defined: ${names.join(', ')}` : 'no profiles are defined'}`);
    }
    cfg = withProfile(top, profiles[flags.profile]);
  }
  // A secret read from the host environment must be there at startup (the name, never a value).
  for (const [name, s] of Object.entries(cfg.secrets ?? {})) {
    if (s.fromEnv !== undefined && !env[s.fromEnv]) {
      throw new Error(`${configPath(env)}: secret ${name}: host variable ${s.fromEnv} is not set`);
    }
  }
  let hold;
  if (flags.hold !== undefined) {
    hold = flags.hold === 'never' ? 'never' : /^\d+$/.test(flags.hold) ? Number(flags.hold) : flags.hold;
    const bad = KEYS.holdTimeoutSec(hold);
    if (bad) throw new Error(`--hold ${bad}`);
  }
  return {
    ...cfg,
    ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
    ...(hold !== undefined ? { holdTimeoutSec: hold } : {}),
  };
}
