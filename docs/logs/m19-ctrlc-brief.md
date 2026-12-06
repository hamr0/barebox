# M19 fix brief: a terminal Ctrl-C must run the stop sequence

Branch plan-m19, base 2b84538. Worker: build the fix and tests below. Do not commit.

## The bug (reproduced by the orchestrator, 2026-12-06)

A terminal sends Ctrl-C (SIGINT) and a hang-up (SIGHUP) to the whole foreground process
group. `launch()` spawns the box (bwrap, or systemd-run wrapping bwrap when limits apply) in
sbx's own group (`src/launcher.js:347`, no `detached`), so the box gets the signal directly and
dies at once, killing the agent before sbx's stop sequence (`src/run.js` onAbort: refuse asks,
wait REFUSAL_READ_MS, SIGTERM, 5 s grace, SIGKILL) can act.

Real pty, agent `trap 'echo GOT_TERM; sleep 1; echo SAVED; exit 7' TERM` with one ask waiting:

| stop | agent saw | end line |
|---|---|---|
| `\x03` through the pty | nothing (no 403, no GOT_TERM) | `agent exit 1`, 0.18 s |
| `kill -INT <sbx pid>` | `code=403`, `curlexit=0`, GOT_TERM, SAVED | `agent exit 7`, 1.26 s |

Every existing m19 signal test uses `r.child.kill(sig)`, which reaches sbx alone, so the
suite never saw it.

## The rule

Only sbx hears the terminal's signals; the box stops only through sbx's stop sequence.

## Fix

`src/launcher.js:347`: spawn the box with `detached: true` (own process group). Do not
`unref()` it; sbx still waits for it. Update the comment above the spawn in one line stating
the rule. Nothing else in src/ changes. The orchestrator checked in a scratch copy: with this
line, pty Ctrl-C gives `code=403`, GOT_TERM, SAVED, `agent exit 7`, exit 130 (2/2), and
SIGKILL of sbx still takes the box down (3/3, `--die-with-parent` does not depend on the group).

## Required tests (test/m19.test.mjs, next to the existing signal tests)

1. Extend the existing `sbx()` helper with an option `group: true` that spawns sbx with
   `detached: true`, so sbx leads its own process group as a terminal's foreground job does.
   Send group signals with `process.kill(-r.child.pid, sig)`. Do not add a second helper.
2. Test "a terminal Ctrl-C (SIGINT to the whole process group) runs the stop sequence":
   `--mode ask`, agent
   `bash -c "trap 'echo GOT_TERM; exit 7' TERM; curl -s -o /dev/null -w 'HTTP:%{http_code}\n' --max-time 20 -X POST -d marker http://127.0.0.1:<up.port>/hold; echo CURLEXIT:\$?; sleep <marker> & wait"`
   (match the existing waiting-ask test's style and its upstream). Wait for `ask h1`, then
   SIGINT to the group. Assert: exit 130, `HTTP:403`, `CURLEXIT:0`, `GOT_TERM`,
   `done stopped by SIGINT (agent exit 7)`, and `assertEnded(r, { how: 'signal', mark })`.
3. Same for SIGHUP to the group (a closed terminal): exit 129, `GOT_TERM`, `agent exit 7`,
   assertEnded. No ask needed; `echo UP` and wait for it, as the existing loop does.
4. Each test must be shown RED on the unfixed launcher.js line and GREEN with the fix.
   Paste the failing assertion lines from the red run.

Use `--test-name-pattern` with `node --test --import ./test/setup-env.mjs test/m19.test.mjs`
for targeted runs (never the full suite). Run bare: `... > /tmp/claude-1000/cc-out 2>&1; echo "exit $?"`.
Then run the whole of test/m19.test.mjs and test/launcher.test.mjs once each and report totals.
These tests need bwrap and unix sockets: if your sandbox skips them, say so plainly; a skip
is not a pass, and the orchestrator will run them in a real shell.

## Out of scope

Anything else you notice: report it, do not fix it. No docs edits.

## How the orchestrator verifies

- Revert the launcher line in a scratch copy and see both new tests red; restore and see green.
- The two new tests and the whole m19 file 3x in a real shell, 0 fail 0 skip.
- The pty driver (Ctrl-C with a waiting ask) with limits and without limits.
- SIGKILL of sbx leaves no box, process or unit.
- A real Claude Code run stopped by Ctrl-C at a terminal; the PRD line about the earlier run
  ("given 305 ms of its grace") is corrected from the new run's audit.
