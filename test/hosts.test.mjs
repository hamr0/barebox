// M14: hosts allow / deny and the first-contact ask. Real proxy, real policy gates, real sockets,
// async clients only. DNS is watched twice: the `resolveUpstream` stub and a `node:dns` spy, so a
// lookup that bypasses the stub is seen too. Every socket test has its own timeout (a hang fails by name).
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import dnsp from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from '../src/proxy.js';
import { gateFor as policyGate } from '../src/policy.js';
import { runtimePaths } from '../src/runtime.js';
import { ensureCA, certFor } from '../src/certs.js';
import { loadSecrets } from '../src/secrets.js';
import { run } from '../src/run.js';
import { bwrapUsable, hasBin } from './fixtures/probes.mjs';
import { startHttp } from './fixtures/upstream.mjs';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const T = { timeout: 20000 };

// ---- DNS spies (count per host name) ---------------------------------------
const dnsSpy = new Map(); // node:dns patch: sees a lookup that bypasses the stub
const stubSpy = new Map(); // the resolveUpstream stub
const bump = (m, h) => m.set(String(h).toLowerCase(), (m.get(String(h).toLowerCase()) ?? 0) + 1);
{
  const l1 = dns.lookup; const l2 = dnsp.lookup;
  dns.lookup = function (h, ...a) { bump(dnsSpy, h); return l1.call(this, h, ...a); };
  dnsp.lookup = function (h, ...a) { bump(dnsSpy, h); return l2.call(this, h, ...a); };
  syncBuiltinESMExports();
}
const stub = async (h) => { bump(stubSpy, h); return ['127.0.0.1']; };
const lk = (h) => ({ dns: dnsSpy.get(h) ?? 0, stub: stubSpy.get(h) ?? 0 });
const total = (h) => lk(h).dns + lk(h).stub;

let plainUp; let tlsUp; let HP; let SP; let root; let CA_PEM; let upCa;
before(async () => {
  root = mkdtempSync(join(tmpdir(), 'bb-h-'));
  upCa = join(root, 'upca');
  await ensureCA(upCa);
  CA_PEM = readFileSync(join(upCa, 'ca.pem'), 'utf8');
  plainUp = await startHttp();
  HP = plainUp.port;
  const cache = new Map();
  tlsUp = https.createServer({
    SNICallback: (name, cb) => {
      (async () => {
        if (!cache.has(name)) cache.set(name, tls.createSecureContext(await certFor(upCa, name)));
        cb(null, cache.get(name));
      })().catch((e) => cb(e));
    },
  }, (req, res) => { res.end(`ok:${req.headers.host}`); });
  await new Promise((r) => tlsUp.listen(0, '127.0.0.1', r));
  SP = tlsUp.address().port;
});
after(async () => {
  await plainUp?.close();
  tlsUp?.closeAllConnections?.();
  tlsUp?.close();
  rmSync(root, { recursive: true, force: true });
});

/**
 * One proxy on its own runtime with real policy gates. `handler(ask)` answers every ask (default:
 * counted as unexpected and denied); `asks` lists every ask that reached a person.
 */
