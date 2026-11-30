// Proxy tests: the M1 matrix (positives + negatives) and M2 holds, against
// createProxy(). Fixtures are in-process (test/fixtures/): nothing imports
// poc/, no fixed ports, no sleeps for readiness — every client is async, so
// the in-process proxy can always answer.
//
// test/setup-env.mjs (via --import) already dropped the sandbox's egress proxy
// vars before `node:http` snapshotted them; repeat here so curl children
// inherit a clean env on direct single-file runs too.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCb, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, existsSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import http from 'node:http';
import os from 'node:os';
import { createProxy } from '../src/proxy.js';
import { denyReasonForIp } from '../src/wall.js';
import { ensureCA, certFor } from '../src/certs.js';
import { startHttps, startHttp } from './fixtures/upstream.mjs';
import { pathGate } from './fixtures/gates.mjs';

const execA = promisify(execFileCb);

let RT, CA_PEM, CA, tlsUp, plainUp, proxy, PORT, PROXY;
const kids = [];

function curl(...args) {
  return execA('curl', ['-s', '--max-time', '8', '-x', PROXY, ...args],
    { encoding: 'latin1' });
}
function log() { return readFileSync(join(RT, 'mitm.log'), 'latin1'); }

// The audit log is a write stream: poll until the line lands, never assume.
async function waitLog(re, what) {
  await waitFor(() => re.test(log()), `log to show ${what}`);
}

