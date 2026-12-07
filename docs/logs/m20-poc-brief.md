# M20 POC brief: open a dev server from the host (`--port`)

Decisions: docs/product/agent-sandbox-prd.md, "M20. Open a dev server from the host" (round 1,
Dec 7). This is module 0 (go/no-go). POC code lives ONLY under
/tmp/claude-1000/s/664287126507/scratchpad/m20poc/ and is never shipped or copied into src/.
Worker: build the POC, run it, report numbers and raw output lines. Do not touch the repo tree
(except reading it). Do not commit.

## The riskiest assumption

A host-to-box forward works through bwrap's network namespace using the existing door pattern
(src/launcher.js:296-341: the host proxy listens on a unix socket, bound into the box at
/run/sbx/agent.sock; a socat inside listens on TCP 127.0.0.1 and connects to it), reversed:
the LISTENER must now be inside the box and the host connects in. It must

1. work: an HTTP server inside on 127.0.0.1:P answers a host `curl http://127.0.0.1:H/` (body
   marker checked, not just a status);
2. open no new way out: the agent still cannot reach the host network or any host service
   (repeat the existing proof: inside `curl` to a host-only listener on 127.0.0.1 and to an
   external IP must fail exactly as today, same exit codes), and the forward carries only
   host-initiated connections;
3. add no measurable start time: median of 10 starts with and without one forwarded port,
   on a quiet machine (`cat /proc/loadavg` < 15 at the time; print it);
4. leave nothing behind: after a normal end, a Ctrl-C-style stop and a SIGKILL of the parent,
   no listener on the host port (`ss -ltnp`), no socket file, no stray socat (`pgrep -a socat`
   matched exactly to the POC's marker).

The test must be able to fail: show each check failing once on purpose (e.g. no forward started
→ curl exit 7; a deliberately leaked listener → the leftover check catches it).

## The design question the POC must settle (report both, recommend one)

The door works because the HOST creates the socket file and bwrap binds it in. A listener inside
needs one of:

- (A) a host dir bound WRITABLE into the box (e.g. <runtime>/ports/ -> /run/sbx/ports), where an
  inside `socat UNIX-LISTEN:/run/sbx/ports/P.sock,fork TCP:127.0.0.1:P` creates the socket;
  the host connects to <runtime>/ports/P.sock. Cost: the agent gets a writable host directory
  (a new write path to host disk/tmpfs). Measure what the agent can do with it (write a file,
  fill it, symlink tricks, replace the socket) and whether that matters (it is removed at run end;
  writes to a tmpfs count against the agent's memory cgroup? check).
- (B) the host creates the listening unix socket itself and passes the listening fd into the box
  (bwrap keeps inherited fds); inside, socat accepts on it (`ACCEPT-FD:<n>`, check the socat
  version that has it: here 1.8.1.3; CI ubuntu-24.04 and ubuntu-latest versions too, from
  `apt-cache policy socat` knowledge or the Ubuntu package pages) and connects to TCP
  127.0.0.1:P. No writable dir. Check how Node can create a unix listening socket and hand its
  fd to a spawned child (`spawn` stdio entry) — if Node cannot do it in a few lines, say so.

Simple over clever (user rule): prefer the option with fewer moving parts unless its cost is real.

## Also measure

- Host side in Node: `net.createServer` on 127.0.0.1:H piping to the unix socket; next-free-port
  by trying to listen and catching EADDRINUSE (H, H+1, ... up to 10), never a pre-check.
- A WebSocket upgrade (e.g. a Vite-style HMR socket) passes through the forward (plain TCP pipe,
  so it should; show it).
- Nothing listening inside yet: what the host curl sees (expected: connection reset/closed; print
  the exact curl exit code and timing).

## Report

Per check: command, raw output lines, exit codes, PASS/FAIL. Start-time medians with and without.
A vs B: what worked, the agent-side risk found for A (with repro lines), versions for B.
Recommendation (go / no-go, A or B) with the reason. Clean up the scratch dir's processes and
sockets; leave the POC scripts in the scratch dir for the orchestrator to re-run.
