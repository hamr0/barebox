// M19 part A: a run ends one way however it ends, and leaves two folders (a live one that goes,
// a kept one with the audit and the undo layer). Pure checks first (the kept dir, the clean-up,
// the end text, `proxy.close()`), then real sandboxes through the CLI and the library (bwrap,
// unix sockets, socat, curl: a loud skip elsewhere, green in a real shell and CI).
// Process checks use exact markers (`^sleep <number>`), never a loose `pgrep -f`; every
// sandbox test has its own timeout so a hang fails by name.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { Writable } from 'node:stream';
import net from 'node:net';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProxy } from '../src/proxy.js';
import { run, endText } from '../src/run.js';
import { seams, probeLimits } from '../src/limits.js';
import { upperIsEmpty, diffOverlay } from '../src/overlay.js';
import { endRuntime, keptDir, keptParent, newestKept, runtimePaths } from '../src/runtime.js';
import { bwrapUsable, hasBin } from './fixtures/probes.mjs';
import { startHttp } from './fixtures/upstream.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/cli.js');
const UID = process.getuid();
const KEPT_RE = /^agent-default-\d{8}T\d{4}Z-[0-9a-f]{4}$/;

function canUnix() {
  return new Promise((resolve) => {
    const p = join('/tmp', `bb-m19probe-${process.pid}.sock`);
    const s = net.createServer();
    s.on('error', () => resolve(false));
    s.listen(p, () => s.close(() => { try { rmSync(p); } catch {} resolve(true); }));
  });
}
const UNIX = await canUnix();
const CAN_RUN = bwrapUsable() && UNIX && hasBin('socat') && hasBin('curl');
const SKIP = CAN_RUN ? false : 'needs bwrap, unix sockets, socat and curl (not run in this sandbox)';

async function waitFor(cond, what, timeoutMs = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A marker number no other test uses: the agent's `sleep` carries it. @returns {number} */
let markerN = 700000 + (process.pid % 1000) * 100;
const marker = () => ++markerN;

/** True while a process whose command line starts exactly `sleep <mark>` exists. @param {number} mark @returns {Promise<boolean>} */
const sleeping = (mark) => new Promise((resolve) => {
  execFile('pgrep', ['-f', `^sleep ${mark}$`], (e) => resolve(!e));
});

/** True when the barebox scope of an `sbx` pid is not running (or never was). @param {number} pid @returns {Promise<boolean>} */
const unitGone = (pid) => new Promise((resolve) => {
  execFile('systemctl', ['--user', 'is-active', `barebox-agent-${pid}.scope`], (_e, out) => resolve(!/^(active|activating|deactivating)/.test(String(out).trim())));
});

/** The audit's lines. @param {string} kept @returns {any[]} */
const auditOf = (kept) => readFileSync(runtimePaths(kept).audit, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const endLineOf = (kept) => auditOf(kept).filter((l) => l.verdict === 'end');

describe('kept dir (no sandbox needed)', () => {
  let root;
  before(() => { root = mkdtempSync(join(tmpdir(), 'bb-m19k-')); });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  it('is <agent>-<profile>-<UTC minute>-<4 hex>, owner-only, under the parent it is given', () => {
    const now = new Date('2026-12-06T09:04:59.999Z');
    const dir = keptDir({ agent: 'agent', parent: join(root, 'p1'), now });
    assert.match(basename(dir), /^agent-default-20261206T0904Z-[0-9a-f]{4}$/);
    assert.equal(dirname(dir), join(root, 'p1'));
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(dirname(dir)).mode & 0o777, 0o700);
    assert.match(basename(keptDir({ agent: 'docs-bot', profile: 'strict', parent: join(root, 'p1'), now })), /^docs-bot-strict-20261206T0904Z-[0-9a-f]{4}$/);
    assert.notEqual(keptDir({ agent: 'agent', parent: join(root, 'p1'), now }), dir, 'two runs in one minute do not share a dir');
  });

  it('defaults to <tmpdir>/barebox-<uid>; `~/` is the home dir', () => {
    assert.equal(keptParent(null), join(tmpdir(), `barebox-${UID}`));
    assert.equal(keptParent('~/runs', { HOME: '/h' }), '/h/runs');
    assert.equal(keptParent('/abs/runs', { HOME: '/h' }), '/abs/runs');
    const home = join(root, 'home');
    const dir = keptDir({ agent: 'agent', parent: '~/kept', env: { HOME: home } });
    assert.equal(dirname(dir), join(home, 'kept'));
  });

  it('a parent owned by another uid is refused', { skip: UID === 0 ? 'root owns everything' : false }, () => {
    assert.throws(() => keptDir({ agent: 'agent', parent: '/usr' }), /is owned by uid 0, not you/);
  });

  it('a bad agent name is refused before anything is made', () => {
    assert.throws(() => keptDir({ agent: '../x', parent: join(root, 'p2') }), /bad agent name/);
    assert.ok(!existsSync(join(root, 'p2')));
  });

  it('newestKept picks the newest run of that name that has its undo layer, not a name that only starts the same', () => {
    const parent = join(root, 'p3');
    const mk = (dir, agent) => { mkdirSync(join(parent, dir, 'overlay', agent), { recursive: true }); };
    mk('n1-default-20261206T0900Z-aaaa', 'n1');
    mk('n1-default-20261206T0905Z-bbbb', 'n1');
    mk('n1-strict-20261206T0910Z-cccc', 'n1');
    mkdirSync(join(parent, 'n1-default-20261206T0920Z-dddd'), { recursive: true }); // no undo layer: skipped
    mk('n1-x-default-20261206T0930Z-eeee', 'n1-x'); // agent n1-x, not n1
    assert.equal(newestKept('n1', parent), join(parent, 'n1-strict-20261206T0910Z-cccc'));
    assert.equal(newestKept('n1-x', parent), join(parent, 'n1-x-default-20261206T0930Z-eeee'));
    assert.equal(newestKept('nope', parent), null);
    assert.equal(newestKept('n1', join(root, 'missing')), null);
  });

  it('upperIsEmpty: one shallow look; ignored names and commit folders do not count', () => {
    const up = join(root, 'upper');
    mkdirSync(up, { recursive: true });
    assert.equal(upperIsEmpty(up, new Set(['node_modules'])), true);
    mkdirSync(join(up, 'node_modules'));
    assert.equal(upperIsEmpty(up, new Set(['node_modules'])), true);
    writeFileSync(join(up, 'f.txt'), 'x');
    assert.equal(upperIsEmpty(up, new Set(['node_modules'])), false);
  });

  it('a refused `sbx run` (SBX_RUNTIME with --name, exit 2) leaves no kept folder behind', async () => {
    const runs = join(root, 'refused-runs');
    const xdg = join(root, 'refused-xdg');
    mkdirSync(join(xdg, 'barebox'), { recursive: true });
    writeFileSync(join(xdg, 'barebox', 'config.json'), JSON.stringify({ runsDir: runs }));
    const r = await new Promise((resolve) => execFile('node', [CLI, 'run', '--name', 't2', '--', 'true'],
      { env: { ...process.env, XDG_CONFIG_HOME: xdg, SBX_RUNTIME: join(root, 'rt-refused') } },
      (e, _o, stderr) => resolve({ code: e ? e.code : 0, stderr })));
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /give --name or SBX_RUNTIME, not both/);
    assert.deepEqual(existsSync(runs) ? readdirSync(runs) : [], []);
  });

  it('endRuntime: a dir the run made goes; any other keeps its place and loses the run-only folders', () => {
    const rt = join(root, 'rt');
    for (const d of ['socks', 'asks', 'answers', 'held']) mkdirSync(join(rt, d), { recursive: true });
    for (const f of ['socks/a.sock', 'asks/h1.json', 'answers/h1.json', 'held/h1']) writeFileSync(join(rt, f), 'x');
    writeFileSync(join(rt, 'keep.me'), 'x');
    endRuntime(rt, false);
    for (const d of ['socks', 'asks', 'answers', 'held']) assert.deepEqual(readdirSync(join(rt, d)), [], d);
    assert.ok(existsSync(join(rt, 'keep.me')), 'the dir itself and the rest stay');
    endRuntime(rt, true);
    assert.ok(!existsSync(rt));
  });
});

