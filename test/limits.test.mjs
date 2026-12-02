// M18 tests: a size limit per sandbox (src/limits.js). Config, defaults and the wrap are
// pure; the real-sandbox tests need a systemd user session (CI's runner has one), so a
// missing one FAILS with the reason, never skips. No test causes a real OOM kill (it pops
// a desktop notice): the memory read-back is proven by injecting `systemctl show`.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Writable } from 'node:stream';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { resolveLimits, wrapSpawn, unitName, hitLine, startLine, probeLimits, seams } from '../src/limits.js';
import { run } from '../src/run.js';

const execA = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/cli.js');

/** Fail (never skip) when this host has no systemd user session to put a box in. */
async function needSession() {
  const { reason: why } = await probeLimits();
  assert.equal(why, null, `M18 tests need a systemd user session (CI has one): limits are off here: ${why}`);
}

function capture() {
  const chunks = [];
  const stream = new Writable({ write(c, _e, cb) { chunks.push(c.toString()); cb(); } });
  return { stream, text: () => chunks.join('') };
}

async function waitFor(cond, what, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('limits config key', () => {
  let root, n = 0;
  before(() => { root = mkdtempSync(join(tmpdir(), 'bb-lim-')); });
  after(() => { rmSync(root, { recursive: true, force: true }); });
  const load = (obj) => {
    const dir = join(root, `x${n++}`);
    mkdirSync(join(dir, 'barebox'), { recursive: true });
    writeFileSync(join(dir, 'barebox', 'config.json'), JSON.stringify(obj));
    return loadConfig({ XDG_CONFIG_HOME: dir });
  };

  it('accepts good values, partial or full', () => {
    assert.deepEqual(load({ limits: { memoryMB: 1024, swapMB: 512, programs: 500 } }).limits, { memoryMB: 1024, swapMB: 512, programs: 500 });
    assert.deepEqual(load({ limits: { programs: 30 } }).limits, { programs: 30 });
    assert.deepEqual(load({ limits: {} }).limits, {});
  });

  it('rejects 0, -1, 1.5, a string and an unknown sub-key', () => {
    for (const bad of [0, -1, 1.5, '100', null]) {
      assert.throws(() => load({ limits: { memoryMB: bad } }), /key "limits" limits\.memoryMB must be a positive integer/, String(bad));
    }
    assert.throws(() => load({ limits: { cpu: 1 } }), /key "limits" has unknown field "cpu"/);
    assert.throws(() => load({ limits: [1] }), /key "limits" must be an object/);
  });

  it('allows swapMB 0 (no swap) and still rejects -1, 1.5, memoryMB 0 and programs 0', () => {
    assert.deepEqual(load({ limits: { swapMB: 0 } }).limits, { swapMB: 0 });
    for (const bad of [-1, 1.5]) assert.throws(() => load({ limits: { swapMB: bad } }), /limits\.swapMB must be a whole number, 0 or more/, String(bad));
    assert.throws(() => load({ limits: { memoryMB: 0 } }), /limits\.memoryMB must be a positive integer/);
    assert.throws(() => load({ limits: { programs: 0 } }), /limits\.programs must be a positive integer/);
  });

  it('refuses values systemd cannot take, accepts the bounds', () => {
    assert.throws(() => load({ limits: { memoryMB: 1e20 } }), /limits\.memoryMB must be at most 1048576/);
    assert.throws(() => load({ limits: { swapMB: 1048577 } }), /limits\.swapMB must be at most 1048576/);
    assert.throws(() => load({ limits: { programs: 4194305 } }), /limits\.programs must be at most 4194304/);
    assert.deepEqual(load({ limits: { swapMB: 1048576, programs: 4194304 } }).limits, { swapMB: 1048576, programs: 4194304 });
  });

  it('is top level only: a profile with limits is a config error', () => {
    assert.throws(() => load({ profiles: { p: { limits: { programs: 5 } } } }), /profile "p": key "limits" is not allowed/);
  });
});

describe('limits defaults', () => {
  const info = (gb) => `MemTotal:       ${gb * 1024 * 1024} kB\nMemFree: 1 kB\n`;
  it('32 GB host: 4096 MB, 2048 MB swap, 2000 processes', () => {
    assert.deepEqual(resolveLimits({}, info(32)), { memoryMB: 4096, swapMB: 2048, programs: 2000 });
  });
  it('4 GB host: memory is half the RAM', () => {
    assert.deepEqual(resolveLimits({}, info(4)), { memoryMB: 2048, swapMB: 2048, programs: 2000 });
  });
  it('swapMB 0 stays 0, not the default', () => {
    assert.equal(resolveLimits({ swapMB: 0 }, info(4)).swapMB, 0);
  });
  it('an explicit value is used as given, even above half the RAM', () => {
    assert.deepEqual(resolveLimits({ memoryMB: 3000, programs: 9 }, info(4)), { memoryMB: 3000, swapMB: 2048, programs: 9 });
  });
});

describe('limits above the host RAM', () => {
  const eightGB = `MemTotal:       ${8 * 1024 * 1024} kB\n`;
  it('an explicit memoryMB above the RAM throws, the RAM itself does not, an unreadable meminfo keeps the value', () => {
    assert.throws(() => resolveLimits({ memoryMB: 9000 }, eightGB), /^Error: limits\.memoryMB 9000 is more than this host's RAM \(8192 MB\)$/);
    assert.equal(resolveLimits({ memoryMB: 8192 }, eightGB).memoryMB, 8192);
    assert.equal(resolveLimits({ memoryMB: 9000 }, '').memoryMB, 9000);
  });

  it('run() rejects with that message and creates no runtime dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-lim-'));
    const oldTmp = process.env.TMPDIR;
    process.env.TMPDIR = root; // createRuntime() uses os.tmpdir(): a private dir, no race with other files
    try {
      const proj = join(root, 'p');
      mkdirSync(proj);
      await assert.rejects(run({ proj, command: ['true'], limits: { memoryMB: 1e9 } }), /limits\.memoryMB 1000000000 is more than this host's RAM \(\d+ MB\)/);
      assert.deepEqual(readdirSync(root).filter((n) => n.startsWith('sbx-')), []);
    } finally {
      if (oldTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = oldTmp;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('limits wrap', () => {
  it('swapMB 0 gives MemorySwapMax=0M', () => {
    const w = wrapSpawn({ agent: 'ab1', limits: { memoryMB: 100, swapMB: 0, programs: 30 }, bwrap: 'b', args: [] });
    assert.ok(w.args.includes('MemorySwapMax=0M'));
  });
  it('names the unit, the description, the three limits and clears the environment before bwrap', () => {
    const w = wrapSpawn({ agent: 'ab1', limits: { memoryMB: 100, swapMB: 50, programs: 30 }, bwrap: '/usr/bin/bwrap', args: ['--x', 'y', 'echo ${A} $B $$'], noExpand: true,
      from: { XDG_RUNTIME_DIR: '/run/user/1', HOME: '/h', SECRET_TOKEN: 's' } });
    assert.equal(w.cmd, 'systemd-run');
    assert.deepEqual(w.args, ['--user', '--scope', '-q', '--expand-environment=no', `--unit=barebox-ab1-${process.pid}`,
      '--description=barebox sandbox ab1 (memory and process limits)',
      '-p', 'MemoryMax=100M', '-p', 'MemorySwapMax=50M', '-p', 'TasksMax=30',
      '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', '/usr/bin/bwrap', '--x', 'y', 'echo ${A} $B $$']);
    const plain = wrapSpawn({ agent: 'ab1', limits: { memoryMB: 1, swapMB: 1, programs: 1 }, bwrap: 'b', args: [] });
    assert.ok(!plain.args.includes('--expand-environment=no'));
    assert.equal(unitName('ab1'), `barebox-ab1-${process.pid}`);
    assert.deepEqual(w.env, { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: '/run/user/1' });
  });
});

describe('limits preflight', () => {
  const env = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  it('takes --expand-environment=no where systemd-run knows it', async () => {
    assert.deepEqual(await probeLimits(env), { reason: null, noExpand: true });
  });
  it('an old systemd-run (unknown option) is retried without the flag and runs without it', async () => {
    const real = seams.systemdRun;
    const calls = [];
    seams.systemdRun = async (args) => {
      calls.push(args);
      return args.includes('--expand-environment=no')
        ? { ok: false, stdout: '', stderr: "systemd-run: unrecognized option '--expand-environment=no'\n" }
        : { ok: true, stdout: '', stderr: '' };
    };
    try {
      assert.deepEqual(await probeLimits(env), { reason: null, noExpand: false });
      assert.equal(calls.length, 2);
      assert.ok(!calls[1].includes('--expand-environment=no'));
    } finally { seams.systemdRun = real; }
  });
  it('any other failure is limits off with its first stderr line, no retry', async () => {
    const real = seams.systemdRun;
    let n = 0;
    seams.systemdRun = async () => { n++; return { ok: false, stdout: '', stderr: '\nFailed to connect to bus\nmore\n' }; };
    try {
      assert.deepEqual(await probeLimits(env), { reason: 'Failed to connect to bus', noExpand: false });
      assert.equal(n, 1);
    } finally { seams.systemdRun = real; }
  });
});

describe('limits end lines', () => {
  it('names what was hit', () => {
    assert.equal(hitLine({ memory: false, processes: 0 }), 'limits: none hit');
    assert.equal(hitLine({ memory: true, processes: 0 }), 'limit hit: memory (killed)');
    assert.equal(hitLine({ memory: false, processes: 7 }), 'limit hit: processes (7 refused)');
    assert.equal(hitLine({ memory: true, processes: 7 }), 'limit hit: memory (killed), processes (7 refused)');
    assert.equal(startLine({ applied: true, limits: { memoryMB: 1, swapMB: 2, programs: 3 } }), 'limits: memory 1 MB + 2 MB swap, 3 processes');
    assert.equal(startLine({ applied: true, limits: { memoryMB: 1, swapMB: 0, programs: 3 } }), 'limits: memory 1 MB, no swap, 3 processes');
    assert.equal(startLine({ applied: false, reason: 'why' }), 'limits: off (why)');
  });
});

describe('limits in a real sandbox', () => {
  let proj, root;
  before(async () => {
    await needSession();
    root = mkdtempSync(join(tmpdir(), 'bb-lim-'));
    proj = join(root, 'p');
    mkdirSync(proj);
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  /** A project-less sbx run through the CLI. @returns {Promise<{ out: string, err: string, code: number }>} */
  async function sbx(args, { cfg, env = {}, cwd = proj } = {}) {
    const x = mkdtempSync(join(root, 'x'));
    mkdirSync(join(x, 'barebox'));
    if (cfg) writeFileSync(join(x, 'barebox', 'config.json'), JSON.stringify(cfg));
    const base = { ...process.env, XDG_CONFIG_HOME: x, ...env };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete base[k];
    try {
      const r = await execA(process.execPath, [CLI, 'run', ...args], { cwd, env: base, timeout: 60000 });
      return { out: r.stdout, err: r.stderr, code: 0 };
    } catch (e) {
      return { out: e.stdout ?? '', err: e.stderr ?? '', code: e.code };
    }
  }

  it('memoryMB above the RAM: run failed, exit 1', async () => {
    const r = await sbx(['--', 'true'], { cfg: { limits: { memoryMB: 1000000 } } });
    assert.equal(r.code, 1);
    assert.match(r.err, /^run failed: limits\.memoryMB 1000000 is more than this host's RAM \(\d+ MB\)$/m);
  });

  it('the box sees only PATH, sits in the barebox scope with the limits set, and sbx does not', async () => {
    const cap = capture();
    const p = run({ proj, stdout: cap.stream, stderr: cap.stream, limits: { memoryMB: 512, swapMB: 256, programs: 777 },
      command: ['bash', '-c', 'echo CG=$(cat /proc/self/cgroup); echo ENV=$(tr "\\0" " " </proc/1/environ); sleep 3'] });
    const text = await waitFor(() => /ENV=.*\n/.test(cap.text()) && cap.text(), 'the box to print its cgroup');
    const cg = /CG=0::(\S+)/.exec(text)[1];
    assert.match(cg, new RegExp(`/barebox-agent-${process.pid}\\.scope$`));
    assert.equal(/ENV=(.*)/.exec(text)[1].trim(), 'PATH=/usr/bin:/bin');
    const dir = `/sys/fs/cgroup${cg}`;
    assert.equal(readFileSync(`${dir}/memory.max`, 'utf8').trim(), String(512 * 1048576));
    assert.equal(readFileSync(`${dir}/memory.swap.max`, 'utf8').trim(), String(256 * 1048576));
    assert.equal(readFileSync(`${dir}/pids.max`, 'utf8').trim(), '777');
    assert.doesNotMatch(readFileSync('/proc/self/cgroup', 'utf8'), /barebox-/, 'sbx must stay outside the scope');
    const r = await p;
    assert.equal(r.exit, 0);
    assert.deepEqual(r.limits, { applied: true, hit: { memory: false, processes: 0 } });
  });

  it('a command with dollar signs reaches the box as typed (systemd-run would expand them)', async () => {
    const cap = capture();
    await run({ proj, stdout: cap.stream, stderr: cap.stream, command: ['bash', '-c', 'echo "a=${NOPE_X-unset} b=$$ c=$(echo hi)"'] });
    assert.match(cap.text(), /^a=unset b=\d+ c=hi$/m);
  });

  it('a box that hits the process limit is told so; one that stays under is not', async () => {
    const hit = await sbx(['--', 'bash', '-c', 'for i in $(seq 60); do sleep 2 & done 2>/dev/null; wait'], { cfg: { limits: { programs: 30 } } });
    assert.match(hit.err, /^limits: memory \d+ MB \+ 2048 MB swap, 30 processes$/m);
    const m = /^limit hit: processes \((\d+) refused\)$/m.exec(hit.err);
    assert.ok(m && Number(m[1]) > 0, `expected a refused count, got: ${hit.err}`);
    const ok = await sbx(['--', 'bash', '-c', 'sleep 0.5; true'], { cfg: { limits: { programs: 30 } } });
    assert.match(ok.err, /^limits: none hit$/m);
    assert.equal(ok.code, 0);
  });

  it('--json: a limits event at start and at the end', async () => {
    const r = await sbx(['--json', '--', 'true']);
    const evs = r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'limits');
    assert.equal(evs.length, 2);
    assert.equal(evs[0].applied, true);
    assert.equal(evs[0].limits.programs, 2000);
    assert.deepEqual(evs[1].hit, { memory: false, processes: 0 });
  });

  it('the memory kill is read back from the unit and that unit alone is cleared (injected, no real OOM)', async () => {
    const calls = [];
    const real = seams.systemctl;
    seams.systemctl = async (args) => { calls.push(args); return args.includes('show') ? 'oom-kill\n' : ''; };
    try {
      const r = await run({ proj, command: ['true'], stdout: capture().stream, stderr: capture().stream });
      assert.equal(r.limits.hit.memory, true);
      assert.equal(hitLine(r.limits.hit), 'limit hit: memory (killed)');
      const unit = `barebox-agent-${process.pid}.scope`;
      assert.deepEqual(calls, [['--user', 'show', unit, '-p', 'Result', '--value'], ['--user', 'reset-failed', unit]]);
      calls.length = 0;
      seams.systemctl = async (args) => { calls.push(args); return 'success\n'; };
      const r2 = await run({ proj, command: ['true'], stdout: capture().stream, stderr: capture().stream });
      assert.equal(r2.limits.hit.memory, false);
      assert.equal(calls.length, 1, 'no reset-failed without an oom-kill');
    } finally { seams.systemctl = real; }
  });

  it('limits: null runs unlimited, outside any scope', async () => {
    const cap = capture();
    const r = await run({ proj, limits: null, stdout: cap.stream, stderr: cap.stream, command: ['cat', '/proc/self/cgroup'] });
    assert.doesNotMatch(cap.text(), /barebox-/);
    assert.equal(r.limits.applied, false);
  });

  it('no XDG_RUNTIME_DIR: limits off with the reason, the run completes outside any scope', async () => {
    const r = await sbx(['--', 'bash', '-c', 'cat /proc/self/cgroup; echo ok'], { env: { XDG_RUNTIME_DIR: undefined } });
    assert.match(r.err, /^limits: off \(no XDG_RUNTIME_DIR/m);
    assert.match(r.out, /\nok\n|^ok\n/m);
    assert.doesNotMatch(r.out, /barebox-/);
    assert.match(r.out, /done exit 0/);
  });

  it('--die-with-parent still works: SIGKILL of sbx ends the box and its unit within 2 s', async () => {
    const marker = `${5000 + (process.pid % 1000)}.25`;
    const x = mkdtempSync(join(root, 'x'));
    const sbxp = spawn(process.execPath, [CLI, 'run', '--', 'sleep', marker], { cwd: proj, env: { ...process.env, XDG_CONFIG_HOME: x }, stdio: 'ignore' });
    const agentUp = async () => (await execA('pgrep', ['-f', `^sleep ${marker}`]).then(() => true, () => false));
    const unitName = async () => ((await execA('systemctl', ['--user', 'list-units', '--no-legend', 'barebox-*']).then((r) => r.stdout, () => '')).match(new RegExp(`barebox-\\S*-${sbxp.pid}\\.scope`)) || [])[0];
    const up = async () => (await agentUp()) && !!(await unitName());
    try {
      await waitFor(up, 'the box and its unit to be up');
      sbxp.kill('SIGKILL');
      await waitFor(async () => !(await agentUp()) && !(await unitName()), 'the box and its unit to be gone', 2000);
    } finally {
      sbxp.kill('SIGKILL');
      // ns pid 1 ignores SIGTERM from outside its namespace, so stop the unit rather than signal the processes
      const unit = await unitName();
      if (unit) await execA('systemctl', ['--user', 'stop', unit]).catch(() => {});
      await execA('pkill', ['-KILL', '-f', `^sleep ${marker}`]).catch(() => {});
      await execA('pkill', ['-KILL', '-f', `^/usr/bin/bwrap.*sleep ${marker}`]).catch(() => {});
    }
  });
});