// Poll until cond() is truthy; the timeout message says what was awaited.
async function waitFor(cond, what, timeoutMs = 10000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function canUnix() {
  return new Promise((resolve) => {
    const p = join(tmpdir(), `bb-probe-${process.pid}.sock`);
    const s = net.createServer();
    s.on('error', () => resolve(false));
    s.listen(p, () => s.close(() => { try { rmSync(p); } catch {} resolve(true); }));
  });
}
const UNIX_OK = await canUnix();

// CONNECT through the proxy, then wrap the tunnel in TLS. In-process, so no
// sync-child deadlock is possible.
async function connectTunnel(target) {
  const sock = net.connect(PORT, '127.0.0.1');
  await once(sock, 'connect');
  sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  let head = '';
  await new Promise((resolve, reject) => {
    const onData = (c) => {
      head += c.toString('latin1');
      if (head.includes('\r\n\r\n')) { sock.removeListener('data', onData); resolve(); }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
  assert.match(head, /200 Connection established/);
  const host = target.split(':')[0];
  const t = tls.connect({ socket: sock, ca: [CA_PEM], servername: host });
  await once(t, 'secureConnect');
  return t;
}

// Read exactly one framed response (content-length), or to EOF when the
// server closes (close-delimited). Leaves the socket open for reuse.
function readOneResponse(sock) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      const head = buf.subarray(0, i).toString('latin1');
      const status = parseInt(head.split(' ')[1], 10);
      const m = head.toLowerCase().match(/content-length:\s*(\d+)/);
      if (m) {
        const n = i + 4 + parseInt(m[1], 10);
        if (buf.length < n) return;
        sock.removeListener('data', onData);
        resolve({ status, head, body: buf.subarray(i + 4, n).toString('latin1') });
      } else if (/connection:\s*close/i.test(head)) {
        // Close-delimited: keep reading until EOF.
        const saved = buf.subarray(i + 4);
        const parts = [saved];
        sock.removeListener('data', onData);
        sock.on('data', (c2) => parts.push(c2));
        sock.once('close', () => resolve({ status, head, body: Buffer.concat(parts).toString('latin1') }));
      } else {
        sock.removeListener('data', onData);
        reject(new Error(`unframed head without close: ${head.split('\r\n')[0]}`));
      }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

before(async () => {
  RT = mkdtempSync(join(tmpdir(), 'bb-p-'));
  await ensureCA(join(RT, 'certs'));
  const kc = await certFor(join(RT, 'certs'), '127.0.0.1');
  CA = join(RT, 'certs', 'ca.pem');
  CA_PEM = readFileSync(CA, 'utf8');
  tlsUp = await startHttps(kc);
  plainUp = await startHttp();
  // allowLoopback is the TEST-ONLY opt-in: fixtures listen on 127.0.0.1,
  // which the default wall denies (see 'loopback wall' below).
  proxy = createProxy({ port: 0,
    logFile: join(RT, 'mitm.log'), upstreamCa: CA, runtime: RT,
    clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true } });
  ({ port: PORT } = await proxy.ready);
  PROXY = `http://127.0.0.1:${PORT}`;
});

after(async () => {
  try {
    for (const k of kids) { try { k.kill('SIGKILL'); } catch {} }
    await proxy?.close();
    await tlsUp?.close();
    await plainUp?.close();
  } finally {
    if (RT) rmSync(RT, { recursive: true, force: true });
  }
});

describe('positives', () => {
  it('curl GET+POST with wire bodies', async () => {
    const g = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      `${tlsUp.url}?m=curl`);
    assert.equal(g.stdout, '200');
    const p = await curl('--cacert', CA, '--data', 'client=curl&marker=M1CURL',
      `${tlsUp.url}?m=curl`);
    assert.match(p.stdout, /M1CURL/);
    await waitLog(/m=curl/, 'm=curl');
  });

  it('node client through the CONNECT tunnel', async () => {
    const t = await connectTunnel(`127.0.0.1:${tlsUp.port}`);
    try {
      const body = 'marker=M1NODE';
      t.write(`POST /?m=node HTTP/1.1\r\nHost: 127.0.0.1:${tlsUp.port}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
      const r = await readOneResponse(t);
      assert.equal(r.status, 200);
      assert.match(r.body, /M1NODE/);
    } finally {
      t.destroy();
    }
    await waitLog(/m=node/, 'm=node');
  });

  // The first bytes of a tunnel may ride in the same write as the CONNECT head.
  // A Duplex glues the head to the client's first write (the TLS ClientHello) and
  // strips the proxy's 200 from what it reads, so tls.connect sees a plain pipe.
  // With `gapMs` the hello goes out as its own write that long after the head,
  // before the 200 can have been read.
  function coalescedTunnel(target, { port = PORT, gapMs = 0 } = {}) {
    const raw = net.connect(port, '127.0.0.1');
    const head = Buffer.from(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    let sent = false;
    let acc = Buffer.alloc(0);
    let open = false;
    const d = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        if (sent) { raw.write(chunk, cb); return; }
        sent = true;
        if (!gapMs) { raw.write(Buffer.concat([head, chunk]), cb); return; }
        raw.write(head);
        setTimeout(() => raw.write(chunk, cb), gapMs);
      },
      final(cb) { raw.end(); cb(); },
      destroy(e, cb) { raw.destroy(); cb(e); },
    });
    raw.on('data', (c) => {
      if (open) { d.push(c); return; }
      acc = Buffer.concat([acc, c]);
      const i = acc.indexOf('\r\n\r\n');
      if (i < 0) return;
      assert.match(acc.subarray(0, i).toString('latin1'), /200 Connection established/);
      open = true;
      if (acc.length > i + 4) d.push(acc.subarray(i + 4));
    });
    raw.on('end', () => d.push(null));
    raw.on('error', (e) => d.destroy(e));
    return d;
  }

  it('a TLS ClientHello in the same write as CONNECT still gets its ServerHello', { timeout: 15000 }, async () => {
    const t = tls.connect({ socket: coalescedTunnel(`127.0.0.1:${tlsUp.port}`), ca: [CA_PEM], servername: '127.0.0.1' });
    const timer = setTimeout(() => t.destroy(new Error('no handshake in 8s (ServerHello lost)')), 8000);
    try {
      await once(t, 'secureConnect');
      t.write(`GET /?m=coalesced HTTP/1.1\r\nHost: 127.0.0.1:${tlsUp.port}\r\nConnection: close\r\n\r\n`);
      const r = await readOneResponse(t);
      assert.equal(r.status, 200);
      assert.equal(r.body, 'local-ok');
    } finally {
      clearTimeout(timer);
      t.destroy();
    }
  });

  it('a ClientHello sent while the proxy is still checking the destination is not lost', { timeout: 20000 }, async () => {
    // A resolver that takes 300 ms keeps handleConnect awaiting checkUpstream; the hello
    // lands 50 ms after the head, with no data listener on the socket.
    const rt = mkdtempSync(join(tmpdir(), 'bb-slowc-'));
    const slow = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), runtime: rt, clientIdleMs: 1000,
      unsafeTestOnly: { allowLoopback: true, resolveUpstream: () => new Promise((r) => setTimeout(() => r(['127.0.0.1']), 300)) } });
    try {
      const { port } = await slow.ready;
      const ca = readFileSync(slow.caFile, 'utf8');
      const one = async () => {
        const t = tls.connect({ socket: coalescedTunnel(`slow.test:${tlsUp.port}`, { port, gapMs: 50 }), ca: [ca], servername: 'slow.test' });
        const timer = setTimeout(() => t.destroy(new Error('no handshake in 8s (ServerHello lost)')), 8000);
        try { await once(t, 'secureConnect'); } finally { clearTimeout(timer); t.destroy(); }
      };
      await Promise.all([one(), one(), one()]);
    } finally {
      await slow.close();
      rmSync(rt, { recursive: true, force: true });
    }
  });

  // Guards the plain path only (bytes after the CONNECT head are unshifted and the socket resumed);
  // the pause that protects a TLS tunnel's first bytes is guarded by the two TLS tests above.
  it('a plain HTTP request pipelined in the same write as CONNECT is answered', { timeout: 15000 }, async () => {
    const target = `127.0.0.1:${plainUp.port}`;
    const sock = net.connect(PORT, '127.0.0.1');
    await once(sock, 'connect');
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\nGET /?m=pipelined HTTP/1.1\r\nHost: ${target}\r\nConnection: close\r\n\r\n`);
    let got = '';
    const timer = setTimeout(() => sock.destroy(), 8000);
    sock.on('data', (c) => { got += c.toString('latin1'); });
    await once(sock, 'close');
    clearTimeout(timer);
    assert.match(got, /^HTTP\/1\.1 200 Connection established/);
    assert.match(got, /HTTP\/1\.1 200 OK[\s\S]*local-ok/);
  });

  it('HEAD answers from headers, no 6s body wait', async () => {
    const t0 = Date.now();
    const r = await curl('--cacert', CA, '-I', `${tlsUp.url}?m=head`);
    const ms = Date.now() - t0;
    assert.match(r.stdout, /^HTTP\/1\.1 200/m);
    assert.ok(ms < 5000, `HEAD took ${ms}ms`);
  });

  it('204 and 304 pass through with no body', async () => {
    const n4 = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      `${tlsUp.url}204`);
    assert.equal(n4.stdout, '204');
    const n3 = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      `${tlsUp.url}304`);
    assert.equal(n3.stdout, '304');
  });

  it('chunked response arrives intact', async () => {
    const body = await curl('--cacert', CA, `${tlsUp.url}chunked`);
    assert.equal(body.stdout, 'chunk-one-chunk-two');
  });

  it('close-delimited response passes through (stdlib reads to EOF)', async () => {
    const body = await curl('--cacert', CA, `${tlsUp.url}close`);
    assert.equal(body.stdout, 'close-delimited');
  });

  it('slow upstream (2.5s) is not killed by the 1s client-idle timer', async () => {
    const t0 = Date.now();
    const r = await execA('curl', ['-s', '--max-time', '10', '-x', PROXY,
      '--cacert', CA, `${tlsUp.url}slow?ms=2500`], { encoding: 'latin1' });
    assert.equal(r.stdout, 'slow-ok');
    assert.ok(Date.now() - t0 >= 2500, 'upstream must actually have been slow');
  });

  it('TLS tunnel stays up for a second request', async () => {
    const t = await connectTunnel(`127.0.0.1:${tlsUp.port}`);
    try {
      for (const m of ['keep1', 'keep2']) {
        t.write(`GET /?m=${m} HTTP/1.1\r\nHost: 127.0.0.1:${tlsUp.port}\r\nContent-Length: 0\r\n\r\n`);
        const r = await readOneResponse(t);
        assert.equal(r.status, 200);
        assert.equal(r.body, 'local-ok');
      }
    } finally {
      t.destroy();
    }
    await waitLog(/m=keep2/, 'm=keep2');
  });

  it('plain HTTP GET+POST through the same handler', async () => {
    const g = await curl(`${plainUp.url}?m=plain`);
    assert.equal(g.stdout, 'local-ok');
    const p = await curl('--data', 'marker=M1PLAIN', `${plainUp.url}?m=plain`);
    assert.match(p.stdout, /M1PLAIN/);
  });

  it('plain-HTTP keep-alive: second request on one connection is answered', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (const m of ['pk1', 'pk2']) {
        const r = await new Promise((resolve, reject) => {
          const req = http.request({
            host: '127.0.0.1', port: PORT, agent,
            path: `${plainUp.url}?m=${m}`, method: 'GET',
          }, (res) => {
            let out = '';
            res.on('data', (c) => { out += c; });
            res.on('end', () => resolve({ status: res.statusCode, body: out }));
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(r.status, 200);
        assert.equal(r.body, 'local-ok');
      }
    } finally {
      agent.destroy();
    }
    await waitLog(/m=pk2/, 'm=pk2');
  });
});

describe('negatives', () => {
  it('unresolvable names fail closed at the door (403, never dialed)', async () => {
    const head = await new Promise((resolve, reject) => {
      const s = net.connect(PORT, '127.0.0.1');
      let out = '';
      s.on('connect', () => s.write('CONNECT minted.invalid:443 HTTP/1.1\r\nHost: minted.invalid\r\n\r\n'));
      s.on('data', (c) => {
        out += c.toString('latin1');
        if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out); }
      });
      s.on('error', reject);
      setTimeout(() => { s.destroy(); reject(new Error('unresolvable deny took too long')); }, 5000);
    });
    assert.match(head, /^HTTP\/1\.1 403 /m);
    assert.match(head, /unresolvable upstream denied: minted\.invalid/);
  });

  it('certs are minted on demand (no pre-made certs needed)', async () => {
    const kc = await certFor(join(RT, 'certs'), 'minted.invalid');
    assert.ok(kc.key.length > 0 && kc.cert.length > 0);
  });

  it('a CONNECT client that sends nothing after the 200 is closed after clientIdleMs', { timeout: 15000 }, async () => {
    const rt = mkdtempSync(join(tmpdir(), 'bb-idle-'));
    const p = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), runtime: rt, clientIdleMs: 300,
      unsafeTestOnly: { allowLoopback: true } });
    try {
      const { port } = await p.ready;
      const target = `127.0.0.1:${plainUp.port}`;
      const sock = net.connect(port, '127.0.0.1');
      sock.on('error', () => {});
      await once(sock, 'connect');
      sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      let head = '';
      await new Promise((resolve) => {
        const onData = (c) => { head += c.toString('latin1'); if (head.includes('\r\n\r\n')) { sock.off('data', onData); resolve(); } };
        sock.on('data', onData);
      });
      assert.match(head, /200 Connection established/);
      const t0 = Date.now();
      const closed = await Promise.race([
        once(sock, 'close').then(() => true),
        new Promise((r) => setTimeout(() => r(false), 3000)),
      ]);
      sock.destroy();
      assert.ok(closed, 'the proxy kept a silent tunnel open past 3 s');
      assert.ok(Date.now() - t0 < 3000);
    } finally {
      await p.close();
      rmSync(rt, { recursive: true, force: true });
    }
  });

  // Own proxy + runtime, so the certs dir holds only what these tunnels mint.
  async function withOwnProxy(fn) {
    const rt = mkdtempSync(join(tmpdir(), 'bb-pc-'));
    const p = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), upstreamCa: CA, runtime: rt,
      clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true } });
    const { port } = await p.ready;
    try { await fn(rt, port); } finally {
      await p.close();
      rmSync(rt, { recursive: true, force: true });
    }
  }
  const tunnelRaw = (port, target, send) => new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    s.on('connect', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    s.on('data', (c) => {
      const first = out === '';
      out += c.toString('latin1');
      if (first && out.includes('\r\n\r\n') && send) s.write(send);
    });
    s.on('close', () => { clearTimeout(t); resolve(out); });
    s.on('error', reject);
    const t = setTimeout(() => { s.destroy(); reject(new Error('tunnel did not finish')); }, 5000);
  });

  it('a plain-HTTP tunnel mints no cert', { timeout: 20000 }, async () => {
    await withOwnProxy(async (rt, port) => {
      const out = await tunnelRaw(port, `127.0.0.1:${plainUp.port}`,
        `GET /?m=nocert HTTP/1.1\r\nHost: 127.0.0.1:${plainUp.port}\r\nConnection: close\r\n\r\n`);
      assert.match(out, /^HTTP\/1\.1 200 Connection established/);
      assert.match(out, /local-ok/, 'the plain request was answered');
      assert.deepEqual(readdirSync(join(rt, 'certs')).filter((f) => f.startsWith('127.0.0.1')), []);
    });
  });

  it('a TLS tunnel whose cert cannot be minted is closed and logged as a 502 deny', { timeout: 20000 }, async () => {
    await withOwnProxy(async (rt, port) => {
      // A file where the dir was: the mint fails with EEXIST (mkdirSync of a file path) for any uid (a 0500 dir would not stop root).
      rmSync(join(rt, 'certs'), { recursive: true });
      writeFileSync(join(rt, 'certs'), '');
      const out = await tunnelRaw(port, `127.0.0.1:${tlsUp.port}`, Buffer.from([0x16, 0x03, 0x01, 0x00, 0x00]));
      assert.match(out, /^HTTP\/1\.1 200 Connection established\r\n\r\n$/, 'the 200 went out, then the close');
      await waitFor(() => /"code":502[^\n]*no cert for 127\.0\.0\.1/.test(readFileSync(join(rt, 'mitm.log'), 'latin1')),
        'the 502 deny line for the failed mint');
    });
  });

  it('upstream with an unknown-CA cert is 502 and never forwarded', async () => {
    // The proxy re-encrypts toward the real server, so it must verify like
    // a client: default trust (system roots + upstreamCa) only. This locks
    // in that no `rejectUnauthorized: false` ever sneaks in for a fixture.
    const dir = mkdtempSync(join(tmpdir(), 'bb-rogue-'));
    let rogue = null;
    try {
      await execA('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
        '-days', '1', '-subj', '/CN=rogue', '-addext', 'subjectAltName=IP:127.0.0.1']);
      rogue = await startHttps({ key: readFileSync(join(dir, 'key.pem')),
        cert: readFileSync(join(dir, 'cert.pem')) });
      const before = rogue.hits.get('/') ?? 0;
      const r = await curl('--cacert', CA, `${rogue.url}?m=rogue`);
      assert.match(r.stdout, /upstream 127\.0\.0\.1 failed/);
      assert.equal(rogue.hits.get('/') ?? 0, before, 'rejected TLS must never reach the upstream handler');
    } finally {
      await rogue?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('malformed inputs are loud 400s, never silence', async () => {
    const connectHead = await new Promise((resolve, reject) => {
      const s = net.connect(PORT, '127.0.0.1');
      let out = '';
      s.on('connect', () => s.write('CONNECT !!bad!! HTTP/1.1\r\nHost: x\r\n\r\n'));
      s.on('data', (c) => {
        out += c.toString('latin1');
        if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out); }
      });
      s.on('error', reject);
      setTimeout(() => { s.destroy(); reject(new Error('bad CONNECT line took too long')); }, 3000);
    });
    assert.match(connectHead, /^HTTP\/1\.1 400 /m);
    assert.match(connectHead, /bad connect line/);
    const badTarget = await new Promise((resolve, reject) => {
      const s = net.connect(PORT, '127.0.0.1');
      let buf = Buffer.alloc(0);
      s.on('connect', () => s.write('GET http:// HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
      s.on('data', (c) => { buf = Buffer.concat([buf, c]); });
      s.on('close', () => resolve(buf.toString('latin1')));
      s.on('error', reject);
      setTimeout(() => reject(new Error('bad target took too long')), 3000);
    });
    assert.match(badTarget, /^HTTP\/1\.1 400 /m);
    assert.match(badTarget, /bad request target/);
  });

  it('dead upstream is 502 with reason', async () => {
    const code = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      'https://127.0.0.1:9/');
    assert.equal(code.stdout, '502');
    await waitLog(/upstream 127\.0\.0\.1 failed/, 'dead-upstream 502');
  });

  it('a failed upstream writes exactly one deny line', async () => {
    // A free port with nothing listening: the dial is refused, `fail` answers.
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const dead = srv.address().port;
    await new Promise((r) => srv.close(r));
    const code = await curl('-o', '/dev/null', '-w', '%{http_code}', `http://127.0.0.1:${dead}/one-deny`);
    assert.equal(code.stdout, '502');
    const denyLines = () => log().split('\n').filter((l) => l.includes('"verdict":"deny"') && l.includes(`:${dead}`));
    await waitFor(() => denyLines().length > 0, 'a deny line for the dead upstream');
    const denies = denyLines();
    assert.equal(denies.length, 1, denies.join('\n'));
  });

  it('client without CA fails with exit 60, not silence', async () => {
    const err = await curl(`${tlsUp.url}?m=nocA`).then(
      () => null, (e) => e);
    assert.ok(err, 'curl without --cacert must fail');
    assert.equal(err.code, 60, `expected curl exit 60, got ${err.code}: ${err.stderr}`);
    // And the proxy is still up — the failure was verification, not outage.
    const g = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      `${tlsUp.url}?m=after-noca`);
    assert.equal(g.stdout, '200');
  });

  it('second proxy on the same port rejects ready, never crashes', async () => {
    // Own runtime: one proxy per runtime, so the port conflict is what
    // rejects `ready` here (the claim on a fresh runtime succeeds).
    const drt = mkdtempSync(join(tmpdir(), 'bb-dup-'));
    try {
      const dup = createProxy({ port: PORT,
        logFile: join(drt, 'mitm.log'), upstreamCa: CA, runtime: drt });
      await assert.rejects(dup.ready, /EADDRINUSE/);
      await dup.close();
    } finally {
      rmSync(drt, { recursive: true, force: true });
    }
    // Original still serves.
    const g = await curl('--cacert', CA, '-o', '/dev/null', '-w', '%{http_code}',
      `${tlsUp.url}?m=after-dup`);
    assert.equal(g.stdout, '200');
  });

  it('binds 127.0.0.1 only', async (t) => {
    let ifs = [];
    try { ifs = Object.values(os.networkInterfaces()).flat(); }
    catch { t.skip('interface list blocked here; binding is 127.0.0.1 by construction'); return; }
    const ext = ifs.find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (!ext) {
      t.skip('no external interface in this netns; binding is 127.0.0.1 by construction');
      return;
    }
    await assert.rejects(
      new Promise((resolve, reject) => {
        const s = net.connect(PORT, ext);
        s.on('connect', () => { s.destroy(); resolve(); });
        s.on('error', reject);
      }),
      /ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT/);
  });

  it('per-agent unix socket carries identity, via socat bridge',
    { skip: UNIX_OK ? false : 'unix socket bind blocked here; run in a real shell or CI' }, async () => {
    const sockPath = proxy.addAgent('a1');
    assert.equal(sockPath, join(RT, 'socks', 'a1.sock'));
    // Free-port probe, then bridge TCP -> unix exactly like the launcher does.
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const bridgePort = probe.address().port;
    await new Promise((r) => probe.close(r));
    const bridge = spawn('socat',
      [`TCP-LISTEN:${bridgePort},bind=127.0.0.1,reuseaddr,fork`, `UNIX-CONNECT:${sockPath}`],
      { stdio: 'ignore' });
    kids.push(bridge);
    try {
      // Readiness: a CONNECT through the bridge gets a (502) answer.
      await waitFor(async () => {
        try {
          const p = await execA('curl', ['-s', '--max-time', '3', '-x',
            `http://127.0.0.1:${bridgePort}`, '--cacert', CA,
            'https://127.0.0.1:9/'], { encoding: 'latin1' });
          return /upstream 127\.0\.0\.1 failed/.test(p.stdout);
        } catch { return false; }
      }, 'socat bridge to answer');
      const r = await execA('curl', ['-s', '--max-time', '8', '-x',
        `http://127.0.0.1:${bridgePort}`, '--cacert', CA, `${tlsUp.url}?m=agent`],
        { encoding: 'latin1' });
      assert.equal(r.stdout, 'local-ok');
      await waitLog(/"agent":"a1"/, 'log line naming agent a1');
    } finally {
      bridge.kill('SIGKILL');
      kids.splice(kids.indexOf(bridge), 1);
      proxy.removeAgent('a1');
    }
  });
});

