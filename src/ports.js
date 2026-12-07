// ports.js — M20: open a dev server from the host (`sbx run --port`).
//
// The proxy door in reverse. The host makes one listening unix socket per port and hands its
// open fd into the box (fd 4, 5, ...); inside, `socat ACCEPT-FD:<n>` connects each accepted
// connection to the box's own 127.0.0.1:<port>. Outside, one Node server per port on the host's
// 127.0.0.1 pipes each browser connection to that socket. Only the host opens connections: the
// agent gets no writable host path and no new way out.
import net from 'node:net';
import fs from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// ACCEPT-FD is new in socat 1.8.0.0.
const PORT_MIN_SOCAT = [1, 8, 0];
// The same number on the host, else the next free one, this many tries.
const TRIES = 10;

/**
 * Judge `socat -V` output for `--port`: `ACCEPT-FD` exists from socat 1.8.0.0.
 *
 * @param {string} versionOutput text printed by `socat -V` (it holds `socat version 1.8.1.3 on ...`)
 * @returns {Error|null} null when socat is at least 1.8.0, else the refusal to throw (unparseable output counts as `unknown`)
 */
export function portSupportError(versionOutput) {
  const m = /socat version (\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(versionOutput));
  if (m) {
    const v = [Number(m[1]), Number(m[2]), Number(m[3])];
    const i = v.findIndex((x, k) => x !== PORT_MIN_SOCAT[k]);
    if (i < 0 || v[i] > PORT_MIN_SOCAT[i]) return null;
  }
  const found = m ? m.slice(1).filter((x) => x !== undefined).join('.') : 'unknown';
  return new Error(`--port needs socat 1.8.0 or newer (this machine has ${found})`);
}

/** @type {Error|null|undefined} */
let portSupport;

/**
 * Refuse `--port` on a socat older than 1.8.0. Runs `socat -V` once per process, so call it before the proxy starts (a sync child in the proxy's process deadlocks it).
 *
 * @returns {void}
 * @fails Throws `--port needs socat 1.8.0 or newer (this machine has X)`. A missing socat does not throw here: the box's own socat then fails as it always did.
 */
export function assertPortSupport() {
  if (portSupport === undefined) {
    const res = spawnSync('socat', ['-V'], { encoding: 'utf8' });
    portSupport = res.error ? null : portSupportError(res.stdout);
  }
  if (portSupport) throw portSupport;
}

/**
 * Open the host side of each port and make the sockets the box will accept on. Call before `launch`, pass the result to it.
 *
 * @param {object} o
 * @param {string} o.runtime the runtime dir (short: the socket paths stay under the 107-byte cap)
 * @param {number[]} o.ports box ports, each an integer 1-65535
 * @returns {Promise<{ fds: number[], inner: string, list: { box: number, host: number, url: string }[], handOver: () => void, close: () => void }>} `fds` the listening fds (they become fds 4, 5, ... in the box); `inner` the box's shell lines; `list` where each port opened on the host; `handOver` called by `launch` right after the spawn (closes this process's listeners so only the box accepts, and only then makes the connect path); `close` ends everything and removes the sockets (safe to call twice)
 * @fails Rejects when a port is not an integer 1-65535 and when ten ports in a row are busy (the message names the ports tried; its `code` is `SBX_PORTS_BUSY`). Everything opened so far is closed first.
 */
export async function openPorts({ runtime, ports }) {
  for (const p of ports) {
    // Pasted into the box's start-up script: anything but an integer port is shell injection.
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`openPorts: port must be an integer from 1 to 65535, got ${JSON.stringify(p)}`);
  }
  /** @type {net.Server[]} */
  const hostServers = [];
  /** @type {net.Server[]} */
  const unixServers = [];
  /** @type {Set<net.Socket>} */
  const conns = new Set();
  /** @type {string[]} */
  const files = [];
  /** @type {{ box: number, link: string }[]} */
  const links = [];
  let handed = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const s of [...hostServers, ...unixServers]) s.close();
    for (const c of conns) c.destroy();
    for (const f of files) { try { fs.unlinkSync(f); } catch {} }
  };
  /** @type {{ box: number, host: number, url: string }[]} */
  const list = [];
  /** @type {number[]} */
  const fds = [];
  let inner = '';
  try {
    for (const box of ports) {
      const listenPath = join(runtime, `p${box}.l`);
      const link = join(runtime, `p${box}.sock`);
      // A run killed with SIGKILL leaves these behind; this proxy holds the runtime's claim, so no live run owns them.
      // rmSync with force ignores only a missing file; any other error throws to the caller.
      fs.rmSync(listenPath, { force: true });
      fs.rmSync(link, { force: true });
      const u = new net.Server();
      await new Promise((resolve, reject) => { u.once('error', reject); u.listen(listenPath, () => resolve(undefined)); });
      files.push(listenPath, link);
      unixServers.push(u);
      // Node has no public way to hand a listening fd to a child: this private field is the one line
      // that does (test/ports.test.mjs pins it). The box number follows the stdio order in `launch`: fd 4 is the first.
      fds.push(/** @type {any} */ (u)._handle.fd);
      links.push({ box, link });
      inner += `socat -lf /dev/null -t 60 ACCEPT-FD:${3 + fds.length},fork,shut-down TCP:127.0.0.1:${box} & `;
      const host = await listenHost(box, hostServers, (c) => pipeTo(c, link, conns));
      list.push({ box, host, url: `http://127.0.0.1:${host}` });
    }
  } catch (e) {
    close();
    throw e;
  }
  const handOver = () => {
    if (handed || closed) return;
    handed = true;
    // The box holds the listening sockets now. Link first (libuv unlinks the original path on close), then close
    // our listeners so this process never accepts on them.
    for (const { box, link } of links) fs.linkSync(join(runtime, `p${box}.l`), link);
    for (const u of unixServers) u.close();
  };
  return { fds, inner, list, handOver, close };
}

/**
 * Listen on 127.0.0.1 at `box`, else the next port, up to ten tries. Decided by trying (EADDRINUSE), never by a check first.
 *
 * @param {number} box
 * @param {net.Server[]} servers collects the opened server
 * @param {(c: net.Socket) => void} onConn
 * @returns {Promise<number>} the host port
 */
async function listenHost(box, servers, onConn) {
  const tried = [];
  for (let p = box; p < box + TRIES && p <= 65535; p++) {
    const srv = net.createServer({ allowHalfOpen: true }, onConn);
    try {
      await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(p, '127.0.0.1', () => resolve(undefined)); });
    } catch (e) {
      tried.push(p);
      if (/** @type {any} */ (e).code !== 'EADDRINUSE') throw e;
      continue;
    }
    srv.on('error', () => {});
    servers.push(srv);
    return p;
  }
  throw Object.assign(new Error(`ports ${tried[0]}-${tried[tried.length - 1]} are all busy on 127.0.0.1 (tried ${tried.join(', ')}) for --port ${box}`), { code: 'SBX_PORTS_BUSY' });
}

/** One browser connection piped to the box's socket; both ends go on any error or close. */
function pipeTo(/** @type {net.Socket} */ c, /** @type {string} */ link, /** @type {Set<net.Socket>} */ conns) {
  const u = net.connect({ path: link, allowHalfOpen: true });
  conns.add(c); conns.add(u);
  c.pipe(u); u.pipe(c);
  const kill = () => { c.destroy(); u.destroy(); conns.delete(c); conns.delete(u); };
  c.on('error', kill); u.on('error', kill); c.on('close', kill); u.on('close', kill);
}
