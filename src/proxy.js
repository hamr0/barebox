// Proxy: the front door. Terminates agent TLS with per-host certificates
// minted on demand, sees every request through a private stdlib http.Server
// (so HEAD, 204/304, chunked, keep-alive and slow upstreams just work),
// forwards with https/http.request, and asks a gate about every request
// (bareguard, one gate per agent; see `gateFor`). When the gate asks, the
// hold queue is its human channel: the request parks for a human decision.
// Identity = socket: each agent has its own unix listener, and every log
// line and hold names the agent, never `c<n>`.
//
// Timeout shape: the client idle clock is the server's keep-alive timeout —
// by construction it only ticks when no request is in flight. The upstream
// response gets its own much longer clock.
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { ensureCA, certFor, HOST_RE } from './certs.js';
import { createCardScanner, maskCards } from './cardscan.js';
import { ASK_BODY_LIMIT, DEFAULT_HOLD_MAX_BODY, bodyPreview, createHolds } from './holds.js';
import { viewBody } from './bodyview.js';
import { claimRuntime, ensurePrivateDir, runtimePaths } from './runtime.js';
import { paymentPath, toolFor, buildTools, modelTools, modelList, emptyMatcher, MODEL_HOSTS } from './policy.js';
import { checkUpstream } from './wall.js';
import { floorList, stripDot } from './lists.js';
import { findEffect } from './effect.js';
import { findPlaceholders, urlPlaceholders, applySecrets } from './secrets.js';
import { Gate, hostMatcher } from 'bareguard';

const AGENT = Symbol('agent');
const SECURE = Symbol('secure');