describe('one MITM TLS context per host', () => {
  // Counts the proxy's own context builds: calls carrying a server cert. The
  // proxy's `tls` is this same module object, so wrapping the property sees
  // the explicit call and Node's internal one from `new TLSSocket({key, cert})`.
  // Client-side and upstream builds pass no `cert` and are not counted.
  async function withCounter(fn) {
    const orig = tls.createSecureContext;
    let n = 0;
    tls.createSecureContext = function (o, ...rest) { if (o && o.cert) n++; return orig.call(this, o, ...rest); };
    try { await fn(() => n); } finally { tls.createSecureContext = orig; }
  }
  async function ownProxy(fn, extra = {}) {
    const rt = mkdtempSync(join(tmpdir(), 'bb-pm-'));
    const p = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), upstreamCa: CA, runtime: rt,
      clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true, ...extra } });
    const { port } = await p.ready;
    try { await fn(rt, port); } finally {
      await p.close();
      rmSync(join(rt, 'certs'), { recursive: true, force: true });
      rmSync(rt, { recursive: true, force: true });
    }
  }
  // CONNECT to `target` through `port`, then a TLS handshake naming `host`. Returns the TLS socket.
  async function tunnelTo(port, target, host, opts) {
    const sock = net.connect(port, '127.0.0.1');
    await once(sock, 'connect');
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    let head = '';
    await new Promise((resolve, reject) => {
      const onData = (c) => {
        head += c.toString('latin1');
        if (head.includes('\r\n\r\n')) { sock.removeListener('data', onData); resolve(); }
      };
      sock.on('data', onData);
      sock.on('error', reject);
    });
    assert.match(head, /200 Connection established/);
    const t = tls.connect({ socket: sock, servername: host, ...opts });
    await once(t, 'secureConnect');
    return t;
  }

  it('five tunnels to one host build one context, a second host one more; each cert is valid for its host',
    { timeout: 30000 }, async () => {
      await ownProxy(async (rt, port) => {
        // This proxy has its own CA (made at ready); the client context is built before the counter.
        const ca = tls.createSecureContext({ ca: [readFileSync(join(rt, 'certs', 'ca.pem'), 'utf8')] });
        await withCounter(async (count) => {
          const c0 = count();
          for (let i = 0; i < 5; i++) {
            const t = await tunnelTo(port, `127.0.0.1:${tlsUp.port}`, '127.0.0.1', { secureContext: ca });
            // T2: the handshake verified the proxy CA and the name (rejectUnauthorized is the default).
            assert.equal(t.authorized, true, `tunnel ${i} verified against the proxy CA`);
            t.write(`GET /?m=ctx${i} HTTP/1.1\r\nHost: 127.0.0.1:${tlsUp.port}\r\nContent-Length: 0\r\n\r\n`);
            const r = await readOneResponse(t);
            assert.equal(r.status, 200);
            assert.equal(r.body, 'local-ok');
            t.destroy();
          }
          assert.equal(count() - c0, 1, 'five tunnels to one host build exactly one context');
          const t2 = await tunnelTo(port, `a.test:${tlsUp.port}`, 'a.test', { secureContext: ca });
          assert.equal(t2.authorized, true);
          assert.equal(t2.getPeerCertificate().subject.CN, 'a.test');
          t2.destroy();
          assert.equal(count() - c0, 2, 'a second host builds one more');
        });
      }, { resolveUpstream: async (h) => (h === 'a.test' ? '127.0.0.1' : undefined) });
    });

  it('the cache holds at most 256 hosts and drops the oldest first', { timeout: 60000 }, async () => {
    await ownProxy(async (rt, port) => {
      const dir = join(rt, 'certs');
      const base = await certFor(dir, '127.0.0.1');
      const N = 257;
      for (let i = 0; i < N; i++) { // same cert under 257 names: the bound is under test, not the cert
        writeFileSync(join(dir, `c${i}.test.key`), base.key);
        writeFileSync(join(dir, `c${i}.test.pem`), base.cert);
      }
      const hit = async (i) => {
        const t = await tunnelTo(port, `c${i}.test:${tlsUp.port}`, `c${i}.test`, { rejectUnauthorized: false });
        t.destroy();
      };
      await withCounter(async (count) => {
        const c0 = count();
        for (let i = 0; i < N; i++) await hit(i);
        assert.equal(count() - c0, N, 'one build per distinct host');
        await hit(N - 1);
        await hit(1);
        assert.equal(count() - c0, N, 'the newest and the second-oldest are still cached');
        await hit(0);
        assert.equal(count() - c0, N + 1, 'the oldest was dropped at the 257th host: it is built again');
      });
    }, { resolveUpstream: async (h) => (/^c\d+\.test$/.test(h) ? '127.0.0.1' : undefined) });
  });
});