async function rig({ mode = 'auto', proxyOpts = {}, holdMs = 15000 } = {}) {
  const rt = mkdtempSync(join(tmpdir(), 'bb-hr-'));
  // The proxy's upstream trust: its own CA plus the fixture CA.
  writeFileSync(join(rt, 'extra-ca.pem'), CA_PEM);
  const paths = runtimePaths(rt);
  const asks = [];
  const unexpected = [];
  const t = { asks, unexpected, handler: null };
  const proxy = createProxy({ port: 0, logFile: paths.audit, runtime: rt, clientIdleMs: 5000,
    upstreamCa: join(rt, 'extra-ca.pem'),
    unsafeTestOnly: { allowLoopback: true, resolveUpstream: stub }, ...proxyOpts,
    gateFor: (agent, { humanChannel, tools }) => policyGate({ agent, mode, auditPath: paths.audit, tools, humanChannel }),
    hold: { timeoutMs: holdMs, pollMs: 25, onAsk: async (ask) => {
      asks.push(ask);
      if (!t.handler) { unexpected.push(ask.url); return { decision: 'deny', reason: 'unexpected' }; }
      return t.handler(ask);
    } } });
  const { port } = await proxy.ready;
  Object.assign(t, { rt, proxy, port, paths,
    sock: proxy.addAgent('a1'),
    dial: async (kind = 'unix', agent) => {
      const s = kind === 'tcp' ? net.connect(port, '127.0.0.1') : net.connect(agent ? proxy.addAgent(agent) : t.sock);
      s.on('error', () => {}); await once(s, 'connect'); return s;
    },
    audit: () => readFileSync(paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    close: async () => { await Promise.race([proxy.close(), nap(3000)]); rmSync(rt, { recursive: true, force: true }); },
  });
  return t;
}

async function readAll(sock, ms = 8000) {
  const parts = []; sock.on('data', (c) => parts.push(c));
  await Promise.race([once(sock, 'close').catch(() => {}), nap(ms)]);
  const text = Buffer.concat(parts).toString('latin1'); sock.destroy();
  return { text, status: parseInt(text.split(' ')[1], 10), body: (text.split('\r\n\r\n')[1] ?? '').trim() };
}
const GET = (host, path = '/') => `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
async function plainReq(t, kind, host, port, path = '/', { method = 'GET', agent, headers = '' } = {}) {
  const s = await t.dial(kind, agent);
  s.write(`${method} http://${host}:${port}${path} HTTP/1.1\r\nHost: ${host}:${port}\r\n${headers}${method === 'GET' ? '' : 'Content-Length: 0\r\n'}Connection: close\r\n\r\n`);
  return readAll(s);
}
async function connectHead(t, kind, target) {
  const s = await t.dial(kind);
  s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  let head = '';
  await new Promise((resolve) => {
    const on = (c) => { head += c.toString('latin1'); if (head.includes('\r\n\r\n')) { s.off('data', on); resolve(); } };
    s.on('data', on); s.on('close', resolve); setTimeout(resolve, 8000);
  });
  return { s, status: parseInt(head.split(' ')[1], 10) };
}
async function tlsInner(t, s, servername, hostHeader, path = '/') {
  const ts = tls.connect({ socket: s, ca: [readFileSync(t.proxy.caFile, 'utf8')], servername });
  ts.on('error', () => {}); await once(ts, 'secureConnect');
  ts.write(GET(hostHeader, path));
  return readAll(ts);
}

/** A handler that answers each host with a controllable verdict and records lookups when asked. */
function controller(t) {
  const ctl = new Map();
  t.handler = async (ask) => {
    const host = new URL(ask.url).hostname;
    const e = ctl.get(host);
    if (!e) { t.unexpected.push(ask.url); return { decision: 'deny', reason: 'unexpected' }; }
    e.calls += 1; e.atCall = total(host); e.called();
    const verdict = await e.released;
    return verdict === 'allow' ? { decision: 'allow' } : { decision: 'deny', reason: 'no' };
  };
  return (host) => {
    let release; const released = new Promise((r) => { release = r; });
    let called; const calledP = new Promise((r) => { called = r; });
    const e = { calls: 0, atCall: null, released, release, calledP, called };
    ctl.set(host, e); return e;
  };
}