/** The URL a proxied request targets (absolute-form, else built from Host), or null when it has none. @param {import('node:http').IncomingMessage} creq */
function targetUrl(creq) {
  const target = creq.url || '';
  try {
    if (/^https?:\/\//i.test(target)) return new URL(target);
    const host = creq.headers.host;
    if (!host) return null;
    return new URL(`${/** @type {any} */ (creq.socket)[SECURE] === true ? 'https' : 'http'}://${host}${target}`);
  } catch { return null; }
}
/** The url as the audit may show it: userinfo whole to `***`, then card numbers masked (a string with no scheme gets the card mask only). @param {string} url */
function maskUrl(url) {
  return maskCards(url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1***@'));
}
const IP_RE = /^\d+\.\d+\.\d+\.\d+$/;
// Hop-by-hop headers must not be forwarded: node's HTTP stack re-frames.
const HOP_REQ = new Set(['proxy-connection', 'proxy-authorization']);
// Bodies up to this size are read whole (under the agent's working slot) so
// the card floor can scan them; a bigger body streams on, unchecked.
const WORK_BODY_LIMIT = 65536;
// Small teams: one proxy serves at most this many agents (the TCP door's
// 'tcp' agent is not counted); more agents means another proxy.
const MAX_AGENTS = 40;
// Agents that browse many hosts must not grow the proxy without limit: one TLS context per host, at most this many.
const MAX_MITM_CONTEXTS = 256;
const EMPTY = Buffer.alloc(0);
/** The request headers that carry a model API key (M12). */
const KEY_HEADERS = ['x-api-key', 'authorization'];
const HOP_RESP = new Set(['connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

/**
 * Options for {@link createProxy}.
 *
 * @typedef {object} ProxyOptions
 * @property {string} logFile the runtime's one audit file (`runtimePaths(runtime).audit`), in bareguard's JSON-lines shape: every agent's gate and the runtime's own `sbx` gate append to it. barebox's own facts are `annotate` lines (`verdict` = `resp`, `deny`, `hold`, `decide`, `hold-abandoned`, ...); a response status is a `record` line joined to its request's `check` by `aid`.
 * @property {string} runtime runtime dir; required. Holds the CA + minted host certs (`certs/`, see `runtime.js`), the agent sockets, and the hold queue files.
 * @property {number} [port] opt-in TCP listener for tests, bound to 127.0.0.1 only (default: none)
 * @property {string} [upstreamCa] extra PEM the proxy trusts for upstream TLS, on top of system roots
 * @property {(agent: string, ctx: { humanChannel: (event: any) => Promise<{ decision: 'allow' | 'deny', reason?: string }>, tools: Record<string, any> }) => GateLike | Promise<GateLike>} [gateFor] builds the gate that decides one agent's requests (called once per agent, and once for the TCP door's `tcp` agent); `ctx.humanChannel` is the hold queue and `ctx.tools` the runtime's one tools table, both to hand to a bareguard `Gate`. Omit it to forward everything.
 * @property {{ matcher: { match: (method: string, url: string) => { key: string, source: string } }, tools: Record<string, any> }} [labels] the loaded label files (see `loadLabels`); omitted means no labels, only the built-in model endpoints
 * @property {string[]} [allowLocal] exact `host:port` pairs (the `localLlm` setting) that may pass the wall's private/loopback check; any other local destination is still denied
 * @property {{ pay?: string[], send?: string[] }} [floor] the config `floor` key (M11): a write to a listed host or `*.domain`, or a request matching a listed `"METHOD host/path"`, asks in every mode (the gate flag `floor`); the question shows the recipient, amount and currency found in the body. Omitted means no floor lists.
 * @property {{ allow?: string[], deny?: string[], unknown?: 'ask' | 'deny' | 'allow' }} [hosts] M14: `deny` hosts (exact or `*.domain`) are refused before DNS in every mode; `allow` hosts never get the first-contact ask; any other host follows `unknown`: `'ask'` asks once per host (allow for this run, or deny), `'deny'` refuses it at once, `'allow'` (the default here) lets it through. Model endpoint hosts, each secret's hosts and the `allowLocal` hosts are never asked. Needs `gateFor` for `'ask'`; without it `'ask'` refuses.
 * @property {HoldOptions} [hold] hold queue config (deadline, caps, ask seam)
 * @property {number} [upstreamTimeoutMs] give up on an upstream response after this (default 120000)
 * @property {object} [unsafeTestOnly] TEST-ONLY escape hatch: everything under
 *   it weakens the sandbox wall, so production omits it and tests name it loudly.
 * @property {boolean} [unsafeTestOnly.allowLoopback] let loopback and unspecified
 *   destinations through (default false). Fixture servers listen on 127.0.0.1,
 *   so tests pass this; production never should.
 * @property {(host: string) => Promise<string[] | string | null>} [unsafeTestOnly.resolveUpstream]
 *   DNS stub: replaces the wall's resolver so rebinding is testable. Production omits it.
 * @property {import('./secrets.js').Secret[]} [secrets] the loaded secrets (`loadSecrets`): a request carrying a secret's placeholder in a header gets the real value there only after the gate allowed it and only for a bound host; for any other host it is refused `403 denied: secret.host`. The value never reaches the audit file, an ask or an error body.
 * @property {number} [clientIdleMs] kill a client tunnel idle this long; never fires mid-request (default 60000)
 * @property {(entry: Record<string, unknown>) => Record<string, unknown>} [redact] log redaction hook, applied after built-in secret scrubbing; its result becomes the `meta` of an `annotate` line, and the `url` it sees already has userinfo and card numbers masked (default: identity)
 */

/**
 * Anything with bareguard's `check`: a `Gate`, or a plain object for tests. An
 * `askHuman` outcome from a plain object goes to the same human channel.
 *
 * @typedef {{ check: (action: Record<string, unknown>) => Promise<{ outcome: string, rule?: string, reason?: string | null, aid?: string }>, record?: (action: Record<string, unknown>, result: Record<string, unknown>, opts?: { aid?: string }) => Promise<void>, annotate?: (fact: Record<string, unknown>) => Promise<void>, drainAnnotations?: () => unknown[] }} GateLike
 */

/**
 * Hold queue options (the queue lives in holds.js).
 *
 * @typedef {object} HoldOptions
 * @property {number|string} [timeoutMs] hold deadline in ms, or `'never'` (default 120000)
 * @property {number} [maxBody] bodies over this are denied at the door, never queued; held bodies spool to `<runtime>/held` (default 52428800)
 * @property {import('./holds.js').OnAsk|null} [onAsk] ask seam (bareguard `humanChannel` shape).
 *   When present no files are involved; omit it for the default file checkpoint
 *   (`<runtime>/asks` + `<runtime>/answers`, `sbx pending/approve/deny`).
 * @property {number} [pollMs] answer poll interval in ms for the file checkpoint (default 250)
 * @property {import('./holds.js').OnEvent} [onEvent] event callback: `{ type: 'ask' }` on park, `{ type: 'decided' }` on settle
 */

/**
 * One upstream forwarding: buffered body (approve path) or live stream.
 *
 * @typedef {object} ForwardArgs
 * @property {string} agent agent name (its socket)
 * @property {string} method HTTP method
 * @property {string} url full URL
 * @property {Record<string, string | string[] | undefined>} headers
 * @property {Buffer} [body] buffered body
 * @property {Buffer} [prefix] bytes already read from `stream`, written upstream before it
 * @property {import('node:stream').Readable} [stream] live body: the request itself, or a held body's file
 * @property {import('node:http').ServerResponse} cres parked or live client response
 * @property {{ gate: GateLike, action: Record<string, unknown>, aid: string }} [rec] the deciding gate, the request's action and the decision's aid: the response status is recorded there (absent: it is logged as a `resp` fact)
 */

/**
 * Live proxy. Let `tsc` infer the shape; adopters import the name.
 *
 * @typedef {ReturnType<typeof createProxy>} Proxy
 */

/**
 * Start the front-door proxy. Every request is audited with its method and URL, and a request with a body also with its byte count and SHA-256 (never headers or body text); barebox's own audit lines mask userinfo and card numbers in the URL, the gate's decision lines keep it as sent; bytes go upstream untouched. Requests the hold rule
 * flags park for a human decision instead of forwarding.
 *
 * @param {ProxyOptions} opts
 * @returns live proxy: `ready` resolves when listeners + CA are up; the shape is inferred, see `Proxy`
 * @when Reach for this HARNESS-ONLY to run the front door: it terminates agent TLS, sees every request, and parks the ones a human must decide. It decides nothing itself; pair with the launcher for sandboxes and `sbx` for decisions.
 * @fails Throws synchronously on a missing or unopenable `logFile` or `runtime`. Throws when another live proxy owns the runtime; the claim dies with its process; nothing is ever taken over. At runtime, dead upstreams, malformed input, over-cap and timed-out holds all become loud logged HTTP errors, never silence and never a crash. A second proxy on the same port rejects `ready`, never crashes the process.
 * @example
 * import { createProxy } from "barebox";
 * const proxy = createProxy({ port: 0, runtime: "./sbx-runtime", logFile: "./mitm.log" });
 * const { port } = await proxy.ready;
 * await proxy.close();
 */
export function createProxy(opts) {
  const { logFile, runtime, port = null,
    upstreamCa = null, hold = null, gateFor = null, allowLocal = [], floor = null, labels = null,
    upstreamTimeoutMs = 120000, clientIdleMs = 60000,
    unsafeTestOnly = null, secrets = [],
    redact = (e) => e, hosts = {} } = opts ?? {};
  const { allowLoopback = false, resolveUpstream = null } = unsafeTestOnly ?? {};
  const gate = {
    allowLoopback, resolveUpstream: resolveUpstream ?? undefined,
    allowLocal: new Set(allowLocal.map((e) => String(e).toLowerCase())),
  };
  /** @param {URL} u @returns {number} */
  const portOf = (u) => (u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80));
  // One tools table and one matcher per runtime, shared by every gate.
  const matcher = labels?.matcher ?? emptyMatcher;
  const tools = buildTools(labels?.tools, [...allowLocal]);
  const models = modelTools(labels?.tools, [...allowLocal]);
  // The built-in endpoints only: a `localLlm` server is free without a key check (M12).
  const builtinModels = modelTools(labels?.tools, []);
  const modelEndpoints = modelList([...allowLocal]);
  const floors = floorList(floor ?? {});
  const hostDeny = hosts.deny?.length ? hostMatcher(hosts.deny) : null;
  const hostAllow = hosts.allow?.length ? hostMatcher(hosts.allow) : null;
  const hostUnknown = hosts.unknown ?? 'allow';
  if (!['ask', 'deny', 'allow'].includes(hostUnknown)) throw new Error(`createProxy: hosts.unknown must be ask|deny|allow, got ${JSON.stringify(hostUnknown)}`);
  // Never a first-contact ask (M14): the model endpoints, each secret's hosts and the local model servers.
  const hostExempt = new Set([...MODEL_HOSTS, ...secrets.flatMap((x) => x.hosts.map((h) => h.toLowerCase())),
    ...allowLocal.map((e) => String(e).toLowerCase().replace(/:\d+$/, ''))]);
  if (!logFile) throw new Error('createProxy: logFile is required');
  if (typeof runtime !== 'string' || !runtime) throw new Error('createProxy: runtime is required');
  // One live proxy per runtime, enforced here: claimed before the hold
  // queue clears `asks/` and `answers/`, so that clearing can never wipe a
  // live owner's files — only a dead owner's leftovers can be there.
  const releaseClaim = claimRuntime(runtime);
  // Always `<runtime>/certs`: one layout, owned by runtime.js, so there is
  // nothing to contain and no check to fail.
  const certDir = runtimePaths(runtime).certsDir;
  const holdMaxBody = hold?.maxBody ?? DEFAULT_HOLD_MAX_BODY;
  const heldFile = runtimePaths(runtime).heldFile;

  // Open the audit file synchronously: a bad `logFile` (a directory, a
  // missing parent, no permission) throws here, where the claim can still
  // be released — not later as an uncaught error. bareguard appends to it.
  try {
    fs.closeSync(fs.openSync(logFile, 'a', 0o600));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    releaseClaim();
    throw new Error(`createProxy: cannot open logFile ${logFile}: ${msg}`);
  }
  // `openSync`'s mode is masked by the umask and doesn't apply to an
  // existing file: a 0644 log from an older run would stay world-readable
  // while new lines append, so fix it up on every start.
  try { fs.chmodSync(logFile, 0o600); } catch {}

  // The audit file has one shape: bareguard's. A response status is a
  // `gate.record` joined to its request's `check` by aid; every other fact is
  // an `annotate({ surface: false })` on the agent's gate when it is built, else
  // on the runtime's own `sbx` gate (which never runs `check()`).
  /** @type {GateLike} */
  let sbxGate;
  try {
    sbxGate = /** @type {GateLike} */ (/** @type {unknown} */ (new Gate({ audit: { path: logFile } })));
  } catch (e) {
    releaseClaim();
    throw e;
  }
  const sbxInit = /** @type {{ init: () => Promise<void> }} */ (/** @type {unknown} */ (sbxGate)).init();
  sbxInit.catch(() => {}); // reported by the first line that awaits it
  /** Gates by agent: the only place a gate is kept (see `gateOf`). @type {Map<string, { p: Promise<GateLike>, gate: GateLike|null }>} */
  const gates = new Map();
  /** @type {Set<Promise<void>>} */
  const pendingLog = new Set();
  let logClosing = false;
  let logFailed = false;
  /** @param {unknown} e */
  const logFail = (e) => {
    if (logFailed) return;
    logFailed = true;
    console.error(`sbx: audit log ${logFile} write failed: ${e instanceof Error ? e.message : String(e)}`);
  };
  /** Track one audit write; a failure is reported once, never thrown. @param {() => Promise<unknown>} fn */
  const track = (fn) => {
    // After close() ends the flush a late line (a socket torn down by close)
    // is dropped on purpose: a write nobody waits for would wedge close().
    if (logClosing) return;
    const p = fn().then(() => {}, logFail).then(() => { pendingLog.delete(p); });
    pendingLog.add(p);
  };
  /** Cut a string field. @param {unknown} v @param {number} n */
  const cut = (v, n) => (typeof v === 'string' ? v.slice(0, n) : v);
  /**
   * barebox's fact as the `meta` of an annotate. The per-field cuts keep audit
   * lines short; bareguard 0.30.0 drops whole keys over its own cap.
   * @param {Record<string, unknown>} o
   * @returns {Record<string, unknown>}
   */
  const metaOf = (o) => {
    const { ev: _ev, ...meta } = redact(o);
    meta['url'] = cut(meta['url'], 400);
    meta['note'] = cut(meta['note'], 200);
    meta['reason'] = cut(meta['reason'], 200);
    return meta;
  };
  /** @param {Record<string, unknown>} o0 */
  async function writeLog(o0) {
    // One writer of the masked url: `where` and `meta` both read `o`.
    const o = typeof o0['url'] === 'string' ? { ...o0, url: maskUrl(o0['url']) } : o0;
    const agent = typeof o['agent'] === 'string' ? o['agent'] : null;
    // Never build a gate from here: a built one, else the sbx gate.
    const entry = agent ? gates.get(agent) : undefined;
    const cand = entry?.gate ?? null;
    const g = cand && typeof cand.annotate === 'function' ? cand : sbxGate;
    if (g === sbxGate) await sbxInit;
    const where = [o['id'], o['agent'], o['code'], o['method'], o['url'] ?? o['note']]
      .filter((x) => x !== undefined && x !== null).join(' ');
    try {
      await /** @type {NonNullable<GateLike['annotate']>} */ (g.annotate)({
        surface: false, verdict: String(o['ev']), where, meta: metaOf(o) });
    } finally {
      // Normal use of bareguard's API for a process with no turns: it keeps memory at zero facts
      // (0.30.0 caps the buffer at 256, which could reach about 350 KB per gate). No upstream ask is pending.
      g.drainAnnotations?.();
    }
  }
  // Synchronous for callers (holds.js shares it); the write is tracked.
  /** @param {Record<string, unknown>} o */
  const log = (o) => { track(() => writeLog(o)); };
  let trust = null;
  if (upstreamCa) {
    let extra;
    try { extra = fs.readFileSync(upstreamCa, 'utf8'); }
    catch (e) {
      releaseClaim();
      throw new Error(`createProxy: cannot read upstreamCa: ${e.message}`);
    }
    trust = [...tls.rootCertificates, extra];
  }

  /** @type {Set<import('node:net').Socket>} */
  const clients = new Set();
  /** @type {Set<import('node:http').ClientRequest>} */
  const upstreams = new Set();
  const agentServers = new Map();
  // host -> the MITM SecureContext, built once from the minted cert. Certs are valid 825 days and never
  // re-minted while their files exist, so an entry cannot go stale within this proxy's life.
  /** @type {Map<string, import('node:tls').SecureContext>} */
  const mitmContexts = new Map();
  /** @type {import('node:net').Server|null} */
  let tcp = null;
  let closed = false;

  const agentOf = (sock) => sock[AGENT] ?? 'tcp';

  // The one writer of a proxied HTTP error: logs it, answers it.
  function denyRes(cres, code, note) {
    const sock = cres.socket;
    const req = cres.req;
    const url = req ? (targetUrl(req)?.toString() ?? req.url) : undefined;
    log({ ev: 'deny', agent: agentOf(sock), code, note, ...(req?.method ? { method: req.method } : {}), ...(url ? { url } : {}) });
    try {
      if (!cres.headersSent && !sock.destroyed) {
        cres.writeHead(code, { 'content-type': 'text/plain', connection: 'close' });
      }
      if (!sock.destroyed) cres.end(`${note}\n`);
    } catch {}
  }

  // Raw sockets: pre-HTTP (CONNECT line, oversized head, walled CONNECT, cert failure) and the
  // upgrade / inner CONNECT refusals below. `url` and `method` are the target and method the proxy
  // saw, for the proxy log only.
  function denyRaw(sock, code, note, url, method) {
    log({ ev: 'deny', agent: agentOf(sock), code, note, ...(url ? { url } : {}), ...(method ? { method } : {}) });
    if (sock.destroyed) return;
    try { sock.end(`HTTP/1.1 ${code} ${note}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${note}\n`); }
    catch {}
  }

  // Enforcement sits here (every forward, incl. the approve path) AND at
  // the door (request handler + CONNECT): a parked hold is re-checked on
  // approve, so a DNS change while parked cannot slip through.
  // A body stream nobody will pipe: a held file is closed (its owner then
  // deletes it); a live request is drained so its response can go out.
  /** @param {import('node:stream').Readable|undefined} stream */
  function discard(stream) {
    try {
      if (stream instanceof fs.ReadStream) stream.destroy();
      else stream?.resume();
    } catch {}
  }

  /** @param {ForwardArgs} args */
  async function forward({ agent, method, url, headers, body, prefix, stream, cres, rec }) {
    let u;
    try {
      u = new URL(url);
    } catch {
      discard(stream);
      denyRes(cres, 400, 'bad request target');
      return;
    }
    const verdict = await checkUpstream(u.hostname, gate, portOf(u));
    if (!verdict.ok) {
      discard(stream);
      denyRes(cres, 403, verdict.reason);
      return;
    }
    // Sync from here: forwardInner answers every failure itself, but a
    // throw before it can answer must still be loud, never a floating reject.
    // The dial is pinned to the checked IPs: no second DNS resolution.
    try {
      forwardInner({ agent, method, url, headers, body, prefix, stream, cres, rec, u, upstreamIps: verdict.ips });
    } catch (e) {
      // The live stream arrives paused (see handleRequest): unpause so no
      // paused stream leaks on this path.
      discard(stream);
      denyRes(cres, 502, `upstream failed: ${e.message}`);
    }
  }

  /** @param {ForwardArgs & { u: URL, upstreamIps: string[] }} args */
  function forwardInner({ agent, method, url, headers, body, prefix, stream, cres, rec, u, upstreamIps }) {
    const sock = cres.socket;
    if (!sock) { discard(stream); return; } // no transport left to answer on
    const secure = u.protocol === 'https:';
    /** @type {Record<string, string | string[] | undefined>} */
    const fwdHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!HOP_REQ.has(k.toLowerCase())) fwdHeaders[k] = v;
    }
    const pinned = (upstreamIps ?? []).filter((ip) => net.isIP(ip));
    const mod = secure ? https : http;
    const up = mod.request({
      host: u.hostname,
      port: u.port ? parseInt(u.port, 10) : (secure ? 443 : 80),
      // Pinned dial: answer from the checked IPs, never DNS again. Node asks
      // with `{ all: true }` and attempts every address (Happy Eyeballs: a
      // refused address falls through to the next, each attempt short-timed);
      // otherwise the first pinned address answers alone. A custom socket
      // cannot serve here: the TLS stack will not handshake over one.
      ...(pinned.length ? { lookup: (h, o, cb) => {
        const done = /** @type {(err: unknown, ...rest: unknown[]) => void} */ (typeof o === 'function' ? o : cb);
        /** @param {string} ip */
        const fam = (ip) => net.isIP(ip);
        try {
          const opts = typeof o === 'function' ? {} : (o ?? {});
          if (opts && /** @type {{ all?: boolean }} */ (opts).all) {
            done(null, pinned.map((address) => ({ address, family: fam(address) })));
          } else {
            const first = /** @type {string} */ (pinned[0]);
            done(null, first, fam(first));
          }
        } catch (e) {
          done(e);
        }
      } } : {}),
      ...(secure && !IP_RE.test(u.hostname) ? { servername: u.hostname } : {}),
      ...(secure && trust ? { ca: trust } : {}),
      method, path: u.pathname + u.search, headers: fwdHeaders,
    });
    upstreams.add(up);
    let done = false;
    const fail = (note) => {
      if (done) return;
      done = true;
      upstreams.delete(up);
      denyRes(cres, 502, note);
    };
    up.setTimeout(upstreamTimeoutMs, () => { up.destroy(new Error(`upstream timeout after ${upstreamTimeoutMs}ms`)); });
    up.on('response', (ures) => {
      /** @type {Record<string, string | string[] | undefined>} */
      const respHeaders = {};
      for (const [k, v] of Object.entries(ures.headers)) {
        if (!HOP_RESP.has(k.toLowerCase()) && v !== undefined) respHeaders[k] = v;
      }
      if (ures.statusCode === undefined) { fail('upstream sent no status'); up.destroy(); return; }
      const status = ures.statusCode;
      if (rec && typeof rec.gate.record === 'function') {
        const { gate: g, action, aid } = rec;
        track(() => /** @type {NonNullable<GateLike['record']>} */ (g.record)(action, { status }, { aid }));
      } else log({ ev: 'resp', agent, url, status });
      try {
        cres.writeHead(ures.statusCode, respHeaders);
      } catch (e) { fail(`cannot frame upstream response: ${e.message}`); up.destroy(); return; }
      ures.on('end', () => {
        if (done) return;
        done = true;
        upstreams.delete(up);
      });
      ures.on('error', (e) => fail(`upstream body failed: ${e.message}`));
      ures.pipe(cres);
    });
    up.on('error', (e) => fail(`upstream ${u.hostname} failed: ${e.message}`));
    // Client went away mid-flight: stop paying for the upstream.
    cres.on('close', () => {
      if (!done && !cres.writableEnded) { done = true; upstreams.delete(up); up.destroy(); }
    });
    if (body) up.end(body);
    else if (stream) {
      // A held body's file: closed when the request is done with it, and a
      // read failure (the file vanished) fails the request, never crashes.
      if (stream instanceof fs.ReadStream) {
        up.once('close', () => stream.destroy());
        stream.once('error', (e) => up.destroy(e));
      }
      if (prefix?.length) up.write(prefix);
      stream.pipe(up);
    } else up.end();
  }

  // The rest of setup is infallible synchronously except this call, so a
  // throw here releases the claim before it propagates (like upstreamCa
  // above); async failures release through `ready` and `close()` below.
  // The queue is the gate's human channel, so a gate means a queue.
  let holds = null;
  try {
    holds = (hold || gateFor) ? createHolds({
      log,
      timeoutMs: hold?.timeoutMs,
      maxBody: holdMaxBody,
      runtime,
      onAsk: hold?.onAsk,
      pollMs: hold?.pollMs,
      onEvent: hold?.onEvent,
      // A parked request's pending ask ends here: handleRequest, awaiting
      // its gate, then forwards or refuses.
      onApprove: (h) => h.finish({ decision: 'allow' }),
      onDeny: (h, reason, answered, timedOut) => h.finish({ decision: 'deny', reason, answered, timedOut }),
    }) : null;
  } catch (e) {
    releaseClaim();
    throw e;
  }

  const server = http.createServer((creq, cres) => {
    // Async only for the wall's DNS lookup; no body listener is attached
    // before the check, so nothing is lost while it resolves.
    reqDone.set(creq, handleRequest(creq, cres)
      .catch((e) => denyRes(cres, 500, `proxy failed: ${e.message}`)));
  });

  /** Each request's handler promise, so `close()` can wait for those inside a gate check. @type {WeakMap<object, Promise<void>>} */
  const reqDone = new WeakMap();

  /**
   * Gates by agent, built lazily (and at `addAgent`): one per agent, so the
   * grant is the agent's own. `gates` (declared with the log) is the only
   * place a gate is kept; `entry.gate` is set once the build settled.
   *
   * @param {string} agent
   * @returns {Promise<GateLike>}
   */
  function gateOf(agent) {
    let e = gates.get(agent);
    if (!e) {
      if (!gateFor) throw new Error('createProxy: no gateFor');
      const p = Promise.resolve().then(() => gateFor(agent, { humanChannel: askHuman, tools }));
      const entry = { p, gate: /** @type {GateLike|null} */ (null) };
      e = entry;
      gates.set(agent, entry);
      p.then((g) => { entry.gate = g; },
        // A failed build must not stick: the next request tries again, loudly.
        () => { if (gates.get(agent) === entry) gates.delete(agent); });
    }
    return e.p;
  }

  /**
   * M12: SHA-256 of the model keys a human allowed in this run. `rememberKey` is the one writer; it
   * lives with the proxy, so it is gone with it. A key's bytes are never kept, logged or asked.
   *
   * @type {Set<string>}
   */
  const allowedKeys = new Set();
  /** @param {string} hash */
  const rememberKey = (hash) => { allowedKeys.add(hash); };
  /**
   * M12: one open ask per unknown key. Parallel calls with that key wait on it instead of asking again.
   *
   * @type {Map<string, Promise<'allow'|'deny'|'none'>>}
   */
  const keyAsks = new Map();

  /**
   * M14: what a person decided about each host in this run, shared by every agent of the proxy.
   * `rememberHost` is the one writer; the Map is gone with the proxy.
   *
   * @type {Map<string, 'allow'|'deny'>}
   */
  const runHosts = new Map();
  /** @param {string} host @param {'allow'|'deny'} d */
  const rememberHost = (host, d) => { runHosts.set(host, d); };
  /** Hosts refused by `unknown: 'deny'` this run: the first REFUSED_MAX names, then only `refusedMore` counts (every refusal is in the audit). @type {Set<string>} */
  const refusedHosts = new Set();
  const REFUSED_MAX = 100;
  let refusedMore = 0;
  /**
   * M14: one open ask per unknown host; parallel requests wait on it instead of asking again. It settles with
   * the leader's outcome: `'timeout'` (the hold timeout) denies the waiters at once, as M12's `settleKey`;
   * any other value sends a waiter back to `hostDecision`.
   *
   * @type {Map<string, Promise<'allow'|'deny'|'timeout'|'none'>>}
   */
  const hostAsks = new Map();

  /**
   * M14: the one host decision, on the name alone (before any DNS). In order: the deny list, a
   * person's earlier deny, the allow list / a person's earlier allow / an exempt host, then `unknown`.
   * A host the matchers cannot check is refused (fail closed).
   *
   * @param {string} rawHost a request or CONNECT host name
   * @returns {{ d: 'allow'|'deny'|'unknown', host: string, reason?: string, entry?: string }}
   */
  function hostDecision(rawHost) {
    const host = stripDot(rawHost.toLowerCase());
    try {
      const entry = hostDeny?.match(host);
      if (entry) return { d: 'deny', host, reason: 'denied: host', entry };
      if (runHosts.get(host) === 'deny') return { d: 'deny', host, reason: 'denied: host' };
      if (runHosts.get(host) === 'allow' || hostExempt.has(host) || hostAllow?.match(host)) return { d: 'allow', host };
    } catch {
      return { d: 'deny', host, reason: 'denied: host not checkable' };
    }
    if (hostUnknown === 'allow') return { d: 'allow', host };
    if (hostUnknown === 'ask' && gateFor) return { d: 'unknown', host };
    return { d: 'deny', host, reason: 'denied: host not in hosts.allow' };
  }

  /** M14: the audit line and run report for a host refused with no gate call. @param {string} agent @param {{ host: string, reason?: string, entry?: string }} hd */
  function hostRefusal(agent, hd) {
    if (hd.reason === 'denied: host not in hosts.allow' && !refusedHosts.has(hd.host)) {
      if (refusedHosts.size < REFUSED_MAX) refusedHosts.add(hd.host); else refusedMore++;
    }
    log({ ev: 'host', agent, host: hd.host, decision: 'deny', reason: hd.reason, ...(hd.entry ? { entry: hd.entry } : {}) });
  }

  /**
   * M14: the first request to a host nobody decided yet asks the person (the `newHost` flag on a
   * `net.host` action, run on this agent's own gate). The body stays unread. A person's answer is
   * remembered for the run; a hold timeout, a cancel, a close or a failure is not.
   *
   * @param {import('node:http').ServerResponse} cres @param {string} agent @param {string} method @param {string} urlStr @param {string} host
   * @param {import('node:http').IncomingMessage} creq
   * @returns {Promise<{ outcome: string, reason?: string|null, rule?: string, asked: boolean, status: number|null, timedOut: boolean }>}
   */
  async function askHost(creq, cres, agent, method, urlStr, host) {
    const rid = `r${++ridN}`;
    /** @type {RequestCtx} */
    const ctx = { agent, method, url: urlStr, headers: { ...creq.headers }, creq, cres, tee: makeTee(),
      hasBody: false, chunks: [], over: false, freeWork: () => {}, asked: false, status: null, heldId: null,
      endAsk: null, decodedHead: null, effect: null, keyLast4: '', modelKey: '', askRule: null, answered: false, timedOut: false };
    inflightCtx.set(rid, ctx);
    try {
      const g = await gateOf(agent);
      const d = await decideAction(g, { type: 'net', tool: 'net.host', url: urlStr, method, agent, rid, newHost: true });
      if (d.outcome === 'allow') rememberHost(host, 'allow');
      else if (ctx.asked && ctx.answered && !ctx.timedOut) rememberHost(host, 'deny');
      return { ...d, asked: ctx.asked, status: ctx.status, timedOut: ctx.timedOut };
    } finally {
      inflightCtx.delete(rid);
    }
  }

  /**
   * The model key of a header: `x-api-key`, or `Authorization` without a leading `Bearer `.
   * @param {Record<string, string | string[] | undefined>} headers @param {string} name @returns {string}
   */
  function keyIn(headers, name) {
    const v = headers[name];
    const raw = String((Array.isArray(v) ? v[0] : v) ?? '');
    return (name === 'authorization' ? raw.replace(/^Bearer\s+/i, '') : raw).trim();
  }

  /**
   * M12: is this built-in model call carrying a key that is not this run's? A key header is the
   * run's when it holds a bound placeholder or its hash was allowed; every other key is "other".
   * With no key header at all the call is "other" too, with nothing to remember.
   *
   * @param {Record<string, string | string[] | undefined>} headers the request headers
   * @param {{ header: string, bound: boolean }[]} found the request's placeholders
   * @returns {null | { hash: string | null, last4: string }} null: the run's key; else the key's hash and last 4 characters (null and '' for no key)
   */
  function otherKey(headers, found) {
    const present = KEY_HEADERS.filter((h) => keyIn(headers, h));
    if (!present.length) return { hash: null, last4: '' };
    for (const h of present) {
      if (found.some((f) => f.bound && f.header === h)) continue;
      const key = keyIn(headers, h);
      const hash = crypto.createHash('sha256').update(key).digest('hex');
      if (!allowedKeys.has(hash)) return { hash, last4: key.length >= 8 ? key.slice(-4) : '' };
    }
    return null;
  }

  /**
   * Requests inside `gate.check()`, by `rid`: how the human channel finds
   * the request an ask is about. handleRequest sets and deletes each entry
   * (the one writer); the channel only reads it and sets the fields it owns
   * (`asked`, `status`, `heldId`, `endAsk`).
   *
   * @type {Map<string, RequestCtx>}
   */
  const inflightCtx = new Map();
  let ridN = 0;

  /**
   * @typedef {object} RequestCtx
   * @property {string} agent agent name
   * @property {string} method HTTP method
   * @property {string} url full URL
   * @property {Record<string, string | string[] | undefined>} headers request headers
   * @property {import('node:http').IncomingMessage} creq the request (paused)
   * @property {import('node:http').ServerResponse} cres the response
   * @property {ReturnType<typeof makeTee>} tee the body tee (masked preview, byte count)
   * @property {boolean} hasBody the request carries a body
   * @property {Buffer[]} chunks the body bytes read so far (up to ~64 KB)
   * @property {boolean} over more body follows `chunks`, unread in `creq`
   * @property {() => void} freeWork release the agent's working slot (idempotent)
   * @property {boolean} asked the human channel took this request
   * @property {number|null} status HTTP status the channel wants for a denial (null: 403)
   * @property {string|null} heldId id of the held body file, once spooled
   * @property {((reason: string) => void)|null} endAsk end a not-yet-parked ask as a denial
   * @property {Buffer|null} decodedHead copy of the first 4 KB of a gzip/deflate body, decoded (the ask preview)
   * @property {'none'|'other'|''} modelKey 'none' (no key header) or 'other' for a model call whose key is not this run's; '' otherwise
   * @property {string} keyLast4 last 4 characters of a model key that is not this run's ('' when none): shown in the ask, never the key
   * @property {string|null} askRule the rule the human channel was asked about (null: not asked)
   * @property {boolean} answered a person's answer or the hold timeout ended the ask (set by the hold's `finish`); false for a cancel, a close or a failure
   * @property {boolean} timedOut the hold timeout ended the ask (so `answered && !timedOut` is a person's answer)
   * @property {import('./effect.js').Effect|null} effect the recipient/amount/currency fields found in the body of a floor request (ask file only, never the audit); null when there is none
   */

  /**
   * The human channel (bareguard `humanChannel` shape): every gate's asks
   * come here. Finds the request by `event.action.rid`, then holds it.
   *
   * @param {{ action?: { rid?: unknown, floor?: unknown, floorEntry?: unknown }, rule?: string, rwxLetter?: string }} event
   * @returns {Promise<{ decision: 'allow' | 'deny', reason?: string }>}
   */
  async function askHuman(event) {
    const ctx = inflightCtx.get(String(event?.action?.rid));
    if (!ctx) return { decision: 'deny', reason: 'request gone' };
    ctx.asked = true;
    ctx.askRule = event.rule ?? null;
    return holdRequest(ctx, event);
  }

  /**
   * Hold one request for the human: reserve the agent's hold slot, spool the
   * body to `<runtime>/held/<id>` (the bytes already read plus the rest of
   * the stream, capped at `holdMaxBody`), free the working slot, park, and
   * wait. The promise settles once: on the queue's decision, on expiry, or
   * when the client or the proxy goes away first.
   *
   * @param {RequestCtx} ctx the request
   * @param {{ rule?: string, rwxLetter?: string, action?: { floor?: unknown, floorEntry?: unknown } }} event the gate's ask
   * @returns {Promise<{ decision: 'allow' | 'deny', reason?: string }>}
   */
  function holdRequest(ctx, event) {
    return new Promise((resolve) => {
      const queue = /** @type {NonNullable<typeof holds>} */ (holds);
      const { agent, cres, creq } = ctx;
      const sock = cres.socket;
      let settled = false;
      let parked = false;
      let dead = false;
      /** @type {import('node:fs').WriteStream|null} */
      let ws = null;
      /** @param {{ decision: 'allow' | 'deny', reason?: string, answered?: boolean, timedOut?: boolean }} d */
      const finish = (d) => {
        if (settled) return;
        settled = true;
        ctx.endAsk = null;
        const { answered, timedOut, ...rest } = d; // the one place `answered` and `timedOut` are set: present only when true
        ctx.answered = answered === true;
        ctx.timedOut = timedOut === true;
        resolve(ctx.answered ? d : rest);
      };
      /** @param {string} reason @param {number} [status] @param {boolean} [answered] the hold timeout ended it @param {boolean} [timedOut] */
      const refuse = (reason, status, answered, timedOut) => {
        if (settled) return; // a late failure must not rewrite the settled deny's status
        if (status) ctx.status = status;
        finish({ decision: 'deny', reason, answered, timedOut });
      };
      const abort = () => {
        if (dead) return;
        dead = true;
        ws?.destroy();
        queue.dropBody(slot.id);
      };
      /** @param {string} why @param {number} [status] */
      const fail = (why, status) => {
        if (parked) return; // parked: the queue owns the end
        abort();
        slot.cancel();
        refuse(why, status);
      };
      if (closed) { refuse('sbx ended'); return; }
      if (!sock || sock.destroyed) { refuse('client gone'); return; }
      const slot = queue.reserve(agent, {
        onReady: () => stream(),
        onExpire: (why, answered, timedOut) => { abort(); refuse(why, undefined, answered, timedOut); },
      });
      if (slot.state === 'full') { ctx.freeWork(); refuse('hold queue full', 429); return; }
      ctx.endAsk = (why) => fail(why);
      cres.on('close', () => ctx.endAsk?.('client gone'));
      let size = 0;
      if (ctx.hasBody) {
        // The bytes already read go to the body file at once, so a request
        // waiting in line holds no body in memory.
        try {
          // Open synchronously: a later unlink can then never race the create.
          ws = fs.createWriteStream('', { fd: fs.openSync(heldFile(slot.id), 'wx', 0o600) });
        } catch (e) {
          fail(`cannot hold body: ${e instanceof Error ? e.message : String(e)}`, 500);
          ctx.freeWork();
          return;
        }
        ws.on('error', (e) => fail(`cannot hold body: ${e.message}`, 500));
        for (const c of ctx.chunks) {
          size += c.length;
          ws.write(c);
        }
        ctx.chunks = [];
        ctx.heldId = slot.id;
        if (size > holdMaxBody) fail('body too large to hold');
      }
      // The working slot is released: a queued hold must not stop the
      // agent's next body from being read.
      ctx.freeWork();
      if (slot.state === 'now') stream();

      // At the front of the line: take the rest of the body, then park.
      function stream() {
        if (settled || dead) return;
        const parkIt = () => {
          if (dead || settled) return;
          // Parked: the tunnel stays open until the ask channel decides.
          // null: the reservation already expired and onExpire refused.
          parked = queue.add({ agent, method: ctx.method, url: ctx.url,
            preview: bodyPreview(ctx.decodedHead ?? ctx.tee.head), bodyBytes: ctx.tee.bytes,
            effect: ctx.effect ?? undefined,
            ...(event.action?.floor ? { floor: { kind: String(event.action.floor), entry: String(event.action.floorEntry) } } : {}),
            ...(ctx.keyLast4 ? { keyLast4: ctx.keyLast4 } : {}),
            ...(ctx.modelKey ? { modelKey: ctx.modelKey } : {}),
            sock, note: event.rule ?? 'ask', letter: event.rwxLetter, finish,
            slot, arrivedAt: slot.arrivedAt }) !== null;
        };
        const done = () => { if (ws) { ws.once('finish', parkIt); ws.end(); } else parkIt(); };
        if (!ctx.over) { done(); return; }
        creq.on('data', (c) => {
          if (dead) return;
          size += c.length;
          if (size > holdMaxBody) { fail('body too large to hold'); return; }
          if (ws && !ws.write(c)) {
            creq.pause();
            ws.once('drain', () => creq.resume());
          }
        });
        creq.on('error', () => { fail('client body failed', 502); });
        creq.on('end', () => { if (!dead) done(); });
        creq.resume();
      }
    });
  }

  /**
   * The one decision for a request: the gate's `check`, and, for a plain
   * check object that answers `askHuman`, the same human channel.
   *
   * @param {GateLike} g the agent's gate
   * @param {Record<string, unknown>} action the request as an action
   * @returns {Promise<{ outcome: string, rule?: string, reason?: string | null, aid?: string }>} terminal allow or deny
   */
  async function decideAction(g, action) {
    const d = await g.check(action);
    if (d.outcome !== 'askHuman') return d;
    const h = await askHuman({ action, rule: d.rule });
    return h.decision === 'allow'
      ? { outcome: 'allow', rule: 'humanChannel.allow', aid: d.aid }
      : { outcome: 'deny', rule: d.rule, reason: h.reason ?? 'denied', aid: d.aid };
  }

  async function handleRequest(creq, cres) {
    const sock = creq.socket;
    const agent = agentOf(sock);
    const url = targetUrl(creq);
    if (!url) { denyRes(cres, 400, 'bad request target'); return; }
    const method = creq.method;
    if (!method) { denyRes(cres, 400, 'bad request method'); return; }
    const urlStr = url.toString();
    // The request's one id: the audit lines of its secret swap, its body and
    // its gate decision all carry it.
    const rid = `r${++ridN}`;
    // M5: a placeholder is found before the gate and swapped only after it
    // allows (`withSecrets`), so the real value never sits in `ctx.headers`
    // while the request waits for a decision. A placeholder headed for a host
    // its secret is not bound to is refused in every mode.
    const found = secrets.length ? findPlaceholders(creq.headers, url.hostname, secrets) : [];
    const unbound = found.filter((f) => !f.bound);
    if (unbound.length) {
      for (const f of unbound) log({ ev: 'secret', agent, rid, name: f.name, host: url.hostname, swapped: false });
      try { creq.resume(); } catch {}
      denyRes(cres, 403, 'denied: secret.host');
      return;
    }
    // A real value only ever goes upstream over TLS: forwardInner picks
    // https from this same `url.protocol`, so a cleartext hop is refused here.
    if (found.length && url.protocol !== 'https:') {
      for (const f of found) log({ ev: 'secret', agent, rid, name: f.name, host: url.hostname, swapped: false });
      try { creq.resume(); } catch {}
      denyRes(cres, 403, 'denied: secret.scheme');
      return;
    }
    // Keys are swapped in headers only: a placeholder in the URL is refused,
    // not sent as a literal that the API would answer 401 for no visible reason.
    const inUrl = secrets.length ? urlPlaceholders(url.pathname + url.search, secrets) : [];
    if (inUrl.length) {
      for (const name of inUrl) log({ ev: 'secret', agent, rid, name, host: url.hostname, swapped: false });
      try { creq.resume(); } catch {}
      denyRes(cres, 403, 'denied: secret.url');
      return;
    }
    // The secret refusals above need only the host name. Pause before the host decision and the
    // wall: neither may lose body bytes while they wait.
    creq.pause();
    // M14: the host decision comes before any DNS (`checkUpstream`).
    let hd = hostDecision(url.hostname);
    while (hd.d === 'unknown') {
      const open = hostAsks.get(hd.host);
      if (open) {
        // Wait for the open ask on this host; hold a place among the agent's waiters while we do.
        const release = holds ? holds.wait(agent) : () => {};
        if (!release) {
          discard(creq);
          denyRes(cres, 429, 'denied: hold queue full');
          return;
        }
        /** @type {() => void} */
        let onGone = () => {};
        const gone = new Promise((r) => { onGone = () => r('gone'); cres.once('close', onGone); });
        const r = await Promise.race([open, gone]);
        cres.off('close', onGone);
        release();
        if (r === 'gone') { discard(creq); return; }
        if (r === 'timeout') {
          // The hold timeout denies every waiter at once; nothing is remembered, so the next new request asks again.
          discard(creq);
          denyRes(cres, 403, 'denied: hold timeout');
          return;
        }
        hd = hostDecision(url.hostname);
        continue;
      }
      /** @type {(r: 'allow'|'deny'|'timeout'|'none') => void} */
      let endAsk = () => {};
      hostAsks.set(hd.host, new Promise((r) => { endAsk = r; }));
      let d;
      let settled = /** @type {'allow'|'deny'|'timeout'|'none'} */ ('none');
      try {
        d = await askHost(creq, cres, agent, method, urlStr, hd.host);
        // A person's answer is remembered, so the waiters re-decide; the hold timeout denies them. A cancel or a close settles 'deny' without remembering, and a failure leaves 'none'; either way the waiters re-decide, find the host still unknown, and the next one asks.
        settled = d.timedOut ? 'timeout' : d.outcome === 'allow' ? 'allow' : 'deny';
      } finally {
        hostAsks.delete(hd.host);
        endAsk(settled);
      }
      if (d.outcome !== 'allow') {
        discard(creq);
        denyRes(cres, d.status ?? 403, d.asked ? `denied: ${d.reason ?? 'denied'}` : `denied: ${d.rule ?? 'gate'}${d.reason ? `: ${d.reason}` : ''}`);
        return;
      }
      hd = hostDecision(url.hostname);
    }
    if (hd.d === 'deny') {
      hostRefusal(agent, hd);
      discard(creq);
      denyRes(cres, 403, /** @type {string} */ (hd.reason));
      return;
    }
    const verdict = await checkUpstream(url.hostname, gate, portOf(url));
    if (!verdict.ok) {
      try { creq.resume(); } catch {}
      denyRes(cres, 403, verdict.reason);
      return;
    }
    /** The headers to forward: the real values in, one audit line per swap. @param {Record<string, string | string[] | undefined>} headers */
    const withSecrets = (headers) => {
      if (!found.length) return headers;
      for (const f of found) log({ ev: 'secret', agent, rid, name: f.name, host: url.hostname, swapped: true });
      return applySecrets(headers, url.hostname, secrets);
    };
    const cl = Number(creq.headers['content-length'] ?? 0);
    const hasBody = creq.headers['transfer-encoding'] !== undefined || cl > 0;

    // Pause before any body listener: a listener would put the stream in
    // flowing mode and starve whoever reads it next. The tee sees every body
    // byte once, whatever path reads it, and feeds the ask (a masked
    // 4 KB preview) and the audit's `body` fact (byte count and SHA-256).
    const tee = makeTee();
    creq.on('data', (c) => tee.push(c));
    // `end` fires once the whole body was read, whichever path read it (also
    // a streamed body past 64 KB), so the values cover all of it. A client
    // that aborts mid-body never reaches `end`: no line, as before.
    if (hasBody) {
      creq.on('end', () => log({ ev: 'body', agent, rid, bodyBytes: tee.bytes, bodySha256: tee.digest() }));
    }
    creq.on('error', () => {});

    // No gate: straight through. pipe() resumes the flow.
    if (!gateFor) {
      forward({ agent, method, url: urlStr, headers: withSecrets({ ...creq.headers }), stream: creq, cres });
      return;
    }

    // One decision path. A body is read first (one body at a time per agent,
    // up to 64 KB, so the card floor can scan it); then the agent's gate
    // decides; a gate that asks runs the human channel inside `check()`.
    let freed = false;
    /** @type {() => void} */
    let free = () => {};
    const freeWork = () => { if (!freed) { freed = true; free(); } };
    // M12: the open ask this request leads for its unknown model key, if any (see `keyAsks`).
    /** @type {((r: 'allow'|'deny'|'none') => void) | null} */
    let settleKey = null;
    try {
      // A model call is never card-scanned (user decision, Nov 2); the floor keeps every other request.
      let tool = toolFor(matcher, tools, method, urlStr, modelEndpoints);
      // M12: a call to a built-in model endpoint is a model call only with this run's key; any
      // other key (or none) makes it a plain `x` POST. Parallel calls with one unknown key wait
      // for the one open ask instead of asking again.
      let unknownKey = null;
      if (builtinModels.has(tool)) {
        for (;;) {
          unknownKey = otherKey(creq.headers, found);
          const open = unknownKey?.hash ? keyAsks.get(unknownKey.hash) : undefined;
          if (!open) break;
          // A waiter holds a place among the agent's waiters (the queue owns the count), and loses it
          // when its client goes or the ask ends.
          const release = holds ? holds.wait(agent) : () => {};
          if (!release) {
            discard(creq);
            denyRes(cres, 429, 'denied: hold queue full');
            return;
          }
          /** @type {() => void} */
          let onGone = () => {};
          const gone = new Promise((r) => { onGone = () => r('gone'); cres.once('close', onGone); });
          const r = await Promise.race([open, gone]);
          cres.off('close', onGone);
          release();
          if (r === 'gone') { discard(creq); return; }
          if (r === 'deny') {
            discard(creq);
            denyRes(cres, 403, 'denied: model key');
            return;
          }
        }
        if (unknownKey) {
          tool = `http.${method}`;
          if (unknownKey.hash) {
            const hash = unknownKey.hash;
            /** @type {(r: 'allow'|'deny'|'none') => void} */
            let resolveAsk = () => {};
            keyAsks.set(hash, new Promise((r) => { resolveAsk = r; }));
            settleKey = (r) => { settleKey = null; keyAsks.delete(hash); resolveAsk(r); };
          }
        }
      }
      if (hasBody) {
        free = await takeWorkSlot(agent, cres);
      } else creq.resume();
      if (sock.destroyed) return;
      // The floor (M11) needs no body to decide. A host the matcher cannot check is refused: it fails closed.
      let floorHit;
      try { floorHit = floors.match(method, url.hostname, urlStr); } catch {
        discard(creq);
        denyRes(cres, 403, 'denied: floor: host not checkable');
        return;
      }
      /** @type {RequestCtx} */
      const ctx = { agent, method, url: urlStr, headers: { ...creq.headers }, creq, cres, tee,
        hasBody, chunks: [], over: false, freeWork, asked: false, status: null, heldId: null,
        endAsk: null, decodedHead: null, effect: null, keyLast4: unknownKey?.last4 ?? '', modelKey: unknownKey ? (unknownKey.hash ? 'other' : 'none') : '', askRule: null, answered: false, timedOut: false };
      let cardLike = false;
      if (hasBody) {
        if (await readWorkBody(ctx)) return;
        const scanCards = !models.has(tool);
        // Past 64 KB the body streams on unscanned (known gap).
        if (ctx.over) {
          if (floorHit) ctx.effect = findEffect('', undefined, 'over');
        } else if (scanCards || floorHit) {
          cardLike = await scanBody(ctx, scanCards, floorHit !== null);
        }
      }
      // The body never goes in the action: bareguard writes the action to its audit file.
      const action = { type: 'net', tool, url: urlStr, method, agent,
        cardLike, paymentPath: paymentPath(urlStr), rid,
        ...(unknownKey ? { modelKey: 'other' } : {}),
        ...(floorHit ? { floor: floorHit.kind, floorEntry: floorHit.entry } : {}) };
      inflightCtx.set(rid, ctx);
      const g = await gateOf(agent);
      const d = await decideAction(g, action);
      // M12: a human's answer about an unknown key (not a card or floor ask) is the key's answer.
      if (settleKey) {
        const keyAsk = ctx.asked && !String(ctx.askRule).startsWith('flags.');
        if (keyAsk && d.outcome === 'allow' && unknownKey?.hash) rememberKey(unknownKey.hash);
        // Only a person's answer or the hold timeout denies the waiters; a cancel, a close or a failure lets the next one ask.
        settleKey(!keyAsk ? 'none' : d.outcome === 'allow' ? 'allow' : ctx.answered ? 'deny' : 'none');
      }
      if (d.outcome === 'allow') {
        const common = { agent, method, url: urlStr, headers: withSecrets(ctx.headers), cres,
          ...(d.aid ? { rec: { gate: g, action, aid: d.aid } } : {}) };
        if (ctx.heldId) {
          // The file is the exact body; the client's own framing (length or
          // chunked) still describes it. It is deleted once the upstream is done.
          const id = ctx.heldId;
          const rs = fs.createReadStream(heldFile(id));
          rs.on('close', () => holds?.dropBody(id));
          await forward({ ...common, stream: rs });
        } else if (!hasBody) {
          await forward({ ...common, body: EMPTY });
        } else if (ctx.over) {
          // Past 64 KB: send what was read, pipe the rest.
          await forward({ ...common, prefix: Buffer.concat(ctx.chunks), stream: creq });
        } else {
          await forward({ ...common, body: Buffer.concat(ctx.chunks) });
        }
      } else {
        discard(creq);
        const why = ctx.asked
          ? `denied: ${d.reason ?? 'denied'}`
          : `denied: ${d.rule ?? 'gate'}${d.reason ? `: ${d.reason}` : ''}`;
        denyRes(cres, ctx.status ?? 403, why);
      }
    } finally {
      settleKey?.('none');
      inflightCtx.delete(rid);
      freeWork();
    }
  }

  /**
   * Constant-memory tee of a request body: the first ASK_BODY_LIMIT bytes,
   * the byte count and a running SHA-256.
   */
  function makeTee() {
    const hash = crypto.createHash('sha256');
    let head = EMPTY;
    let bytes = 0;
    return {
      push(/** @type {Buffer} */ c) {
        hash.update(c);
        bytes += c.length;
        if (head.length < ASK_BODY_LIMIT) head = Buffer.concat([head, c.subarray(0, ASK_BODY_LIMIT - head.length)]);
      },
      get head() { return head; },
      get bytes() { return bytes; },
      digest: () => hash.copy().digest('hex'),
    };
  }

  // One working slot per agent: a FIFO of body reads. A slot frees when its
  // holder calls the returned function, or when its response closes (a dead
  // client never wedges the line). Waiters stay paused and unread.
  /** @type {Map<string, Promise<void>>} */
  const workTail = new Map();
  /**
   * @param {string} agent agent name
   * @param {import('node:http').ServerResponse} cres the request's response
   * @returns {Promise<() => void>} resolves with `free` once the slot is ours
   */
  function takeWorkSlot(agent, cres) {
    const prev = workTail.get(agent) ?? Promise.resolve();
    /** @type {() => void} */
    let free = () => {};
    const mine = new Promise((resolve) => { free = () => resolve(undefined); });
    const tail = prev.then(() => mine);
    workTail.set(agent, tail);
    void tail.then(() => { if (workTail.get(agent) === tail) workTail.delete(agent); });
    cres.once('close', free);
    return prev.then(() => free);
  }

  /**
   * Read the working slice of the body into `ctx.chunks` and `ctx.over`. Its
   * own frame, so no reference to the chunks outlives a later spool to disk.
   *
   * @param {RequestCtx} ctx request context
   * @returns {Promise<boolean>} true when the client went away
   */
  async function readWorkBody(ctx) {
    const r = await readBounded(ctx.creq, WORK_BODY_LIMIT);
    if (r.aborted) return true;
    ctx.chunks = r.chunks;
    ctx.over = r.over;
    return false;
  }

  /**
   * Scan the working slice of the body for card numbers and keep a copy of the
   * decoded head as the ask preview. Its own frame, so no reference to the
   * body or its decoded view outlives the scan (same reason as `readWorkBody`).
   *
   * @param {RequestCtx} ctx request context, chunks already read
   * @param {boolean} cards scan for card numbers (a model call is not scanned)
   * @param {boolean} effect also find the effect fields (a floor request) and keep only that small result on `ctx.effect`
   * @returns {Promise<boolean>} true when `cards` and the body looks like a card number
   */
  async function scanBody(ctx, cards, effect) {
    const body = Buffer.concat(ctx.chunks);
    const view = await viewBody(body, ctx.headers);
    // A copy, never a subarray: a subarray would keep the whole decoded buffer alive.
    if (view.state === 'decoded' || view.state === 'truncated') ctx.decodedHead = Buffer.from(view.text.subarray(0, ASK_BODY_LIMIT));
    if (effect) ctx.effect = findEffect(view.text, String(ctx.headers['content-type'] ?? ''), view.state);
    if (!cards) return false;
    // The raw bytes are always scanned; decoded output is scanned as well (one scanner per buffer).
    return createCardScanner().push(body) || (view.text !== body && createCardScanner().push(view.text));
  }

  /**
   * Read a paused request's body until it ends or passes `limit` bytes
   * (then pause again, keeping everything read so far in `chunks`).
   *
   * @param {import('node:http').IncomingMessage} creq paused request
   * @param {number} limit byte limit
   * @returns {Promise<{ chunks: Buffer[], over: boolean, aborted: boolean }>}
   */
  function readBounded(creq, limit) {
    return new Promise((resolve) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      /** @param {boolean} over @param {boolean} aborted */
      const done = (over, aborted) => {
        creq.off('data', onData);
        creq.off('end', onEnd);
        creq.off('close', onGone);
        creq.off('error', onGone);
        resolve({ chunks, over, aborted });
      };
      const onData = (/** @type {Buffer} */ c) => {
        chunks.push(c);
        size += c.length;
        if (size > limit) { creq.pause(); done(true, false); }
      };
      const onEnd = () => done(false, false);
      const onGone = () => done(false, true);
      creq.on('data', onData);
      creq.on('end', onEnd);
      creq.on('close', onGone);
      creq.on('error', onGone);
      creq.resume();
    });
  }
  // Idle tunnels die here; a request in flight is never idle by definition.
  server.keepAliveTimeout = clientIdleMs;
  server.on('clientError', (err, sock) => {
    try { sock.destroy(); } catch {}
  });
  // A protocol upgrade (WebSocket, h2c) and a CONNECT inside a tunnel are refused at once, in
  // every mode and for every host: nothing is resolved, gated or dialed. Without these
  // listeners node would forward the upgrade as a GET, or close the socket with no reason.
  server.on('upgrade', (creq, sock) => {
    const t = creq.url || '';
    denyRaw(sock, 403, 'denied: upgrade', targetUrl(creq)?.toString() ?? t, creq.method);
  });
  server.on('connect', (creq, sock) => { denyRaw(sock, 403, 'denied: connect', creq.url || '', 'CONNECT'); });

  // Dispatch: one CONNECT line, or plain HTTP straight into the same server.
  function admit(sock, agent) {
    sock[AGENT] = agent;
    clients.add(sock);
    sock.setTimeout(clientIdleMs, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('close', () => {
      clients.delete(sock);
      holds?.abandonSocket(sock);
    });
    let buf = Buffer.alloc(0);
    const onData = (ch) => {
      buf = Buffer.concat([buf, ch]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) {
        if (buf.length > 65536) {
          sock.removeListener('data', onData);
          denyRaw(sock, 400, 'head too large');
        }
        return;
      }
      const line = buf.subarray(0, buf.indexOf('\r\n')).toString('latin1');
      const [method, target] = line.split(' ');
      sock.removeListener('data', onData);
      sock.setTimeout(0); // the http.Server owns idle from here
      if (method === 'CONNECT') {
        // Whoever removes the last data listener pauses: a flowing socket with no
        // listener drops what arrives (a hello sent before the 200) and what is pushed back.
        sock.pause();
        handleConnect(sock, target, buf.subarray(i + 4), agent);
      } else {
        // Plain HTTP (absolute- or origin-form): same parser, same handler.
        // Push the bytes back so the http.Server sees the whole stream.
        sock.unshift(buf);
        server.emit('connection', sock);
      }
      buf = Buffer.alloc(0);
    };
    sock.on('data', onData);
  }

  async function handleConnect(sock, target, rest, agent) {
    const [host, portStr] = String(target || '').split(':');
    const portNum = portStr ? parseInt(portStr, 10) : 443;
    if (!HOST_RE.test(host || '') || !Number.isFinite(portNum) || portNum < 1 || portNum > 65535) {
      denyRaw(sock, 400, 'bad connect line', target, 'CONNECT');
      return;
    }
    // Deny the tunnel itself: no cert is minted for a walled destination,
    // and the inner request is checked again on arrival anyway.
    // M14: the host decision first. A host nobody decided opens its tunnel with no DNS: the first
    // request inside it asks (`handleRequest`), and `forward` resolves only after the allow.
    const hd = hostDecision(host);
    if (hd.d === 'deny') {
      hostRefusal(agentOf(sock), hd);
      denyRaw(sock, 403, /** @type {string} */ (hd.reason), target, 'CONNECT');
      return;
    }
    if (hd.d === 'allow') {
      const verdict = await checkUpstream(host, gate, portNum);
      if (!verdict.ok) {
        denyRaw(sock, 403, verdict.reason, target, 'CONNECT');
        return;
      }
    }
    if (closed || sock.destroyed) return;
    try { sock.write('HTTP/1.1 200 Connection established\r\n\r\n'); }
    catch { return; }
    // One reader of the first byte: 0x16 is a TLS handshake (decrypt it);
    // anything else is plain HTTP inside the tunnel (Node's fetch tunnels
    // http:// URLs too) and goes to the server as it is, as `admit` does.
    let first = rest;
    if (!first.length) {
      sock.setTimeout(clientIdleMs, () => sock.destroy());
      first = await new Promise((resolve) => {
        const done = (c) => { sock.off('data', done); sock.off('close', gone); sock.pause(); resolve(c); };
        const gone = () => done(Buffer.alloc(0));
        sock.on('data', done);
        sock.on('close', gone);
        sock.resume(); // paused by admit
      });
      sock.setTimeout(0);
      if (!first.length || closed || sock.destroyed) return;
    }
    sock.unshift(first); // paused: admit paused it, and `done` pauses again
    if (first[0] !== 0x16) {
      sock.resume(); // the http server only adds a data listener
      server.emit('connection', sock);
      return;
    }
    // The cert is minted only for a TLS tunnel. The 200 is already sent, so a
    // failure cannot answer 502: it is logged as the deny it would have been.
    let secureContext = mitmContexts.get(host);
    if (!secureContext) {
      try {
        secureContext = tls.createSecureContext(await certFor(certDir, host));
      } catch (e) {
        log({ ev: 'deny', agent: agentOf(sock), code: 502, note: `no cert for ${host}: ${e.message}` });
        sock.destroy();
        return;
      }
      if (!mitmContexts.has(host) && mitmContexts.size >= MAX_MITM_CONTEXTS) mitmContexts.delete(mitmContexts.keys().next().value);
      mitmContexts.set(host, secureContext);
    }
    if (closed || sock.destroyed) return;
    const st = new tls.TLSSocket(sock, { isServer: true, secureContext });
    st[AGENT] = agent;
    st[SECURE] = true;
    clients.add(st);
    st.on('error', () => {});
    st.on('close', () => {
      clients.delete(st);
      holds?.abandonSocket(st);
    });
    server.emit('connection', st);
  }

  // --- listeners -----------------------------------------------------------
  const ready = (async () => {
    await ensureCA(certDir);
    /** @type {number|null} */
    let bound = null;
    if (port !== null && port !== undefined) {
      /** @type {Promise<number|null>} */
      const boundP = new Promise((resolve, reject) => {
        tcp = net.createServer((sock) => {
          if (closed) { sock.destroy(); return; }
          admit(sock, 'tcp');
        });
        tcp.on('error', reject);
        tcp.listen(port, '127.0.0.1', () => {
          const a = tcp?.address();
          resolve(typeof a === 'object' && a !== null ? a.port : 0);
        });
      });
      bound = await boundP;
      if (gateFor) void gateOf('tcp').catch(() => {});
    }
    return { port: bound };
  })();
  // A rejected `ready` must never become an uncaught process crash, and it
  // releases the claim before the rejection reaches the caller (attached
  // first, so this runs before any caller reaction).
  ready.catch(() => { releaseClaim(); });

  function addAgent(name) {
    const sockPath = runtimePaths(runtime).socket(name);
    if (agentServers.has(name)) return sockPath;
    if (agentServers.size >= MAX_AGENTS) {
      throw new Error(`createProxy: agent limit reached (${MAX_AGENTS} agents per proxy); run another proxy for more`);
    }
    try { fs.unlinkSync(sockPath); } catch {}
    ensurePrivateDir(path.dirname(sockPath));
    const srv = net.createServer((sock) => {
      if (closed) { sock.destroy(); return; }
      admit(sock, name);
    });
    srv.on('error', (e) => log({ ev: 'deny', agent: name, code: 500, note: `agent listener failed: ${e.message}` }));
    srv.listen(sockPath, () => {
      try { fs.chmodSync(sockPath, 0o600); } catch {}
    });
    agentServers.set(name, srv);
    if (gateFor) void gateOf(name).catch(() => {});
    return sockPath;
  }

  // Ends the agent's door AND its open connections: its parked holds end
  // synchronously as deny / client gone (no waiting on the socket's async
  // 'close'), then each socket is destroyed.
  function removeAgent(name) {
    const srv = agentServers.get(name);
    if (!srv) return;
    agentServers.delete(name);
    gates.delete(name);
    srv.close();
    for (const s of [...clients]) {
      if (s[AGENT] !== name) continue;
      holds?.abandonSocket(s);
      s.destroy();
    }
    // Asks still waiting in line (not parked) end now, as client gone, too.
    for (const c of inflightCtx.values()) if (c.agent === name) c.endAsk?.('client gone');
    try { fs.unlinkSync(runtimePaths(runtime).socket(name)); } catch {}
  }

  /**
   * End every ask now, parked or waiting, as denied `sbx ended`, and refuse new requests the same way:
   * the agent is still running and sees the refusal. Waits (never forever) for the refused requests'
   * 403 and last log lines. Safe to call again; `close()` calls it.
   *
   * @returns {Promise<number>} how many asks were refused (0 on a second call)
   */
  async function refuseHolds() {
    closed = true;
    // Parked holds settle as denied (guarded writes), timers cleared,
    // ask files removed, sweeper stopped — all inside holds.close().
    const refused = holds ? holds.close() : 0;
    // Requests inside a gate check now end on their own (holds.close() refused
    // their asks, parked or waiting): wait for their 403 and last log lines BEFORE the
    // sockets go, but never forever (a wedged gate must not wedge close).
    const checking = [...inflightCtx.values()].map((c) => reqDone.get(c.creq)).filter(Boolean);
    if (checking.length) {
      /** @type {ReturnType<typeof setTimeout>|undefined} */
      let cap;
      await Promise.race([
        Promise.allSettled(checking),
        new Promise((resolve) => { cap = setTimeout(resolve, 3000); }),
      ]);
      clearTimeout(cap);
    }
    return refused;
  }

  /** @type {Promise<void>|null} */
  let closing = null;
  /** The one end of the proxy; a second call returns the first's promise. @returns {Promise<void>} */
  function close() {
    closing ??= (async () => {
      closed = true;
      tcp?.close();
      for (const [, srv] of agentServers) srv.close();
      agentServers.clear();
      await refuseHolds();
      for (const up of upstreams) { try { up.destroy(); } catch {} }
      upstreams.clear();
      for (const s of clients) { try { s.destroy(); } catch {} }
      clients.clear();
      server.close();
      // Lines logged from here on are dropped; the ones in flight are awaited,
      // but never forever (a wedged disk must not wedge close).
      logClosing = true;
      if (pendingLog.size) {
        /** @type {ReturnType<typeof setTimeout>|undefined} */
        let cap;
        await Promise.race([
          Promise.allSettled([...pendingLog]),
          new Promise((resolve) => { cap = setTimeout(resolve, 3000); }),
        ]);
        clearTimeout(cap);
      }
      releaseClaim();
    })();
    return closing;
  }

  return {
    ready,
    close,
    refuseHolds,
    /** One audit line in bareguard's shape (`verdict` is `fact.ev`); written before `close()` returns. @param {Record<string, unknown>} fact */
    note: (fact) => { log(fact); },
    addAgent,
    removeAgent,
    pending: () => (holds ? holds.pending() : []),
    /** M14: hosts a person allowed this run, and hosts refused by `unknown: 'deny'`; each sorted and unique; `refused` holds at most 100 names and `refusedMore` counts the refusals past them. @returns {{ allowed: string[], refused: string[], refusedMore: number }} */
    hostsReport: () => ({ allowed: [...runHosts].filter(([, d]) => d === 'allow').map(([h]) => h).sort(), refused: [...refusedHosts].sort(), refusedMore }),
    get caFile() { return path.join(certDir, 'ca.pem'); },
  };
}