describe('loopback wall: default deny after DNS resolution', () => {
  // Dedicated runtime + CA: the shared RT is claimed by the module proxy
  // for the whole file, so this chain owns its runtime (and CA request).
  const DRT = mkdtempSync(join(tmpdir(), 'bb-denywall-'));
  const dlog = () => readFileSync(join(DRT, 'mitm.log'), 'latin1');
  let dp = null;
  let dport = 0;
  let DPROXY = '';

  before(async () => {
    // No allowLoopback: this is the production shape.
    dp = createProxy({ port: 0,
      logFile: join(DRT, 'mitm.log'), upstreamCa: CA, runtime: DRT });
    ({ port: dport } = await dp.ready);
    DPROXY = `http://127.0.0.1:${dport}`;
  });

  after(async () => {
    await dp?.close();
    dp = null;
    rmSync(DRT, { recursive: true, force: true });
  });

  it('plain HTTP to 127.0.0.1 is 403 with reason, never forwarded', async () => {
    const before = plainUp.hits.get('/') ?? 0;
    const t0 = Date.now();
    const r = await execA('curl', ['-s', '--max-time', '3', '-x', DPROXY,
      '-o', '/dev/null', '-w', '%{http_code}', `${plainUp.url}?m=wall`],
      { encoding: 'latin1' });
    const ms = Date.now() - t0;
    assert.equal(r.stdout, '403', `expected 403, got ${r.stdout}`);
    assert.ok(ms < 1000, `wall must answer fast, took ${ms}ms`);
    assert.equal(plainUp.hits.get('/') ?? 0, before, 'denied request must never reach upstream');
    await waitFor(() => /loopback upstream denied: 127\.0\.0\.1/.test(dlog()),
      'deny line with reason');
  });

  it('CONNECT to 127.0.0.1 is refused 403 at the door, no cert minted', async () => {
    const t0 = Date.now();
    const head = await new Promise((resolve, reject) => {
      const s = net.connect(dport, '127.0.0.1');
      let out = '';
      s.on('connect', () => s.write(`CONNECT 127.0.0.1:${plainUp.port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`));
      s.on('data', (c) => {
        out += c.toString('latin1');
        if (out.includes('\r\n\r\n')) { s.destroy(); resolve(out); }
      });
      s.on('error', reject);
      setTimeout(() => { s.destroy(); reject(new Error('CONNECT deny took too long')); }, 3000);
    });
    const ms = Date.now() - t0;
    assert.match(head, /^HTTP\/1\.1 403 /m);
    assert.match(head, /loopback upstream denied/);
    assert.ok(ms < 1000, `CONNECT wall must answer fast, took ${ms}ms`);
  });

  it('a hostname resolving to loopback is denied too (localhost, not just the literal)', async () => {
    const t0 = Date.now();
    const r = await execA('curl', ['-s', '--max-time', '3', '-x', DPROXY,
      `http://localhost:${plainUp.port}/?m=wallname`], { encoding: 'latin1' });
    const ms = Date.now() - t0;
    assert.match(r.stdout, /loopback upstream denied: localhost /);
    assert.ok(ms < 1000, `hostname wall must answer fast, took ${ms}ms`);
  });

  it('cloud metadata (169.254.169.254) is denied pre-connect', async () => {
    const t0 = Date.now();
    const r = await execA('curl', ['-s', '--max-time', '3', '-x', DPROXY,
      'http://169.254.169.254/latest/meta-data/'], { encoding: 'latin1' });
    const ms = Date.now() - t0;
    assert.match(r.stdout, /link-local upstream denied: 169\.254\.169\.254/);
    assert.ok(ms < 1000, `metadata wall must answer fast, took ${ms}ms`);
  });

  it('private LAN literals are denied by default (no allow-list)', async () => {
    for (const host of ['10.0.0.1', '172.16.5.4', '172.31.255.255', '192.168.1.1', '100.64.0.1']) {
      const r = await execA('curl', ['-s', '--max-time', '3', '-x', DPROXY,
        `http://${host}/`], { encoding: 'latin1' });
      assert.match(r.stdout, new RegExp(`private upstream denied: ${host.replace(/\./g, '\\.')}`));
    }
    assert.equal(denyReasonForIp('10.1.2.3', false), 'private');
    assert.equal(denyReasonForIp('172.16.0.1', false), 'private');
    assert.equal(denyReasonForIp('172.31.9.9', false), 'private');
    assert.equal(denyReasonForIp('172.32.0.1', false), null);
    assert.equal(denyReasonForIp('192.168.0.1', false), 'private');
    assert.equal(denyReasonForIp('100.64.0.1', false), 'private');
    assert.equal(denyReasonForIp('100.127.255.255', false), 'private');
    assert.equal(denyReasonForIp('100.128.0.1', false), null);
    assert.equal(denyReasonForIp('8.8.8.8', false), null);
    assert.equal(denyReasonForIp('fc00::1', false), 'private');
    assert.equal(denyReasonForIp('fd00::1', false), 'private');
    assert.equal(denyReasonForIp('::ffff:10.0.0.1', false), 'private');
    assert.equal(denyReasonForIp('2001:db8::1', false), null);
  });
});

describe('dns rebinding wall (stubbed resolver)', () => {
  // Dedicated runtime + CA: serial stub proxies each claim it in turn and
  // release it on close, so one runtime serves the whole describe.
  const SRT = mkdtempSync(join(tmpdir(), 'bb-stubrt-'));
  after(() => { rmSync(SRT, { recursive: true, force: true }); });
  async function stubProxy(stub, extra = {}) {
    const { unsafeTestOnly: extraUnsafe, ...rest } = extra;
    const p = createProxy({ port: 0,
      logFile: join(SRT, 'mitm.log'), upstreamCa: CA, runtime: SRT,
      unsafeTestOnly: { resolveUpstream: stub, ...(extraUnsafe ?? {}) }, ...rest });
    const { port } = await p.ready;
    return { p, url: `http://127.0.0.1:${port}` };
  }

  it('denies when ANY answer is walled (check-first-only would pass)', async () => {
    const seen = [];
    const { p, url } = await stubProxy(async (host) => {
      seen.push(host);
      assert.equal(host, 'rebind.test');
      return ['93.184.216.34', '127.0.0.1'];
    });
    try {
      const r = await execA('curl', ['-s', '--max-time', '3', '-x', url,
        'http://rebind.test/'], { encoding: 'latin1' });
      assert.match(r.stdout, /loopback upstream denied: rebind\.test \(127\.0\.0\.1\)/);
      assert.ok(seen.length >= 1, 'wall must consult DNS');
    } finally {
      await p.close();
    }
  });

  it('unresolvable names fail closed (NXDOMAIN is 403, never dialed)', async () => {
    const { p, url } = await stubProxy(async () => null);
    try {
      const r = await execA('curl', ['-s', '--max-time', '3', '-x', url,
        'http://gone.invalid/'], { encoding: 'latin1' });
      assert.match(r.stdout, /unresolvable upstream denied: gone\.invalid/);
    } finally {
      await p.close();
    }
  });

  it('POST body survives slow DNS: delayed stub still forwards the whole body', async () => {
    // Race: the direct-forward path tees the body, then forward() awaits a
    // second wall check. With a slow resolver the body arrives during that
    // wait; it must still reach upstream whole, not just the log tee.
    const marker = `marker=BODYRACE-${Date.now()}`;
    const { p, url } = await stubProxy(async () => {
      await new Promise((r) => setTimeout(r, 300));
      return ['127.0.0.1'];
    }, { unsafeTestOnly: { allowLoopback: true }, upstreamTimeoutMs: 3000 });
    try {
      const target = `${plainUp.url}?m=bodyrace`.replace('http://127.0.0.1', 'http://slowdns.test');
      const r = await execA('curl', ['-s', '--max-time', '10', '-x', url,
        '--data', marker, target], { encoding: 'latin1' });
      assert.equal(r.stdout, marker);
    } finally {
      await p.close();
    }
  });

  it('the dial is pinned to the checked IP: later DNS answers are never used', async () => {
    let calls = 0;
    const before = plainUp.hits.get('/') ?? 0;
    const { p, url } = await stubProxy(async () => {
      calls += 1;
      // Door + forward checks see the fixture; anything after would be a re-dial.
      if (calls <= 2) return ['127.0.0.1'];
      return ['93.184.216.34'];
    }, { unsafeTestOnly: { allowLoopback: true } });
    try {
      const r = await execA('curl', ['-s', '--max-time', '5', '-x', url,
        `${plainUp.url}?m=pin`.replace('http://127.0.0.1', 'http://pinned.test')],
        { encoding: 'latin1' });
      assert.equal(r.stdout, 'local-ok');
      assert.equal(calls, 2, `dial must not re-resolve (saw ${calls} lookups)`);
      assert.ok((plainUp.hits.get('/') ?? 0) > before, 'pinned dial reached the fixture');
    } finally {
      await p.close();
    }
  });
});