describe('A2 no DNS before the host decision', () => {
  let t; let expectAsk;
  before(async () => {
    t = await rig({ proxyOpts: { hosts: { deny: ['s1.test', 's4.test'], allow: ['allowed.test', 'redir.test'], unknown: 'ask' } } });
    expectAsk = controller(t);
  });
  after(async () => { await t?.close(); });

  // Start `go()`, wait for the ask (or the end), let `holdMs` pass, snapshot lookups, then release.
  async function withAsk(host, verdict, holdMs, go) {
    const e = expectAsk(host);
    const p = go();
    const done = p.then(() => 'done', () => 'done');
    const first = await Promise.race([e.calledP.then(() => 'asked'), done, nap(5000).then(() => 'timeout')]);
    let during = null;
    if (first === 'asked') { await nap(holdMs); during = lk(host); e.release(verdict); }
    return { r: await p, asked: first === 'asked', atCall: e.atCall, during };
  }

  it('deny list, plain HTTP: 403 denied: host, 0 lookups', T, async () => {
    const r = await plainReq(t, 'unix', 's1.test', HP);
    assert.equal(r.status, 403); assert.match(r.body, /denied: host/); assert.equal(total('s1.test'), 0);
    const line = t.audit().find((l) => l.verdict === 'host' && l.meta?.host === 's1.test');
    assert.ok(line, 'a host line is audited'); assert.equal(line.meta.entry, 's1.test');
  });
  it('deny list, CONNECT: 403 at CONNECT, 0 lookups', T, async () => {
    const { s, status } = await connectHead(t, 'unix', `s4.test:${SP}`); s.destroy();
    assert.equal(status, 403); assert.equal(total('s4.test'), 0);
  });
  it('unknown, plain HTTP, person denies: 0 lookups, 403', T, async () => {
    const o = await withAsk('s2.test', 'deny', 150, () => plainReq(t, 'unix', 's2.test', HP));
    assert.ok(o.asked); assert.equal(o.r.status, 403);
    assert.equal(o.atCall, 0); assert.equal(o.during.stub + o.during.dns, 0); assert.equal(total('s2.test'), 0);
  });
  it('unknown, plain HTTP, person allows: nothing resolved until the answer, then it goes through', T, async () => {
    const o = await withAsk('s3.test', 'allow', 300, () => plainReq(t, 'unix', 's3.test', HP));
    assert.ok(o.asked); assert.equal(o.atCall, 0); assert.equal(o.during.stub + o.during.dns, 0);
    assert.equal(o.r.status, 200); assert.match(o.r.body, /local-ok/);
    assert.ok(lk('s3.test').stub >= 1, 'resolved after the allow'); assert.equal(lk('s3.test').dns, 0, 'no lookup bypassed the stub');
  });
  it('unknown, CONNECT + TLS, person denies: the tunnel opens with 0 lookups, the inner request gets 403', T, async () => {
    const e = expectAsk('s5.test');
    const { s, status } = await connectHead(t, 'unix', `s5.test:${SP}`);
    assert.equal(status, 200); assert.equal(total('s5.test'), 0, 'no DNS at CONNECT');
    const p = tlsInner(t, s, 's5.test', `s5.test:${SP}`);
    await Promise.race([e.calledP, nap(5000)]);
    assert.equal(e.calls, 1); await nap(150); assert.equal(total('s5.test'), 0);
    e.release('deny');
    assert.equal((await p).status, 403); assert.equal(total('s5.test'), 0);
  });
  it('unknown, CONNECT + TLS, person allows: 0 lookups until the answer, then success', T, async () => {
    const e = expectAsk('s6.test');
    const { s } = await connectHead(t, 'unix', `s6.test:${SP}`);
    assert.equal(total('s6.test'), 0);
    const p = tlsInner(t, s, 's6.test', `s6.test:${SP}`);
    await Promise.race([e.calledP, nap(5000)]);
    await nap(300); assert.equal(total('s6.test'), 0);
    e.release('allow');
    const r = await p;
    assert.equal(r.status, 200); assert.match(r.body, /ok:s6\.test/);
    assert.ok(lk('s6.test').stub >= 1); assert.equal(lk('s6.test').dns, 0);
  });
  it('unknown, plain HTTP inside a CONNECT tunnel, person denies: 0 lookups', T, async () => {
    const e = expectAsk('s7.test');
    const { s, status } = await connectHead(t, 'unix', `s7.test:${HP}`);
    assert.equal(status, 200);
    s.write(GET(`s7.test:${HP}`));
    const p = readAll(s);
    await Promise.race([e.calledP, nap(5000)]);
    await nap(150); e.release('deny');
    assert.equal((await p).status, 403); assert.equal(e.calls, 1); assert.equal(total('s7.test'), 0);
  });
  it('inner Host other than the CONNECT host: it is decided on its own, 0 lookups for it', T, async () => {
    const e = expectAsk('secret.test');
    const { s, status } = await connectHead(t, 'unix', `allowed.test:${SP}`);
    assert.equal(status, 200);
    const p = tlsInner(t, s, 'allowed.test', `secret.test:${SP}`);
    await Promise.race([e.calledP, nap(5000)]);
    await nap(150); e.release('deny');
    assert.equal((await p).status, 403); assert.equal(e.calls, 1); assert.equal(total('secret.test'), 0);
    assert.ok(lk('allowed.test').stub >= 1, 'the allowed host resolved at CONNECT as before');
  });
  it('the TCP door, plain HTTP: 0 lookups', T, async () => {
    const o = await withAsk('s9a.test', 'deny', 150, () => plainReq(t, 'tcp', 's9a.test', HP));
    assert.ok(o.asked); assert.equal(o.r.status, 403); assert.equal(total('s9a.test'), 0);
  });
  it('the TCP door, CONNECT + TLS: 0 lookups', T, async () => {
    const e = expectAsk('s9b.test');
    const { s, status } = await connectHead(t, 'tcp', `s9b.test:${SP}`);
    assert.equal(status, 200); assert.equal(total('s9b.test'), 0);
    const p = tlsInner(t, s, 's9b.test', `s9b.test:${SP}`);
    await Promise.race([e.calledP, nap(5000)]);
    await nap(150); e.release('deny');
    assert.equal((await p).status, 403); assert.equal(total('s9b.test'), 0);
  });
  it('a redirect from an allowed host to a new host asks first: 0 lookups for the new host', T, async () => {
    const o = await withAsk('new.test', 'deny', 150, () => plainReq(t, 'unix', 'new.test', HP, '/ok'));
    assert.ok(o.asked); assert.equal(o.r.status, 403); assert.equal(total('new.test'), 0);
  });
  it('a 2 s hold: 0 lookups for the whole wait', T, async () => {
    const o = await withAsk('s11.test', 'allow', 2000, () => plainReq(t, 'unix', 's11.test', HP));
    assert.ok(o.asked); assert.equal(o.during.stub + o.during.dns, 0); assert.equal(o.r.status, 200);
  });
  it('no ask was unexpected and no lookup bypassed the stub', T, () => {
    assert.deepEqual(t.unexpected, []);
    assert.deepEqual([...dnsSpy].filter(([h]) => h.endsWith('.test')), []);
  });
});

