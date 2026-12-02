# Brief: the SIGKILL test must not kill inside bwrap's startup window (M18)

Decision (Dec 2, user): fix the test. Test-only change; no src change.

Branch `m18`, base 887473b. Do not commit; the orchestrator commits.

## Cause (proven by the orchestrator, see /root-cause note)
- bubblewrap 0.12.0 arms `--die-with-parent` a few ms into its own startup. Plain bwrap, no barebox: killing its parent 1-6 ms after spawn orphaned the sandbox 23/120 and 18/90 times; from ~7 ms on, never.
- `test/limits.test.mjs:301` (`--die-with-parent still works: SIGKILL of sbx ...`):
  - `alive()` is `pgrep -f '[s]leep <marker>'`, which also matches the sbx process itself (`node .../cli.js run -- sleep <marker>`) and the bwrap command lines. `unitUp()` is true as soon as systemd-run registers the scope, before bwrap runs. So `alive() && unitUp()` can be true during bwrap startup, and `sbxp.kill('SIGKILL')` lands in the window.
  - Instrumented capture at the 2 s timeout: outer bwrap gone, inner bwrap (ns pid 1) reparented to systemd --user, `sleep <marker>` still running, unit active.
  - The `finally` then sends `pkill -f` (SIGTERM). The agent dies; ns pid 1 ignores SIGTERM from outside its namespace and stays with socat, so the scope stays (found twice, 20 min each).
- Repro of the red: the unchanged test fails about 1 in 9 runs alone (`--test-name-pattern=die-with-parent`), load ~4.

## Steps
1. "Up" means the agent itself runs: match only the process whose command line starts with `sleep <marker>` (`pgrep -f '^sleep <marker>'`), and the unit is up. Use one helper for both waits so up and gone use the same rule.
2. "Gone" keeps the same 2 s bound (the property under test: SIGKILL of sbx ends the box and its unit within 2 s). Do not raise it.
3. Cleanup in `finally`, so a failure can never leave a box: `systemctl --user stop <the unit>` (name from `barebox-*-<sbxp.pid>.scope`; ignore errors), then `pkill -KILL -f '^sleep <marker>'` and `pkill -KILL -f '^/usr/bin/bwrap.*sleep <marker>'` (ignore errors). Comment one line: why stop the unit (ns pid 1 ignores SIGTERM).
4. Touch nothing else in the file.

## Proof
- Red: you may not loop tests until the orchestrator says "go tests" (shared machine). Prepare the commands; the orchestrator runs the loops in its slot.
- Run once, targeted, when told: `node --test --import ./test/setup-env.mjs --test-name-pattern=die-with-parent test/limits.test.mjs`.
- `npm run typecheck` is fine any time.

## Report
The diff, the exact loop commands for the orchestrator, and anything in the brief that turned out wrong.

## How the orchestrator verifies
In its machine slot: the unchanged test looped until red (already seen: 1 in 9); the fixed test looped 40x alone and 40x with 4 copies in parallel, 0 fail, 0 leftover units or orphaned bwrap after each round (scratchpad/leftover-loop.sh); then the full suite 3x.