describe('holds', () => {
  // Dedicated runtime + CA: the shared RT is claimed by the module proxy
  // for the whole file, so every hold chain here owns its runtime.
  // File checkpoint: `asks/<id>.json` appears on park, `answers/<id>.json`
  // decides. No unix socket is involved, so these run everywhere.
  const HRT = mkdtempSync(join(tmpdir(), 'bb-holdrt-'));
  // Minted by each hold proxy via ensureCA before it answers `ready`, so a
  // client arg built after the proxy starts always resolves to a real file.
  const HCA = join(HRT, 'certs', 'ca.pem');
  const hlog = () => readFileSync(join(HRT, 'mitm.log'), 'latin1');
  const waitHlog = (re, what, from = 0, ms) => waitFor(() => re.test(hlog().slice(from)), what, ms);
  const answersDir = () => join(HRT, 'answers');
  const askFile = (id) => join(HRT, 'asks', `${id}.json`);
  const answerFile = (id) => join(answersDir(), `${id}.json`);
  // Atomic answer write, exactly like `sbx approve` / `sbx deny`.
  const answer = (id, obj) => {
    mkdirSync(answersDir(), { recursive: true });
    const tmp = join(answersDir(), `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, answerFile(id));
  };
  const readAsk = (id) => JSON.parse(readFileSync(askFile(id), 'utf8'));
  // pending() carries no bodies (2.4): find a parked hold by its ask file's
  // body preview, which is what the approver sees.
  const pendingWith = (marker) => hp.pending().find((h) => {
    try { return new RegExp(marker).test(readAsk(h.id).bodyPreview); } catch { return false; }
  });
  const socks = [];
  afterEach(() => { for (const s of socks.splice(0)) { try { s.destroy(); } catch {} } });
  // Raw held POST over an agent's unix socket; `res` resolves with the
  // first response, `closed` when the proxy or client drops the socket.
  // `pad` extra body bytes: past 64 KB the rest of the body stays unread
  // until the request reaches the front of its line.
  async function post(sockPath, marker, pad = 0) {
    const s = net.connect(sockPath);
    socks.push(s);
    s.on('error', () => {});
    await once(s, 'connect');
    const up = `127.0.0.1:${plainUp.port}`;
    const body = `m=${marker}${'x'.repeat(pad)}`;
    s.write(`POST http://${up}/hold HTTP/1.1\r\nHost: ${up}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    const res = readOneResponse(s);
    res.catch(() => {});
    return { s, t0: Date.now(), res,
      closed: new Promise((r) => s.once('close', () => setImmediate(() => r({ status: 'closed' })))) };
  }
  async function waitGone(p, what) {
    await waitFor(() => !existsSync(p), what);
  }
  let hp = null;
  let hport = 0;

  // Fast by design: 500 ms client-idle, ~1.5 s hold deadline, 25 ms answer
  // poll. A parked request must outlive the idle timer (it is in flight,
  // never idle), so the approve test sleeps past idle and finds the hold
  // still parked.
  async function holdProxy(holdExtra = {}) {
    hp = createProxy({ port: 0,
      logFile: join(HRT, 'mitm.log'), upstreamCa: CA, runtime: HRT,
      clientIdleMs: 500, unsafeTestOnly: { allowLoopback: true },
      gateFor: pathGate('/hold', 'path matches /hold'), hold: { timeoutMs: 1500, pollMs: 25, ...holdExtra } });
    ({ port: hport } = await hp.ready);
    return `http://127.0.0.1:${hport}`;
  }

  after(async () => {
    try {
      await hp?.close();
    } finally {
      hp = null;
    }
    rmSync(HRT, { recursive: true, force: true });
  });

  it('an unopenable logFile throws synchronously and releases the claim', async () => {
    const rt = mkdtempSync(join(tmpdir(), 'bb-badlog-'));
    try {
      const dirLog = join(rt, 'logdir');
      mkdirSync(dirLog, { recursive: true });
      assert.throws(() => createProxy({ port: 0, logFile: dirLog, runtime: rt }),
        /cannot open logFile/);
      const p2 = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), runtime: rt });
      try {
        await p2.ready;
      } finally {
        await p2.close();
      }
    } finally {
      rmSync(rt, { recursive: true, force: true });
    }
  });

  it('runtime is required (certs always live at <runtime>/certs)', async () => {
    // No sandbox needed: createProxy must refuse synchronously, before the
    // log stream or any CA file (ca.key especially) is created.
    const outsideBase = mkdtempSync(join(tmpdir(), 'bb-outside-cert-'));
    const outsideLog = join(outsideBase, 'mitm.log');
    try {
      assert.throws(() => createProxy({ port: 0,
        logFile: outsideLog, upstreamCa: CA }), /runtime is required/);
      assert.ok(!existsSync(outsideLog), 'refused log file must not be created');
    } finally {
      rmSync(outsideBase, { recursive: true, force: true });
    }
  });

  it('approve forwards, deny refuses with reason', async () => {
    const P2 = await holdProxy();
    try {
      const p1 = execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--cacert', HCA, '--data', 'm=HOLD1', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => pendingWith('HOLD1'),
        'hold on m=HOLD1 to park');
      assert.equal(held.agent, 'tcp');
      // Parked past the 500 ms idle timer: still held, not reaped.
      await new Promise((r) => setTimeout(r, 600));
      assert.ok(hp.pending().some((h) => h.id === held.id), 'parked hold outlives the idle timer');
      // The ask file is decision-ready: rule, letter x, body preview, ISO expiry.
      const ask = readAsk(held.id);
      assert.equal(ask.id, held.id);
      assert.equal(ask.agent, 'tcp');
      assert.match(ask.url, /\/hold/);
      assert.equal(ask.rule, 'path matches /hold');
      assert.equal(ask.letter, 'x');
      assert.match(ask.bodyPreview, /HOLD1/);
      assert.equal(ask.truncated, false);
      assert.match(ask.expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      answer(held.id, { decision: 'allow' });
      assert.match((await p1).stdout, /HOLD1/);
      assert.equal(hp.pending().length, 0);
      assert.ok(!existsSync(askFile(held.id)), 'settled ask file is removed');
      assert.ok(!existsSync(answerFile(held.id)), 'answer is consumed exactly once');

      const p2 = execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--cacert', HCA, '--data', 'm=HOLD2', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held2 = await waitFor(() => pendingWith('HOLD2'),
        'hold on m=HOLD2 to park');
      answer(held2.id, { decision: 'deny', reason: 'nope' });
      assert.match((await p2).stdout, /denied: nope/);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('timeout denies and frees the queue', async () => {
    const P2 = await holdProxy({ timeoutMs: 1500 });
    try {
      const body = await execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--cacert', HCA, '--data', 'm=HOLDT', `${tlsUp.url}hold`], { encoding: 'latin1' });
      assert.match(body.stdout, /hold timeout/);
      assert.equal(hp.pending().length, 0);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('plain HTTP parks too (no hold bypass)', async () => {
    const P2 = await holdProxy();
    try {
      const p = execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--data', 'm=PLAINHOLD', `${plainUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => pendingWith('PLAINHOLD'),
        'plain-HTTP hold to park');
      assert.equal(held.agent, 'tcp');
      answer(held.id, { decision: 'allow' });
      assert.match((await p).stdout, /PLAINHOLD/);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('over-cap bodies never queue (403 at the door)', async () => {
    const P2 = await holdProxy({ maxBody: 16 });
    try {
      const before = tlsUp.hits.get('/hold') ?? 0;
      const big = 'm=' + 'x'.repeat(1024);
      const r = await execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--cacert', HCA, '--data', big, `${tlsUp.url}hold`], { encoding: 'latin1' });
      assert.match(r.stdout, /body too large to hold/);
      assert.equal(hp.pending().length, 0);
      assert.equal(tlsUp.hits.get('/hold') ?? 0, before, 'over-cap body must never reach upstream');
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('a disconnected hold can never be approved', async () => {
    const P2 = await holdProxy();
    try {
      const before = tlsUp.hits.get('/hold') ?? 0;
      const t = await connectTunnelVia(P2, `127.0.0.1:${tlsUp.port}`,
        readFileSync(HCA, 'utf8'));
      const body = 'm=ABANDON';
      t.write(`POST /hold HTTP/1.1\r\nHost: 127.0.0.1:${tlsUp.port}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
      const held = await waitFor(() => pendingWith('ABANDON'),
        'hold on m=ABANDON to park');
      t.destroy(); // agent disconnects / gives up
      await waitFor(() => hp.pending().length === 0, 'abandoned hold to drop');
      await waitHlog(/hold-abandoned/, 'hold-abandoned');
      // A late answer is stale: ignored, logged, swept — never forwarded.
      answer(held.id, { decision: 'allow' });
      await waitGone(answerFile(held.id), 'late answer to be swept');
      await waitHlog(/stale-answer/, 'stale-answer');
      assert.equal(tlsUp.hits.get('/hold') ?? 0, before, 'abandoned hold must never reach upstream');
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('close() settles parked holds and open tunnels, then resolves', async () => {
    const P2 = await holdProxy();
    const p = execA('curl', ['-s', '--max-time', '5', '-x', P2,
      '--cacert', HCA, '--data', 'm=PARKED', `${tlsUp.url}hold`], { encoding: 'latin1' });
    await waitFor(() => hp.pending().length > 0, 'hold to park before close');
    // An idle keep-alive tunnel, held open past close().
    const idle = net.connect(hport, '127.0.0.1');
    await once(idle, 'connect');
    await hp.close();
    hp = null;
    // Parked client got an answer (deny), the queue is empty, the port is shut.
    const out = await p.then((r) => r.stdout, (e) => `CURL-FAILED:${e.code}`);
    assert.match(out, /denied: proxy closing/);
    await assert.rejects(netReady(hport), /ECONNREFUSED/, 'port must refuse after close');
    idle.destroy();
  });

  it('other requests complete while one is parked (go/no-go b)', async () => {
    const P2 = await holdProxy();
    try {
      const held = execA('curl', ['-s', '--max-time', '8', '-x', P2,
        '--cacert', HCA, '--data', 'm=BUSY1', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const parked = await waitFor(() => pendingWith('BUSY1'),
        'hold on m=BUSY1 to park');
      // Same agent, separate connection, non-matching path: answers while
      // the first request is still parked — holds never gate the agent.
      const free = await execA('curl', ['-s', '--max-time', '8', '-x', P2,
        '--cacert', HCA, `${tlsUp.url}?m=free`], { encoding: 'latin1' });
      assert.equal(free.stdout, 'local-ok');
      assert.ok(hp.pending().some((h) => h.id === parked.id), 'first request still parked');
      answer(parked.id, { decision: 'allow' });
      assert.match((await held).stdout, /BUSY1/);
      assert.equal(hp.pending().length, 0);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('onAsk answers with no files involved', async () => {
    const seen = new Set((() => { try { return readdirSync(join(HRT, 'asks')); } catch { return []; } })());
    const op = createProxy({ port: 0,
      logFile: join(HRT, 'mitm.log'), upstreamCa: CA, runtime: HRT,
      clientIdleMs: 500, unsafeTestOnly: { allowLoopback: true },
      gateFor: pathGate('/hold', 'path matches /hold'), hold: { timeoutMs: 5000,
        onAsk: async (ask) => {
          assert.equal(ask.letter, 'x');
          assert.equal(ask.rule, 'path matches /hold');
          return { decision: 'allow' };
        } } });
    try {
      const { port } = await op.ready;
      const r = await execA('curl', ['-s', '--max-time', '5', '-x', `http://127.0.0.1:${port}`,
        '--cacert', HCA, '--data', 'm=ONASK', `${tlsUp.url}hold`], { encoding: 'latin1' });
      assert.match(r.stdout, /ONASK/);
      assert.equal(op.pending().length, 0);
      // The file channel stayed silent: no ask file appeared.
      const now = new Set((() => { try { return readdirSync(join(HRT, 'asks')); } catch { return []; } })());
      assert.deepEqual([...now].filter((f) => !seen.has(f)), [],
        'onAsk must not write ask files');
    } finally {
      await op.close();
    }
  });

  it('depth 3: concurrent holds from three agents decide independently',
    { skip: UNIX_OK ? false : 'unix socket bind blocked here; run in a real shell or CI' }, async () => {
    await holdProxy({ timeoutMs: 10000 });
    try {
      const bodies = ['DEPTH1', 'DEPTH2', 'DEPTH3'];
      const rs = [];
      for (const [i, m] of bodies.entries()) rs.push(await post(hp.addAgent(`d${i}`), m));
      const held = await waitFor(() => {
        const p = hp.pending();
        return p.length === 3 ? p : null;
      }, '3 holds to park');
      const byBody = (m) => held.find((h) => readAsk(h.id).bodyPreview.includes(m));
      answer(byBody('DEPTH1').id, { decision: 'allow' });
      answer(byBody('DEPTH2').id, { decision: 'deny', reason: 'second' });
      answer(byBody('DEPTH3').id, { decision: 'allow' });
      const [r1, r2, r3] = await Promise.all(rs.map((r) => r.res));
      assert.equal(r1.status, 200);
      assert.match(r1.body, /DEPTH1/);
      assert.match(r2.body, /denied: second/);
      assert.equal(r3.status, 200);
      assert.match(r3.body, /DEPTH3/);
      assert.equal(hp.pending().length, 0);
    } finally {
      for (const s of socks.splice(0)) { try { s.destroy(); } catch {} }
      await hp.close();
      hp = null;
    }
  });

  it('double answer settles once; the late one is stale', async () => {
    const P2 = await holdProxy();
    try {
      const before = tlsUp.hits.get('/hold') ?? 0;
      const p = execA('curl', ['-s', '--max-time', '5', '-x', P2,
        '--cacert', HCA, '--data', 'm=DOUBLE', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => pendingWith('DOUBLE'),
        'hold on m=DOUBLE to park');
      answer(held.id, { decision: 'allow' });
      assert.match((await p).stdout, /DOUBLE/);
      assert.equal(tlsUp.hits.get('/hold') ?? 0, before + 1);
      // Decided already: a second answer is stale — swept, logged, never
      // applied twice.
      answer(held.id, { decision: 'deny', reason: 'late' });
      await waitGone(answerFile(held.id), 'late answer to be swept');
      await waitHlog(/stale-answer/, 'stale-answer');
      assert.equal(tlsUp.hits.get('/hold') ?? 0, before + 1, 'late answer must not forward again');
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('malformed answers are ignored; a valid one still decides', async () => {
    const P2 = await holdProxy();
    try {
      const p = execA('curl', ['-s', '--max-time', '8', '-x', P2,
        '--cacert', HCA, '--data', 'm=MALFORMED', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => pendingWith('MALFORMED'),
        'hold on m=MALFORMED to park');
      // Bad JSON: consumed, logged, still parked.
      mkdirSync(answersDir(), { recursive: true });
      writeFileSync(answerFile(held.id), 'not json{');
      await waitGone(answerFile(held.id), 'garbage answer to be consumed');
      // Unknown decision: consumed, logged, still parked.
      answer(held.id, { decision: 'maybe' });
      await waitGone(answerFile(held.id), 'odd answer to be consumed');
      await waitHlog(/malformed-answer/, 'malformed-answer');
      assert.equal(hp.pending().length, 1, 'malformed answers must not settle the hold');
      answer(held.id, { decision: 'allow' });
      assert.match((await p).stdout, /MALFORMED/);
      assert.equal(hp.pending().length, 0);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('stale answers for unknown ids are ignored and logged', async () => {
    const P2 = await holdProxy();
    try {
      assert.equal(hp.pending().length, 0);
      answer('h9999', { decision: 'allow' });
      await waitGone(answerFile('h9999'), 'unknown answer to be swept');
      await waitHlog(/stale-answer/, 'stale-answer');
    } finally {
      await hp.close();
      hp = null;
    }
  });

  it('never holds until answered', async () => {
    const P2 = await holdProxy({ timeoutMs: 'never' });
    try {
      const p = execA('curl', ['-s', '--max-time', '8', '-x', P2,
        '--cacert', HCA, '--data', 'm=NEVER', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => pendingWith('NEVER'),
        'hold on m=NEVER to park');
      assert.equal(readAsk(held.id).expiresAt, null);
      await new Promise((r) => setTimeout(r, 400));
      assert.ok(hp.pending().some((h) => h.id === held.id), 'never hold stays parked');
      answer(held.id, { decision: 'deny', reason: 'finally' });
      assert.match((await p).stdout, /denied: finally/);
    } finally {
      await hp.close();
      hp = null;
    }
  });

  // CONNECT to an arbitrary proxy base (used by the abandon test).
  // caPem defaults to the module CA; callers behind a dedicated-runtime
  // proxy pass that runtime's minted ca.pem instead.
  async function connectTunnelVia(base, target, caPem = CA_PEM) {
    const { port: bp } = new URL(base);
    const sock = net.connect(parseInt(bp, 10), '127.0.0.1');
    await once(sock, 'connect');
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    let head = '';
    await new Promise((resolve, reject) => {
      const onData = (c) => {
        head += c.toString('latin1');
        if (head.includes('\r\n\r\n')) { sock.removeListener('data', onData); resolve(); }
      };
      sock.on('data', onData);
      sock.on('error', reject);
    });
    assert.match(head, /200 Connection established/);
    const t = tls.connect({ socket: sock, ca: [caPem], servername: target.split(':')[0] });
    await once(t, 'secureConnect');
    return t;
  }

  function netReady(port) {
    return new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(); });
      s.on('error', reject);
    });
  }

  describe('one held request per agent (agent socket)', () => {
    const NEED_UNIX = UNIX_OK ? false : 'unix socket bind blocked here; run in a real shell or CI';
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    const finish = async () => { for (const s of socks.splice(0)) { try { s.destroy(); } catch {} } const h = hp; hp = null; await Promise.race([h?.close(), nap(5000)]); };

    it('a second held POST is not read while the first is parked', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      try {
        const fa = hp.addAgent('fa');
        const r1 = await post(fa, 'ONE1');
        const held1 = await waitFor(() => pendingWith('ONE1'), 'first hold to park');
        const r2 = await post(fa, 'TWO2', 70000);
        await nap(400);
        assert.equal(hp.pending().length, 1, 'only one parked');
        assert.ok(!/m=TWO2/.test(hlog()), 'queued body past 64 KB must not have been read');
        answer(held1.id, { decision: 'allow' });
        const a = await r1.res;
        assert.equal(a.status, 200);
        assert.match(a.body, /ONE1/);
        const held2 = await waitFor(() => pendingWith('TWO2'), 'second hold to park after the first');
        assert.equal(hp.pending().length, 1);
        answer(held2.id, { decision: 'allow' });
        const b = await r2.res;
        assert.equal(b.status, 200);
        assert.match(b.body, /m=TWO2/, 'full body forwarded on approve');
      } finally { await finish(); }
    });

    it('two agents each park at the same time', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      try {
        const ra = await post(hp.addAgent('fa'), 'AGA1');
        const rb = await post(hp.addAgent('fb'), 'AGB1');
        const both = await waitFor(() => (hp.pending().length === 2 ? hp.pending() : null), 'both agents to park');
        assert.deepEqual(both.map((h) => h.agent).sort(), ['fa', 'fb']);
        for (const h of both) answer(h.id, { decision: 'allow' });
        assert.equal((await ra.res).status, 200);
        assert.equal((await rb.res).status, 200);
      } finally { await finish(); }
    });

    it('removeAgent ends that agent\'s holds as client gone before it returns; others stay parked', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      const events = [];
      await holdProxy({ timeoutMs: 15000, onEvent: (e) => events.push(e) });
      try {
        const ra = await post(hp.addAgent('a'), 'RMA1');
        const rb = await post(hp.addAgent('b'), 'RMB1');
        const both = await waitFor(() => (hp.pending().length === 2 ? hp.pending() : null), 'both agents to park');
        const holdA = both.find((h) => h.agent === 'a');
        const holdB = both.find((h) => h.agent === 'b');
        hp.removeAgent('a');
        // Synchronous: no waiting between the call and these checks.
        assert.deepEqual(events.filter((e) => e.type === 'decided'),
          [{ type: 'decided', id: holdA.id, decision: 'deny', reason: 'client gone' }]);
        assert.deepEqual(hp.pending().map((h) => h.id), [holdB.id], 'b still parked');
        assert.equal((await ra.closed).status, 'closed', 'a connection ended');
        assert.ok(hp.pending().some((h) => h.id === holdB.id));
        answer(holdB.id, { decision: 'allow' });
        assert.equal((await rb.res).status, 200);
      } finally { await finish(); }
    });

    it('the 41st agent is refused with the limit named; removeAgent frees a place', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy();
      try {
        for (let i = 0; i < 40; i++) hp.addAgent(`l${i}`);
        assert.equal(hp.addAgent('l0'), join(HRT, 'socks', 'l0.sock'), 're-adding an existing agent is not a new place');
        assert.throws(() => hp.addAgent('l40'),
          { message: 'createProxy: agent limit reached (40 agents per proxy); run another proxy for more' });
        hp.removeAgent('l7');
        assert.ok(hp.addAgent('l40'), 'a freed place is reusable');
        assert.throws(() => hp.addAgent('l41'), /agent limit reached \(40 agents/);
      } finally { await finish(); }
    });

    it('the tcp door still works with 40 agents added', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      const P2 = await holdProxy();
      try {
        for (let i = 0; i < 40; i++) hp.addAgent(`l${i}`);
        const p1 = execA('curl', ['-s', '--max-time', '8', '-x', P2,
          '--cacert', HCA, '--data', 'm=LIM1', `${tlsUp.url}hold`], { encoding: 'latin1' });
        const held = await waitFor(() => pendingWith('LIM1'), 'the tcp request to park');
        assert.equal(held.agent, 'tcp');
        answer(held.id, { decision: 'allow' });
        assert.match((await p1).stdout, /LIM1/);
      } finally { await finish(); }
    });

    it('the 18th held request from one agent gets 429 fast', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      try {
        const fa = hp.addAgent('fa');
        await post(fa, 'FULL00');
        await waitFor(() => pendingWith('FULL00'), 'first hold to park');
        for (let i = 1; i <= 16; i++) await post(fa, `FULL${String(i).padStart(2, '0')}`);
        await nap(300);
        const last = await post(fa, 'FULL17');
        const out = await Promise.race([last.res, last.closed, nap(3000).then(() => ({ status: 'timeout' }))]);
        assert.equal(out.status, 429);
        assert.match(out.body, /hold queue full/);
        assert.ok(Date.now() - last.t0 < 2000, 'refused fast');
        assert.equal(hp.pending().length, 1, 'still exactly one parked');
      } finally { await finish(); }
    });

    it('a queued request whose client disconnects leaves the line', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      try {
        const fa = hp.addAgent('fa');
        const r1 = await post(fa, 'LINE1');
        const held1 = await waitFor(() => pendingWith('LINE1'), 'first hold to park');
        const dead = await post(fa, 'DEAD2', 70000);
        await post(fa, 'LIVE3');
        await nap(300);
        dead.s.destroy();
        await nap(300);
        answer(held1.id, { decision: 'allow' });
        assert.equal((await r1.res).status, 200);
        const next = await waitFor(() => hp.pending()[0], 'next waiter to park');
        assert.match(readAsk(next.id).bodyPreview, /LIVE3/, 'the live waiter is next, not the dead one');
        await nap(300);
        assert.equal(hp.pending().length, 1);
        assert.ok(!/m=DEAD2/.test(hlog()), 'dead waiter body never read');
      } finally { await finish(); }
    });

    it('close() with parked and queued requests resolves promptly', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      const closing = hp;
      try {
        const fa = hp.addAgent('fa');
        const rs = [await post(fa, 'CLOSE0')];
        await waitFor(() => pendingWith('CLOSE0'), 'first hold to park');
        rs.push(await post(fa, 'CLOSE1'), await post(fa, 'CLOSE2'));
        await nap(300);
        const t0 = Date.now();
        await Promise.race([closing.close(), nap(5000).then(() => { throw new Error('close() wedged'); })]);
        hp = null;
        assert.ok(Date.now() - t0 < 3000);
        // holds.close() answers waiters and the parked hold with a 403 before
        // the sockets are destroyed, so every client sees the denial.
        for (const r of rs) {
          const out = await Promise.race([r.res, r.closed]);
          assert.equal(out.status, 403);
          assert.match(out.body, /denied: proxy closing/);
        }
      } finally { await finish(); }
    });

    it('close() never wedges when the audit log hits a write error (full disk)',
      { skip: existsSync('/dev/full') ? false : 'no /dev/full here', timeout: 20000 }, async () => {
        const rt = mkdtempSync(join(tmpdir(), 'bb-fulllog-'));
        const errs = [];
        const orig = console.error;
        console.error = (...a) => { errs.push(a.join(' ')); };
        const p = createProxy({ port: 0, runtime: rt, logFile: '/dev/full' });
        try {
          const { port } = await p.ready;
          const s = net.connect(port, '127.0.0.1');
          s.on('error', () => {});
          s.write('GET http://127.0.0.1:1/ HTTP/1.1\r\nHost: 127.0.0.1:1\r\nConnection: close\r\n\r\n');
          await waitFor(() => errs.length > 0, 'ENOSPC on the audit log');
          await Promise.race([p.close(), nap(3000).then(() => { throw new Error('close() wedged'); })]);
          s.destroy();
          assert.equal(errs.length, 1);
          assert.match(errs[0], /ENOSPC/);
        } finally {
          console.error = orig;
          rmSync(rt, { recursive: true, force: true });
        }
      });

    it('close() never wedges on a busy audit log (late writes after end)', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000 });
      const errs = [];
      const orig = console.error;
      console.error = (...a) => { errs.push(a.join(' ')); };
      try {
        const fa = hp.addAgent('fa');
        // Holder mid-body: its socket destroy fires 'error' -> a log line on a later tick.
        await partialPost(fa, 'BUSY0', 100, 'm=BUSY0');
        await nap(100);
        // Long fs write queue at close time: many quick log-producing requests.
        for (let i = 0; i < 300; i++) {
          const s = net.connect(hport, '127.0.0.1');
          socks.push(s);
          s.on('error', () => {});
          s.write('garbage\r\n\r\n');
        }
        for (let i = 0; i < 100; i++) await post(fa, `Q${i}`);
        await Promise.race([hp.close(), nap(5000).then(() => { throw new Error('close() wedged'); })]);
        hp = null;
        await nap(200);
        assert.deepEqual(errs.filter((e) => /write after end/.test(e)), []);
      } finally { console.error = orig; await finish(); }
    });

    it('a waiter that reaches the front past its deadline is refused at add (deadline counts from arrival)', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 400 });
      try {
        const fa = hp.addAgent('fa');
        await post(fa, 'DL0');
        await waitFor(() => pendingWith('DL0'), 'first hold to park');
        await nap(100);
        const w = await post(fa, 'DL1', 70000);
        await nap(100);
        assert.equal(hp.pending().length, 1, 'waiter is queued, not parked');
        assert.ok(!/m=DL1/.test(hlog()), 'waiter body unread');
        const out = await Promise.race([w.res, w.closed, nap(3000).then(() => ({ status: 'timeout' }))]);
        const dt = Date.now() - w.t0;
        assert.equal(out.status, 403);
        assert.match(out.body, /hold timeout/);
        assert.ok(dt >= 300 && dt < 700, `deadline from arrival (took ${dt} ms)`);
      } finally { await finish(); }
    });

    // Raw held POST whose body is sent in two steps: `head` now, the rest via `rest()`.
    async function partialPost(sockPath, marker, total, head) {
      const s = net.connect(sockPath);
      socks.push(s);
      s.on('error', () => {});
      await once(s, 'connect');
      const up = `127.0.0.1:${plainUp.port}`;
      s.write(`POST http://${up}/hold HTTP/1.1\r\nHost: ${up}\r\nContent-Length: ${total}\r\nConnection: close\r\n\r\n${head}`);
      const res = readOneResponse(s);
      res.catch(() => {});
      return { s, res, closed: new Promise((r) => s.once('close', () => setImmediate(() => r({ status: 'closed' })))),
        rest: (more) => s.write(more) };
    }

    it('a dripping holder expires at its deadline and frees the slot', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 600 });
      let drip = null;
      try {
        const fa = hp.addAgent('fa');
        const logFrom = hlog().length; // earlier tests already logged this note; the deny logs before the reply, so 1 s is ample
        const t0 = Date.now();
        // Past 64 KB the body is spooled under the hold's deadline; the drip is the rest.
        const holder = await partialPost(fa, 'DRIP0', 65700, 'd'.repeat(65600));
        let sent = 0;
        drip = setInterval(() => { if (sent < 100) { sent++; holder.rest('d'); } }, 100);
        // The client is still dripping when the proxy answers and closes, so
        // under load the kernel may deliver an RST before curl-like reads the 403.
        const out = await Promise.race([holder.res.catch(() => ({ status: 'reset' })), holder.closed,
          nap(3000).then(() => ({ status: 'timeout' }))]);
        const dt = Date.now() - t0;
        assert.ok(out.status === 403 || out.status === 'reset' || out.status === 'closed', `got ${out.status}`);
        if (out.status === 403) assert.match(out.body, /hold timeout/);
        assert.ok(dt >= 500 && dt < 1000, `expired at arrival + deadline (took ${dt} ms)`);
        await waitHlog(/"note":"denied: hold timeout"/, 'the 403 hold-timeout to be logged', logFrom, 1000);
        const fresh = await post(fa, 'FRESH1');
        await waitFor(() => pendingWith('FRESH1'), 'fresh request to park promptly', 1000);
        // The dripper finishing late must not park a second request.
        holder.rest('d'.repeat(100));
        await nap(300);
        assert.equal(hp.pending().length, 1, 'only the fresh request is parked');
        assert.ok(pendingWith('FRESH1'));
        fresh.s.destroy();
      } finally { clearInterval(drip); await finish(); }
    });

    it('a client that dies during the DNS check does not leak the slot', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      // An IP literal skips the resolver, so use a name the stub resolves slowly.
      const slow = async () => { await nap(200); return '127.0.0.1'; };
      hp = createProxy({ port: 0,
        logFile: join(HRT, 'mitm.log'), upstreamCa: CA, runtime: HRT,
        clientIdleMs: 500,
        unsafeTestOnly: { allowLoopback: true, resolveUpstream: slow },
        gateFor: pathGate('/hold', 'path matches /hold'), hold: { timeoutMs: 'never', pollMs: 25 } });
      await hp.ready;
      try {
        const fa = hp.addAgent('fa');
        const raw = async (marker) => {
          const s = net.connect(fa);
          socks.push(s);
          s.on('error', () => {});
          await once(s, 'connect');
          s.write(`POST http://slow.test/hold HTTP/1.1\r\nHost: slow.test\r\nContent-Length: 8\r\nConnection: close\r\n\r\nm=${marker}`);
          return s;
        };
        const dead = await raw('GONE00');
        await nap(50);
        dead.destroy();
        await nap(500); // past the DNS await: reserve ran with the client already gone
        const t0 = Date.now();
        await raw('AFTER1');
        await waitFor(() => pendingWith('AFTER1'), 'fresh request to park promptly', 1000);
        assert.ok(Date.now() - t0 < 1500);
        assert.equal(hp.pending().length, 1);
      } finally { await finish(); }
    });

    it('an over-size holder frees the slot: the waiter behind it parks', { skip: NEED_UNIX, timeout: 20000 }, async () => {
      await holdProxy({ timeoutMs: 15000, maxBody: 16 });
      try {
        const fa = hp.addAgent('fa');
        const holder = await partialPost(fa, 'BIG0', 100, 'm=BI');
        await nap(100);
        const w = await post(fa, 'SMALL1');
        await nap(200);
        assert.equal(hp.pending().length, 0, 'waiter is queued behind the holder');
        holder.rest('x'.repeat(96));
        const h = await Promise.race([holder.res, holder.closed, nap(3000).then(() => ({ status: 'timeout' }))]);
        assert.equal(h.status, 403);
        assert.match(h.body, /body too large to hold/);
        const held = await waitFor(() => pendingWith('SMALL1'), 'waiter to park after the over-size holder');
        answer(held.id, { decision: 'allow' });
        assert.equal((await w.res).status, 200);
      } finally { await finish(); }
    });
  });
});