describe('test/setup-env.mjs (the per-process temp dir)', () => {
  it('points TMPDIR at a bt-* dir that exists while the process runs and is gone after it exits', async () => {
    const setup = join(dirname(fileURLToPath(import.meta.url)), 'setup-env.mjs');
    const { stdout } = await new Promise((resolve, reject) => execFile(process.execPath,
      ['--import', setup, '-e', 'require("node:fs").writeFileSync(process.env.TMPDIR + "/x", "y"); console.log(process.env.TMPDIR)'],
      { encoding: 'utf8' }, (e, so, se) => (e ? reject(e) : resolve({ stdout: so, stderr: se }))));
    const dir = stdout.trim();
    assert.match(basename(dir), /^bt-/);
    assert.ok(!existsSync(dir), `${dir} must be removed when the process exits`);
  });
});

describe('the end text and the proxy end (no sandbox needed)', () => {
  it('endText says how the run ended', () => {
    assert.equal(endText({ how: 'exit', signal: null, exit: 3 }), 'exit 3');
    assert.equal(endText({ how: 'signal', signal: 'SIGINT', exit: 143 }), 'stopped by SIGINT (agent exit 143)');
    assert.equal(endText({ how: 'signal', signal: null, exit: 1 }), 'stopped by a stop request (agent exit 1)');
    assert.equal(endText({ how: 'limit', signal: null, exit: 137 }), 'killed by the memory limit (exit 137)');
  });

  it('proxy.close() is idempotent and refuseHolds() on an idle proxy refuses nothing', { timeout: 30000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-m19c-'));
    try {
      const paths = runtimePaths(root);
      const proxy = createProxy({ port: 0, runtime: root, logFile: paths.audit, clientIdleMs: 5000 });
      await proxy.ready;
      assert.equal(await proxy.refuseHolds(), 0);
      const first = proxy.close();
      assert.equal(proxy.close(), first, 'a second close() is the first one');
      await first;
      await proxy.close();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('a run ends one way (needs bwrap, unix sockets, socat, curl)', { skip: SKIP }, () => {
  let root, home, proj, tmp, up;
  /** Per-test config dirs and the runs they made, so a test sees only its own kept dirs. */
  let n = 0;

  before(async () => {
    root = mkdtempSync('/tmp/bb-m19-');
    home = join(root, 'home'); proj = join(root, 'proj'); tmp = join(root, 'tmp');
    for (const d of [home, proj, tmp]) mkdirSync(d, { recursive: true });
    writeFileSync(join(proj, 'a.txt'), 'x\n');
    up = await startHttp();
  });
  after(async () => {
    await up?.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A fresh config dir holding `cfg`. @returns {string} the XDG_CONFIG_HOME */
  function config(cfg = { hosts: { allow: ['127.0.0.1'] } }) {
    const dir = join(root, `x${n++}`);
    mkdirSync(join(dir, 'barebox'), { recursive: true });
    writeFileSync(join(dir, 'barebox', 'config.json'), JSON.stringify(cfg));
    return dir;
  }

  /** Start `sbx <args>`; its output is kept as it arrives. `group` makes sbx lead its own process
   *  group, as a terminal's foreground job does, so `process.kill(-pid, sig)` is a terminal signal. */
  function sbx(args, { env = {}, cfg, cwd = proj, group = false } = {}) {
    const t0 = Date.now();
    const child = spawn('node', [CLI, ...args], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: group,
      env: { ...process.env, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: config(cfg), SBX_UNSAFE_TEST_ALLOW_LOOPBACK: '1', ...env },
    });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const closed = new Promise((resolve, reject) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`sbx timeout: out=${out} err=${err}`)); }, 40000);
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code, signal) => { clearTimeout(t); resolve({ code, signal, at: Date.now() }); });
    });
    return { child, out: () => out, err: () => err, closed, t0 };
  }
  const keptOf = (r) => /^kept: (\S+)/m.exec(r.err())?.[1];
  const runtimeOf = (r) => /^runtime (\S+) \(/m.exec(r.err())?.[1];

  /** What every ending must leave behind: one end line, one audit start and end, no live dir, no process, no unit. */
  async function assertEnded(r, { how, mark }) {
    const done = r.out().match(/^done .*$/gm) ?? [];
    assert.equal(done.length, 1, `the end line prints once: ${r.out()}`);
    const kept = keptOf(r);
    assert.ok(kept, `the end line names the kept dir: ${r.err()}`);
    const lines = auditOf(kept);
    assert.equal(lines.filter((l) => l.verdict === 'start').length, 1, 'one audit start line');
    const ends = lines.filter((l) => l.verdict === 'end');
    assert.equal(ends.length, 1, 'one audit end line');
    assert.equal(ends[0].meta.how, how);
    assert.equal(ends[0].meta.kept, kept);
    assert.equal(lines.find((l) => l.verdict === 'start').meta.kept, kept);
    const rt = runtimeOf(r);
    assert.ok(rt && !existsSync(rt), `the live dir is gone: ${rt}`);
    if (mark) assert.equal(await sleeping(mark), false, `no process "sleep ${mark}" is left`);
    assert.equal(await unitGone(r.child.pid), true, 'no barebox scope is left');
    return ends[0].meta;
  }

  for (const [sig, code] of [['SIGINT', 130], ['SIGHUP', 129], ['SIGTERM', 143]]) {
    it(`${sig}: the end line once, the audit's end line, the live dir gone, nothing left, exit ${code}`, { timeout: 60000 }, async () => {
      const mark = marker();
      const r = sbx(['run', '--', 'bash', '-c', `echo UP; exec sleep ${mark}`]);
      await waitFor(() => r.out().includes('UP'), 'the agent to start');
      assert.equal(await sleeping(mark), true, 'the agent is running before the stop');
      r.child.kill(sig);
      const end = await r.closed;
      assert.equal(end.code, code, `exit code (signal ${end.signal}): ${r.err()}`);
      assert.match(r.out(), new RegExp(`^done stopped by ${sig} \\(agent exit \\d+\\)$`, 'm'));
      const meta = await assertEnded(r, { how: 'signal', mark });
      assert.equal(meta.signal, sig);
      assert.equal(meta.asksRefused, 0);
    });
  }

  it('an agent that ignores TERM is gone within 5 s plus 1 s, and the grace was really waited', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--', 'sh', '-c', `trap "" TERM; echo UP; exec sleep ${mark}`]);
    await waitFor(() => r.out().includes('UP'), 'the agent to start');
    const t0 = Date.now();
    r.child.kill('SIGTERM');
    let closedEarly = false;
    r.closed.then(() => { closedEarly = true; }, () => {});
    await waitFor(() => r.err().includes('sbx: stopping the agent (up to 5 s; Ctrl-C again to kill it now)'), 'the stopping line', 1000);
    assert.equal(closedEarly, false, 'the stopping line prints before the run ends');
    const end = await r.closed;
    const took = end.at - t0;
    assert.equal(end.code, 143);
    assert.ok(took >= 4900, `SIGTERM alone does not end it: it took ${took} ms`);
    assert.ok(took < 6000, `gone within 5 s plus 1 s, took ${took} ms`);
    const meta = await assertEnded(r, { how: 'signal', mark });
    assert.ok(meta.graceMs >= 4900 && meta.graceMs < 6000, `the audit records the grace used: ${meta.graceMs}`);
  });

  it('a second SIGINT skips the wait: a TERM-ignoring agent ends within 2 s of it', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--', 'sh', '-c', `trap "" TERM; echo UP; exec sleep ${mark}`]);
    await waitFor(() => r.out().includes('UP'), 'the agent to start');
    r.child.kill('SIGINT');
    await new Promise((res) => setTimeout(res, 300)); // the first stop is under way: the agent ignores TERM
    const t0 = Date.now();
    r.child.kill('SIGINT');
    const end = await r.closed;
    const took = end.at - t0;
    assert.equal(end.code, 130);
    assert.ok(took < 2000, `ended ${took} ms after the second Ctrl-C`);
    assert.match(r.err(), /second Ctrl-C: not waiting for the agent, killing it now/);
    assert.equal(r.err().split('sbx: stopping the agent (up to 5 s; Ctrl-C again to kill it now)').length - 1, 1, 'the stopping line prints exactly once');
    await assertEnded(r, { how: 'signal', mark });
  });

  it('a fast-stopping agent: sbx is out within 1 s of the stop (the grace timer must not hold it)', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--', 'bash', '-c', `trap 'exit 0' TERM; echo UP; sleep ${mark} & wait`]);
    await waitFor(() => r.out().includes('UP'), 'the agent to start');
    const t0 = Date.now();
    r.child.kill('SIGTERM');
    const end = await r.closed;
    const took = end.at - t0;
    assert.equal(end.code, 143);
    assert.ok(took < 1000, `sbx took ${took} ms to end after the stop`);
    const meta = await assertEnded(r, { how: 'signal', mark });
    assert.ok(meta.graceMs < 1000, `grace used: ${meta.graceMs}`);
  });

  it('a waiting ask on SIGINT: the agent sees the refusal, nothing is left held, the upstream gets nothing, the audit says sbx ended', { timeout: 60000 }, async () => {
    const rt = join(root, `rt-ask-${n++}`);
    mkdirSync(rt, { recursive: true });
    const hits = up.hits.get('/hold') ?? 0;
    const r = sbx(['run', '--mode', 'ask', '--', 'bash', '-c',
      `curl -s -o /dev/null -w 'HTTP:%{http_code}\\n' --max-time 20 -X POST -d marker http://127.0.0.1:${up.port}/hold; echo CURLEXIT:$?`], { env: { SBX_RUNTIME: rt } });
    await waitFor(() => /^ask h1 /m.test(r.out()), 'the ask to be held');
    assert.deepEqual(readdirSync(join(rt, 'held')), ['h1'], 'the body is spooled while the ask waits');
    assert.deepEqual(readdirSync(join(rt, 'asks')), ['h1.json']);
    r.child.kill('SIGINT');
    const end = await r.closed;
    assert.equal(end.code, 130, r.err());
    assert.match(r.out(), /^HTTP:403$/m, `the agent saw the refusal: ${r.out()}`);
    assert.match(r.out(), /^CURLEXIT:0$/m, 'curl got an HTTP answer, not a dropped connection');
    assert.match(r.out(), /^decided h1 deny \(sbx ended\)$/m);
    for (const d of ['held', 'asks', 'answers', 'socks']) assert.deepEqual(readdirSync(join(rt, d)), [], `${d} is empty`);
    assert.ok(existsSync(rt), 'a dir the user named keeps its place');
    assert.equal(up.hits.get('/hold') ?? 0, hits, 'the upstream got no request');
    const kept = keptOf(r);
    const decide = auditOf(kept).find((l) => l.verdict === 'decide');
    assert.equal(decide.meta.decision, 'deny');
    assert.equal(decide.meta.reason, 'sbx ended');
    const meta = endLineOf(kept)[0].meta;
    assert.equal(meta.asksRefused, 1);
    assert.equal(meta.how, 'signal');
    assert.equal(await unitGone(r.child.pid), true);
  });

  it('a terminal Ctrl-C (SIGINT to the whole process group) runs the stop sequence', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--mode', 'ask', '--', 'bash', '-c',
      `trap 'echo GOT_TERM; exit 7' TERM; curl -s -o /dev/null -w 'HTTP:%{http_code}\\n' --max-time 20 -X POST -d marker http://127.0.0.1:${up.port}/hold; echo CURLEXIT:$?; sleep ${mark} & wait`], { group: true });
    await waitFor(() => /^ask h1 /m.test(r.out()), 'the ask to be held');
    process.kill(-r.child.pid, 'SIGINT');
    const end = await r.closed;
    assert.equal(end.code, 130, r.err());
    assert.match(r.out(), /^HTTP:403$/m, `the agent saw the refusal: ${r.out()}`);
    assert.match(r.out(), /^CURLEXIT:0$/m);
    assert.match(r.out(), /^GOT_TERM$/m, `the agent was stopped by sbx's TERM: ${r.out()}`);
    assert.match(r.out(), /^done stopped by SIGINT \(agent exit 7\)$/m);
    await assertEnded(r, { how: 'signal', mark });
  });

  it('a closed terminal (SIGHUP to the whole process group) runs the stop sequence', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--', 'bash', '-c', `trap 'echo GOT_TERM; exit 7' TERM; echo UP; sleep ${mark} & wait`], { group: true });
    await waitFor(() => r.out().includes('UP'), 'the agent to start');
    process.kill(-r.child.pid, 'SIGHUP');
    const end = await r.closed;
    assert.equal(end.code, 129, r.err());
    assert.match(r.out(), /^GOT_TERM$/m, `the agent was stopped by sbx's TERM: ${r.out()}`);
    assert.match(r.out(), /^done stopped by SIGHUP \(agent exit 7\)$/m);
    await assertEnded(r, { how: 'signal', mark });
  });

  it('a normal exit writes the end line with how exit, and the live dir goes', { timeout: 60000 }, async () => {
    const r = sbx(['run', '--', 'bash', '-c', 'exit 3']);
    const end = await r.closed;
    assert.equal(end.code, 3, r.err());
    assert.match(r.out(), /^done exit 3$/m);
    const meta = await assertEnded(r, { how: 'exit' });
    assert.equal(meta.exit, 3);
    assert.equal(meta.signal, null);
    assert.equal(meta.graceMs, 0);
    assert.match(basename(keptOf(r)), KEPT_RE);
    assert.match(r.err(), new RegExp(`^kept: ${keptOf(r).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(cleared on reboot\\)$`, 'm'));
  });

  it('--json: one done event with how, signal and the kept dir', { timeout: 60000 }, async () => {
    const mark = marker();
    const r = sbx(['run', '--json', '--', 'bash', '-c', `echo UP >&2; exec sleep ${mark}`]);
    await waitFor(() => r.err().includes('UP'), 'the agent to start');
    r.child.kill('SIGTERM');
    const end = await r.closed;
    assert.equal(end.code, 143);
    const done = r.out().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'done');
    assert.equal(done.length, 1);
    assert.equal(done[0].how, 'signal');
    assert.equal(done[0].signal, 'SIGTERM');
    assert.match(basename(done[0].kept), KEPT_RE);
    assert.equal(done[0].clearedOnReboot, true);
  });

  it('a limit kill (injected, never a real OOM kill) writes the end line with how limit', { timeout: 60000 }, async (t) => {
    if ((await probeLimits()).reason) { t.skip('no systemd user session here: limits are off'); return; }
    const real = seams.systemctl;
    seams.systemctl = async (args) => (args.includes('show') ? 'oom-kill\n' : '');
    try {
      const res = await run({ proj, command: ['true'], stdout: sink().stream, stderr: sink().stream });
      assert.equal(res.how, 'limit');
      assert.equal(res.limits.hit.memory, true);
      const end = endLineOf(res.kept);
      assert.equal(end.length, 1);
      assert.equal(end[0].meta.how, 'limit');
      assert.equal(end[0].meta.limit.memory, true);
      assert.equal(endText(res), 'killed by the memory limit (exit 0)');
      rmSync(res.kept, { recursive: true, force: true });
    } finally { seams.systemctl = real; }
  });

  describe('kept dir, config runsDir and the mask', () => {
    it('runsDir is honoured, the kept dir is 0700, a parent of another uid is refused', { timeout: 60000 }, async () => {
      const runs = join(root, 'runs-a');
      const tmp2 = join(root, 'tmp2');
      mkdirSync(tmp2, { recursive: true });
      const r = sbx(['run', '--', 'true'], { cfg: { runsDir: runs }, env: { TMPDIR: tmp2 } });
      assert.equal((await r.closed).code, 0, r.err());
      const kept = keptOf(r);
      assert.equal(dirname(kept), runs);
      assert.match(basename(kept), KEPT_RE);
      assert.equal(statSync(kept).mode & 0o777, 0o700);
      assert.doesNotMatch(r.err(), /cleared on reboot/, 'a dir outside the tmp dir is not cleared on reboot');
      assert.ok(!existsSync(join(tmp2, `barebox-${UID}`)), 'nothing went to the default parent');
      if (UID !== 0) {
        const bad = sbx(['run', '--', 'true'], { cfg: { runsDir: '/usr' } });
        assert.equal((await bad.closed).code, 1);
        assert.match(bad.err(), /run failed: .*is owned by uid 0, not you/);
      }
    });

    it('a runsDir under $HOME is masked inside the box: the agent cannot read the audit', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--', 'bash', '-c', 'ls -A "$HOME"/runs-m/*/ | wc -l; cat "$HOME"/runs-m/*/gate.jsonl; echo CAT:$?'],
        { cfg: { runsDir: '~/runs-m' } });
      assert.equal((await r.closed).code, 0, r.err());
      const kept = keptOf(r);
      assert.equal(dirname(kept), join(home, 'runs-m'));
      assert.match(r.out(), /^0$/m, `nothing listed inside the kept dir: ${r.out()}`);
      assert.doesNotMatch(r.out(), /"verdict"/, 'the audit is not readable from inside');
      assert.match(r.out(), /^CAT:[1-9]/m);
      assert.ok(readFileSync(runtimePaths(kept).audit, 'utf8').includes('"verdict":"start"'), 'the audit itself is fine on the host');
    });
  });

  describe('undo is opt-in (--overlay)', () => {
    it('--overlay: a write lands in the kept dir\'s upper, the end line says changes are waiting, `sbx diff --run` shows it from a later process', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--overlay', '--', 'bash', '-c', 'echo hi > new.txt; echo WROTE']);
      assert.equal((await r.closed).code, 0, r.err());
      assert.match(r.out(), /WROTE/);
      const kept = keptOf(r);
      assert.equal(readFileSync(join(kept, 'overlay', 'agent', 'upper', 'new.txt'), 'utf8'), 'hi\n');
      assert.ok(!existsSync(join(proj, 'new.txt')), 'the project is untouched');
      assert.match(r.err(), new RegExp(`^undo: changes waiting — review with: sbx diff --run ${kept}$`, 'm'));
      const later = await new Promise((resolve) => {
        execFile('node', [CLI, 'diff', '--run', kept], { env: { ...process.env, HOME: home, XDG_CONFIG_HOME: config() } }, (e, stdout, stderr) => resolve({ code: e ? e.code : 0, stdout, stderr }));
      });
      assert.equal(later.code, 0, later.stderr);
      assert.match(later.stdout, /^A new\.txt$/m);
    });

    it('--overlay with nothing written says no changes', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--overlay', '--', 'true']);
      assert.equal((await r.closed).code, 0, r.err());
      assert.match(r.err(), /^undo: no changes$/m);
    });

    it('--overlay: the kept folder can be removed with rm -rf (the kernel\'s mode-000 work/work is emptied at the end)', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--overlay', '--', 'bash', '-c', 'rm a.txt; mkdir d; echo y > d/z']);
      assert.equal((await r.closed).code, 0, r.err());
      const kept = keptOf(r);
      // Node's rmSync removes an empty mode-000 dir; coreutils `rm -rf` (what a person runs) cannot.
      const rm = await new Promise((resolve) => execFile('rm', ['-rf', kept], (e, _o, stderr) => resolve({ code: e ? e.code : 0, stderr })));
      assert.equal(rm.code, 0, rm.stderr);
      assert.ok(!existsSync(kept));
    });

    it('--overlay: emptying the work dir leaves the undo layer whole: diff still lists the deletion', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--overlay', '--', 'bash', '-c', 'rm a.txt; mkdir d; echo y > d/z']);
      assert.equal((await r.closed).code, 0, r.err());
      const kept = keptOf(r);
      assert.deepEqual(readdirSync(join(kept, 'overlay', 'agent', 'work')), [], 'the kernel scratch is gone at the end');
      const changes = diffOverlay({ runtime: kept, agent: 'agent' });
      assert.ok(changes.some((c) => c.path === 'a.txt' && c.status === 'deleted'), JSON.stringify(changes));
      assert.ok(changes.some((c) => c.path === 'd/z' && c.status === 'added'), JSON.stringify(changes));
      rmSync(kept, { recursive: true, force: true });
    });

    it('a normal run: no "could not start" line, boxError null (library and --json), the undo line still printed', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--overlay', '--json', '--', 'true']);
      assert.equal((await r.closed).code, 0, r.err());
      assert.doesNotMatch(r.err(), /could not start/);
      const done = r.out().split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'done');
      assert.equal(done.boxError, null);
      const res = await run({ proj, command: ['true'], stdout: sink().stream, stderr: sink().stream });
      assert.equal(res.boxError, null);
      rmSync(res.kept, { recursive: true, force: true });
      const plain = sbx(['run', '--overlay', '--', 'true']);
      assert.equal((await plain.closed).code, 0, plain.err());
      assert.match(plain.err(), /^undo: no changes$/m);
      assert.doesNotMatch(plain.err(), /could not start/);
    });

    it('without --overlay the project is read-only: the write fails, no undo layer, no undo line', { timeout: 60000 }, async () => {
      const r = sbx(['run', '--', 'bash', '-c', 'echo hi > new.txt; echo WRITE:$?']);
      assert.equal((await r.closed).code, 0, r.err());
      assert.match(r.out(), /^WRITE:[1-9]/m);
      assert.ok(!existsSync(join(proj, 'new.txt')));
      assert.ok(!existsSync(join(keptOf(r), 'overlay')), 'no undo layer was made');
      assert.doesNotMatch(r.err(), /^undo:/m);
      assert.equal(auditOf(keptOf(r)).find((l) => l.verdict === 'start').meta.undo, false);
    });

    it('--no-overlay is gone: a usage error', { timeout: 30000 }, async () => {
      const r = sbx(['run', '--no-overlay', '--', 'true']);
      assert.equal((await r.closed).code, 2);
    });

    it('an explicit --overlay on an old bubblewrap fails loudly (injected version)', { timeout: 60000 }, async () => {
      const shim = join(root, 'shim');
      mkdirSync(shim, { recursive: true });
      const real = (await new Promise((resolve) => execFile('which', ['bwrap'], (_e, out) => resolve(out.trim()))));
      writeFileSync(join(shim, 'bwrap'), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.9.0"; exit 0; }\nexec ${real} "$@"\n`);
      chmodSync(join(shim, 'bwrap'), 0o755);
      const env = { PATH: `${shim}:${process.env.PATH}` };
      const r = sbx(['run', '--overlay', '--', 'true'], { env });
      assert.equal((await r.closed).code, 1, r.err());
      assert.match(r.err(), /run failed: the overlay needs bubblewrap >= 0\.11\.0 \(found 0\.9\.0\)/);
      const plain = sbx(['run', '--', 'true'], { env });
      assert.equal((await plain.closed).code, 0, 'a run without --overlay never hits the version check');
    });

    it('the end never runs a full diff: a project that is gone by the end still ends with changed true', { timeout: 60000 }, async () => {
      const p2 = join(root, 'proj-gone');
      mkdirSync(p2, { recursive: true });
      writeFileSync(join(p2, 'a.txt'), 'x\n');
      const cap = sink();
      const p = run({ proj: p2, overlay: true, command: ['bash', '-c', 'echo hi > n.txt; echo UP; sleep 1'], stdout: cap.stream, stderr: sink().stream });
      await waitFor(() => cap.text().includes('UP'), 'the agent to write');
      rmSync(p2, { recursive: true, force: true });
      const res = await p;
      assert.equal(res.changed, true);
      assert.ok(!('diff' in res));
      rmSync(res.kept, { recursive: true, force: true });
    });
  });

  describe('run({ signal }) from the library', () => {
    it('ends cleanly the same way: how signal, the reason as signal, the temp runtime gone, nothing left', { timeout: 60000 }, async () => {
      const mark = marker();
      const cap = sink();
      const ac = new AbortController();
      const p = run({ proj, command: ['bash', '-c', `echo UP; exec sleep ${mark}`], stdout: cap.stream, stderr: sink().stream, signal: ac.signal });
      await waitFor(() => cap.text().includes('UP'), 'the agent to start');
      ac.abort('SIGTERM');
      const res = await p;
      assert.equal(res.how, 'signal');
      assert.equal(res.signal, 'SIGTERM');
      assert.ok(!existsSync(res.runtime), 'the runtime the run made is gone');
      assert.equal(await sleeping(mark), false);
      assert.match(basename(res.kept), KEPT_RE);
      const end = endLineOf(res.kept);
      assert.equal(end.length, 1);
      assert.equal(end[0].meta.how, 'signal');
      assert.equal(end[0].meta.signal, 'SIGTERM');
      rmSync(res.kept, { recursive: true, force: true });
    });

    it('a plain abort() is how signal with no signal name; an abort before launch starts nothing', { timeout: 60000 }, async () => {
      const mark = marker();
      const cap = sink();
      const ac = new AbortController();
      const p = run({ proj, command: ['bash', '-c', `echo UP; exec sleep ${mark}`], stdout: cap.stream, stderr: sink().stream, signal: ac.signal });
      await waitFor(() => cap.text().includes('UP'), 'the agent to start');
      ac.abort();
      const res = await p;
      assert.equal(res.how, 'signal');
      assert.equal(res.signal, null);
      assert.equal(await sleeping(mark), false);
      rmSync(res.kept, { recursive: true, force: true });

      const never = marker();
      const early = await run({ proj, command: ['bash', '-c', `exec sleep ${never}`], stdout: sink().stream, stderr: sink().stream, signal: AbortSignal.abort('SIGINT') });
      assert.equal(early.how, 'signal');
      assert.equal(early.signal, 'SIGINT');
      assert.equal(await sleeping(never), false, 'nothing was started');
      assert.ok(!existsSync(early.runtime));
      rmSync(early.kept, { recursive: true, force: true });
    });
  });
});

