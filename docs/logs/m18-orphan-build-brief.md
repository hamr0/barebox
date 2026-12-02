# Brief: build — an orphaned box ends itself (M18)

Decision (Dec 2, user) and POC GO: docs/product/agent-sandbox-prd.md, M18 "Orphaned box"; POC docs/logs/m18-orphan-poc-brief.md.

Branch `m18`, base 1753e24 (PRD edit uncommitted in the tree; leave it). Do not commit.

## POC results (orchestrator rechecked)
- Check: `socat -u /dev/null UNIX-CONNECT:/run/sbx/agent.sock` exits 0 on a live proxy, non-zero at once on a dead one (stale socket: "Connection refused", 3.8 ms). Bash has no unix-socket path.
- Cost: median 2.7 ms, max 8.3 ms per start (load ~12). Audit: 0 lines from 30 connect-and-close; the proxy's `admit()` (src/proxy.js:1213-1226) only tracks the socket.
- Orphans (SIGKILL sbx 0-8 ms after bwrap appears): unchanged script 18/25 left a box + unit; changed script 0/40. Orchestrator probe: the new exit-99 branch fired 19 times in 20 such kills, and 0 units were left.
- Normal runs: 30/30 ok.

## Change (src/launcher.js:327-332, the `inner` string, nothing else)
```
socat -lf /dev/null TCP-LISTEN:${door},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/sbx/agent.sock & sp=$!;
ok=; for i in $(seq 1 50); do (echo > /dev/tcp/127.0.0.1/${door}) 2>/dev/null && { ok=1; break; }; sleep 0.1; done;
[ -n "$ok" ] && socat -u /dev/null UNIX-CONNECT:/run/sbx/agent.sock 2>/dev/null || { kill $sp 2>/dev/null; exit 99; }; exec "$@"
```
Update the comment above `inner`: the second check catches a dead proxy (sbx killed before bwrap armed `--die-with-parent`); stopping socat lets the box's pid 1 exit, so nothing is left. Keep it to 2-3 lines. Keep existing spacing style of the string (each piece ends `'; '`).

## Tests (test/launcher.test.mjs, beside "exits 99 when the bridge never opens the door"), each shown red on 1753e24, then green
1. A dead proxy (a socket file at the agent path that nobody listens on: listen, then close without unlinking, or bind a stale file another way; say which) → `launch(...)` with a command that would leave a trace (e.g. writes a marker the test can see, or `sleep <marker>`) exits 99, the command never ran, and within 2 s no `socat` or `bwrap` process for this runtime is left (`pgrep -f` with a bracketed pattern on the runtime path). Red on old code: today it runs the command (exit 0 or marker present).
2. The existing door test still gives 99 (no socat on PATH) and now leaves no process behind either; extend its assertion only if it is one line.
Do not test the bwrap startup race itself in the suite (timing-based); the POC covers it.

## Runs (targeted only)
- `node --test --import ./test/setup-env.mjs test/launcher.test.mjs test/limits.test.mjs > <scratch>/out 2>&1; echo "exit $?"` — ONLY after the orchestrator sends "go tests" (shared machine queue). Until then edit, typecheck, and prepare. If you need a red run, ask.
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives` any time.

## Report
Diff, red then green per test, run results, anything in this brief that was wrong.

## How the orchestrator verifies
Rereads the diff; mutation in a scratch copy (drop the second check; drop `kill $sp`) expecting red; reruns scratchpad/orphan.mjs on the built code (expect 0 orphans); full suite 3x in a machine slot.
