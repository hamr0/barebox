// M14 `sbx run`: the hosts start line, the end lines, the --json event, and a run with no terminal
// refusing an unknown host at once. Real sbx child processes (async), real sandbox: needs bwrap, socat, curl.
for (const v of ['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'FTP_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ftp_proxy']) {
  delete process.env[v];
}
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttp } from './fixtures/upstream.mjs';
import { bwrapUsable, hasBin } from './fixtures/probes.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'src/cli.js');
const skip = bwrapUsable() && hasBin('socat') && hasBin('curl') ? false : 'needs bwrap, socat and curl; run in a real shell or CI';
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

describe('sbx run hosts lines', { skip }, () => {
  let root; let proj; let up; let n = 0;
  before(async () => {
    root = mkdtempSync(join(tmpdir(), 'bb-hc-'));
    proj = join(root, 'p'); mkdirSync(proj);
    up = await startHttp();
  });
  after(async () => { await up?.close(); rmSync(root, { recursive: true, force: true }); });

  /** Run sbx with `config` (an object or null) and `args`; `whileUp(rt)` may act while it runs. No terminal. */
  async function sbx(config, args, command, whileUp) {
    const dir = join(root, `c${n++}`);
    const xdg = join(dir, 'xdg'); const home = join(dir, 'h'); const rt = join(dir, 'rt');
    mkdirSync(join(xdg, 'barebox'), { recursive: true }); mkdirSync(home);
    if (config) writeFileSync(join(xdg, 'barebox', 'config.json'), JSON.stringify(config));
    const child = spawn('node', [CLI, 'run', ...args, '--', ...command], { cwd: proj, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: xdg, SBX_RUNTIME: rt, TMPDIR: dir, SBX_UNSAFE_TEST_ALLOW_LOOPBACK: '1' } });
    let out = ''; let err = '';
    child.stdout.on('data', (c) => { out += c; }); child.stderr.on('data', (c) => { err += c; });
    const t0 = Date.now();
    const timer = setTimeout(() => child.kill('SIGKILL'), 50000);
    const act = whileUp ? whileUp(rt) : null;
    const code = await new Promise((r) => child.on('close', r));
    clearTimeout(timer);
    await act;
    return { code, out, err, ms: Date.now() - t0, rt, home, xdg };
  }
  const curl = `curl -s -w ' CODE:%{http_code}' --max-time 40 http://127.0.0.1:${'PORT'}/`;
  const curlCmd = () => ['bash', '-c', curl.replace('PORT', up.port)];
  /** `sbx approve h1` against a live run, once its ask file shows up. */
  const approveWhenAsked = (what = 'approve') => async (rt) => {
    const ask = join(rt, 'asks', 'h1.json');
    for (let i = 0; i < 400 && !existsSync(ask); i++) await nap(100);
    await new Promise((r) => spawn('node', [CLI, what, 'h1'], { env: { PATH: process.env.PATH, SBX_RUNTIME: rt }, stdio: 'ignore' }).on('close', r));
  };

  it('start line: the three tails', { timeout: 120000 }, async () => {
    const cfg = { hosts: { allow: ['a.test', '*.b.test'], deny: ['c.test'] } };
    const a = await sbx(cfg, [], ['true']);
    assert.match(a.err, /^hosts: 2 allowed, 1 denied in config; other hosts are refused \(no terminal\)$/m, a.err);
    const b = await sbx({ hosts: { ...cfg.hosts, unknown: 'ask' } }, [], ['true']);
    assert.match(b.err, /^hosts: 2 allowed, 1 denied in config; other hosts ask on first contact$/m, b.err);
    const c = await sbx(cfg, ['--mode', 'trust'], ['true']);
    assert.match(c.err, /^hosts: 2 allowed, 1 denied in config; other hosts pass \(trust\)$/m, c.err);
    const d = await sbx(null, [], ['true']);
    assert.match(d.err, /^hosts: 0 allowed, 0 denied in config; other hosts are refused \(no terminal\)$/m, d.err);
  });

  it('trust: the start line and the run agree that an unknown host passes', { timeout: 90000 }, async () => {
    const r = await sbx(null, ['--mode', 'trust'], curlCmd());
    assert.match(r.err, /^hosts: 0 allowed, 0 denied in config; other hosts pass \(trust\)$/m, r.err);
    assert.match(r.out, /CODE:200/, r.out + r.err);
  });

  it('no terminal: an unknown host is refused at once and listed on the end line', { timeout: 90000 }, async () => {
    const r = await sbx(null, [], curlCmd());
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /CODE:403/); assert.match(r.out, /denied: host not in hosts\.allow/);
    assert.ok(r.ms < 30000, `refused at once, not after a hold timeout (${r.ms} ms)`);
    assert.match(r.out, /^hosts refused \(not in hosts\.allow\): \["127\.0\.0\.1"\]$/m, r.out);
    assert.ok(!/hosts allowed this run/.test(r.out));
  });

  it('a host a person allowed is listed to paste; --json gives the hosts event', { timeout: 120000 }, async () => {
    const cfg = { hosts: { unknown: 'ask' } };
    const h = await sbx(cfg, [], curlCmd(), approveWhenAsked());
    assert.match(h.out, /CODE:200/, h.out + h.err);
    assert.match(h.out, /^hosts allowed this run \(add to hosts\.allow\): \["127\.0\.0\.1"\]$/m, h.out);
    assert.ok(!/hosts refused/.test(h.out));
    const j = await sbx(cfg, ['--json'], curlCmd(), approveWhenAsked());
    const ev = j.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.ev === 'hosts');
    assert.deepEqual(ev, { ev: 'hosts', allowed: ['127.0.0.1'], refused: [], refusedMore: 0 });
    assert.ok(!/hosts allowed this run/.test(j.out), 'json mode prints the event, not the line');
  });

  it('no line and no event when nothing was allowed or refused', { timeout: 60000 }, async () => {
    const h = await sbx({ hosts: { allow: ['127.0.0.1'] } }, [], curlCmd());
    assert.match(h.out, /CODE:200/);
    assert.ok(!/hosts (allowed|refused)/.test(h.out), h.out);
    const j = await sbx({ hosts: { allow: ['127.0.0.1'] } }, ['--json'], curlCmd());
    assert.ok(!/"ev":"hosts"/.test(j.out), j.out);
  });
});
