# Brief: POC — an orphaned box ends itself (M18)

Decision (Dec 2, user): in M18, the in-box start script checks the proxy socket accepts a connection; on any failed check it stops socat and exits 99. POC first; this brief is the POC only. No change to src/ or test/. Work in your scratchpad, never in the repo tree.

## Facts (checked by the orchestrator)
- Start script: `src/launcher.js:329-332`:
  `ip link set lo up; socat -lf /dev/null TCP-LISTEN:<door>,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/run/sbx/agent.sock & ok=; for i in $(seq 1 50); do (echo > /dev/tcp/127.0.0.1/<door>) && { ok=1; break; }; sleep 0.1; done; [ -n "$ok" ] || exit 99; exec "$@"`
  The door probe only proves socat listens; a dead proxy is not seen. On `exit 99` socat is left running.
- The proxy's per-agent socket is created by `srv.listen(sockPath, ...)` at `src/proxy.js:1370` and bound into the box at `/run/sbx/agent.sock`.
- bubblewrap 0.12.0 arms `--die-with-parent` a few ms into startup: parent SIGKILLed 1-6 ms after spawn orphans it (18-23%). Repro script: /tmp/claude-1000/-home-hamr-PycharmProjects-barebox/f6eb537c-5eed-43e0-8628-c81350c6e42e/scratchpad/bwrap-race.sh.
- Orphaned bwrap pid 1 stays while any child lives; when the last child is gone it exits (orchestrator test). With the parent alive, everything ends when the agent ends.

## Questions the POC must answer (each with a command and numbers)
1. Check shape: candidates, smallest first:
   a. `socat -u /dev/null UNIX-CONNECT:/run/sbx/agent.sock` (exit code);
   b. bash only, if one exists without socat (bash `/dev/tcp` is TCP only, so probably none; say so).
   Pick the one that refuses at once against a dead socket and succeeds against a live proxy.
2. Cost: median and max of the check, 30 runs each, inside a real box (`node src/cli.js run -- true` style, with a scratch XDG_CONFIG_HOME) vs. without it. Report ms.
3. Side effects: does a bare connect-and-close add any line to the run's gate.jsonl, print anything on sbx's stderr/stdout, take a hold slot, or count against the 40-agent / per-agent caps? Show the audit before and after.
4. Orphan ends: with the changed start script (a scratch copy of src/launcher.js only, run from a scratch copy of the repo), reproduce an orphan (SIGKILL sbx inside bwrap's startup window; loop until hit, e.g. kill 1-6 ms after spawn of the scratch `node src/cli.js run -- sleep <marker>`), then show within 2 s: no `sleep <marker>`, no bwrap, no socat for that box, no `barebox-*` unit. Also run the unchanged script the same way and show it leaves a box (the red).
5. Normal run unchanged: a normal `run -- echo ok` prints ok, exit 0; a run with the proxy live never trips the check (30 runs).

## Rules
- Scratch copy for every change (`cp -r src test package.json` + symlink node_modules); never edit the repo.
- Machine is shared: no full suite, no benches, no test loops of the suite. Your orphan loop and 30-run timings are fine (single boxes). Stop any scope you leave: `systemctl --user stop 'barebox-*'` only for units your runs made.
- No real OOM kill.

## Report
GO / NO-GO with the five answers (commands, numbers), the exact start-script change you would build, and anything in this brief that was wrong.
