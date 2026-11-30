// lists.js — the one owner of "does this request match an endpoint list?".
//
// A list is entries like `"POST gmail.googleapis.com/gmail/v1/users/{userId}/messages/send"`:
// `{name}` matches one path segment, everything else is exact. It is built on
// rwxmap's matcher with one sidecar per host (every row of a sidecar applies to
// every server in it). The host is checked in a Map first: rwxmap's `match()` runs
// a classifier on every miss, and most requests are for hosts on no list.
import { matcherFrom } from 'rwxmap/match';
import { hostMatcher } from 'bareguard';

const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/**
 * The one trailing-dot rule: `api.anthropic.com.` is `api.anthropic.com`.
 *
 * @param {string} host a hostname
 * @returns {string} the host without one trailing dot
 */
export const stripDot = (host) => (host.endsWith('.') ? host.slice(0, -1) : host);

/**
 * The one place a request URL is normalised: one trailing dot is stripped from the
 * host (`api.anthropic.com.` is `api.anthropic.com`). Throws like `URL` on a non-URL.
 *
 * @param {string} url full request URL
 * @returns {string} the normalised URL
 */
export function normalizeUrl(url) {
  const u = new URL(url);
  u.hostname = stripDot(u.hostname);
  return u.href;
}

/**
 * @param {string} entry `"METHOD host[:port]/path"`
 * @returns {{ method: string, host: string, path: string }} the parts; throws on a bad entry
 */
function parseEntry(entry) {
  const bad = (why) => new Error(`endpoint list: ${JSON.stringify(entry)}: ${why}`);
  if (typeof entry !== 'string') throw bad('must be a string');
  const sp = entry.indexOf(' ');
  const method = sp < 0 ? '' : entry.slice(0, sp);
  if (!METHODS.includes(method)) throw bad(`method must be one of ${METHODS.join(' ')} (upper case)`);
  const rest = entry.slice(sp + 1).trim();
  if (rest.includes('://')) throw bad('no scheme');
  if (rest.includes('*')) throw bad('no `*` (host patterns are not supported)');
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  if (!host) throw bad('host must not be empty');
  if (/:(443|80)$/.test(host)) throw bad('drop the default port (:443/:80); the URL host never carries it');
  if (host !== host.toLowerCase()) throw bad('host must be lower case');
  if (slash < 0) throw bad('path must start with /');
  return { method, host, path: rest.slice(slash) };
}

/**
 * Build an endpoint list.
 *
 * @param {string[]} entries `"METHOD host[:port]/path"` strings
 * @param {typeof matcherFrom} [makeMatcher] builds one host's matcher (a test counts its `match` calls)
 * @returns {{ match: (method: string, url: string) => string | null }} `match` returns the matched entry, else `null`
 */
export function endpointList(entries, makeMatcher = matcherFrom) {
  /** @type {Map<string, any[]>} */
  const rowsByHost = new Map();
  for (const entry of entries) {
    const { method, host, path } = parseEntry(entry);
    const rows = rowsByHost.get(host) ?? [];
    rowsByHost.set(host, rows);
    rows.push({ key: entry, method, path, letter: 'r', marker: 'settled' });
  }
  // One sidecar per host, never one for all of them.
  const byHost = new Map();
  for (const [host, hostRows] of rowsByHost) {
    byHost.set(host, makeMatcher([{ vendor: '', servers: [`https://${host}`], rows: hostRows }]));
  }
  return {
    match(method, url) {
      const u = new URL(normalizeUrl(url));
      const m = byHost.get(u.host);
      if (!m) return null;
      const r = m.match(method, u.href);
      return r.source === 'spec' ? r.key : null;
    },
  };
}

/** `"METHOD host/path"` has a space; a host or `*.domain` entry never does. @param {unknown} e @returns {boolean} */
export const isEndpoint = (e) => typeof e === 'string' && e.includes(' ');

/**
 * The floor's endpoint spelling rule, for the request path only: per segment drop
 * `;params`, decode `%XX` of unreserved characters (`A-Z a-z 0-9 - . _ ~`), lowercase.
 * Reserved escapes (`%2F`) stay, so `/v1/charges%2Fx` is still a different path.
 *
 * @param {string} url full request URL
 * @returns {string} the same URL with the path spelled one way
 */
function floorSpelling(url) {
  const u = new URL(url);
  u.pathname = u.pathname.split('/').map((seg) => seg.split(';')[0]
    .replace(/%([0-9A-Fa-f]{2})/g, (m, h) => { const c = String.fromCharCode(parseInt(h, 16)); return /[A-Za-z0-9\-._~]/.test(c) ? c : m; })
    .toLowerCase()).join('/');
  return u.href;
}

/**
 * Build the floor lists (M11): the domains the user listed for payments (`pay`)
 * and sends (`send`). A host or `*.domain` entry hits any request whose method is
 * not GET/HEAD; a `"METHOD host/path"` entry hits only that endpoint. Zero built-in
 * entries. `pay` wins when an entry is in both.
 *
 * @param {{ pay?: string[], send?: string[] }} [lists] the config `floor` key
 * @param {typeof matcherFrom} [makeMatcher] builds one host's matcher (a test counts its `match` calls)
 * @returns {{ match: (method: string, hostname: string, url: string) => { kind: 'pay'|'send', entry: string } | null }} `match` takes the request's parsed hostname; it throws (the caller fails closed) on a hostname `hostMatcher` refuses
 */
export function floorList({ pay = [], send = [] } = {}, makeMatcher = matcherFrom) {
  const kinds = /** @type {const} */ (['pay', 'send']).map((kind) => {
    const entries = kind === 'pay' ? pay : send;
    const hostEntries = entries.filter((e) => !isEndpoint(e));
    const endpointEntries = entries.filter(isEndpoint);
    // Entry paths are lowercased to match the lowercased request path; `written` maps back to the string the user wrote.
    /** @type {Map<string, string>} */
    const written = new Map();
    const lowered = endpointEntries.map((e) => {
      const { method, host, path } = parseEntry(e);
      const l = `${method} ${host}${path.toLowerCase()}`;
      if (!written.has(l)) written.set(l, e);
      return l;
    });
    return {
      kind,
      written,
      hosts: hostEntries.length ? hostMatcher(hostEntries) : null,
      endpoints: endpointEntries.length ? endpointList(lowered, makeMatcher) : null,
      // The port is dropped: the request's hostname never carries one; endpointList then checks it exactly.
      endpointHosts: new Set(endpointEntries.map((e) => parseEntry(e).host.replace(/:\d+$/, ''))),
    };
  });
  return {
    match(method, hostname, url) {
      const host = stripDot(hostname);
      const m = method.toUpperCase();
      const write = m !== 'GET' && m !== 'HEAD';
      for (const { kind, written, hosts, endpoints, endpointHosts } of kinds) {
        const byHost = write && hosts ? hosts.match(host) : null;
        if (byHost !== null) return { kind, entry: byHost };
        const byEndpoint = endpoints && endpointHosts.has(host) ? endpoints.match(method, floorSpelling(url)) : null;
        if (byEndpoint !== null) return { kind, entry: /** @type {string} */ (written.get(byEndpoint)) };
      }
      return null;
    },
  };
}
