// M12: a call to a built-in model endpoint is free only with this run's key. Real proxy, real
// policy gates, real sockets, async clients only. The built-in hosts are stubbed to loopback by
// `resolveUpstream`, so a forwarded call dials 127.0.0.1:80/443 and fails with 502: the tests read
// the gate's decision from the audit (the tool name, `modelKey`), not the upstream's answer.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from '../src/proxy.js';
import { gateFor as policyGate } from '../src/policy.js';
import { runtimePaths } from '../src/runtime.js';
import { loadSecrets } from '../src/secrets.js';
import { questionLines } from '../src/prompt.js';
import { startHttp } from './fixtures/upstream.mjs';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, what, timeoutMs = 10000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await nap(25);
  }
}

const MODEL_TOOL = 'api.anthropic.com.POST /v1/messages';
const URL_MSG = 'http://api.anthropic.com/v1/messages';
const rand = () => crypto.randomBytes(12).toString('hex');
const bearer = (key) => ({ authorization: `Bearer ${key}` });

let up;
before(async () => { up = await startHttp(); });
after(async () => { await up?.close(); });

/** Every file under `dir` as text (latin1). */
function filesUnder(dir) {
  const acc = [];
  const walk = (p) => {
    let st;
    try { st = statSync(p); } catch { return; }
    if (st.isDirectory()) { for (const n of readdirSync(p)) walk(join(p, n)); }
    else { try { acc.push([p, readFileSync(p, 'latin1')]); } catch {} }
  };
  walk(dir);
  return acc;
}

/** One proxy on its own runtime; `asks` counts every human-channel question, whatever answers it. */
async function withProxy({ mode = 'auto', proxyOpts = {} }, fn) {
  const rt = mkdtempSync(join(tmpdir(), 'bb-mk-'));
  const paths = runtimePaths(rt);
  const secrets = loadSecrets({ ANTHROPIC_API_KEY: { value: `real-${rand()}`, hosts: ['api.anthropic.com'] } });
  const asks = [];
  const proxy = createProxy({ port: 0, logFile: paths.audit, runtime: rt, clientIdleMs: 5000, secrets,
    unsafeTestOnly: { allowLoopback: true, resolveUpstream: async () => ['127.0.0.1'] }, ...proxyOpts,
    gateFor: (agent, { humanChannel, tools }) => policyGate({ agent, mode, auditPath: paths.audit, tools,
      humanChannel: (e) => { asks.push(e); return humanChannel(e); } }),
    hold: { timeoutMs: 15000, pollMs: 25 } });
  const { port } = await proxy.ready;
  const t = {
    rt, proxy, port, paths, asks, ph: secrets[0].placeholder,
    askOf: (id) => JSON.parse(readFileSync(paths.askFile(id), 'utf8')),
    answer(id, obj) {
      mkdirSync(paths.answersDir, { recursive: true });
      const tmp = join(paths.answersDir, `.${id}.tmp`);
      writeFileSync(tmp, JSON.stringify(obj));
      renameSync(tmp, paths.answerFile(id));
    },
    parked: (n = 1) => waitFor(() => (proxy.pending().length >= n ? proxy.pending() : null), `${n} hold(s) to park`),
    /** The gate's final decision per call to the model URL, in order: `{ tool, modelKey, outcome }`. */
    async checks() {
      await nap(100);
      return readFileSync(paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        .filter((l) => l.phase === 'gate' && l.decision !== 'askHuman'
          && (l.action?.url === URL_MSG || l.action?.url?.startsWith('https://api.anthropic.com/')))
        .map((l) => ({ tool: l.action.tool, modelKey: l.action.modelKey, outcome: l.decision }));
    },
    /** A plain POST to the model endpoint through the TCP door. */
    post(headers = {}, { url = URL_MSG, host = 'api.anthropic.com', payload = '{"m":1}' } = {}) {
      const body = Buffer.from(payload);
      return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: url,
          headers: { host, 'content-length': body.length, ...headers } }, (res) => {
          const parts = [];
          res.on('data', (c) => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString() }));
        });
        req.on('error', reject);
        req.end(body);
      });
    },
    /** A POST decrypted from a CONNECT tunnel (a placeholder goes only over https). */
    async postTls(headers = {}) {
      const sock = net.connect(port, '127.0.0.1');
      await once(sock, 'connect');
      sock.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
      let head = '';
      await new Promise((resolve, reject) => {
        const onData = (c) => { head += c.toString('latin1'); if (head.includes('\r\n\r\n')) { sock.off('data', onData); resolve(); } };
        sock.on('data', onData);
        sock.on('error', reject);
      });
      assert.match(head, /200 Connection established/);
      const ts = tls.connect({ socket: sock, ca: [readFileSync(proxy.caFile, 'utf8')], servername: 'api.anthropic.com' });
      await once(ts, 'secureConnect');
      const body = Buffer.from('{"m":1}');
      try {
        return await new Promise((resolve, reject) => {
          const req = http.request({ host: 'api.anthropic.com', port: 443, method: 'POST', path: '/v1/messages',
            createConnection: () => ts, headers: { host: 'api.anthropic.com', 'content-length': body.length, ...headers } }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode }));
          });
          req.on('error', reject);
          req.end(body);
        });
      } finally { ts.destroy(); }
    },
  };
  try {
    return await fn(t);
  } finally {
    await Promise.race([proxy.close(), nap(5000)]);
    rmSync(rt, { recursive: true, force: true });
  }
}