describe('one proxy owns a runtime (claim)', () => {
  // File channel + TCP door only: no unix socket, so these run everywhere.
  let root;
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'bb-claimpx-'));
  });
  after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  // Atomic answer write, exactly like `sbx approve` / `sbx deny`.
  const answerOn = (rt, id, obj) => {
    mkdirSync(join(rt, 'answers'), { recursive: true });
    const tmp = join(rt, 'answers', `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, join(rt, 'answers', `${id}.json`));
  };

  it('a second live proxy throws, and the first hold stays answerable', async () => {
    const rt = mkdtempSync(join(root, 'rt-'));
    const p1 = createProxy({ port: 0,
      logFile: join(rt, 'mitm.log'), upstreamCa: CA, runtime: rt,
      clientIdleMs: 500, unsafeTestOnly: { allowLoopback: true },
      gateFor: pathGate('/hold', 'path matches /hold'), hold: { timeoutMs: 5000, pollMs: 25 } });
    try {
      const { port } = await p1.ready;
      const p = execA('curl', ['-s', '--max-time', '5', '-x', `http://127.0.0.1:${port}`,
        '--cacert', join(rt, 'certs', 'ca.pem'), '--data', 'm=CLAIM1', `${tlsUp.url}hold`], { encoding: 'latin1' });
      const held = await waitFor(() => p1.pending().find((h) => {
        try {
          return JSON.parse(readFileSync(join(rt, 'asks', `${h.id}.json`), 'utf8')).bodyPreview.includes('CLAIM1');
        } catch { return false; }
      }), 'hold on m=CLAIM1 to park');
      assert.throws(() => createProxy({ port: 0, logFile: join(rt, 'mitm2.log'), runtime: rt }),
        new RegExp(`in use by pid ${process.pid}`));
      assert.ok(existsSync(join(rt, 'asks', `${held.id}.json`)), 'ask file survives the refused proxy');
      answerOn(rt, held.id, { decision: 'allow' });
      const r = await p;
      assert.match(r.stdout, /CLAIM1/);
    } finally {
      await p1.close();
    }
  });

  it('close releases the runtime for the next proxy', async () => {
    const rt = mkdtempSync(join(root, 'rt-'));
    const p1 = createProxy({ port: 0, logFile: join(rt, 'mitm.log'), runtime: rt });
    await p1.ready;
    await p1.close();
    const p2 = createProxy({ port: 0, logFile: join(rt, 'mitm2.log'), runtime: rt });
    try {
      await p2.ready;
      p2.addAgent('a1');
      assert.equal(statSync(join(rt, 'socks')).mode & 0o777, 0o700);
    } finally {
      await p2.close();
    }
  });

  it('a ready rejected by a taken port releases the runtime', async () => {
    const rtA = mkdtempSync(join(root, 'rtA-'));
    const rtB = mkdtempSync(join(root, 'rtB-'));
    const pA = createProxy({ port: 0, logFile: join(rtA, 'mitm.log'), runtime: rtA });
    const { port } = await pA.ready;
    try {
      const pB = createProxy({ port, logFile: join(rtB, 'mitm.log'), runtime: rtB });
      await assert.rejects(pB.ready, /EADDRINUSE/);
      await pB.close();
      const pC = createProxy({ port: 0, logFile: join(rtB, 'mitm2.log'), runtime: rtB });
      try {
        await pC.ready;
      } finally {
        await pC.close();
      }
    } finally {
      await pA.close();
    }
  });
});

