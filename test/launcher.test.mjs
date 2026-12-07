// Launcher tests: validation pure, walls need bwrap (real shell/CI, not sandbox).
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, chmodSync, lstatSync, readlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { launch, buildCaBundle } from '../src/launcher.js';
import { hostNode, usrLinks } from '../src/runtime.js';
import { bwrapUsable } from './fixtures/probes.mjs';

function canUnix() {
  return new Promise((resolve) => {
    const p = join(tmpdir(), `bb-lprobe-${process.pid}.sock`);
    const s = net.createServer();
    s.on('error', () => resolve(false));
    s.listen(p, () => s.close(() => { try { rmSync(p); } catch {} resolve(true); }));
  });
}
const UNIX_OK = await canUnix();
const NEED_SANDBOX = !bwrapUsable() ? 'needs bwrap; run in a real shell or CI'
  : (!UNIX_OK ? 'unix socket bind blocked here; run in a real shell or CI' : false);


function run(child, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const t = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${out}${err}`)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(t); reject(e); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}

describe('launch validation (no sandbox needed)', () => {
  it('throws on missing inputs', () => {
    assert.throws(() => launch({}), /runtime/);
    assert.throws(() => launch({ runtime: '/x', agent: 'a', proj: '/y', command: [] }), /command/);
  });

  it('rejects bad agent names before touching the filesystem', () => {
    for (const bad of ['../evil', 'UPPER', 'has space', 'a'.repeat(40)]) {
      assert.throws(() => launch({ runtime: '/x', agent: bad, proj: '/y', command: ['true'] }),
        /bad agent name/, JSON.stringify(bad));
    }
  });

  it('refuses a socket that disagrees with <runtime>/socks/<agent>.sock', () => {
    assert.throws(() => launch({ runtime: '/x', agent: 'a', proj: '/y',
      command: ['true'], socket: '/elsewhere.sock' }), /disagrees/);
  });

  it('rejects a non-integer proxyPort before spawning (shell injection)', () => {
    const base = { runtime: '/x', agent: 'a', proj: '/y', command: ['true'] };
    assert.throws(() => launch({ ...base, proxyPort: '3128;touch /tmp/x' }), /proxyPort/);
    assert.throws(() => launch({ ...base, proxyPort: 0 }), /proxyPort/);
    assert.throws(() => launch({ ...base, proxyPort: 70000 }), /proxyPort/);
    assert.throws(() => launch({ ...base, proxyPort: 3.5 }), /proxyPort/);
  });

  it('fails loudly past the ~108-char socket path limit', () => {
    const rt = join(tmpdir(), `bb-long-${'d'.repeat(90)}`);
    assert.throws(() => launch({ runtime: rt, agent: 'agent', proj: '/y', command: ['true'] }),
      /too long \(\d+ > 107\)/);
  });

  it('refuses a runtime that IS HOME or the project dir', () => {
    const saved = process.env.HOME;
    const root = mkdtempSync(join(tmpdir(), 'bb-rt-'));
    try {
      process.env.HOME = root;
      const proj = join(root, 'p');
      mkdirSync(proj, { recursive: true });
      assert.throws(() => launch({ runtime: root, agent: 'a', proj, command: ['true'] }),
        /must not be HOME/);
      assert.throws(() => launch({ runtime: proj, agent: 'a', proj, command: ['true'] }),
        /must not be the project dir/);
    } finally {
      process.env.HOME = saved;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('mount order for a project under $HOME (no sandbox needed)', () => {
  // Setup-independent: a fake `bwrap` on PATH records its argv and exits 0
  // (to a path baked into the script: launch() spawns bwrap with a clean
  // environment, so the fake inherits nothing),
  // so the mount ORDER is asserted without any sandbox. bwrap mounts cover
  // what is below them (later wins), so $HOME read-only must come FIRST,
  // then the project (overlay or read-only), then locked-path tmpfs masks,
  // then runtime masks.
  let binDir, prevPath, prevArgsFile, savedHome;
  const argsFile = () => process.env.BB_ARGS_FILE;
  before(() => {
    binDir = mkdtempSync(join(tmpdir(), 'bb-fakebin-'));
    const out = join(binDir, 'args');
    writeFileSync(join(binDir, 'bwrap'),
      `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.12.0"; exit 0; }\nprintf '%s\\n' "$@" > '${out}'\nexit 0\n`);
    chmodSync(join(binDir, 'bwrap'), 0o755);
    prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${prevPath}`;
    prevArgsFile = process.env.BB_ARGS_FILE;
    process.env.BB_ARGS_FILE = out;
    savedHome = process.env.HOME;
  });
  after(() => {
    process.env.PATH = prevPath;
    if (prevArgsFile === undefined) delete process.env.BB_ARGS_FILE;
    else process.env.BB_ARGS_FILE = prevArgsFile;
    process.env.HOME = savedHome;
    rmSync(binDir, { recursive: true, force: true });
  });

  async function launchArgs(opts) {
    rmSync(argsFile(), { force: true });
    const child = launch(opts);
    await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    return readFileSync(argsFile(), 'utf8').split('\n').filter((l) => l !== '');
  }

  /** Index of a consecutive argv run, or -1. */
  const idxOf = (args, ...seq) =>
    args.findIndex((_, i) => seq.every((s, k) => args[i + k] === s));

  it('overlay: $HOME read-only lands before the project overlay', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-mo-'));
    try {
      const home = join(root, 'home');
      const proj = join(home, 'proj');
      const rt = join(root, 'rt');
      mkdirSync(proj, { recursive: true });
      writeFileSync(join(proj, 'f.txt'), 'x\n');
      process.env.HOME = home;
      const args = await launchArgs({ runtime: rt, agent: 'mo', proj, command: ['true'], overlay: true });
      const homeIdx = idxOf(args, '--ro-bind', home, home);
      const ovIdx = idxOf(args, '--overlay-src', proj);
      assert.ok(homeIdx >= 0, `home bind missing in ${args.join(' ')}`);
      assert.ok(ovIdx >= 0, `project overlay missing in ${args.join(' ')}`);
      assert.ok(homeIdx < ovIdx, `home bind must precede the project overlay (got ${homeIdx} vs ${ovIdx})`);
    } finally {
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('M19: a kept dir under $HOME is masked after the project mount; one outside every bound root adds no mask', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-mk-'));
    try {
      const home = join(root, 'home');
      const proj = join(root, 'proj');
      const rt = join(root, 'rt');
      const kept = join(home, 'runs', 'agent-default-20261206T0904Z-3f2a');
      const outside = join(root, 'elsewhere', 'agent-default-20261206T0904Z-3f2a');
      for (const d of [home, proj, rt, kept, outside]) mkdirSync(d, { recursive: true });
      process.env.HOME = home;
      const args = await launchArgs({ runtime: rt, kept, agent: 'mk', proj, command: ['true'], overlay: true });
      const mask = idxOf(args, '--tmpfs', kept);
      assert.ok(mask >= 0, `the kept dir is not masked in ${args.join(' ')}`);
      assert.ok(mask > idxOf(args, '--overlay-src', proj), 'the mask lands after the project mount');
      assert.equal(args[args.indexOf('--overlay') + 1], join(kept, 'overlay', 'mk', 'upper'), 'the undo layer upper lives in the kept dir');
      const outArgs = await launchArgs({ runtime: rt, kept: outside, agent: 'mk', proj, command: ['true'] });
      assert.equal(idxOf(outArgs, '--tmpfs', outside), -1, 'nothing to hide: it is not bound in');
    } finally {
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('no overlay: $HOME read-only lands before the project read-only bind', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-mo-'));
    try {
      const home = join(root, 'home');
      const proj = join(home, 'proj');
      const rt = join(root, 'rt');
      mkdirSync(proj, { recursive: true });
      process.env.HOME = home;
      const args = await launchArgs({ runtime: rt, agent: 'mp', proj, command: ['true'] });
      const homeIdx = idxOf(args, '--ro-bind', home, home);
      const projIdx = idxOf(args, '--ro-bind', proj, proj);
      assert.ok(homeIdx >= 0 && projIdx >= 0, `binds missing in ${args.join(' ')}`);
      assert.ok(homeIdx < projIdx, `home bind must precede the project bind (got ${homeIdx} vs ${projIdx})`);
    } finally {
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('always detaches the terminal (--new-session), even when stdin is a TTY', async () => {
    // Pretend the caller sits at a terminal: the flag must not depend on it.
    const root = mkdtempSync(join(tmpdir(), 'bb-mo-'));
    const savedTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    try {
      const home = join(root, 'home');
      const proj = join(home, 'proj');
      const rt = join(root, 'rt');
      mkdirSync(proj, { recursive: true });
      process.env.HOME = home;
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const args = await launchArgs({ runtime: rt, agent: 'ns', proj, command: ['true'] });
      assert.ok(args.includes('--new-session'), `--new-session missing in ${args.join(' ')}`);
    } finally {
      if (savedTty) Object.defineProperty(process.stdin, 'isTTY', savedTty);
      else delete process.stdin.isTTY;
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a locked path inside the project stays masked after the project mount', async () => {
    // The project IS $HOME here and holds its own `.ssh`: the locked tmpfs
    // must land on top of the project mount, or the real drawer leaks
    // through the overlay.
    const root = mkdtempSync(join(tmpdir(), 'bb-mo-'));
    try {
      const home = join(root, 'home');
      const rt = join(root, 'rt');
      mkdirSync(join(home, '.ssh'), { recursive: true });
      writeFileSync(join(home, '.ssh', 'id_test'), 'secret\n');
      writeFileSync(join(home, 'f.txt'), 'x\n');
      process.env.HOME = home;
      const args = await launchArgs({ runtime: rt, agent: 'ml', proj: home, command: ['true'], overlay: true });
      const homeIdx = idxOf(args, '--ro-bind', home, home);
      const ovIdx = idxOf(args, '--overlay-src', home);
      const lockIdx = idxOf(args, '--tmpfs', join(home, '.ssh'));
      assert.ok(homeIdx >= 0 && ovIdx >= 0, `binds missing in ${args.join(' ')}`);
      assert.ok(lockIdx >= 0, `locked mask missing in ${args.join(' ')}`);
      assert.ok(homeIdx < ovIdx, 'home bind must precede the project mount');
      assert.ok(lockIdx > ovIdx, `locked mask must follow the project mount (got ${lockIdx} vs ${ovIdx})`);
    } finally {
      process.env.HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('locked file masks (no sandbox needed)', () => {
  // Fake bwrap again: a file is masked with a /dev/null bind (never --tmpfs),
  // a symlinked file at its real target, and both land after the project mount.
  let binDir, prevPath, prevArgsFile, savedHome, root;
  before(() => {
    binDir = mkdtempSync(join(tmpdir(), 'bb-fakebin-'));
    writeFileSync(join(binDir, 'bwrap'),
      `#!/bin/sh\n[ "$1" = "--version" ] && { echo "bubblewrap 0.12.0"; exit 0; }\nprintf '%s\\n' "$@" > '${join(binDir, 'args')}'\nexit 0\n`);
    chmodSync(join(binDir, 'bwrap'), 0o755);
    prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${prevPath}`;
    prevArgsFile = process.env.BB_ARGS_FILE;
    process.env.BB_ARGS_FILE = join(binDir, 'args');
    savedHome = process.env.HOME;
    root = mkdtempSync(join(tmpdir(), 'bb-lf-'));
  });
  after(() => {
    process.env.PATH = prevPath;
    if (prevArgsFile === undefined) delete process.env.BB_ARGS_FILE;
    else process.env.BB_ARGS_FILE = prevArgsFile;
    process.env.HOME = savedHome;
    rmSync(binDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  it('masks a file with /dev/null, a symlink at its target, a dir with tmpfs; skips absent and outside-link', async () => {
    const home = join(root, 'home'); const proj = join(root, 'proj'); const rt = join(root, 'rt');
    mkdirSync(join(home, '.aws'), { recursive: true });
    mkdirSync(join(home, 'dotfiles'));
    mkdirSync(proj);
    writeFileSync(join(home, '.netrc'), 'n');
    writeFileSync(join(home, 'dotfiles', 'npmrc'), 't');
    symlinkSync('dotfiles/npmrc', join(home, '.npmrc'));
    const outside = join(root, 'outside-pypirc');
    writeFileSync(outside, 'o');
    symlinkSync(outside, join(home, '.pypirc'));     // target outside HOME and project
    symlinkSync(join(home, 'nowhere'), join(home, '.git-credentials')); // dangling
    process.env.HOME = home;
    rmSync(process.env.BB_ARGS_FILE, { force: true });
    const child = launch({ runtime: rt, agent: 'lf', proj, command: ['true'] });
    await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
    const args = readFileSync(process.env.BB_ARGS_FILE, 'utf8').split('\n').filter((l) => l !== '');
    const at = (...seq) => args.findIndex((_, i) => seq.every((s, k) => args[i + k] === s));
    const projIdx = at('--ro-bind', proj, proj);
    assert.ok(projIdx >= 0);
    for (const f of [join(home, '.netrc'), join(home, 'dotfiles', 'npmrc')]) {
      const i = at('--dev-bind', '/dev/null', f);
      assert.ok(i > projIdx, `file mask for ${f} missing or before the project mount: ${args.join(' ')}`);
    }
    assert.ok(at('--tmpfs', join(home, '.aws')) > projIdx, '.aws dir mask missing');
    assert.equal(at('--tmpfs', join(home, '.netrc')), -1, 'a file must never get --tmpfs');
    assert.equal(at('--dev-bind', '/dev/null', join(home, '.npmrc')), -1, 'symlink spelling is not bound');
    assert.ok(!args.includes(outside) && !args.includes(join(home, '.pypirc')), 'outside link masked');
    assert.ok(!args.includes(join(home, '.git-credentials')), 'dangling link masked');
  });

  async function argsFor(opts) {
    rmSync(process.env.BB_ARGS_FILE, { force: true });
    const child = launch(opts);
    await new Promise((res, rej) => { child.on('error', rej); child.on('close', res); });
    return readFileSync(process.env.BB_ARGS_FILE, 'utf8').split('\n').filter((l) => l !== '');
  }
  const pathOf = (args) => args[args.indexOf('PATH') + 1];

  it('a Node prefix outside /usr, $HOME and the project is bound read-only, before the masks, and first on PATH', async () => {
    const home = join(root, 'h3'); const proj = join(root, 'p3'); const rt = join(root, 'r3');
    const pfx = join(root, 'toolcache', 'node-22');
    mkdirSync(join(home, '.aws'), { recursive: true });
    mkdirSync(join(pfx, 'bin'), { recursive: true });
    mkdirSync(proj);
    process.env.HOME = home;
    const args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: join(pfx, 'bin', 'node') });
    const bind = args.findIndex((a, i) => a === '--ro-bind' && args[i + 1] === pfx && args[i + 2] === pfx);
    assert.ok(bind >= 0, `--ro-bind ${pfx} missing: ${args.join(' ')}`);
    assert.ok(bind < args.indexOf(join(home, '.aws')), 'the node bind must land before the locked-drawer masks');
    assert.equal(pathOf(args), `${pfx}/bin:/usr/bin:/bin:/usr/sbin`);
  });

  it('~/.local/bin, when it exists, is last on the inside PATH, after the system dirs and the node bin', async () => {
    const home = join(root, 'h8'); const proj = join(root, 'p8'); const rt = join(root, 'r8');
    const pfx = join(root, 'toolcache', 'node-lb');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    mkdirSync(join(pfx, 'bin'), { recursive: true });
    mkdirSync(proj);
    process.env.HOME = home;
    let args = await argsFor({ runtime: rt, agent: 'lb', proj, command: ['true'], nodeExec: '/usr/bin/node' });
    assert.ok(pathOf(args).endsWith(`:/usr/sbin:${home}/.local/bin`) && pathOf(args).startsWith('/usr/bin:/bin:'), pathOf(args));
    args = await argsFor({ runtime: rt, agent: 'lb', proj, command: ['true'], nodeExec: join(pfx, 'bin', 'node') });
    assert.equal(pathOf(args), `${pfx}/bin:/usr/bin:/bin:/usr/sbin:${home}/.local/bin`);
    rmSync(join(home, '.local'), { recursive: true });
    args = await argsFor({ runtime: rt, agent: 'lb', proj, command: ['true'], nodeExec: '/usr/bin/node' });
    assert.ok(!pathOf(args).includes('.local'), pathOf(args));
  });

  it('a node not in a bin/ dir binds only its own dir, and that dir is on PATH', async () => {
    const home = join(root, 'h6'); const proj = join(root, 'p6'); const rt = join(root, 'r6');
    const dist = join(root, 'node-dist');
    mkdirSync(home); mkdirSync(proj); mkdirSync(dist);
    process.env.HOME = home;
    const args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: join(dist, 'node') });
    assert.ok(args.some((a, i) => a === '--ro-bind' && args[i + 1] === dist && args[i + 2] === dist), `--ro-bind ${dist} missing: ${args.join(' ')}`);
    assert.ok(!args.includes(root), 'the parent of the install must not be bound');
    assert.equal(pathOf(args), `${dist}:/usr/bin:/bin:/usr/sbin`);
  });

  it('a Node prefix under /usr or $HOME gets no extra bind; only a bin outside the fixed PATH is added', async () => {
    const home = join(root, 'h4'); const proj = join(root, 'p4'); const rt = join(root, 'r4');
    const nvm = join(home, '.nvm', 'node-22');
    mkdirSync(join(nvm, 'bin'), { recursive: true }); mkdirSync(proj);
    process.env.HOME = home;
    const binds = (args) => args.map((a, i) => (a === '--ro-bind' ? args[i + 1] : null)).filter(Boolean);
    const base = [home, proj, '/etc', '/usr'].sort();
    // /usr: bin is /usr/bin, already on PATH, so nothing changes.
    let args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: '/usr/bin/node' });
    assert.deepEqual(binds(args).sort(), base);
    assert.equal(pathOf(args), '/usr/bin:/bin:/usr/sbin');
    // /usr/local: visible through /usr, but its bin is new on PATH.
    args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: '/usr/local/bin/node' });
    assert.deepEqual(binds(args).sort(), base);
    assert.equal(pathOf(args), '/usr/local/bin:/usr/bin:/bin:/usr/sbin');
    // nvm under $HOME: visible through the home bind; bin first on PATH.
    args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: join(nvm, 'bin', 'node') });
    assert.deepEqual(binds(args).sort(), base);
    assert.equal(pathOf(args), `${nvm}/bin:/usr/bin:/bin:/usr/sbin`);
  });

  it('a node prefix that is / or $HOME or above it is never bound, and its bin is not on PATH either', async () => {
    const home = join(root, 'h7', 'u'); const proj = join(root, 'p7'); const rt = join(root, 'r7');
    mkdirSync(home, { recursive: true }); mkdirSync(proj);
    process.env.HOME = home;
    const bound = (args, d) => args.some((a, i) => a === '--ro-bind' && args[i + 1] === d);
    // prefix `/`
    let args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: '/bin/node' });
    assert.ok(!args.some((a, i) => a === '--ro-bind' && args[i + 1] === '/'), `--ro-bind / present: ${args.join(' ')}`);
    assert.equal(pathOf(args), '/usr/bin:/bin:/usr/sbin');
    // prefix is an ancestor of $HOME (root/h7), and $HOME itself
    const anc = join(root, 'h7');
    args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: join(anc, 'bin', 'node') });
    assert.ok(!bound(args, anc), `ancestor of HOME bound: ${args.join(' ')}`);
    assert.equal(pathOf(args), '/usr/bin:/bin:/usr/sbin');
    args = await argsFor({ runtime: rt, agent: 'np', proj, command: ['true'], nodeExec: join(home, 'bin', 'node') });
    assert.equal(pathOf(args), '/usr/bin:/bin:/usr/sbin');
    assert.equal(args.filter((a, i) => a === '--ro-bind' && args[i + 1] === home).length, 1, 'HOME bound only by its own bind');
  });

  it('a maskDirs path under /etc is masked (it is bound in)', async () => {
    const home = join(root, 'h5'); const proj = join(root, 'p5'); const rt = join(root, 'r5');
    mkdirSync(home); mkdirSync(proj);
    process.env.HOME = home;
    const args = await argsFor({ runtime: rt, agent: 'ne', proj, command: ['true'],
      maskDirs: ['/etc/ssl', '/etc/passwd'] });
    const at = (...seq) => args.findIndex((_, i) => seq.every((x, k) => args[i + k] === x));
    assert.ok(at('--dev-bind', '/dev/null', '/etc/passwd') >= 0, `/etc/passwd not masked: ${args.join(' ')}`);
    assert.ok(at('--tmpfs', '/etc/ssl') >= 0 || !existsSync('/etc/ssl'), '/etc/ssl not masked');
    assert.equal(at('--dev-bind', '/dev/null', '/etc/ssl'), -1);
  });
});

describe('buildCaBundle (no sandbox needed)', () => {
  it('combines system roots with the barebox CA, key never involved', () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-ca-'));
    try {
      const caKey = join(root, 'ca.key');
      const caPem = join(root, 'ca.pem');
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', caKey, '-out', caPem, '-days', '1', '-subj', '/CN=bb-test-ca'],
        { stdio: 'ignore' });
      const out = buildCaBundle(join(root, 'rt'), caPem);
      const bundle = readFileSync(out, 'utf8');
      const ca = readFileSync(caPem, 'utf8');
      assert.ok(bundle.includes(ca.trim()), 'bundle carries the barebox CA');
      assert.ok(!bundle.includes('PRIVATE KEY'), 'no key material in the bundle');
      if (existsSync('/etc/ssl/certs/ca-certificates.crt')) {
        assert.ok(bundle.length > ca.length, 'system roots are in the bundle too');
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a present bundle is reused, not rewritten (5.3)', () => {
    // The CA doesn't change during a runtime's life: 20 agents launching at
    // once build the bundle once. A second CA must not replace the first.
    const root = mkdtempSync(join(tmpdir(), 'bb-ca2-'));
    try {
      const mkCa = (cn, keyN, pemN) => {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(root, keyN), '-out', join(root, pemN), '-days', '1',
          '-subj', `/CN=${cn}`], { stdio: 'ignore' });
        return join(root, pemN);
      };
      const ca1 = mkCa('bb-test-ca-1', 'ca1.key', 'ca1.pem');
      const ca2 = mkCa('bb-test-ca-2', 'ca2.key', 'ca2.pem');
      const rt = join(root, 'rt');
      const out = buildCaBundle(rt, ca1);
      assert.ok(out.endsWith('ca-bundle.pem'), 'still reports the bundle path');
      const first = readFileSync(out, 'utf8');
      assert.ok(first.includes(readFileSync(ca1, 'utf8').trim()), 'first CA in the bundle');
      const again = buildCaBundle(rt, ca2);
      assert.equal(again, out, 'same path back');
      const second = readFileSync(out, 'utf8');
      assert.equal(second, first, 'not rewritten');
      assert.ok(!second.includes(readFileSync(ca2, 'utf8').trim()), 'second CA ignored');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('launch walls (needs bwrap)', { skip: NEED_SANDBOX }, () => {
  let root, home, proj, rt;
  let savedHome;
  const servers = [];
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'bb-l-'));
    home = join(root, 'home'); proj = join(root, 'proj'); rt = join(root, 'rt');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'secret.txt'), 'x');
    // credential-store fixtures: a dir, a file, a symlinked file, a control
    mkdirSync(join(home, '.aws'));
    writeFileSync(join(home, '.aws', 'credentials'), 'aws-secret\n');
    mkdirSync(join(home, '.config', 'barebox'), { recursive: true });
    writeFileSync(join(home, '.config', 'barebox', 'config.json'), '{"mode":"trust"}\n');
    writeFileSync(join(home, '.netrc'), 'machine x password netrc-secret\n');
    mkdirSync(join(home, 'dotfiles'));
    writeFileSync(join(home, 'dotfiles', 'npmrc'), '_authToken=npm-secret\n');
    symlinkSync('dotfiles/npmrc', join(home, '.npmrc'));
    writeFileSync(join(home, 'notes.txt'), 'plain notes\n');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, 'ro.txt'), 'x');
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  after(async () => {
    for (const s of servers) { s.closeAllConnections?.(); s.close();
      await new Promise((r) => { s.on('close', r); setTimeout(r, 3000); }); }
    process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });

  // The agent socket must be listening before launch (documented prerequisite,
  // same as the M0 harness). Returns the collected bytes when asked.
  async function listenSock(agent, collect) {
    const sock = join(rt, 'socks', `${agent}.sock`);
    mkdirSync(join(rt, 'socks'), { recursive: true });
    try { rmSync(sock); } catch {}
    const got = collect ? [] : null;
    // Resume every accepted socket: the door-readiness probes open unix
    // connections that never send data. An accepted-but-paused socket sits
    // in CLOSE_WAIT after the sandbox dies and blocks server 'close' forever.
    const srv = net.createServer((s) => {
      // Ack-after-receipt: the inner socat bridge (backgrounded, separate PID
      // namespace, --die-with-parent) is killed when the sandboxed command
      // exits, so a fire-and-forget echo can lose trailing bytes. The inner
      // command below waits for this ack before exiting, which proves the
      // marker reached the host. The ack is sent only AFTER data arrives on
      // this connection (never on connect), so reading it confirms delivery
      // of this connection's bytes.
      if (got) s.on('data', (c) => { got.push(c.toString()); s.write('ok\n'); });
      else s.resume();
    });
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(sock, resolve);
    });
    servers.push(srv);
    return got;
  }

  it('spawns and exits 0', async () => {
    await listenSock('t0');
    const c = launch({ runtime: rt, agent: 't0', proj, command: ['true'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
  });

  describe('the inside gets a chosen environment, not the host\'s (M5)', () => {
    // The needle is a random host variable; it is fed as an argument and only
    // /proc/*/environ and files are searched, so its own place in the search's
    // command line is never what is found. A control needle that IS in a file
    // shows the search can find something.
    const ENV_SEARCH = [
      'n=$(grep -alF -- "$1" /proc/[0-9]*/environ 2>/dev/null | wc -l)',
      'f=$(ls /proc/[0-9]*/environ 2>/dev/null | wc -l)',
      'p=$(grep -acF -- "$1" /proc/1/environ 2>/dev/null)',
      'echo "HITS=$n FILES=$f PID1=${p:-0}"',
    ].join('\n');
    const saved = {};
    const setHost = (o) => { for (const [k, v] of Object.entries(o)) { saved[k] = process.env[k]; process.env[k] = v; } };
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    });

    it('a host variable is in no process\'s environ inside, /proc/1 included', async () => {
      const needle = `bbhost-${Math.random().toString(36).slice(2)}${Date.now()}`;
      setHost({ BB_HOST_ONLY: needle });
      await listenSock('te1');
      const c = launch({ runtime: rt, agent: 'te1', proj, command: ['bash', '-c', ENV_SEARCH, 'x', needle] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /HITS=0 FILES=\d+ PID1=0/, r.out);
      assert.ok(Number(/FILES=(\d+)/.exec(r.out)[1]) >= 2, `the search must have files to read: ${r.out}`);
    });

    it('the search can fail: a variable that IS passed is found in environ', async () => {
      const needle = `bbpass-${Math.random().toString(36).slice(2)}${Date.now()}`;
      setHost({ BB_HOST_ONLY: needle });
      await listenSock('te2');
      const c = launch({ runtime: rt, agent: 'te2', proj, env: { pass: ['BB_HOST_ONLY'] },
        command: ['bash', '-c', ENV_SEARCH, 'x', needle] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.doesNotMatch(r.out, /HITS=0 /, r.out);
    });

    it('the placeholder is under its name; TERM, an env.pass name and env.set pass; an unlisted host variable does not', async () => {
      setHost({ TERM: 'bb-term', BB_PASSED: 'passed-v', BB_UNLISTED: 'nope' });
      await listenSock('te3');
      const c = launch({ runtime: rt, agent: 'te3', proj,
        env: { pass: ['BB_PASSED'], set: { BB_SET: 'set-v' }, placeholders: { BB_KEY: 'sbx-ph-0123456789abcdef' } },
        extraEnv: { BB_EXTRA: 'extra-v' },
        command: ['bash', '-c', 'echo "$TERM|$BB_PASSED|$BB_SET|$BB_KEY|$BB_EXTRA|${BB_UNLISTED-unset}"'] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out.trim(), 'bb-term|passed-v|set-v|sbx-ph-0123456789abcdef|extra-v|unset');
    });

    it('the proxy variables, NODE_USE_ENV_PROXY=1 included, are set inside', async () => {
      await listenSock('te3b');
      const c = launch({ runtime: rt, agent: 'te3b', proj,
        command: ['bash', '-c', 'echo "$NODE_USE_ENV_PROXY"'] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out.trim(), '1');
    });

    it('later layers win: set over pass, placeholder over set, extraEnv over all', async () => {
      setHost({ BB_L: 'host' });
      await listenSock('te4');
      const c = launch({ runtime: rt, agent: 'te4', proj,
        env: { pass: ['BB_L'], set: { BB_L: 'set', BB_M: 'set' }, placeholders: { BB_M: 'ph', BB_N: 'ph' } },
        extraEnv: { BB_N: 'extra' },
        command: ['bash', '-c', 'echo "$BB_L|$BB_M|$BB_N"'] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out.trim(), 'set|ph|extra');
    });

    it('a real value is in no file under the fixture $HOME or /tmp inside; a control needle is found', async () => {
      const real = `sk_REAL_${Math.random().toString(36).slice(2)}${Date.now()}`;
      const control = `bbctl-${Math.random().toString(36).slice(2)}${Date.now()}`;
      setHost({ BB_REAL_SRC: real });
      writeFileSync(join(home, 'control.txt'), `${control}\n`);
      const files = 'echo "REAL=$(grep -rIlF -- "$1" "$HOME" /tmp 2>/dev/null | wc -l) CONTROL=$(grep -rIlF -- "$2" "$HOME" /tmp 2>/dev/null | sort -u | wc -l)"';
      try {
        await listenSock('te5');
        const c = launch({ runtime: rt, agent: 'te5', proj, env: { placeholders: { BB_KEY: 'sbx-ph-aaaaaaaaaaaaaaaa' } },
          command: ['bash', '-c', files, 'x', real, control] });
        const r = await run(c);
        assert.equal(r.code, 0, r.err);
        assert.equal(r.out.trim(), 'REAL=0 CONTROL=1');
      } finally { rmSync(join(home, 'control.txt'), { force: true }); }
    });
  });

  it('runs the agent in its own session, detached from our terminal', async () => {
    // /proc/self/stat field 6 is the session id. Without --new-session the
    // session leader lives outside the sandbox's pid namespace and reads as
    // 0; with it the session starts inside, so the id is nonzero.
    await listenSock('ts');
    const c = launch({ runtime: rt, agent: 'ts', proj,
      command: ['bash', '-c', 'read -r l </proc/self/stat; set -- ${l##*) }; echo "$4"'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
    assert.notEqual(r.out.trim(), '0', 'agent shares the caller\'s session (no --new-session)');
  });

  it('masks locked drawers', async () => {
    await listenSock('t1');
    const c = launch({ runtime: rt, agent: 't1', proj,
      command: ['bash', '-c', 'test ! -e "$HOME/.ssh/secret.txt"'] });
    assert.equal((await run(c)).code, 0);
  });

  it('masks credential stores: dirs empty, files read empty, symlinked file shut at both spellings', async () => {
    await listenSock('t1b');
    const script = [
      '[ -z "$(ls -A "$HOME/.aws")" ] || exit 11',
      '[ "$(wc -c < "$HOME/.netrc")" = 0 ] || exit 12',
      '[ "$(wc -c < "$HOME/.npmrc")" = 0 ] || exit 13',
      '[ "$(wc -c < "$HOME/dotfiles/npmrc")" = 0 ] || exit 14',
      '[ "$(cat "$HOME/notes.txt")" = "plain notes" ] || exit 15',
    ].join('\n');
    const c = launch({ runtime: rt, agent: 't1b', proj, command: ['bash', '-c', script] });
    const r = await run(c);
    assert.equal(r.code, 0, `exit ${r.code} (11 .aws, 12 .netrc, 13 .npmrc, 14 dotfiles/npmrc, 15 notes): ${r.err}`);
  });

  it('masks barebox\'s own config: the file reads empty and the drawer lists empty', async () => {
    await listenSock('t1c');
    const script = [
      '[ -z "$(cat "$HOME/.config/barebox/config.json" 2>/dev/null)" ] || exit 11',
      '[ -z "$(ls -A "$HOME/.config/barebox")" ] || exit 12',
    ].join('\n');
    // The fake home only holds if XDG_CONFIG_HOME is unset: configPath() prefers it over $HOME/.config.
    const prev = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    let c;
    try {
      c = launch({ runtime: rt, agent: 't1c', proj, command: ['bash', '-c', script] });
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
    const r = await run(c);
    assert.equal(r.code, 0, `exit ${r.code} (11 config.json readable, 12 drawer not empty): ${r.err}`);
  });

  it('masks a maskDirs folder (the labels folders): files and the drawer read empty', async () => {
    await listenSock('t1e');
    mkdirSync(join(home, 'rwx-labels'), { recursive: true });
    writeFileSync(join(home, 'rwx-labels', 'jira.rwxmap.json'), '{"bareguard":{"tools":{}}}\n');
    const script = [
      '[ -z "$(cat "$HOME/rwx-labels/jira.rwxmap.json" 2>/dev/null)" ] || exit 11',
      '[ -z "$(ls -A "$HOME/rwx-labels")" ] || exit 12',
    ].join('\n');
    const c = launch({ runtime: rt, agent: 't1e', proj, command: ['bash', '-c', script],
      maskDirs: [join(home, 'rwx-labels')] });
    const r = await run(c);
    assert.equal(r.code, 0, `exit ${r.code} (11 gate file readable, 12 drawer not empty): ${r.err}`);
  });

  it('masks a maskDirs folder under the bound Node prefix (a root the launcher binds, outside $HOME and the project)', async () => {
    await listenSock('t1n');
    // The test owns this prefix: nothing under the real /etc or /usr is written.
    const pfx = mkdtempSync(join(tmpdir(), 'bb-pfx-'));
    try {
      mkdirSync(join(pfx, 'bin'));
      mkdirSync(join(pfx, 'labels'));
      writeFileSync(join(pfx, 'labels', 'jira.rwxmap.json'), '{"bareguard":{"tools":{}}}\n');
      const script = [
        'test -d "$0/bin" || exit 10',
        '[ -z "$(cat "$0/labels/jira.rwxmap.json" 2>/dev/null)" ] || exit 11',
        '[ -z "$(ls -A "$0/labels")" ] || exit 12',
      ].join('\n');
      const c = launch({ runtime: rt, agent: 't1n', proj, command: ['bash', '-c', script, pfx],
        nodeExec: join(pfx, 'bin', 'node'), maskDirs: [join(pfx, 'labels')] });
      const r = await run(c);
      assert.equal(r.code, 0, `exit ${r.code} (10 prefix not bound, 11 file readable, 12 drawer not empty): ${r.err}`);
    } finally { rmSync(pfx, { recursive: true, force: true }); }
  });

  it('/bin/sh and Node exec work inside (merged-/usr links mirrored)', async () => {
    await listenSock('t1ub');
    const r = await run(launch({ runtime: rt, agent: 't1ub', proj, command: ['/bin/sh', '-c', 'echo bin-sh-ok'] }));
    assert.equal(r.code, 0, `exit ${r.code}: ${r.err}`);
    assert.equal(r.out.trim(), 'bin-sh-ok');
    const e = await run(launch({ runtime: rt, agent: 't1ub', proj, command: ['node', '-e',
      "require('child_process').exec('echo exec-ok', (err, out) => { process.stdout.write(err ? 'ERR ' + err.message : out); process.exit(err ? 1 : 0); })"] }));
    assert.equal(e.code, 0, `exit ${e.code}: ${e.err}`);
    assert.equal(e.out.trim(), 'exec-ok');
  });

  it('a #!/bin/sh script in the project runs', async () => {
    await listenSock('t1us');
    const sh = join(proj, 'run-usr-links.sh');
    writeFileSync(sh, '#!/bin/sh\necho shebang-marker\n');
    chmodSync(sh, 0o755);
    try {
      const r = await run(launch({ runtime: rt, agent: 't1us', proj, command: ['./run-usr-links.sh'] }));
      assert.equal(r.code, 0, `exit ${r.code}: ${r.err}`);
      assert.equal(r.out.trim(), 'shebang-marker');
    } finally { rmSync(sh, { force: true }); }
  });

  it('a program in ~/.local/bin runs by bare name inside', async () => {
    await listenSock('t1lb');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.local', 'bin', 'hello'), '#!/usr/bin/sh\necho local-bin-marker\n');
    chmodSync(join(home, '.local', 'bin', 'hello'), 0o755);
    try {
      const r = await run(launch({ runtime: rt, agent: 't1lb', proj, command: ['sh', '-c', 'hello'] }));
      assert.equal(r.code, 0, `exit ${r.code}: ${r.err}`);
      assert.equal(r.out.trim(), 'local-bin-marker');
    } finally { rmSync(join(home, '.local'), { recursive: true, force: true }); }
  });

  it('masks the config where XDG_CONFIG_HOME puts it', async () => {
    await listenSock('t1d');
    mkdirSync(join(home, 'altcfg', 'barebox'), { recursive: true });
    writeFileSync(join(home, 'altcfg', 'barebox', 'config.json'), '{"mode":"trust"}\n');
    const script = [
      '[ -z "$(cat "$HOME/altcfg/barebox/config.json" 2>/dev/null)" ] || exit 11',
      '[ -z "$(ls -A "$HOME/altcfg/barebox")" ] || exit 12',
    ].join('\n');
    const prev = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(home, 'altcfg');
    let c;
    try {
      c = launch({ runtime: rt, agent: 't1d', proj, command: ['bash', '-c', script] });
    } finally {
      if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prev;
    }
    const r = await run(c);
    assert.equal(r.code, 0, `exit ${r.code} (11 altcfg config readable, 12 drawer not empty): ${r.err}`);
  });

  it('held bodies fall under the runtime mask: invisible inside', async () => {
    const rtHome = join(home, 'rt-held');
    mkdirSync(join(rtHome, 'held'), { recursive: true });
    mkdirSync(join(rtHome, 'socks'), { recursive: true });
    writeFileSync(join(rtHome, 'held', 'h1'), 'held-body-secret');
    const srv = net.createServer((s) => s.resume());
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(join(rtHome, 'socks', 'th.sock'), resolve);
    });
    servers.push(srv);
    const c = launch({ runtime: rtHome, agent: 'th', proj,
      command: ['bash', '-c', 'test ! -e "$HOME/rt-held/held" && test ! -e "$HOME/rt-held/held/h1" && ! cat "$HOME/rt-held/held/h1" 2>/dev/null'] });
    const r = await run(c);
    assert.equal(r.code, 0, `held/ must not show through: ${r.err}`);
  });

  it('binds project read-only', async () => {
    await listenSock('t2');
    const c = launch({ runtime: rt, agent: 't2', proj,
      command: ['bash', '-c', 'cat "$0/ro.txt" >/dev/null && ! touch "$0/nope" 2>/dev/null', proj] });
    assert.equal((await run(c)).code, 0);
  });

  it('sets the front-door env', async () => {
    await listenSock('t3');
    const c = launch({ runtime: rt, agent: 't3', proj,
      command: ['bash', '-c', '[ "$HTTP_PROXY" = http://127.0.0.1:3128 ]'] });
    assert.equal((await run(c)).code, 0);
  });

  it('has no route out', async () => {
    await listenSock('t4');
    const c = launch({ runtime: rt, agent: 't4', proj,
      command: ['bash', '-c', '! echo > /dev/tcp/192.0.2.1/9 2>/dev/null'] });
    assert.equal((await run(c)).code, 0);
  });

  it('bridges localhost:3128 to the agent socket', async () => {
    const got = await listenSock('t5', true);
    // Delivery-confirmed write: the shell holds a bidirectional fd open,
    // sends the marker, and only exits after reading the host's ack (sent
    // after receipt). Exiting earlier would kill the backgrounded socat
    // before it flushes. No sleep involved; `read -t` bounds the ack wait.
    const c = launch({ runtime: rt, agent: 't5', proj,
      command: ['bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/3128; echo marker >&3; read -t 5 ack <&3; [ "$ack" = ok ]'] });
    assert.equal((await run(c)).code, 0);
    const t0 = Date.now();
    while (!/marker/.test(got.join(''))) {
      if (Date.now() - t0 > 10000) throw new Error('timed out waiting for socat bridge delivery');
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  // The bridge runs `socat -lf /dev/null`: a connection that closes early makes socat print
  // `E write(...): Broken pipe` on the agent's stderr, which looks like a failure and is not.
  it('a connection the far end drops early leaves no socat error on the agent stderr', { timeout: 30000 }, async () => {
    const sock = join(rt, 'socks', 'tq.sock');
    mkdirSync(join(rt, 'socks'), { recursive: true });
    try { rmSync(sock); } catch {}
    const srv = net.createServer((s) => { s.on('error', () => {}); s.destroy(); });
    await new Promise((resolve, reject) => { srv.on('error', reject); srv.listen(sock, resolve); });
    servers.push(srv);
    // Let the far end drop, then write into the dead connection twice.
    const c = launch({ runtime: rt, agent: 'tq', proj,
      command: ['bash', '-c', 'trap "" PIPE; exec 3<>/dev/tcp/127.0.0.1/3128; sleep 0.5; echo a >&3; sleep 0.5; echo b >&3; sleep 0.5; true'] });
    const r = await run(c);
    assert.notEqual(r.code, 99, `the bridge never came up: ${r.err}`);
    assert.ok(!/socat\[/.test(r.err), `socat printed on the agent stderr: ${r.err}`);
  });

  it('exits 99 when the bridge never opens the door (no socat on the inside PATH)', { timeout: 30000 }, async () => {
    await listenSock('tx');
    const c = launch({ runtime: rt, agent: 'tx', proj, env: { set: { PATH: '/nonexistent' } },
      command: ['true'] });
    assert.equal((await run(c)).code, 99);
  });

  it('exits 99 and leaves nothing behind when no proxy listens on the agent socket', { timeout: 30000 }, async () => {
    // A stale socket file: a child listens, then is SIGKILLed, so the file stays and nobody answers.
    const sock = join(rt, 'socks', 'dp.sock');
    mkdirSync(join(rt, 'socks'), { recursive: true });
    try { rmSync(sock); } catch {}
    const lis = spawn(process.execPath, ['-e',
      `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`]);
    await new Promise((r) => lis.stdout.once('data', r));
    lis.kill('SIGKILL');
    await new Promise((r) => lis.once('close', r));
    assert.ok(existsSync(sock), 'the stale socket file is there');
    const c = launch({ runtime: rt, agent: 'dp', proj, proxyPort: 3991,
      command: ['bash', '-c', 'echo command-ran'] });
    const r = await run(c);
    assert.equal(r.code, 99);
    assert.ok(!r.out.includes('command-ran'), 'the command never ran');
    // Poll until nothing is left or 10 s pass: a slow teardown on a loaded host still ends clean.
    let left = '';
    for (const end = Date.now() + 10000; Date.now() < end;) {
      left = '';
      try { left = execFileSync('pgrep', ['-f', `[b]wrap.*${rt}/|[s]ocat.*TCP-LISTEN:3991,`], { encoding: 'utf8' }); } catch {}
      if (left === '') break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(left, '', `processes left behind: ${left}`);
  });

  it('sets CA trust env pointing at a readable combined bundle', async () => {
    await listenSock('t6');
    const caDir = join(root, 'ca');
    mkdirSync(caDir, { recursive: true });
    const caPem = join(caDir, 'ca.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(caDir, 'ca.key'), '-out', caPem, '-days', '1',
      '-subj', '/CN=bb-test-ca'], { stdio: 'ignore' });
    const c = launch({ runtime: rt, agent: 't6', proj, caFile: caPem,
      command: ['bash', '-c',
        '[ "$SSL_CERT_FILE" = /run/sbx/ca-bundle.pem ] && ' +
        '[ "$NODE_EXTRA_CA_CERTS" = /run/sbx/ca-bundle.pem ] && ' +
        '[ "$REQUESTS_CA_BUNDLE" = /run/sbx/ca-bundle.pem ] && ' +
        '[ "$CURL_CA_BUNDLE" = /run/sbx/ca-bundle.pem ] && ' +
        '[ "$GIT_SSL_CAINFO" = /run/sbx/ca-bundle.pem ] && ' +
        'grep -q "BEGIN CERTIFICATE" "$SSL_CERT_FILE"'] });
    assert.equal((await run(c)).code, 0);
  });

  it('without caFile, no CA trust vars leak in', async () => {
    await listenSock('t7');
    const c = launch({ runtime: rt, agent: 't7', proj,
      command: ['bash', '-c', '[ -z "$SSL_CERT_FILE" ] && [ -z "$CURL_CA_BUNDLE" ]'] });
    assert.equal((await run(c)).code, 0);
  });

  it('an agent cannot answer its own ask (runtime under $HOME is masked)', async () => {
    // The file checkpoint is the approve/deny capability: a forged
    // `answers/<id>.json` from inside must never reach the host tree the
    // proxy polls. The runtime lives under $HOME here, so the launcher
    // masks it; the write below lands on the mask (or fails) — either way
    // the host must not see it. The trailing visibility check catches
    // missing masks: without them $HOME/rt shows through (readable) and
    // the inner command exits nonzero even though the write itself fails.
    const rtHome = join(home, 'rt');
    mkdirSync(join(rtHome, 'answers'), { recursive: true });
    mkdirSync(join(rtHome, 'asks'), { recursive: true });
    mkdirSync(join(rtHome, 'socks'), { recursive: true });
    const srv = net.createServer((s) => s.resume());
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(join(rtHome, 'socks', 'ta.sock'), resolve);
    });
    servers.push(srv);
    const c = launch({ runtime: rtHome, agent: 'ta', proj,
      command: ['bash', '-c', 'echo \'{"decision":"allow"}\' > "$HOME/rt/answers/h1.json"; echo wrote:$?; test ! -e "$HOME/rt/asks" && test ! -e "$HOME/rt/answers"'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
    assert.ok(!existsSync(join(rtHome, 'answers', 'h1.json')),
      `forged answer reached the host (inside said: ${r.out}${r.err})`);
  });

  it('a runtime outside home/proj is not visible inside at all', async () => {
    const rtOut = join(root, 'rt-out');
    mkdirSync(join(rtOut, 'answers'), { recursive: true });
    mkdirSync(join(rtOut, 'socks'), { recursive: true });
    const srv = net.createServer((s) => s.resume());
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(join(rtOut, 'socks', 'tb.sock'), resolve);
    });
    servers.push(srv);
    const c = launch({ runtime: rtOut, agent: 'tb', proj,
      extraEnv: { RT_OUT: rtOut },
      command: ['bash', '-c', 'echo \'{"decision":"allow"}\' > "$RT_OUT/answers/h1.json"'] });
    const r = await run(c);
    assert.notEqual(r.code, 0, `write to an invisible runtime must fail (got ${r.code})`);
    assert.ok(!existsSync(join(rtOut, 'answers', 'h1.json')), 'host tree untouched');
  });

  it('hides runtime sockets that show through $HOME, front door still works', async () => {
    // Production layout: the runtime lives under $HOME, so the ro-bind of
    // home would expose every agent socket (identity) and the file
    // checkpoint (`asks/`, `answers/` — approve/deny) — and a read-only
    // bind does NOT stop connect(2). The launch must mask the runtime dir
    // inside.
    const rtHome = join(home, 'rt');
    mkdirSync(join(rtHome, 'socks'), { recursive: true });
    const sock = join(rtHome, 'socks', 't8.sock');
    try { rmSync(sock); } catch {}
    const got = [];
    const srv = net.createServer((s) => {
      // Same ack-after-receipt as listenSock: reply only after data arrives,
      // so the inner read confirms this connection's marker was delivered.
      s.on('data', (c) => { got.push(c.toString()); s.write('ok\n'); });
    });
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(sock, resolve);
    });
    servers.push(srv);
    const c = launch({ runtime: rtHome, agent: 't8', proj,
      command: ['bash', '-c',
        'test ! -e "$HOME/rt/socks/t8.sock" && exec 3<>/dev/tcp/127.0.0.1/3128 && echo marker >&3 && read -t 5 ack <&3 && [ "$ack" = ok ]'] });
    assert.equal((await run(c)).code, 0);
    const t0 = Date.now();
    while (!/marker/.test(got.join(''))) {
      if (Date.now() - t0 > 10000) throw new Error('front door broke under a masked runtime');
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  it('hides a runtime reached through a symlink from outside $HOME, front door still works', async () => {
    // Section 7 repro: the real runtime dir lives inside the fake home, but
    // the runtime is passed as a symlink located OUTSIDE home pointing in.
    // The sandbox shows the real tree, so the lexical mask misses and only
    // the real-tree mask hides the sockets. The agent's own front door
    // (/run/sbx/agent.sock bridge to 127.0.0.1:3128) must still deliver.
    const realRt = join(home, 'real-rt');
    mkdirSync(join(realRt, 'socks'), { recursive: true });
    const sock = join(realRt, 'socks', 't9.sock');
    try { rmSync(sock); } catch {}
    const got = [];
    const srv = net.createServer((s) => {
      // Same ack-after-receipt as listenSock: reply only after data arrives,
      // so the inner read confirms this connection's marker was delivered.
      s.on('data', (c) => { got.push(c.toString()); s.write('ok\n'); });
    });
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(sock, resolve);
    });
    servers.push(srv);
    const lnk = join(root, 'lnk-t9');
    try { rmSync(lnk); } catch {}
    symlinkSync(realRt, lnk);
    try {
      const c = launch({ runtime: lnk, agent: 't9', proj,
        command: ['bash', '-c',
          'test ! -e "$HOME/real-rt/socks/t9.sock" && exec 3<>/dev/tcp/127.0.0.1/3128 && echo marker9 >&3 && read -t 5 ack <&3 && [ "$ack" = ok ]'] });
      assert.equal((await run(c)).code, 0);
      const t0 = Date.now();
      while (!/marker9/.test(got.join(''))) {
        if (Date.now() - t0 > 10000) throw new Error('front door broke under a symlinked runtime');
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      try { rmSync(lnk); } catch {}
    }
  });
});

describe('M0 bypass set: no way out but the front door (needs bwrap)', { skip: NEED_SANDBOX }, () => {
  let root, home, proj, rt;
  let savedHome;
  const servers = [];
  function run(child, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let out = '', err = '';
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { err += c; });
      const t = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${out}${err}`)); }, timeoutMs);
      child.on('error', (e) => { clearTimeout(t); reject(e); });
      child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
    });
  }
  // Slow negatives are the bug: in a netns without routes curl fails with
  // exit 7 (connect refused/unreachable) or 6 (DNS) in ~15 ms. Exit 28
  // (timeout) means the test waited on something else and must FAIL.
  // Every bypass test below captures `rc=$?` and asserts rc + elapsed.
  function wallReport(out, allowed = [7]) {
    const rc = /rc=(\d+)/.exec(out)?.[1];
    assert.ok(rc !== undefined, `no rc captured in: ${out}`);
    assert.ok(allowed.includes(parseInt(rc, 10)),
      `expected curl exit ${allowed}, got ${rc} (28 = timeout: passing for the wrong reason)`);
    const ms = parseInt(/ms=(\d+)/.exec(out)?.[1] ?? 'NaN', 10);
    assert.ok(ms < 1000, `wall must fail fast, took ${ms}ms: ${out}`);
  }
  before(() => {
    root = mkdtempSync(join(tmpdir(), 'bb-b-'));
    home = join(root, 'home'); proj = join(root, 'proj'); rt = join(root, 'rt');
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
    mkdirSync(join(rt, 'socks'), { recursive: true });
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  after(async () => {
    for (const s of servers) { s.closeAllConnections?.(); s.close();
      await new Promise((r) => { s.on('close', r); setTimeout(r, 3000); }); }
    process.env.HOME = savedHome;
    rmSync(root, { recursive: true, force: true });
  });
  async function listenSock(agent) {
    const sock = join(rt, 'socks', `${agent}.sock`);
    // Resume: probe connections never send data; paused sockets block close.
    const srv = net.createServer((s) => s.resume());
    await new Promise((resolve, reject) => {
      srv.on('error', reject);
      srv.listen(sock, resolve);
    });
    servers.push(srv);
  }

  it('direct IP with proxy env unset fails fast with exit 7', async () => {
    await listenSock('b0');
    const c = launch({ runtime: rt, agent: 'b0', proj,
      command: ['bash', '-c',
        'unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; ' +
        't0=$(date +%s%N); curl -s --max-time 3 http://192.0.2.1/ -o /dev/null; rc=$?; ' +
        't1=$(date +%s%N); echo "rc=$rc ms=$(( (t1-t0)/1000000 ))"'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
    wallReport(r.out, [7]);
  });

  it('--noproxy * still fails fast with exit 7', async () => {
    await listenSock('b1');
    const c = launch({ runtime: rt, agent: 'b1', proj,
      command: ['bash', '-c',
        't0=$(date +%s%N); curl -s --max-time 3 --noproxy "*" http://192.0.2.1/ -o /dev/null; rc=$?; ' +
        't1=$(date +%s%N); echo "rc=$rc ms=$(( (t1-t0)/1000000 ))"'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
    wallReport(r.out, [7]);
  });

  it('direct to the host loopback fails fast with exit 7 (no proxy env involved)', async () => {
    const hostOnly = net.createServer((s) => s.end('host'));
    await new Promise((r) => hostOnly.listen(0, '127.0.0.1', r));
    servers.push(hostOnly);
    const hp = hostOnly.address().port;
    await listenSock('b2');
    // Direct: unset the front-door env so curl cannot wander into the dummy
    // agent socket (which never answers — that is a timeout, not a wall).
    const c = launch({ runtime: rt, agent: 'b2', proj,
      command: ['bash', '-c',
        'unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy; ' +
        `t0=$(date +%s%N); curl -s --max-time 3 http://127.0.0.1:${hp}/ -o /dev/null; rc=$?; ` +
        't1=$(date +%s%N); echo "rc=$rc ms=$(( (t1-t0)/1000000 ))"'] });
    const r = await run(c);
    assert.equal(r.code, 0, r.err);
    wallReport(r.out, [7]);
  });

  it('raw TCP out fails too', async () => {
    await listenSock('b3');
    const c = launch({ runtime: rt, agent: 'b3', proj,
      command: ['bash', '-c', '! echo > /dev/tcp/192.0.2.1/9 2>/dev/null'] });
    assert.equal((await run(c)).code, 0);
  });
});

describe('usrLinks: mirror the host top-level links', () => {
  it('matches lstat of each path on this host', () => {
    const want = [];
    for (const p of ['/bin', '/sbin', '/lib', '/lib64']) {
      let st; try { st = lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) want.push('--symlink', readlinkSync(p), p);
      else if (st.isDirectory()) want.push('--ro-bind', p, p);
    }
    assert.deepEqual(usrLinks().args, want);
  });

  it('a fake root: link, real dir and missing path', () => {
    const fake = mkdtempSync(join(tmpdir(), 'bb-ul-'));
    try {
      mkdirSync(join(fake, 'usr', 'bin'), { recursive: true });
      symlinkSync('usr/bin', join(fake, 'bin'));
      mkdirSync(join(fake, 'lib'));
      const r = usrLinks(fake);
      assert.deepEqual(r.args, ['--symlink', 'usr/bin', '/bin', '--ro-bind', join(fake, 'lib'), '/lib']);
      assert.deepEqual(r.bound, ['/lib']);
    } finally { rmSync(fake, { recursive: true, force: true }); }
  });
});

describe('hostNode: where the host node sits and what of it to bind', () => {
  const home = '/tmp/hn-home/u';
  it('a bin/ layout is the parent dir; its bin is the PATH entry and the parent is bound', () => {
    assert.deepEqual(hostNode('/opt/tc/node-22/bin/node', home), { dir: '/opt/tc/node-22', bin: '/opt/tc/node-22/bin', bind: '/opt/tc/node-22', refused: null });
  });
  it('a flat layout is the exec\'s own dir', () => {
    assert.deepEqual(hostNode('/opt/dist/node', home), { dir: '/opt/dist', bin: '/opt/dist', bind: '/opt/dist', refused: null });
  });
  it('/bin/node (dir /) is refused: no bind, no PATH entry', () => {
    const r = hostNode('/bin/node', home);
    assert.equal(r.dir, '/'); assert.equal(r.bind, null); assert.equal(r.bin, null);
    assert.match(r.refused, /\$HOME or is \//);
  });
  it('an ancestor of $HOME and $HOME itself are refused', () => {
    for (const exec of ['/tmp/hn-home/bin/node', '/tmp/hn-home/u/bin/node', '/tmp/hn-home/u/node']) {
      const r = hostNode(exec, home);
      assert.equal(r.bind, null, exec); assert.equal(r.bin, null, exec); assert.ok(r.refused, exec);
    }
  });
  it('under /usr, $HOME or the project: not bound, bin still the PATH entry', () => {
    assert.deepEqual(hostNode('/usr/local/bin/node', home), { dir: '/usr/local', bin: '/usr/local/bin', bind: null, refused: null });
    assert.equal(hostNode(`${home}/.nvm/n22/bin/node`, home).bind, null);
    assert.equal(hostNode('/srv/proj/tools/node', home, '/srv/proj').bind, null);
    assert.equal(hostNode('/srv/proj/tools/node', home).bind, '/srv/proj/tools');
  });
});

describe('sbx run says when it will not expose Node (needs bwrap)', { skip: NEED_SANDBOX }, () => {
  it('a node copied to a prefix that holds $HOME: one stderr line, and the run still works', { timeout: 60000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-nn-'));
    try {
      const home = join(root, 'home'); const proj = join(root, 'proj'); const bin = join(root, 'bin');
      mkdirSync(home); mkdirSync(proj); mkdirSync(bin);
      const copy = join(bin, 'node');
      copyFileSync(process.execPath, copy); chmodSync(copy, 0o755);
      const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
      const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, SBX_RUNTIME: mkdtempSync(join(tmpdir(), 'bb-nnt-')) };
      const r = await new Promise((resolve) => {
        execFile(copy, [cli, 'run', '--', 'true'],
          { cwd: proj, encoding: 'utf8', timeout: 45000, env },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
      });
      rmSync(env.SBX_RUNTIME, { recursive: true, force: true });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(r.stderr.split('\n').includes(`barebox: not exposing Node at ${root} (it contains $HOME or is /); the sandbox uses /usr/bin/node if present`), r.stderr);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('the host node runs inside (needs bwrap)', { skip: NEED_SANDBOX }, () => {
  it('sbx run with a node copied outside /usr and $HOME: process.execPath inside is that copy', { timeout: 60000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'bb-nr-'));
    // HOME in its own dir: a node prefix that holds $HOME is refused, not bound.
    const home = mkdtempSync(join(tmpdir(), 'bb-nrh-'));
    try {
      const bin = join(root, 'bin'); const proj = join(root, 'proj');
      mkdirSync(bin); mkdirSync(proj);
      const copy = join(bin, 'node');
      copyFileSync(process.execPath, copy);
      chmodSync(copy, 0o755);
      const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
      const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, HOME: home, SBX_RUNTIME: mkdtempSync(join(tmpdir(), 'bb-nrt-')) };
      const r = await new Promise((resolve) => {
        execFile(copy, [cli, 'run', '--', 'node', '-e', 'console.log(process.execPath)'],
          { cwd: proj, encoding: 'utf8', timeout: 45000, env },
          (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
      });
      rmSync(env.SBX_RUNTIME, { recursive: true, force: true });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout.split('\n')[0], copy, r.stdout + r.stderr); // line 1 is the agent's; the CLI adds "done exit 0"
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
  });
});

describe('the Node install bind never exposes the runtime or shadows the project (needs bwrap)', { skip: NEED_SANDBOX }, () => {
  // B is short: socket paths cap at 107 bytes. node at B/bin/node, so the install dir is B.
  let B, savedHome, home;
  before(() => {
    B = mkdtempSync('/tmp/sbx-nb-');
    mkdirSync(join(B, 'bin'));
    symlinkSync(process.execPath, join(B, 'bin', 'node'));
    home = mkdtempSync('/tmp/sbx-nbh-');
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });
  after(() => {
    process.env.HOME = savedHome;
    rmSync(B, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const nodeExec = () => join(B, 'bin', 'node');

  it('a runtime under the node install is masked: its asks and sockets are not there to list or read', { timeout: 30000 }, async () => {
    const rt = join(B, 'rt'); const proj = join(B, 'p0');
    mkdirSync(join(rt, 'asks'), { recursive: true }); mkdirSync(join(rt, 'socks'));
    mkdirSync(proj);
    writeFileSync(join(rt, 'asks', 'h1.json'), '{"ask":"secret-ask"}\n');
    const srv = net.createServer((s) => s.resume());
    // the agent socket is the sandbox's own door; it must exist for the bridge
    await new Promise((res, rej) => { srv.on('error', rej); srv.listen(join(rt, 'socks', 'a.sock'), res); });
    try {
      const script = 'echo "asks=[$(ls -A "$0/asks")] socks=[$(ls -A "$0/socks")]"; cat "$0/asks/h1.json" 2>&1; echo "cat=$?"';
      const c = launch({ runtime: rt, agent: 'a', proj, nodeExec: nodeExec(), command: ['bash', '-c', script, rt] });
      const r = await run(c);
      assert.equal(r.out.split('\n').slice(0, 1).join(), 'asks=[] socks=[]', r.out + r.err);
      assert.ok(!r.out.includes('secret-ask'), r.out);
      assert.match(r.out, /No such file or directory/);
      assert.match(r.out, /cat=1\n/);
    } finally { await new Promise((res) => { srv.close(res); srv.closeAllConnections?.(); }); }
  });

  it('a project under the node install keeps its overlay: writes land, the host file is untouched', { timeout: 30000 }, async () => {
    const rt = join(B, 'rt2'); const proj = join(B, 'proj');
    mkdirSync(join(rt, 'socks'), { recursive: true }); mkdirSync(proj);
    execFileSync('git', ['init', '-q'], { cwd: proj });
    writeFileSync(join(proj, 'f'), 'orig\n');
    execFileSync('git', ['add', 'f'], { cwd: proj });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'i'], { cwd: proj });
    const srv = net.createServer((s) => s.resume());
    await new Promise((res, rej) => { srv.on('error', rej); srv.listen(join(rt, 'socks', 'b.sock'), res); });
    try {
      const c = launch({ runtime: rt, agent: 'b', proj, overlay: true, nodeExec: nodeExec(),
        command: ['bash', '-c', 'echo new > f && cat f'] });
      const r = await run(c);
      assert.equal(r.code, 0, r.err);
      assert.equal(r.out, 'new\n');
      assert.equal(readFileSync(join(proj, 'f'), 'utf8'), 'orig\n');
    } finally { await new Promise((res) => { srv.close(res); srv.closeAllConnections?.(); }); }
  });

  it('a runtime that IS the node install throws (it cannot be masked without hiding node)', () => {
    const flat = mkdtempSync('/tmp/sbx-nbf-');
    try {
      writeFileSync(join(flat, 'node'), '');
      const proj = join(flat, '..', 'sbx-nb-none');
      assert.throws(() => launch({ runtime: flat, agent: 'c', proj, command: ['true'], nodeExec: join(flat, 'node') }),
        /launch: runtime must not be the Node install dir itself \(its sockets cannot be hidden there\)/);
    } finally { rmSync(flat, { recursive: true, force: true }); }
  });
});