// M19 part B: Ubuntu 24.04 refuses to start the box. A fake `bwrap` first on PATH prints bwrap's own refusal
// and exits 1; the fake's absolute path is the one that runs, also when limits wrap it in systemd-run.
describe('the box cannot start: bwrap says so (fake bwrap; needs unix sockets only)', { skip: UNIX ? false : 'needs unix sockets' }, () => {
  const LINE = 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted';
  let root, home, proj, tmp, shim, shimNoNl, shimRan, shimNone, n = 0;
  before(() => {
    root = mkdtempSync('/tmp/bb-m19b-');
    home = join(root, 'home'); proj = join(root, 'proj'); tmp = join(root, 'tmp'); shim = join(root, 'shim'); shimNoNl = join(root, 'shim-nonl'); shimRan = join(root, 'shim-ran'); shimNone = join(root, 'shim-none');
    for (const d of [home, proj, tmp, shim, shimNoNl, shimRan, shimNone]) mkdirSync(d, { recursive: true });
    writeFileSync(join(shim, 'bwrap'), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.12.0"; exit 0; }\necho '{ "child-pid": 1 }' >&3\necho '${LINE}' >&2\nexit 1\n`);
    chmodSync(join(shim, 'bwrap'), 0o755);
    // The command ran and failed by itself: both documents on the status fd, then the same line on stderr.
    writeFileSync(join(shimRan, 'bwrap'), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.12.0"; exit 0; }\necho '{ "child-pid": 1 }' >&3\necho '{ "exit-code": 1 }' >&3\necho '${LINE}' >&2\nexit 1\n`);
    chmodSync(join(shimRan, 'bwrap'), 0o755);
    writeFileSync(join(shimNoNl, 'bwrap'), `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.12.0"; exit 0; }\nprintf '%s' '${LINE}' >&2\nexit 1\n`);
    chmodSync(join(shimNoNl, 'bwrap'), 0o755);
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  /** `sbx <args>` with the fake bwrap first on PATH; `userns` is the content of the restriction file (undefined: no such file). */
  function sbxFake(args, userns, dir = shim) {
    const cfgDir = join(root, `x${n++}`);
    mkdirSync(join(cfgDir, 'barebox'), { recursive: true });
    writeFileSync(join(cfgDir, 'barebox', 'config.json'), '{}');
    const file = join(root, `userns${n}`);
    if (userns !== undefined) writeFileSync(file, userns);
    return new Promise((resolve, reject) => {
      execFile('node', [CLI, ...args], {
        cwd: proj, timeout: 40000,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, HOME: home, TMPDIR: tmp, XDG_CONFIG_HOME: cfgDir, SBX_UNSAFE_TEST_USERNS_FILE: file },
      }, (e, stdout, stderr) => (e && typeof e.code !== 'number' ? reject(e) : resolve({ code: e ? e.code : 0, stdout, stderr })));
    });
  }
  const AA = /^sbx: Ubuntu's AppArmor blocks unprivileged sandboxes here \(kernel\.apparmor_restrict_unprivileged_userns=1\); one-time fix: https:\/\/github\.com\/hamr0\/barebox\/blob\/main\/docs\/wiki\/guide\.md#ubuntu-2404$/m;

  it('restriction reads 1: exit 1, the could-not-start line and the AppArmor line, no undo line with --overlay', { timeout: 60000 }, async () => {
    const r = await sbxFake(['run', '--overlay', '--', 'true'], '1\n');
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^done exit 1$/m);
    assert.match(r.stderr, new RegExp(`^sbx: the sandbox could not start: ${LINE}$`, 'm'));
    assert.match(r.stderr, AA);
    assert.doesNotMatch(r.stderr, /^undo:/m);
    assert.match(r.stderr, /^bwrap: loopback: Failed RTM_NEWADDR/m, 'bwrap\'s own line is still forwarded');
  });

  it('--json: the done event carries boxError; both lines stay on stderr', { timeout: 60000 }, async () => {
    const r = await sbxFake(['run', '--json', '--', 'true'], '1');
    assert.equal(r.code, 1, r.stderr);
    const done = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'done');
    assert.equal(done.boxError, LINE);
    assert.match(r.stderr, /^sbx: the sandbox could not start: /m);
    assert.match(r.stderr, AA);
  });

  it('the line is the last thing written, with no newline at the end: still found when the box closes', { timeout: 60000 }, async () => {
    const r = await sbxFake(['run', '--', 'true'], '0', shimNoNl);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, new RegExp(`^sbx: the sandbox could not start: ${LINE}$`, 'm'));
  });

  it('the command ran (exit-code on the status fd) and printed the same line itself: no could-not-start line', { timeout: 60000 }, async () => {
    const r = await sbxFake(['run', '--overlay', '--', 'true'], '1\n', shimRan);
    assert.doesNotMatch(r.stderr, /could not start/);
    assert.doesNotMatch(r.stderr, AA);
    assert.match(r.stderr, /^bwrap: loopback: Failed RTM_NEWADDR/m);
  });

  it('a real box whose agent prints a bwrap-looking line and exits 0: no could-not-start line, undo line printed, boxError null', { timeout: 60000 }, async () => {
    const cmd = ['bash', '-c', 'echo hi > f.txt; echo "bwrap: setting up uid map: Permission denied" >&2; exit 0'];
    const r = await sbxFake(['run', '--overlay', '--', ...cmd], '0\n', shimNone);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /could not start/);
    assert.match(r.stderr, /^undo: changes waiting/m);
    const j = await sbxFake(['run', '--overlay', '--json', '--', ...cmd], '0\n', shimNone);
    const done = j.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'done');
    assert.equal(done.boxError, null);
  });

  for (const [what, content] of [['reads 0', '0\n'], ['file is missing', undefined]]) {
    it(`restriction ${what}: the could-not-start line, no AppArmor line`, { timeout: 60000 }, async () => {
      const r = await sbxFake(['run', '--', 'true'], content);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, new RegExp(`^sbx: the sandbox could not start: ${LINE}$`, 'm'));
      assert.doesNotMatch(r.stderr, /AppArmor/);
    });
  }
});

/** An output sink the tests can read back. */
function sink() {
  const chunks = [];
  return { stream: new Writable({ write(c, _e, cb) { chunks.push(c.toString()); cb(); } }), text: () => chunks.join('') };
}