describe('two agents keep identity under interleave', () => {
  const NEED_UNIX2 = UNIX_OK ? false : 'unix socket bind blocked here; run in a real shell or CI';
  // Dedicated runtime: the shared RT is claimed by the module proxy, and
  // the asks/answers channel lives under the proxy's own runtime.
  const TRT = mkdtempSync(join(tmpdir(), 'bb-twoagent-'));
  after(() => { rmSync(TRT, { recursive: true, force: true }); });
  const tlog = () => readFileSync(join(TRT, 'mitm.log'), 'latin1');
  const answer = (id, obj) => {
    const dir = join(TRT, 'answers');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, join(dir, `${id}.json`));
  };

  it('holds, responses and log lines name the right agent',
    { skip: NEED_UNIX2 }, async () => {
      const tp = createProxy({ port: 0,
        logFile: join(TRT, 'mitm.log'), upstreamCa: CA, runtime: TRT,
        clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true },
        gateFor: pathGate('/hold', 'path matches /hold'), hold: { timeoutMs: 15000, pollMs: 25 } });
      await tp.ready;
      const sa = [];
      try {
        const fa = tp.addAgent('fa');
        const fb = tp.addAgent('fb');
        const upHost = `127.0.0.1:${plainUp.port}`;
        const open = async (sockPath, raw) => {
          const s = net.connect(sockPath);
          sa.push(s);
          await once(s, 'connect');
          s.write(raw);
          return s;
        };
        // Both agents park a POST; neither response may arrive yet.
        const sA = await open(fa,
          `POST http://${upHost}/hold HTTP/1.1\r\nHost: ${upHost}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nm=FA1`);
        const rAP = readOneResponse(sA);
        const sB = await open(fb,
          `POST http://${upHost}/hold HTTP/1.1\r\nHost: ${upHost}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nm=FB1`);
        const rBP = readOneResponse(sB);
        const both = await waitFor(() => {
          const p = tp.pending();
          return p.length === 2 ? p : null;
        }, 'both agents to park');
        const gotA = both.find((h) => h.agent === 'fa');
        const gotB = both.find((h) => h.agent === 'fb');
        const previewOf = (h) => JSON.parse(readFileSync(join(TRT, 'asks', `${h.id}.json`), 'utf8')).bodyPreview;
        assert.ok(gotA && /FA1/.test(previewOf(gotA)), 'fa hold carries fa');
        assert.ok(gotB && /FB1/.test(previewOf(gotB)), 'fb hold carries fb');
        // A free request on fa's door answers while both holds are parked.
        const sF = await open(fa,
          `GET http://${upHost}/?m=free HTTP/1.1\r\nHost: ${upHost}\r\nConnection: close\r\n\r\n`);
        const free = await readOneResponse(sF);
        assert.equal(free.status, 200);
        assert.equal(free.body, 'local-ok');
        assert.equal(tp.pending().length, 2, 'holds still parked');
        answer(gotA.id, { decision: 'allow' });
        answer(gotB.id, { decision: 'allow' });
        const rA = await rAP;
        const rB = await rBP;
        assert.equal(rA.status, 200);
        assert.match(rA.body, /FA1/);
        assert.equal(rB.status, 200);
        assert.match(rB.body, /FB1/);
        // The audit file names each hold's own agent (annotate meta carries id + agent).
        const holdAgent = (id) => tlog().split('\n').filter(Boolean).map((l) => JSON.parse(l))
          .find((l) => l.phase === 'annotate' && l.verdict === 'hold' && l.meta?.id === id)?.meta.agent;
        await waitFor(() => holdAgent(gotB.id) && holdAgent(gotA.id), 'hold lines to name both agents');
        assert.equal(holdAgent(gotA.id), 'fa');
        assert.equal(holdAgent(gotB.id), 'fb');
      } finally {
        for (const s of sa) { try { s.destroy(); } catch {} }
        try { tp.removeAgent('fa'); } catch {}
        try { tp.removeAgent('fb'); } catch {}
        await tp.close();
      }
    });
});