describe('A3 the run keeps a person\'s answers', () => {
  it('agent A\'s allow frees agent B with no second ask; the report lists the host', T, async () => {
    const t = await rig({ proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      t.handler = async () => ({ decision: 'allow' });
      assert.equal((await plainReq(t, 'unix', 'shared.test', HP)).status, 200);
      assert.equal(t.asks.length, 1);
      assert.equal((await plainReq(t, 'unix', 'shared.test', HP, '/', { agent: 'b' })).status, 200);
      assert.equal(t.asks.length, 1, 'B was not asked again');
      assert.deepEqual(t.proxy.hostsReport(), { allowed: ['shared.test'], refused: [], refusedMore: 0 });
    } finally { await t.close(); }
  });
  it('a person\'s deny is kept: the second request is 403 with no ask', T, async () => {
    const t = await rig({ proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      t.handler = async () => ({ decision: 'deny', reason: 'no' });
      assert.equal((await plainReq(t, 'unix', 'nope.test', HP)).status, 403);
      assert.equal(t.asks.length, 1);
      const r = await plainReq(t, 'unix', 'nope.test', HP, '/', { agent: 'b' });
      assert.equal(r.status, 403); assert.match(r.body, /denied: host/);
      assert.equal(t.asks.length, 1, 'no second ask');
    } finally { await t.close(); }
  });
  it('a hold-timeout deny is not kept: the next request asks again', T, async () => {
    const t = await rig({ holdMs: 300, proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      t.handler = () => new Promise(() => {}); // nobody answers
      assert.equal((await plainReq(t, 'unix', 'slow.test', HP)).status, 403);
      assert.equal(t.asks.length, 1);
      assert.equal((await plainReq(t, 'unix', 'slow.test', HP)).status, 403);
      assert.equal(t.asks.length, 2, 'asked again after the timeout');
      assert.deepEqual(t.proxy.hostsReport(), { allowed: [], refused: [], refusedMore: 0 });
    } finally { await t.close(); }
  });
});

describe('A3b the refused-hosts list is capped', () => {
  it('130 distinct refused hosts plus a repeat: 100 names kept, the other 30 only counted, the repeat not counted', T, async () => {
    const t = await rig({ proxyOpts: { hosts: { unknown: 'deny' } } });
    try {
      const names = Array.from({ length: 130 }, (_, i) => `h${String(i).padStart(3, '0')}.test`);
      for (const h of [...names, names[0]]) assert.equal((await plainReq(t, 'unix', h, HP)).status, 403, h);
      const rep = t.proxy.hostsReport();
      assert.equal(rep.refused.length, 100);
      assert.equal(rep.refusedMore, 30);
      assert.ok(rep.refused.includes(names[0]) && !rep.refused.includes(names[129]));
    } finally { await t.close(); }
  });
});

describe('A4 one ask per host', () => {
  it('5 parallel requests to one new host: one ask, all 5 follow the answer', T, async () => {
    const t = await rig({ proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      let release; const gate = new Promise((r) => { release = r; });
      t.handler = async () => { await gate; return { decision: 'allow' }; };
      const all = Array.from({ length: 5 }, () => plainReq(t, 'unix', 'par.test', HP));
      await nap(400);
      assert.equal(t.asks.length, 1);
      release();
      const rs = await Promise.all(all);
      assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200]);
      assert.equal(t.asks.length, 1);
    } finally { await t.close(); }
  });
  it('a hold timeout denies every waiter at once: one ask, nothing remembered', T, async () => {
    const holdMs = 600;
    const t = await rig({ holdMs, proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      t.handler = () => new Promise(() => {}); // nobody answers
      const t0 = Date.now();
      const rs = await Promise.all(Array.from({ length: 5 }, () => plainReq(t, 'unix', 'tmo.test', HP)));
      const took = Date.now() - t0;
      assert.equal(t.asks.length, 1, 'one ask for all 5');
      assert.deepEqual(rs.map((r) => r.status), [403, 403, 403, 403, 403]);
      for (const r of rs) assert.match(r.text, /hold timeout/);
      assert.ok(took < holdMs * 1.5, `all 5 answered within one hold window, took ${took} ms`);
      assert.equal((await plainReq(t, 'unix', 'tmo.test', HP)).status, 403);
      assert.equal(t.asks.length, 2, 'the timeout is not remembered: a new request asks again');
    } finally { await t.close(); }
  });
  it('a 17th waiter of one agent gets 429', { timeout: 40000 }, async () => {
    const t = await rig({ proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      let release; const gate = new Promise((r) => { release = r; });
      t.handler = async () => { await gate; return { decision: 'allow' }; };
      const all = Array.from({ length: 18 }, () => plainReq(t, 'unix', 'many.test', HP));
      await nap(800);
      release();
      const codes = (await Promise.all(all)).map((r) => r.status).sort();
      assert.equal(codes.filter((c) => c === 429).length, 1, `statuses ${codes}`);
      assert.equal(codes.filter((c) => c === 200).length, 17);
      assert.equal(t.asks.length, 1);
    } finally { await t.close(); }
  });
});

describe('A6 exempt hosts never raise a host ask', () => {
  it('a model endpoint host, a secret-bound host and a localLlm host pass; a new host asks', T, async () => {
    const secrets = loadSecrets({ K: { value: 'real-secret-value', hosts: ['sec.test'] } });
    // A hand-built secret with an upper-case host (config allows one; a request's hostname is lower case).
    secrets.push({ ...secrets[0], name: 'U', hosts: ['SECUP.test'] });
    const t = await rig({ proxyOpts: { secrets, allowLocal: ['llm.test:11434'], hosts: { unknown: 'ask' } } });
    try {
      t.handler = async () => ({ decision: 'deny', reason: 'no' });
      for (const [host, port] of [['api.anthropic.com', HP], ['sec.test', HP], ['secup.test', HP], ['llm.test', HP]]) {
        const r = await plainReq(t, 'unix', host, port);
        assert.equal(r.status, 200, `${host}: ${r.text}`);
      }
      assert.equal(t.asks.length, 0, 'no host ask for an exempt host');
      assert.equal((await plainReq(t, 'unix', 'plain.test', HP)).status, 403);
      assert.equal(t.asks.length, 1, 'a control host does ask');
    } finally { await t.close(); }
  });
});

describe('A7 a write to a new host asks twice, host first', () => {
  it('auto: a POST asks newHost, then after the allow the usual x ask', T, async () => {
    const t = await rig({ mode: 'auto', proxyOpts: { hosts: { unknown: 'ask' } } });
    try {
      t.handler = async () => ({ decision: 'allow' });
      const r = await plainReq(t, 'unix', 'write.test', HP, '/', { method: 'POST' });
      assert.equal(r.status, 200, r.text);
      assert.equal(t.asks.length, 2);
      assert.match(t.asks[0].rule, /newHost/);
      assert.doesNotMatch(t.asks[1].rule, /newHost/);
      assert.equal(t.asks[1].letter, 'x');
    } finally { await t.close(); }
  });
});

describe('A10 a secret refusal comes before any host ask or lookup', () => {
  it('an unbound placeholder to an unknown host is 403 denied: secret.host, no ask, 0 lookups', T, async () => {
    const secrets = loadSecrets({ K: { value: 'real-secret-value', hosts: ['bound.test'] } });
    const t = await rig({ proxyOpts: { secrets, hosts: { unknown: 'ask' } } });
    try {
      const r = await plainReq(t, 'unix', 'stranger.test', HP, '/', { headers: `Authorization: Bearer ${secrets[0].placeholder}\r\n` });
      assert.equal(r.status, 403); assert.match(r.body, /denied: secret\.host/);
      assert.equal(t.asks.length, 0); assert.equal(total('stranger.test'), 0);
    } finally { await t.close(); }
  });
});

const CAN_RUN = bwrapUsable() && hasBin('socat') && hasBin('curl');
describe('A5 run() modes', { skip: CAN_RUN ? false : 'needs bwrap, socat and curl' }, () => {
  const curl = (host, path = '/') => ['bash', '-c',
    `curl -s -w ' CODE:%{http_code}' --max-time 10 http://${host}:${HP}${path}; exit 0`];
  const sink = () => { const c = []; return { c, write: (x) => { c.push(String(x)); return true; }, text: () => c.join('') }; };
  const go = async (over) => {
    const asks = [];
    const out = sink();
    const proj = mkdtempSync(join(root, 'proj-'));
    const res = await run({ proj, unsafeTestOnly: { allowLoopback: true }, stdout: out, stderr: sink(), timeoutMs: 5000,
      onAsk: async (a) => { asks.push(a); return { decision: 'deny', reason: 'no' }; }, ...over });
    return { res, asks, out: out.text() };
  };
  it('trust: an unknown host passes with no ask; a hosts.deny host is still 403', { timeout: 60000 }, async () => {
    const a = await go({ mode: 'trust', hosts: { deny: ['bad.test'] }, command: curl('127.0.0.1') });
    assert.match(a.out, /CODE:200/); assert.equal(a.asks.length, 0);
    const b = await go({ mode: 'trust', hosts: { deny: ['bad.test'] }, command: curl('bad.test') });
    assert.match(b.out, /CODE:403/); assert.match(b.out, /denied: host/); assert.equal(b.asks.length, 0);
  });
  it('unknown: deny: refused at once with no ask; the host is in the report', { timeout: 60000 }, async () => {
    const a = await go({ mode: 'auto', hosts: { unknown: 'deny' }, command: curl('127.0.0.1') });
    assert.match(a.out, /CODE:403/); assert.equal(a.asks.length, 0);
    assert.deepEqual(a.res.hosts, { allowed: [], refused: ['127.0.0.1'], refusedMore: 0 });
  });
  it('default (ask): a person\'s allow is reported', { timeout: 60000 }, async () => {
    const asks = [];
    const proj = mkdtempSync(join(root, 'proj-'));
    const out = sink();
    const res = await run({ proj, mode: 'auto', command: curl('127.0.0.1'), unsafeTestOnly: { allowLoopback: true },
      stdout: out, stderr: sink(), timeoutMs: 5000, onAsk: async (a) => { asks.push(a); return { decision: 'allow' }; } });
    assert.match(out.text(), /CODE:200/);
    assert.equal(asks.length, 1); assert.match(asks[0].rule, /newHost/);
    assert.deepEqual(res.hosts, { allowed: ['127.0.0.1'], refused: [], refusedMore: 0 });
  });
});
