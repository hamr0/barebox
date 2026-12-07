// M20: `sbx run --port` opens a dev server from the host. Pure checks first (the socat version
// rule, the port search, close, the private Node fd line), then real sandboxes through the CLI and
// the library (bwrap, socat, curl: a loud skip elsewhere, green in a real shell and CI).
// Every sandbox test has its own timeout so a hang fails by name. Host ports come from a base no
// other test file uses; a test that needs a busy port holds it itself.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { portSupportError, openPorts } from '../src/ports.js';
import { run } from '../src/run.js';
import { probeLimits } from '../src/limits.js';
import { runtimePaths } from '../src/runtime.js';
import { bwrapUsable, hasBin } from './fixtures/probes.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/cli.js');

/** Low end of the kernel's ephemeral range: ports below it are never handed to another test's port-0 listen or outgoing connect. */
const EPHEMERAL_LOW = (() => {
  try { return Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/)[0]) || 32768; } catch { return 32768; }
})();
/** A run of `n` free consecutive 127.0.0.1 ports below the ephemeral range (tried by listening, never assumed; a test uses at most base+10). @returns {Promise<number>} the first */
async function freeRun(n) {
  for (let tries = 0; tries < 50; tries++) {
    const base = 20000 + Math.floor(Math.random() * (EPHEMERAL_LOW - 20 - 20000));
    const held = [];
    try {
      for (let i = 0; i < n; i++) {
        const s = net.createServer();
        await new Promise((res, rej) => { s.once('error', rej); s.listen(base + i, '127.0.0.1', res); });
        held.push(s);
      }
      return base;
    } catch {} finally { await Promise.all(held.map((s) => new Promise((r) => s.close(r)))); }
  }
  throw new Error('no free port run');
}
/** Hold `n` consecutive ports from `base` on 127.0.0.1. @returns {Promise<() => Promise<void>>} release */
async function hold(base, n) {
  const held = [];
  for (let i = 0; i < n; i++) {
    const s = net.createServer((c) => c.destroy());
    await new Promise((res, rej) => { s.once('error', rej); s.listen(base + i, '127.0.0.1', res); });
    held.push(s);
  }
  return () => Promise.all(held.map((s) => new Promise((r) => s.close(r)))).then(() => {});
}
/** The outcome of connecting to a unix path or a 127.0.0.1 port: `ok` or the error code. @param {string|number} where */
const probe = (where) => new Promise((resolve) => {
  const c = typeof where === 'number' ? net.connect(where, '127.0.0.1') : net.connect(where);
  c.on('connect', () => { c.destroy(); resolve('ok'); });
  c.on('error', (e) => resolve(/** @type {any} */ (e).code));
});
/** GET http://127.0.0.1:<port>/ with its own timeout. @returns {Promise<string>} the body */
const get = (port) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/', agent: false, timeout: 5000 }, (res) => {
    let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b));
  });
  req.on('timeout', () => req.destroy(new Error('GET timed out')));
  req.on('error', reject);
});
async function waitFor(cond, what, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}
/** True while a process whose command line matches exists. @param {string} re @returns {Promise<boolean>} */
const pgrep = (re) => new Promise((resolve) => { execFile('pgrep', ['-f', re], (e) => resolve(!e)); });

// An HTTP server for the box: prints the marker, whatever the path; the `up` line says it listens.
const serverCode = (port, mark) => `require("http").createServer((q,r)=>r.end(${JSON.stringify(mark)})).listen(${port},"127.0.0.1",()=>console.log("UP"))`;

/** A server that tolerates a half-close and replies `bytes` x's `delayMs` after the first data, then ends. As source for `node -e`. */
const slowServerCode = (listen, delayMs, bytes) => `require("net").createServer({allowHalfOpen:true},(c)=>{c.on("error",()=>{});c.once("data",()=>setTimeout(()=>c.end("x".repeat(${bytes})),${delayMs}))}).listen(${listen},()=>console.log("UP"))`;
/** Connect to a 127.0.0.1 port, send a request, and (when `half`) half-close at once; read until the server ends. Own timeout. @returns {Promise<number>} bytes received */
const request = (port, half, timeoutMs) => new Promise((resolve, reject) => {
  const c = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
  let n = 0;
  const t = setTimeout(() => { c.destroy(); reject(new Error(`no end after ${timeoutMs} ms (got ${n} bytes)`)); }, timeoutMs);
  c.on('data', (d) => { n += d.length; });
  c.on('end', () => { clearTimeout(t); c.end(); resolve(n); });
  c.on('close', () => { clearTimeout(t); resolve(n); });
  c.on('error', (e) => { clearTimeout(t); reject(e); });
  if (half) c.end('GET'); else c.write('GET');
});