describe('audit log secrets', () => {
  it('fresh log file is created 0600', async () => {
    // RT is a fresh mkdtemp per run, so mitm.log was created by this proxy.
    const st = statSync(join(RT, 'mitm.log'));
    assert.equal(st.mode & 0o777, 0o600);
  });

  it('authorization headers leave no secret in the audit file', async () => {
    const bearer = `Bearer probe-bearer-${process.pid}`;
    const proxyCreds = 'Basic cHJvYmU6c2VjcmV0';
    const r = await curl('-H', `Authorization: ${bearer}`,
      '-H', `Proxy-Authorization: ${proxyCreds}`,
      `${plainUp.url}?m=authz`);
    assert.equal(r.stdout, 'local-ok');
    await waitLog(/m=authz/, 'authz request');
    const text = log();
    assert.ok(!text.includes(bearer), 'bearer secret must not appear in the log');
    assert.ok(!text.includes(proxyCreds), 'proxy credentials must not appear in the log');
    assert.ok(text.split('\n').some((l) => l.includes('m=authz')), 'the request is logged');
  });

  it('user redact hook shapes the annotate meta and no secret survives', async () => {
    // Own runtime: the shared RT is claimed by the module proxy.
    const trt = mkdtempSync(join(tmpdir(), 'bb-hook-'));
    const hookLogPath = join(trt, 'mitm-hook.log');
    const tp = createProxy({ port: 0,
      logFile: hookLogPath, runtime: trt,
      clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true },
      redact: (e) => ({ ...e, hookRan: e.ev }) });
    try {
      const { port } = await tp.ready;
      const secret = `Bearer hook-secret-${process.pid}`;
      await execA('curl', ['-s', '--max-time', '8', '-x', `http://127.0.0.1:${port}`,
        '-H', `Authorization: ${secret}`, `${plainUp.url}?m=hookredact`],
        { encoding: 'latin1' });
      const hookLog = () => {
        try { return readFileSync(hookLogPath, 'latin1'); }
        catch { return ''; }
      };
      await waitFor(() => /m=hookredact/.test(hookLog()), 'hook log line');
      assert.equal(statSync(hookLogPath).mode & 0o777, 0o600);
      const text = hookLog();
      assert.match(text, /"hookRan":"resp"/);
      assert.ok(!text.includes(secret), 'secret must not survive the hook either');
    } finally {
      await tp.close();
      rmSync(trt, { recursive: true, force: true });
    }
  });
});

describe('upstream fallback (2.1 item 1)', () => {
  it('localhost reaches a 127.0.0.1 upstream when ::1 refuses', async () => {
    // localhost resolves to ::1 first here; the fixture listens on 127.0.0.1
    // only, so dialing just the first address gets ECONNREFUSED. The wall
    // passes both under allowLoopback and the dial falls through to 127.0.0.1.
    const r = await curl(`http://localhost:${plainUp.port}/?m=localhost`);
    assert.equal(r.stdout, 'local-ok');
    await waitLog(/m=localhost/, 'localhost request');
  });
});

describe('audit log secrets, continued (2.1 items 3-4)', () => {
  it('cookie and api-key headers leave no secret in the audit file', async () => {
    const session = `session=${process.pid}-secret`;
    const apiKey = `key-${process.pid}-secret`;
    const r = await curl('-H', `Cookie: ${session}`,
      '-H', `X-Api-Key: ${apiKey}`,
      `${plainUp.url}?m=cookiekey`);
    assert.equal(r.stdout, 'local-ok');
    await waitLog(/m=cookiekey/, 'cookiekey request');
    const text = log();
    assert.ok(!text.includes(session), 'cookie must not appear in the log');
    assert.ok(!text.includes(apiKey), 'api key must not appear in the log');
    assert.ok(text.split('\n').some((l) => l.includes('m=cookiekey')), 'the request is logged');
  });

  it('an existing 0644 log is tightened to 0600 on start', async () => {
    // Own runtime: the shared RT is claimed by the module proxy.
    const trt = mkdtempSync(join(tmpdir(), 'bb-oldlog-'));
    const logPath = join(trt, 'mitm-old.log');
    writeFileSync(logPath, 'old line\n');
    chmodSync(logPath, 0o644);
    const tp = createProxy({ port: 0,
      logFile: logPath, runtime: trt,
      clientIdleMs: 1000, unsafeTestOnly: { allowLoopback: true } });
    try {
      const { port } = await tp.ready;
      await execA('curl', ['-s', '--max-time', '8', '-x', `http://127.0.0.1:${port}`,
        `${plainUp.url}?m=oldlog`], { encoding: 'latin1' });
      const oldLog = () => {
        try { return readFileSync(logPath, 'latin1'); }
        catch { return ''; }
      };
      await waitFor(() => /m=oldlog/.test(oldLog()), 'oldlog line');
      assert.equal(statSync(logPath).mode & 0o777, 0o600);
    } finally {
      await tp.close();
      rmSync(trt, { recursive: true, force: true });
    }
  });
});
