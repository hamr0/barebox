# M20 build brief: `sbx run --port`

Branch m20 (from fix/ledger-cleanup 2f07b95; the PRD and index edits for M20 are uncommitted on
it, leave them). Spec: docs/product/agent-sandbox-prd.md, "M20. Open a dev server from the host",
decisions 1-12 and the POC paragraph. POC code (never ship it, read it for the mechanism):
/tmp/claude-1000/s/664287126507/scratchpad/m20poc/lib.mjs (`startBox` variant B, `hostForward`).
Worker: build and test; do not commit.

## Rules

- Every new test is shown RED before its code exists or against a scratch mutation (paste the
  failing assertion line), then GREEN. A test green before the code proves nothing.
- Targeted tests only: `node --test --import ./test/setup-env.mjs [--test-name-pattern=...] <file>`,
  bare, exit code read off the bare command. Never the full suite or the bench (peer sessions).
  Check `cat /proc/loadavg` before timing-sensitive tests. Scratch only under
  /tmp/claude-1000/s/664287126507/scratchpad/m20build/.
- Reuse before you add; name what you reused. No new dependency. One writer per piece of state.
- Never a sync child-process call in the process that hosts the proxy once the proxy is up (it
  deadlocks); a version probe before the proxy starts is fine (as `overlaySupport` does).
- Socket paths stay under 107 bytes (the runtime dir is short; keep names like `p3000.sock`).
- Stop and report on anything that does not match the code or needs a decision.

## Shape (one new module, small surface)

`src/ports.js` owns everything about forwarded ports; callers learn three things:

1. `portSupportError(socatVersionOutput)` → null or an Error `--port needs socat 1.8.0 or newer
   (this machine has X)`; plus a cached probe (`socat -V` once per process) mirroring
   `overlaySupportError` / the overlay probe in src/overlay.js:41-76. Reuse its shape; do not
   share code with it unless a one-line helper is clearly the same job.
2. `openPorts({ runtime, ports })` (async, before `launch`): per box port P, (a) create the
   listening unix socket under the runtime dir with `new net.Server().listen(path)`, hard-link it,
   close Node's server so the host never accepts on it (POC `startBox` B: `fs.linkSync` then
   `close()`), keep the fd; (b) open the host side on 127.0.0.1, trying P, P+1, ... up to 10 by
   catching EADDRINUSE (POC `hostForward`), piping each connection to the linked socket path with
   async `net.connect`, destroying both ends on error/close. Returns `{ fds, inner, list, close }`:
   `fds` the listening fds to pass, `inner` the shell lines for the box (`socat -lf /dev/null
   ACCEPT-FD:<n>,fork,shut-down TCP:127.0.0.1:<P> &` per port; `shut-down` is required: without it
   each connection closes ~500 ms late), `list` `[{ box, host, url }]`, `close()` idempotent
   (closes host servers and open pipes, unlinks socket files). Ten busy → throw with the ports tried.
   The `_handle.fd` line is Node-private: give it one comment and its own pinning test.
3. Nothing else is exported.

Wiring:
- src/launcher.js `launch`: new option `ports` (from `openPorts`): append its fds to the spawn
  stdio after the existing fd 3 (status fd), so they are fd 4, 5, ...; put `inner` before
  `exec "$@"` in the inner script (after the door's checks). The runtime dir is already masked
  inside, so the socket paths are not reachable from the box (prove it in a test).
  RISK TO PROVE FIRST: with limits on, the box is spawned through `systemd-run --scope` and an
  `env -i` wrap (src/limits.js:120 wrapSpawn). Show inherited fds 4+ reach bwrap and socat in that
  path (a test with limits on, or the closest existing limits test pattern). If they do not,
  stop and report.
- src/run.js `run`: option `ports` (array of box port numbers) and callback `onPorts(list)`,
  called once the host ports are open and before the box starts; `openPorts` runs before
  `launch`; `close()` in the existing `finally` next to `endRuntime`; one audit note per port at
  the start via `proxy.note` (shape like the `start` note, src/run.js:266: `{ ev: 'port', note:
  'port', box, host }`). The result does not change. Document `ports`/`onPorts` in the JSDoc as
  used by `sbx run --port` (decision 6 keeps the library out of the docs' promises; the JSDoc is
  needed for check:primitives — report what it requires).
- src/cli.js `run`: `--port <n>` repeatable (`parseArgs` `multiple: true`), each an integer
  1-65535 else usage exit 2; the socat check before anything starts (exit 2 with the message);
  `onPorts` prints decision 9's line per port to stderr (`port 3000: http://127.0.0.1:3001 (3000
  was busy; the page runs in your browser, outside the box)`, the short form when not moved) or
  with `--json` one `{"ev":"port","box":..,"host":..,"url":..}` per port on stdout; ten busy
  ports → exit 2 with the message, before the box starts; update USAGE and the header comment.
- Docs: barebox.context.md (sbx run flags), docs/wiki/guide.md (a short "Open a dev server"
  section: the flag, the line, why the page runs outside the box, socat 1.8.0), README one line
  if it lists run flags, CHANGELOG `## [Unreleased]` Added.

## Tests (new file test/ports.test.mjs unless an existing file fits better)

Unit (no sandbox): portSupportError on `1.7.4.1`, `1.8.0.0`, `1.8.1.3`, garbage; next-free-port
(listen on P and P+1 yourself, expect P+2; ten busy → throw naming them); close() leaves no
listener (`net.connect` refused) and no socket file; the `_handle.fd` pin (the fd is a number and
accept happens only in the child: after close(), a connect to the linked path is not accepted by
this process).

Real (needs bwrap, socat, curl; skip like the m19 "needs bwrap" describe):
1. `sbx run --port P -- <inside HTTP server printing a marker>`: host GET gets the marker.
2. no new way out: inside, connecting to a host-only listener on 127.0.0.1 and to the socket
   paths both fail exactly as without `--port` (same exit codes).
3. a busy host port moves to the next, and the start line / json event says so.
4. a WebSocket upgrade passes (node 22 global WebSocket client on the host, an echo server
   inside; reuse the POC's ws.py idea or a node server inside).
5. nothing left listening after a normal end, after a stop (signal the run's AbortSignal or the
   CLI's process group as the m19 tests do), and after SIGKILL of sbx (driver pattern of the m19
   orphan tests): `ss -ltn` has no host port, no socat with the port marker, no socket file except
   the known SIGKILL leftover in the runtime dir (state which).
6. old socat → exit 2 with the message: fake `socat` on PATH printing `socat version 1.7.4.1`
   (the m19 fake-bwrap test pattern).
7. `--port` with `--json`: the port event is on stdout with box/host/url.
8. with limits on: the forward works (the fd risk above).

## Report

Per piece: files:lines, reuse, red line, green totals + exit codes. typecheck, build:types,
build:primitives, check:primitives exit codes. `git status --porcelain`. Anything that stopped you.