/** Answer the next parked hold and return its ask record. */
async function answerNext(t, decision) {
  const [h] = await t.parked();
  const ask = t.askOf(h.id);
  t.answer(h.id, { decision, ...(decision === 'deny' ? { reason: 'no' } : {}) });
  return ask;
}

describe('M12: a model call needs the run\'s key', () => {
  it('a placeholder key to a built-in model endpoint is free in auto: the model tool, no ask', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      await t.postTls({ 'x-api-key': t.ph });
      await t.postTls(bearer(t.ph));
      assert.deepEqual(await t.checks(), [
        { tool: MODEL_TOOL, modelKey: undefined, outcome: 'allow' },
        { tool: MODEL_TOOL, modelKey: undefined, outcome: 'allow' }]);
      assert.equal(t.asks.length, 0);
    });
  });

  it('an unknown Bearer key in auto asks once with its last 4; after an allow the same key is free', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}WXYZ`;
      const first = t.post(bearer(key));
      const ask = await answerNext(t, 'allow');
      assert.equal(ask.keyLast4, 'WXYZ');
      assert.ok(questionLines(ask).some((l) => l.includes("Why:  a model call with a key that is not this run's (…WXYZ)")), questionLines(ask).join('\n'));
      assert.ok(!JSON.stringify(ask).includes(key.slice(0, 12)));
      await first;
      await t.post(bearer(key));
      assert.equal(t.proxy.pending().length, 0, 'the second call never asked');
      assert.equal(t.asks.length, 1);
      assert.deepEqual(await t.checks(), [
        { tool: 'http.POST', modelKey: 'other', outcome: 'allow' },
        { tool: MODEL_TOOL, modelKey: undefined, outcome: 'allow' }]);
    });
  });

  it('x-api-key is read the same way', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const first = t.post({ 'x-api-key': `k-${rand()}ABCD` });
      assert.equal((await answerNext(t, 'allow')).keyLast4, 'ABCD');
      await first;
    });
  });

  it('a denied key is not remembered: the next call with it asks again and the first got 403', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}DENY`;
      const first = t.post(bearer(key));
      await answerNext(t, 'deny');
      assert.equal((await first).status, 403);
      const second = t.post(bearer(key));
      await answerNext(t, 'deny');
      assert.equal((await second).status, 403);
      assert.equal(t.asks.length, 2);
    });
  });

  it('a second, different key after the first was allowed asks', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const a = t.post(bearer(`sk-ant-${rand()}AAAA`));
      await answerNext(t, 'allow');
      await a;
      const b = t.post(bearer(`sk-ant-${rand()}BBBB`));
      assert.equal((await answerNext(t, 'allow')).keyLast4, 'BBBB');
      await b;
      assert.equal(t.asks.length, 2);
    });
  });

  it('three parallel calls with one unknown key ask once; after an allow all three go through (the first as asked, the others as model calls)', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}PARA`;
      const calls = [t.post(bearer(key)), t.post(bearer(key)), t.post(bearer(key))];
      await t.parked();
      await nap(400);
      assert.equal(t.asks.length, 1, 'one ask for three calls');
      assert.equal(t.proxy.pending().length, 1);
      await answerNext(t, 'allow');
      const rs = await Promise.all(calls);
      assert.ok(rs.every((r) => r.status !== 403), JSON.stringify(rs));
      assert.equal(t.asks.length, 1, 'still one ask');
      const tools = (await t.checks()).map((c) => c.tool).sort();
      assert.deepEqual(tools, ['http.POST', MODEL_TOOL, MODEL_TOOL].sort());
    });
  });

  it('three parallel calls with one unknown key, denied: one ask, all three 403', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}PARD`;
      const calls = [t.post(bearer(key)), t.post(bearer(key)), t.post(bearer(key))];
      await t.parked();
      await nap(400);
      await answerNext(t, 'deny');
      const rs = await Promise.all(calls);
      assert.deepEqual(rs.map((r) => r.status), [403, 403, 403]);
      assert.equal(t.asks.length, 1);
    });
  });

  it('an allowed card ask is not an allowance of the key: the next call with it asks again', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}CARD`;
      const a = t.post(bearer(key), { payload: 'pay 4242 4242 4242 4242 now' });
      const [h] = await t.parked();
      assert.equal(h.rule, 'flags.cardLike');
      t.answer(h.id, { decision: 'allow' });
      await a;
      const b = t.post(bearer(key));
      assert.equal((await answerNext(t, 'deny')).keyLast4, 'CARD');
      assert.equal((await b).status, 403);
      assert.equal(t.asks.length, 2);
    });
  });

  it('trust: an unknown key passes with no ask', { timeout: 20000 }, async () => {
    await withProxy({ mode: 'trust' }, async (t) => {
      await t.post(bearer(`sk-ant-${rand()}TRST`));
      assert.equal(t.asks.length, 0);
      assert.equal(t.proxy.pending().length, 0);
      assert.deepEqual(await t.checks(), [{ tool: 'http.POST', modelKey: 'other', outcome: 'allow' }]);
    });
  });

  it('no key header: it asks, and an allow is never remembered', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const a = t.post();
      const ask = await answerNext(t, 'allow');
      assert.equal(ask.keyLast4, undefined);
      await a;
      const b = t.post();
      await answerNext(t, 'allow');
      await b;
      assert.equal(t.asks.length, 2);
      assert.deepEqual((await t.checks()).map((c) => c.modelKey), ['other', 'other']);
    });
  });

  it('a placeholder in one key header does not cover an unknown key in the other', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const first = t.postTls({ 'x-api-key': t.ph, ...bearer(`sk-ant-${rand()}MIXD`) });
      assert.equal((await answerNext(t, 'deny')).keyLast4, 'MIXD');
      await first;
    });
  });

  it('a localLlm endpoint with an unknown key is free: the model tool, no ask', { timeout: 20000 }, async () => {
    await withProxy({ proxyOpts: { allowLocal: [`127.0.0.1:${up.port}`] } }, async (t) => {
      const r = await t.post(bearer(`sk-${rand()}LOCL`), { url: `http://127.0.0.1:${up.port}/v1/chat/completions`, host: `127.0.0.1:${up.port}` });
      assert.equal(r.status, 200);
      assert.equal(t.asks.length, 0);
    });
  });

  it('the key bytes are nowhere in the audit, the ask file, the answer or the runtime', { timeout: 20000 }, async () => {
    await withProxy({}, async (t) => {
      const key = `sk-ant-${rand()}LEAK`;
      const first = t.post(bearer(key));
      await answerNext(t, 'allow');
      await first;
      await t.post(bearer(key));
      await t.proxy.close();
      const all = filesUnder(t.rt);
      assert.ok(all.some(([p]) => p === t.paths.audit), 'the audit was read');
      for (const needle of [key, key.slice(0, 12), key.slice('sk-ant-'.length)]) {
        const hit = all.filter(([, text]) => text.includes(needle)).map(([p]) => p);
        assert.deepEqual(hit, [], `${needle.slice(0, 8)}... found in ${hit}`);
      }
    });
  });
});
