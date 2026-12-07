# M20 fix brief: a leftover port socket file breaks `--port` for good

Branch m20 at 8de7f3b. Worker: fix and test; do not commit. Self-review of 497619c..8de7f3b,
Fix now 1, reproduced by the orchestrator: a named run (`--name x` or SBX_RUNTIME) whose previous
sbx was SIGKILLed leaves `p<N>.sock` (and/or `p<N>.l`) in the run folder. Every later
`sbx run --name x --port N` then fails, exit 1, until the user deletes the file by hand:
- leftover `p<N>.sock` -> `run failed: EEXIST ... link .../p<N>.l -> .../p<N>.sock` (handOver's
  `fs.linkSync`, src/ports.js:116);
- leftover `p<N>.l` -> `listen EADDRINUSE` (`u.listen(listenPath)`, src/ports.js:95).

## Why deleting is safe (checked by the orchestrator)

`openPorts` runs in src/run.js:278, after `await proxy.ready`; the proxy holds the runtime's
claim lock (one proxy per runtime, src/runtime.js:351), so no other live sbx owns these files.
The run folder is owner-only and hidden from the box.

## Fix (one place)

In `openPorts`, in the loop in src/ports.js just before `u.listen(listenPath, ...)`, remove any
file at `listenPath` and at `link`, ignoring only ENOENT (any other error throws, so the caller
sees it; use `fs.rmSync(path, { force: true })` which ignores ENOENT and nothing else that
matters here, or unlinkSync with an ENOENT check; say which and why). No other change.
No new helper for two lines.

## Required tests (test/ports.test.mjs, describe 'openPorts (no sandbox)')

Each shown RED against the current code (paste the failing line), then GREEN with the fix.

1. Leftover `p<N>.sock`: create a regular file (or a dead unix socket: listen then close
   without unlink is hard in node; a regular file is enough, `fs.linkSync` fails on any existing
   path) at `join(rt, \`p${base}.sock\`)`, then `openPorts`, `handOver()`, `probe(base) === 'ok'`
   (a real connection reaches the socket), `close()`, `readdirSync(rt)` is `[]`.
   RED today: `handOver` throws EEXIST.
2. Leftover `p<N>.l`: a stale unix socket file at `join(rt, \`p${base}.l\`)`. Make it a real
   socket file left behind: e.g. `spawnSync('python3', ['-c', 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])', path])`
   (python exits without unlinking), or any other way you verify leaves an `S_ISSOCK` file.
   Then `openPorts` resolves, `handOver()`, `probe(base) === 'ok'`, `close()`, folder empty.
   RED today: openPorts rejects with EADDRINUSE.

Use `freeRun` for ports as the other tests do. Each test gets its own timeout.

## Rules

- Targeted runs only: `node --test --import ./test/setup-env.mjs --test-name-pattern=<name> test/ports.test.mjs`,
  then the whole ports file once. Never the full suite or a bench (peer sessions). Scratch only
  under /tmp/claude-1000/s/729201093315/scratchpad/m20fix/.
- For RED: stash only your src change (`git stash push src/ports.js`), run, `git stash pop`.
- Run `npm run typecheck` once at the end.
- Stop and report anything that does not match this brief.

## Report

The diff, each test's RED line and GREEN line with exit codes, the full ports file exit code
and counts, typecheck exit code.

## How the orchestrator will verify

Read the diff; its own mutation (drop the removal line) must turn both tests red; re-run the
real repro (named run with a leftover `p<N>.sock`, `sbx run --name x --port N` exits 0 and the
page loads); then /self-review again until no Fix now.
