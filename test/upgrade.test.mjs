// Upgrade and CONNECT inside a tunnel: refused at once with a 403 and a reason, in every
// mode, never resolved, gated or dialed. Real proxy, real sockets, async clients only.
// A recording upstream proves nothing was dialed.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from '../src/proxy.js';
import { gateFor as policyGate, MODES } from '../src/policy.js';
import { runtimePaths } from '../src/runtime.js';

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

/** A TCP server that counts connections and drops each one: anything dialed shows up as a count. */
let dialed = 0;
let upstream;
before(async () => {
  upstream = net.createServer((s) => { dialed += 1; s.destroy(); });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});
after(async () => { await new Promise((r) => { upstream.close(r); upstream.closeAllConnections?.(); }); });

async function withProxy(mode, fn) {
  const rt = mkdtempSync(join(tmpdir(), 'bb-upg-'));
  const paths = runtimePaths(rt);
  const proxy = createProxy({ port: 0, logFile: paths.audit, runtime: rt, clientIdleMs: 5000,
    unsafeTestOnly: { allowLoopback: true },
    gateFor: (agent, { humanChannel, tools }) => policyGate({ agent, mode, auditPath: paths.audit, humanChannel, tools }),
    hold: { timeoutMs: 15000, pollMs: 25 } });
  const { port } = await proxy.ready;
  dialed = 0;
  try {
    return await fn({ port, proxy, paths });
  } finally {
    await Promise.race([proxy.close(), nap(5000)]);
    rmSync(rt, { recursive: true, force: true });
  }
}

/** Read a socket to its end (or `ms`); the text and how long it took. */
async function readAll(sock, ms = 4000) {
  const t0 = Date.now();
  const parts = [];
  sock.on('data', (c) => parts.push(c));
  sock.on('error', () => {});
  await Promise.race([once(sock, 'close').catch(() => {}), nap(ms)]);
  const text = Buffer.concat(parts).toString('latin1');
  sock.destroy();
  return { text, ms: Date.now() - t0, status: parseInt(text.split(' ')[1], 10), body: text.split('\r\n\r\n')[1] ?? '' };
}

const UPGRADE = (target, host) => `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\n`
  + 'Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n';

/** CONNECT through the front door to the upstream; resolves with the socket once the 200 head is read. */
async function tunnel(port) {
  const target = `127.0.0.1:${upstream.address().port}`;
  const sock = net.connect(port, '127.0.0.1');
  await once(sock, 'connect');
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  let head = '';
  await new Promise((resolve, reject) => {
    const onData = (c) => { head += c.toString('latin1'); if (head.includes('\r\n\r\n')) { sock.off('data', onData); resolve(); } };
    sock.on('data', onData);
    sock.on('error', reject);
  });
  assert.match(head, /200 Connection established/);
  return sock;
}

/** The tunnel wrapped in TLS, terminated by the proxy's own CA. */
async function tlsTunnel(t) {
  const sock = await tunnel(t.port);
  const ts = tls.connect({ socket: sock, ca: [readFileSync(t.proxy.caFile, 'utf8')], servername: '127.0.0.1' });
  await once(ts, 'secureConnect');
  return ts;
}

describe('an upgrade is refused at once', () => {
  for (const mode of MODES) {
    it(`${mode}: a WebSocket upgrade as a plain proxy request is 403 denied: upgrade, never dialed`, { timeout: 15000 }, async () => {
      await withProxy(mode, async (t) => {
        const host = `127.0.0.1:${upstream.address().port}`;
        const sock = net.connect(t.port, '127.0.0.1');
        await once(sock, 'connect');
        sock.write(UPGRADE(`http://${host}/ws`, host));
        const r = await readAll(sock);
        assert.equal(r.status, 403, r.text);
        assert.equal(r.body.trim(), 'denied: upgrade');
        assert.ok(r.ms < 2000, `replied in ${r.ms} ms`);
        assert.equal(dialed, 0, 'nothing is dialed');
        assert.equal(t.proxy.pending().length, 0, 'nothing is asked');
      });
    });
  }

  it('a WebSocket upgrade inside a TLS tunnel is 403 denied: upgrade, never dialed', { timeout: 15000 }, async () => {
    await withProxy('trust', async (t) => {
      const ts = await tlsTunnel(t);
      ts.write(UPGRADE('/ws', `127.0.0.1:${upstream.address().port}`));
      const r = await readAll(ts);
      assert.equal(r.status, 403, r.text);
      assert.equal(r.body.trim(), 'denied: upgrade');
      assert.ok(r.ms < 2000, `replied in ${r.ms} ms`);
      assert.equal(dialed, 0, 'the tunnel opened no upstream connection for it');
    });
  });

  it('the refusal is one proxy log line with the agent and target, and no header', { timeout: 15000 }, async () => {
    await withProxy('trust', async (t) => {
      const host = `127.0.0.1:${upstream.address().port}`;
      const sock = net.connect(t.port, '127.0.0.1');
      await once(sock, 'connect');
      sock.write(UPGRADE(`http://${host}/ws`, host).replace('Sec-WebSocket-Key: ', 'Sec-WebSocket-Key: SECRETHEADER'));
      await readAll(sock);
      await t.proxy.close();
      const lines = readFileSync(t.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const mine = lines.filter((l) => JSON.stringify(l).includes('denied: upgrade'));
      assert.equal(mine.length, 1, JSON.stringify(mine));
      assert.ok(JSON.stringify(mine[0]).includes(`${host}/ws`), 'the target is logged');
      assert.equal(mine[0].meta.method, 'GET', 'the upgrade request\'s method is logged');
      assert.ok(!JSON.stringify(lines).includes('SECRETHEADER'), 'no header value is logged');
    });
  });
});

describe('a CONNECT inside a tunnel is refused at once', () => {
  it('inside a plain tunnel: 403 denied: connect', { timeout: 15000 }, async () => {
    await withProxy('trust', async (t) => {
      const sock = await tunnel(t.port);
      sock.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
      const r = await readAll(sock);
      assert.equal(r.status, 403, JSON.stringify(r.text));
      assert.equal(r.body.trim(), 'denied: connect');
      assert.ok(r.ms < 2000, `replied in ${r.ms} ms`);
      await t.proxy.close();
      const mine = readFileSync(t.paths.audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        .filter((l) => JSON.stringify(l).includes('denied: connect'));
      assert.equal(mine.length, 1, JSON.stringify(mine));
      assert.equal(mine[0].meta.method, 'CONNECT', 'the inner CONNECT\'s method is logged');
    });
  });

  it('inside a TLS tunnel: 403 denied: connect', { timeout: 15000 }, async () => {
    await withProxy('trust', async (t) => {
      const ts = await tlsTunnel(t);
      ts.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
      const r = await readAll(ts);
      assert.equal(r.status, 403, JSON.stringify(r.text));
      assert.equal(r.body.trim(), 'denied: connect');
      assert.ok(r.ms < 2000, `replied in ${r.ms} ms`);
    });
  });
});