describe('portSupportError (the socat version rule)', () => {
  for (const [out, ok] of [['socat version 1.7.4.1 on Mar 1 2026', false], ['socat version 1.7.99.0', false], ['socat version 1.8.0.0 on x', true],
    ['socat version 1.8.1.3 on x', true], ['socat version 2.0.0.0', true], ['socat version 1.8.0', true], ['nonsense', false], ['', false]]) {
    it(`${JSON.stringify(out)} -> ${ok ? 'ok' : 'refused'}`, () => {
      const e = portSupportError(out);
      if (ok) assert.equal(e, null);
      else assert.match(e.message, /^--port needs socat 1\.8\.0 or newer \(this machine has (\d+(\.\d+)*|unknown)\)$/);
    });
  }
  it('names the version it found', () => {
    assert.equal(portSupportError('socat version 1.7.4.1').message, '--port needs socat 1.8.0 or newer (this machine has 1.7.4.1)');
    assert.equal(portSupportError('garbage').message, '--port needs socat 1.8.0 or newer (this machine has unknown)');
  });
});

describe('openPorts (no sandbox)', () => {
  let rt;
  before(() => { rt = mkdtempSync('/tmp/bb-p-'); });
  after(() => { rmSync(rt, { recursive: true, force: true }); });

  it('the same number when free; the box lines name fd 4, 5 in order', async () => {
    const base = await freeRun(2);
    const p = await openPorts({ runtime: rt, ports: [base, base + 1] });
    try {
      assert.deepEqual(p.list.map((x) => [x.box, x.host]), [[base, base], [base + 1, base + 1]]);
      assert.equal(p.list[0].url, `http://127.0.0.1:${base}`);
      assert.equal(p.fds.length, 2);
      assert.ok(p.fds.every((f) => Number.isInteger(f) && f > 3));
      assert.match(p.inner, new RegExp(`-t 60 ACCEPT-FD:4,fork,shut-down TCP:127.0.0.1:${base} & socat -lf /dev/null -t 60 ACCEPT-FD:5,fork,shut-down TCP:127.0.0.1:${base + 1} & $`));
    } finally { p.close(); }
  });

  it('the box socat uses shut-down (without it each connection closes ~500 ms late)', async () => {
    const base = await freeRun(2);
    const p = await openPorts({ runtime: rt, ports: [base, base + 1] });
    try {
      const lines = p.inner.split('&').map((s) => s.trim()).filter((s) => s.startsWith('socat'));
      assert.equal(lines.length, 2);
      for (const l of lines) {
        assert.ok(l.includes('ACCEPT-FD:'), l);
        assert.ok(l.includes(',shut-down'), l);
      }
    } finally { p.close(); }
  });

  it('a busy number moves to the next free one: P and P+1 busy gives P+2', async () => {
    const base = await freeRun(3);
    const release = await hold(base, 2);
    const p = await openPorts({ runtime: rt, ports: [base] });
    try {
      assert.equal(p.list[0].host, base + 2);
      assert.equal(p.list[0].box, base);
    } finally { p.close(); await release(); }
  });

  it('ten busy in a row: rejects naming the ports tried, and leaves nothing open', async () => {
    const base = await freeRun(11);
    const release = await hold(base, 10);
    try {
      await assert.rejects(openPorts({ runtime: rt, ports: [base] }), (e) => {
        assert.equal(e.code, 'SBX_PORTS_BUSY');
        for (let i = 0; i < 10; i++) assert.ok(e.message.includes(String(base + i)), `names ${base + i}: ${e.message}`);
        assert.ok(!e.message.includes(String(base + 10)));
        return true;
      });
      assert.equal(await probe(base + 10), 'ECONNREFUSED', 'the eleventh port was never opened');
      assert.deepEqual(readdirSync(rt), [], 'no socket file is left');
    } finally { await release(); }
  });

  it('a port that is not an integer 1-65535 is refused before anything opens (it is pasted into a shell line)', async () => {
    for (const bad of [0, 65536, 3000.5, '3000; id', NaN]) await assert.rejects(openPorts({ runtime: rt, ports: [bad] }), /port must be an integer/);
  });

  it('close() leaves no listener and no socket file, and is safe twice', async () => {
    const base = await freeRun(1);
    const p = await openPorts({ runtime: rt, ports: [base] });
    p.handOver();
    assert.equal(await probe(base), 'ok');
    assert.ok(existsSync(join(rt, `p${base}.sock`)));
    p.close(); p.close();
    assert.equal(await probe(base), 'ECONNREFUSED');
    assert.deepEqual(readdirSync(rt), []);
  });

  // The one Node-private line (`server._handle.fd`) and the property it must keep: only the box accepts.
  it('pins the fd line: the fd is a number a child can accept on; this process stops listening at handOver', { timeout: 30000 }, async () => {
    const base = await freeRun(1);
    const p = await openPorts({ runtime: rt, ports: [base] });
    assert.equal(typeof p.fds[0], 'number');
    const link = join(rt, `p${base}.sock`);
    assert.equal(existsSync(link), false, 'no connect path before the hand-over');
    // A child that holds the fd and accepts on it; it prints when it accepts.
    const code = 'const n=require("net");n.createServer(c=>{console.log("ACCEPTED");c.end()}).listen({fd:3},()=>console.log("READY"))';
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe', p.fds[0]] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    try {
      p.handOver();
      await waitFor(() => out.includes('READY'), 'the child to listen');
      assert.equal(await probe(link), 'ok');
      await waitFor(() => out.includes('ACCEPTED'), 'the child to accept');
      // Which processes hold the listening socket: the child only, never this one.
      const ss = await new Promise((res) => execFile('ss', ['-lxpH'], (_e, o) => res(String(o))));
      const mine = ss.split('\n').filter((l) => l.includes(`p${base}.l`));
      assert.ok(mine.length > 0, `ss shows the listening socket: ${ss}`);
      assert.ok(mine.every((l) => l.includes(`pid=${child.pid},`) && !l.includes(`pid=${process.pid},`)), `only the child holds it: ${mine.join('\n')}`);
    } finally { child.kill('SIGKILL'); p.close(); }
  });

  // A named run whose sbx was SIGKILLed leaves its port files behind: the next run must still open the port.
  // A child holds the fd (as the box does), so a real connection can reach the socket after the hand-over.
  const reopens = async (dir, base) => {
    const p = await openPorts({ runtime: dir, ports: [base] });
    const child = spawn(process.execPath, ['-e', 'require("net").createServer(c=>c.end()).listen({fd:3},()=>console.log("READY"))'], { stdio: ['ignore', 'pipe', 'pipe', p.fds[0]] });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    try {
      p.handOver();
      await waitFor(() => out.includes('READY'), 'the child to listen');
      assert.equal(await probe(join(dir, `p${base}.sock`)), 'ok');
    } finally { child.kill('SIGKILL'); p.close(); }
    assert.deepEqual(readdirSync(dir), []);
  };

  it('a leftover p<N>.sock from a killed run does not stop the port from opening', { timeout: 30000 }, async () => {
    const dir = mkdtempSync('/tmp/bb-p-');
    try {
      const base = await freeRun(1);
      writeFileSync(join(dir, `p${base}.sock`), '');
      await reopens(dir, base);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a leftover p<N>.l socket file from a killed run does not stop the port from opening', { timeout: 30000 }, async () => {
    const dir = mkdtempSync('/tmp/bb-p-');
    try {
      const base = await freeRun(1);
      const stale = join(dir, `p${base}.l`);
      // python exits without unlinking what it bound: a real socket file with nobody listening.
      spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])', stale]);
      assert.ok(statSync(stale).isSocket(), 'the setup left a socket file');
      await reopens(dir, base);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // A client that sends its request and half-closes (curl, nc -N, many CLIs) still gets the reply.
  it('a client that half-closes still gets the whole late reply', { timeout: 60000 }, async () => {
    const dir = mkdtempSync('/tmp/bb-p-');
    try {
      const base = await freeRun(1);
      const p = await openPorts({ runtime: dir, ports: [base] });
      const child = spawn(process.execPath, ['-e', slowServerCode('{fd:3}', 500, 200000)], { stdio: ['ignore', 'pipe', 'pipe', p.fds[0]] });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      try {
        p.handOver();
        await waitFor(() => out.includes('UP'), 'the child to listen');
        assert.equal(await request(p.list[0].host, true, 20000), 200000);
      } finally { child.kill('SIGKILL'); p.close(); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

const CAN_RUN = bwrapUsable() && hasBin('socat') && hasBin('curl');
const SKIP = CAN_RUN ? false : 'needs bwrap, socat and curl (not run in this sandbox)';
const LIMITS_OK = CAN_RUN && (await probeLimits()).reason === null;

describe('a dev server opened from the host (needs bwrap, socat, curl)', { skip: SKIP }, () => {
  let root, home, proj, tmp, n = 0;
  before(() => {
    root = mkdtempSync('/tmp/bb-pt-');
    home = join(root, 'home'); proj = join(root, 'proj'); tmp = join(root, 'tmp');
    for (const d of [home, proj, tmp]) mkdirSync(d, { recursive: true });
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  const config = (cfg = {}) => {
    const dir = join(root, `x${n++}`);
    mkdirSync(join(dir, 'barebox'), { recursive: true });
    writeFileSync(join(dir, 'barebox', 'config.json'), JSON.stringify(cfg));
    return dir;
  };
  /** Start `sbx <args>`; output is kept as it arrives. */
  function sbx(args, { env = {}, cfg, cwd = proj } = {}) {
    const child = spawn('node', [CLI, ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: config(cfg), ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const closed = new Promise((resolve, reject) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`sbx timeout: out=${out} err=${err}`)); }, 40000);
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code, signal) => { clearTimeout(t); resolve({ code, signal }); });
    });
    return { child, out: () => out, err: () => err, closed };
  }
  const runtimeOf = (r) => /^runtime (\S+) \(/m.exec(r.err())?.[1];
  /** Stop a run the way a terminal does and wait for its end. */
  const stop = async (r) => { r.child.kill('SIGTERM'); return r.closed; };

  it('the host gets the page of the server inside', { timeout: 60000 }, async () => {
    const base = await freeRun(1);
    const r = sbx(['run', '--port', String(base), '--', 'node', '-e', serverCode(base, 'MARK-ONE')]);
    try {
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      assert.equal(await get(base), 'MARK-ONE');
      // Decision 3: the host side is 127.0.0.1 only, never 0.0.0.0.
      const ss = await new Promise((res) => execFile('ss', ['-ltnH', `sport = :${base}`], (_e, o) => res(String(o).trim())));
      assert.match(ss, new RegExp(`^LISTEN\\s+\\d+\\s+\\d+\\s+127\\.0\\.0\\.1:${base}\\s`), `bound to 127.0.0.1 only: ${ss}`);
      assert.equal(ss.split('\n').length, 1);
      assert.match(r.err(), new RegExp(`^port ${base}: http://127\\.0\\.0\\.1:${base} \\(the page runs in your browser, outside the box\\)$`, 'm'));
    } finally { await stop(r); }
  });

  it('a client that half-closes gets a 2 s late reply through the box, and the port keeps working', { timeout: 120000 }, async () => {
    const base = await freeRun(1);
    const r = sbx(['run', '--port', String(base), '--', 'node', '-e', slowServerCode(`${base},"127.0.0.1"`, 2000, 200000)]);
    try {
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      assert.equal(await request(base, true, 60000), 200000, 'half-closing client');
      assert.equal(await request(base, false, 60000), 200000, 'full-duplex client after it');
    } finally { await stop(r); }
  });

  it('curl gets it too, and a second port in the same run works', { timeout: 60000 }, async () => {
    const base = await freeRun(2);
    const code = `${serverCode(base, 'MARK-A')};${serverCode(base + 1, 'MARK-B')}`;
    const r = sbx(['run', '--port', String(base), '--port', String(base + 1), '--', 'node', '-e', code]);
    try {
      await waitFor(() => (r.out().match(/UP/g) ?? []).length === 2, 'both servers to start');
      assert.equal(await get(base), 'MARK-A');
      assert.equal(await get(base + 1), 'MARK-B');
    } finally { await stop(r); }
  });

  it('no new way out: the agent reaches neither a host-only listener nor the socket paths, exactly as without --port', { timeout: 120000 }, async () => {
    const base = await freeRun(1);
    const host = net.createServer((c) => c.destroy());
    await new Promise((res) => host.listen(0, '127.0.0.1', res));
    const hp = host.address().port;
    const runtime = mkdtempSync('/tmp/bb-pr-');
    try {
      // Exit code of each attempt: the host-only listener, then each socket file the host made for the forward.
      const script = `exec 3<>/dev/tcp/127.0.0.1/${hp} 2>/dev/null; echo "tcp=$?"; ` +
        `for f in ${runtime}/p${base}.sock ${runtime}/p${base}.l; do socat -u /dev/null UNIX-CONNECT:$f 2>/dev/null; echo "unix=$?"; done`;
      const codes = async (extra) => {
        const r = sbx(['run', ...extra, '--', 'bash', '-c', script], { env: { SBX_RUNTIME: runtime } });
        const end = await r.closed;
        assert.equal(end.code, 0, r.err());
        return r.out().split('\n').filter((l) => /^(tcp|unix)=/.test(l));
      };
      const without = await codes([]);
      const withPort = await codes(['--port', String(base)]);
      assert.deepEqual(withPort, without, 'the same exit codes with and without --port');
      assert.ok(without[0] !== 'tcp=0', `the host-only listener is not reachable: ${without}`);
      assert.ok(withPort.slice(1).every((l) => l !== 'unix=0'), `no socket is reachable: ${withPort}`);
    } finally { host.close(); rmSync(runtime, { recursive: true, force: true }); }
  });

  it('a busy host port moves to the next, and the start line says so; the box keeps its own number', { timeout: 60000 }, async () => {
    const base = await freeRun(2);
    const release = await hold(base, 1);
    const r = sbx(['run', '--port', String(base), '--', 'node', '-e', serverCode(base, 'MARK-MOVED')]);
    try {
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      assert.equal(await get(base + 1), 'MARK-MOVED');
      assert.match(r.err(), new RegExp(`^port ${base}: http://127\\.0\\.0\\.1:${base + 1} \\(${base} was busy; the page runs in your browser, outside the box\\)$`, 'm'));
    } finally { await stop(r); await release(); }
  });

  it('ten busy ports: exit 2 before the box starts, naming the ports; the agent never runs', { timeout: 60000 }, async () => {
    const base = await freeRun(10);
    const release = await hold(base, 10);
    try {
      const r = sbx(['run', '--port', String(base), '--', 'bash', '-c', 'echo AGENT-RAN']);
      const end = await r.closed;
      assert.equal(end.code, 2, r.err());
      assert.ok(!r.out().includes('AGENT-RAN'));
      for (let i = 0; i < 10; i++) assert.ok(r.err().includes(String(base + i)), `names ${base + i}: ${r.err()}`);
      assert.doesNotMatch(r.out(), /^done/m, 'no run ended: it never started');
    } finally { await release(); }
  });

  it('a bad --port is a usage error (exit 2)', { timeout: 30000 }, async () => {
    for (const bad of ['0', '65536', 'abc', '3000x', '-1']) {
      const r = sbx(['run', '--port', bad, '--', 'true']);
      assert.equal((await r.closed).code, 2, `--port ${bad}: ${r.err()}`);
      assert.match(r.err(), /^usage:/m);
    }
  });

  it('a WebSocket upgrade passes both ways', { timeout: 60000 }, async () => {
    const base = await freeRun(1);
    // A tiny WebSocket echo server: the handshake by hand, one short masked frame in, the same text back.
    const server = `const c=require("crypto");require("http").createServer().on("upgrade",(q,s)=>{` +
      `s.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: "+` +
      `c.createHash("sha1").update(q.headers["sec-websocket-key"]+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64")+"\\r\\n\\r\\n");` +
      `s.on("data",d=>{const l=d[1]&127;const m=d.subarray(2,6);const t=Buffer.from(d.subarray(6,6+l).map((b,i)=>b^m[i%4]));` +
      `s.write(Buffer.concat([Buffer.from([0x81,t.length]),t]))})}).listen(${base},"127.0.0.1",()=>console.log("UP"))`;
    const r = sbx(['run', '--port', String(base), '--', 'node', '-e', server]);
    try {
      await waitFor(() => r.out().includes('UP'), 'the ws server to start');
      await waitFor(() => r.err().includes(`port ${base}: `), 'the port start line');
      assert.ok(r.err().includes(`port ${base}: http://127.0.0.1:${base} `), `the port did not move: ${r.err()}`);
      const echoed = await new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${base}/`);
        const t = setTimeout(() => reject(new Error('websocket timed out')), 8000);
        ws.onopen = () => ws.send('ping-through-the-box');
        ws.onmessage = (ev) => { clearTimeout(t); ws.close(); resolve(ev.data); };
        ws.onerror = () => { clearTimeout(t); reject(new Error('websocket error')); };
      });
      assert.equal(echoed, 'ping-through-the-box');
    } finally { await stop(r); }
  });

  it('--json: one port event per port on stdout, and no human port line', { timeout: 60000 }, async () => {
    const base = await freeRun(2);
    const release = await hold(base, 1);
    const r = sbx(['run', '--json', '--port', String(base), '--port', String(base + 5), '--', 'bash', '-c', 'exit 0']);
    try {
      assert.equal((await r.closed).code, 0, r.err());
      const ev = r.out().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'port');
      assert.deepEqual(ev, [
        { ev: 'port', box: base, host: base + 1, url: `http://127.0.0.1:${base + 1}` },
        { ev: 'port', box: base + 5, host: base + 5, url: `http://127.0.0.1:${base + 5}` },
      ]);
      assert.doesNotMatch(r.err(), /^port \d+:/m);
    } finally { await release(); }
  });

  it('a socat older than 1.8.0: exit 2 with the message, before anything starts', { timeout: 60000 }, async () => {
    const shim = join(root, `shim${n++}`);
    mkdirSync(shim);
    writeFileSync(join(shim, 'socat'), '#!/bin/sh\necho "socat version 1.7.4.1 on Jan 1 2024"\n');
    chmodSync(join(shim, 'socat'), 0o755);
    const r = sbx(['run', '--port', '3000', '--', 'bash', '-c', 'echo AGENT-RAN'], { env: { PATH: `${shim}:${process.env.PATH}` } });
    const end = await r.closed;
    assert.equal(end.code, 2, r.err());
    assert.match(r.err(), /^--port needs socat 1\.8\.0 or newer \(this machine has 1\.7\.4\.1\)$/m);
    assert.ok(!r.out().includes('AGENT-RAN'));
    assert.doesNotMatch(r.err(), /^runtime /m, 'nothing was started');
    // Without --port the same old socat changes nothing.
    const plain = sbx(['run', '--', 'bash', '-c', 'echo PLAIN'], { env: { PATH: `${shim}:${process.env.PATH}` } });
    await plain.closed;
    assert.doesNotMatch(plain.err(), /--port needs socat/);
  });

  it('with limits on (the box runs in a systemd scope with env -i): the forward still works', { timeout: 60000, skip: LIMITS_OK ? false : 'needs a systemd user session' }, async () => {
    const base = await freeRun(1);
    const r = sbx(['run', '--port', String(base), '--', 'node', '-e', serverCode(base, 'MARK-LIMITS')], { cfg: { limits: { memoryMB: 1024 } } });
    try {
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      assert.match(r.err(), /^limits: memory 1024 MB/m, 'limits are on');
      assert.equal(await get(base), 'MARK-LIMITS');
    } finally { await stop(r); }
  });

  describe('nothing is left listening', () => {
    /** After a run ended: the host port refuses, no ACCEPT-FD socat for that box port is left, the runtime dir state is as named. */
    async function assertGone(base, box = base) {
      assert.equal(await probe(base), 'ECONNREFUSED', 'the host port is closed');
      assert.equal(await pgrep(`^socat -lf /dev/null -t 60 ACCEPT-FD:4,fork,shut-down TCP:127.0.0.1:${box}$`), false, 'no forwarding socat is left');
    }

    it('after a normal end: no host port, no socat, the runtime dir gone', { timeout: 60000 }, async () => {
      const base = await freeRun(1);
      const r = sbx(['run', '--port', String(base), '--', 'bash', '-c', 'echo UP; exit 0']);
      assert.equal((await r.closed).code, 0, r.err());
      await assertGone(base);
      assert.equal(existsSync(runtimeOf(r)), false);
    });

    it('after a stop (SIGTERM): no host port, no socat, the runtime dir gone', { timeout: 60000 }, async () => {
      const base = await freeRun(1);
      const r = sbx(['run', '--port', String(base), '--', 'node', '-e', serverCode(base, 'M')]);
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      assert.equal(await pgrep(`^socat -lf /dev/null -t 60 ACCEPT-FD:4,fork,shut-down TCP:127.0.0.1:${base}$`), true, 'the forwarding socat runs before the stop');
      assert.equal((await stop(r)).code, 143, r.err());
      await assertGone(base);
      assert.equal(existsSync(runtimeOf(r)), false);
    });

    it('after SIGKILL of sbx: the box dies, no host port, no socat; only the two socket files stay in the runtime dir (nothing listens on them)', { timeout: 60000 }, async () => {
      const base = await freeRun(1);
      const r = sbx(['run', '--port', String(base), '--', 'node', '-e', serverCode(base, 'M')]);
      await waitFor(() => r.out().includes('UP'), 'the server to start');
      const rt = runtimeOf(r);
      r.child.kill('SIGKILL');
      await r.closed;
      try {
        await waitFor(async () => !(await pgrep(`^socat -lf /dev/null -t 60 ACCEPT-FD:4,fork,shut-down TCP:127.0.0.1:${base}$`)), 'the box to die with sbx');
        await assertGone(base);
        // The known SIGKILL leftover: the files (as agent.sock is), swept with the runtime dir; no process listens on them.
        const left = readdirSync(rt).filter((f) => f.startsWith(`p${base}.`)).sort();
        assert.deepEqual(left, [`p${base}.l`, `p${base}.sock`].filter((f) => left.includes(f)));
        for (const f of left) assert.notEqual(await probe(join(rt, f)), 'ok', `${f} is not accepting`);
      } finally { rmSync(rt, { recursive: true, force: true }); }
    });
  });
});

describe('run({ ports, onPorts }) from the library (needs bwrap, socat, curl)', { skip: SKIP }, () => {
  it('onPorts fires before the command starts, the audit has one note per port, and the result is unchanged', { timeout: 60000 }, async () => {
    const base = await freeRun(1);
    const proj = mkdtempSync('/tmp/bb-pl-');
    const kept = mkdtempSync('/tmp/bb-pk-');
    const seen = [];
    let out = '';
    try {
      const res = await run({
        proj, kept, command: ['bash', '-c', 'echo AGENT-RAN'],
        ports: [base], onPorts: (list) => seen.push({ list, ranYet: out.includes('AGENT-RAN') }),
        stdout: { write: (c) => { out += c; } }, limits: null,
      });
      assert.equal(res.exit, 0);
      assert.deepEqual(seen, [{ list: [{ box: base, host: base, url: `http://127.0.0.1:${base}` }], ranYet: false }]);
      const lines = readFileSync(runtimePaths(kept).audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const notes = lines.filter((l) => l.verdict === 'port');
      assert.equal(notes.length, 1);
      assert.equal(notes[0].meta.box, base);
      assert.equal(notes[0].meta.host, base);
      assert.equal(await probe(base), 'ECONNREFUSED');
    } finally { rmSync(proj, { recursive: true, force: true }); rmSync(kept, { recursive: true, force: true }); }
  });
});
