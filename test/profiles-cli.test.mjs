// M17 `sbx run --profile`: the profile a run picks decides its hosts, secrets and mode, its start
// line and its ask lines. Real sbx child processes (async), real sandbox: needs bwrap, socat, curl.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import https from 'node:https';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttp } from './fixtures/upstream.mjs';
import { bwrapUsable, hasBin } from './fixtures/probes.mjs';
import { ensureCA, certFor } from '../src/certs.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/cli.js');
const skip = bwrapUsable() && hasBin('socat') && hasBin('curl') ? false : 'needs bwrap, socat and curl; run in a real shell or CI';
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET_HOST = '127.0.0.2'; // the https fixture: a second loopback name, bound to the secrets below

describe('sbx run --profile', { skip }, () => {
  let root; let proj; let up; let sec; let caFile; let n = 0;
  /** What the https fixture saw: the url path and the two headers that carry the secrets. */
  const seen = [];
  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-pf-'));
    proj = join(root, 'p'); mkdirSync(proj);
    up = await startHttp();
    const certDir = join(root, 'certs'); mkdirSync(certDir);
    await ensureCA(certDir); caFile = join(certDir, 'ca.pem');
    const { key, cert } = await certFor(certDir, SECRET_HOST);
    sec = https.createServer({ key, cert }, (req, res) => {
      seen.push({ url: req.url, key: req.headers['x-key'] ?? '', top: req.headers['x-top'] ?? '' });
      req.resume(); res.end('sec-ok');
    });
    await new Promise((r) => sec.listen(0, SECRET_HOST, r));
  });
  after(async () => {
    sec?.closeAllConnections?.();
    await new Promise((r) => sec.close(r));
    await up?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const CONFIG = () => ({
    mode: 'auto',
    hosts: { allow: ['127.0.0.1', SECRET_HOST], deny: ['blocked.test'], unknown: 'deny' },
    secrets: { TOP: { value: 'top-real', hosts: [SECRET_HOST] } },
    profiles: {
      web: { hosts: { allow: ['localhost', 'blocked.test', SECRET_HOST] }, secrets: { KEY: { value: 'web-real', hosts: [SECRET_HOST] } } },
      strict: { mode: 'ask', hosts: { allow: ['localhost', SECRET_HOST], deny: ['127.0.0.1'] }, secrets: { KEY: { value: 'strict-real', hosts: [SECRET_HOST] } } },
    },
  });

  /**
   * Start sbx with `config` and `args`; resolves with the exit code and the output. Returns at once
   * (do not await to overlap runs). `whileUp(rt)` may act while it runs. No terminal.
   * A named run keeps its runtime under its own short TMPDIR (sockets cap at 107 bytes) and SBX_RUNTIME unset.
   */
  function sbx(config, args, command, whileUp) {
    const dir = join(root, `c${n++}`);
    const xdg = join(dir, 'xdg'); const home = join(dir, 'h');
    const named = args.includes('--name');
    const rt = join(dir, 'rt');
    const short = mkdtempSync('/tmp/pf-');
    mkdirSync(join(xdg, 'barebox'), { recursive: true }); mkdirSync(home);
    if (config) writeFileSync(join(xdg, 'barebox', 'config.json'), JSON.stringify(config));
    const child = spawn('node', [CLI, 'run', ...args, '--', ...command], { cwd: proj, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: xdg, TMPDIR: named ? short : dir,
        ...(named ? {} : { SBX_RUNTIME: rt }), SBX_UNSAFE_TEST_ALLOW_LOOPBACK: '1', NODE_EXTRA_CA_CERTS: caFile } });
    let out = ''; let err = '';
    child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 80000);
    const act = whileUp ? whileUp(rt) : null;
    return new Promise((r) => child.on('close', async (code) => {
      clearTimeout(timer); await act; rmSync(short, { recursive: true, force: true });
      r({ code, out, err });
    }));
  }
  /** Curl three plain-http hosts and the https secret host, printing start and end times around an optional sleep. */
  const probe = (tag, sleep = 0) => ['bash', '-c', `
    echo "START $(date +%s.%N)"; sleep ${sleep}
    for h in localhost 127.0.0.1 blocked.test; do
      echo "$h $(curl -s -o /dev/null -w '%{http_code}' --max-time 25 http://$h:${up.port}/${tag})"
    done
    echo "secret $(curl -s -o /dev/null -w '%{http_code}' --max-time 25 -H "x-key: $KEY" -H "x-top: $TOP" https://${SECRET_HOST}:${sec.address().port}/${tag})"
    echo "END $(date +%s.%N)"`];
  const codes = (out) => Object.fromEntries([...out.matchAll(/^(\S+) (\d{3})$/gm)].map((m) => [m[1], Number(m[2])]));
  const stamp = (out, w) => Number(new RegExp(`^${w} ([\\d.]+)$`, 'm').exec(out)?.[1]);
  const mine = (tag) => seen.filter((s) => s.url === `/${tag}`);
  /** `sbx <what> h1` against a live run, once its ask file shows up. */
  const answerWhenAsked = (what) => async (rt) => {
    const ask = join(rt, 'asks', 'h1.json');
    for (let i = 0; i < 400 && !existsSync(ask); i++) await nap(100);
    await new Promise((r) => spawn('node', [CLI, what, 'h1'], { env: { PATH: process.env.PATH, SBX_RUNTIME: rt }, stdio: 'ignore' }).on('close', r));
  };

  it('two runs started together each enforce only their own profile: hosts and secrets', { timeout: 120000 }, async () => {
    seen.length = 0;
    const pa = sbx(CONFIG(), ['--name', 'a', '--profile', 'web'], probe('a', 2));
    const pb = sbx(CONFIG(), ['--name', 'b', '--profile', 'strict'], probe('b', 2));
    const [a, b] = await Promise.all([pa, pb]);
    assert.equal(a.code, 0, a.err); assert.equal(b.code, 0, b.err);
    const [as, ae, bs, be] = [stamp(a.out, 'START'), stamp(a.out, 'END'), stamp(b.out, 'START'), stamp(b.out, 'END')];
    assert.ok(as < be && bs < ae, `the runs did not overlap: a=[${as},${ae}] b=[${bs},${be}]`);
    // web: its allow replaced the top level's (127.0.0.1 is no longer listed) and the top-level deny stays;
    // strict: 127.0.0.1 is denied by its own deny, blocked.test by the top level's
    assert.deepEqual(codes(a.out), { localhost: 200, '127.0.0.1': 403, 'blocked.test': 403, secret: 200 }, a.out + a.err);
    assert.deepEqual(codes(b.out), { localhost: 200, '127.0.0.1': 403, 'blocked.test': 403, secret: 200 }, b.out + b.err);
    // each upstream hit carries its own profile's real value, and the top-level secret reached nobody
    assert.deepEqual(mine('a').map((s) => [s.key, s.top]), [['web-real', '']]);
    assert.deepEqual(mine('b').map((s) => [s.key, s.top]), [['strict-real', '']]);
    assert.ok(!JSON.stringify(seen).includes('top-real'));
    // without a profile the top level applies exactly as before
    const t = await sbx(CONFIG(), [], probe('t'));
    assert.deepEqual(codes(t.out), { localhost: 403, '127.0.0.1': 200, 'blocked.test': 403, secret: 200 }, t.out + t.err);
    assert.deepEqual(mine('t').map((s) => [s.key, s.top]), [['', 'top-real']]);
  });

  it('a profile cannot remove a top-level deny, whether or not it sets its own deny', { timeout: 120000 }, async () => {
    const cfg = CONFIG();
    cfg.profiles.adds = { hosts: { allow: ['127.0.0.1', 'blocked.test'], deny: ['other.test'] } };
    const w = await sbx(cfg, ['--profile', 'web'], probe('w'));
    assert.equal(w.code, 0, w.err);
    assert.equal(codes(w.out)['blocked.test'], 403, `web allows blocked.test, the top level denies it:\n${w.out}`);
    assert.match(w.err, /^hosts: 3 allowed, 1 denied in config;/m, w.err); // web's allow of 3, the one top-level deny
    const r = await sbx(cfg, ['--profile', 'adds'], probe('d'));
    assert.equal(r.code, 0, r.err);
    assert.deepEqual([codes(r.out)['127.0.0.1'], codes(r.out)['blocked.test']], [200, 403], r.out + r.err);
    assert.match(r.err, /^hosts: 2 allowed, 2 denied in config;/m, r.err); // both denies count
  });

  it('start line: with --profile one line before hosts: shows the effective mode; without, no such line', { timeout: 120000 }, async () => {
    const lineBefore = (err) => { const l = err.split('\n'); return l.findIndex((x) => x.startsWith('profile ')) + 1 === l.findIndex((x) => x.startsWith('hosts:')); };
    const a = await sbx(CONFIG(), ['--profile', 'strict'], ['true']);
    assert.match(a.err, /^profile strict \(mode ask\)$/m, a.err);
    assert.ok(lineBefore(a.err), a.err);
    const b = await sbx(CONFIG(), ['--profile', 'strict', '--mode', 'trust'], ['true']);
    assert.match(b.err, /^profile strict \(mode trust\)$/m, b.err);
    const c = await sbx(CONFIG(), ['--profile', 'web'], ['true']);
    assert.match(c.err, /^profile web \(mode auto\)$/m, c.err);
    const d = await sbx(CONFIG(), [], ['true']);
    assert.ok(!/^profile /m.test(d.err), d.err);
    assert.match(d.err, /^hosts: 2 allowed, 1 denied in config;/m);
  });

  it('an unknown --profile exits 2 naming it and listing the defined ones; with none defined it says so', { timeout: 60000 }, async () => {
    const a = await sbx(CONFIG(), ['--profile', 'nope'], ['true']);
    assert.equal(a.code, 2, a.err);
    assert.match(a.err, /unknown profile "nope"; defined: web, strict/);
    assert.ok(!/^hosts:/m.test(a.err), 'nothing started');
    const { profiles, ...flat } = CONFIG();
    const b = await sbx(flat, ['--profile', 'nope'], ['true']);
    assert.equal(b.code, 2, b.err);
    assert.match(b.err, /unknown profile "nope"; no profiles are defined/);
  });

  it('the plain ask line and the --json ask event carry the profile; a run without one does not', { timeout: 180000 }, async () => {
    const cfg = { hosts: { unknown: 'ask' }, profiles: { web: { mode: 'auto' } } };
    const cmd = ['bash', '-c', `curl -s -o /dev/null -w 'CODE:%{http_code}' --max-time 40 http://127.0.0.1:${up.port}/e`];
    const p = await sbx(cfg, ['--profile', 'web'], cmd, answerWhenAsked('deny'));
    assert.match(p.out, /^ask h1 \S+ GET http:\/\/127\.0\.0\.1:\d+\/e rule=\S+ profile=web$/m, p.out + p.err);
    assert.match(p.out, /CODE:403/);
    const j = await sbx(cfg, ['--profile', 'web', '--json'], cmd, answerWhenAsked('deny'));
    const ask = j.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'ask');
    assert.equal(ask?.profile, 'web', j.out);
    assert.equal(ask.id, 'h1');
    const none = await sbx(cfg, [], cmd, answerWhenAsked('deny'));
    assert.match(none.out, /^ask h1 /m, none.out + none.err);
    assert.ok(!/profile=/.test(none.out), none.out);
    const nj = await sbx(cfg, ['--json'], cmd, answerWhenAsked('deny'));
    assert.ok(!('profile' in nj.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'ask')), nj.out);
  });
});
