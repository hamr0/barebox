# M19 fix brief: say so on the first stop

Branch plan-m19, base 2157232. Worker: build the change and test below. Do not commit.

## Why (user walk, 2026-12-06)

`sbx run -- sh -c 'trap "" TERM; echo UP; sleep 300'`, one Ctrl-C: the terminal shows `^C`,
then nothing for 5 s, then `done stopped by SIGINT (agent exit 137)`. The user cannot tell
the run is stopping, nor that a second Ctrl-C kills at once: that hint prints only after the
second Ctrl-C (`src/cli.js` onStop, around line 369).

## Change

In `src/cli.js` onStop, on the FIRST stop request (the branch that calls `stop.abort(sig)`),
print to stderr with the existing `err()`:

    sbx: stopping the agent (up to 5 s; Ctrl-C again to kill it now)

Same wording for every signal (SIGINT, SIGHUP, SIGTERM). Use the existing grace constant
for "5" if one is exported from src/run.js (GRACE_MS); do not add a new constant. Nothing
else changes: not --json stdout, not the end line, not the audit.

Docs: `docs/wiki/guide.md` step 2 of the end list (line ~103) and the matching sentence in
`barebox.context.md` (line ~138) each gain the line's meaning in a few words, e.g.
"`sbx` says it is stopping and that a second Ctrl-C does not wait." Keep the existing style.

## Required test (test/m19.test.mjs)

Extend the existing test "an agent that ignores TERM is gone within 5 s plus 1 s, and the
grace was really waited": assert that within 1 s of the SIGTERM, before the run ends,
`r.err()` contains the exact line above (poll with the file's `waitFor`, then assert the
run has not yet closed). Also assert the line prints exactly once in the second-Ctrl-C
test (the existing `second Ctrl-C: not waiting` line stays). Show it RED with the cli.js
change reverted (paste the failing assertion lines) and GREEN with it.

Targeted runs only: `node --test --import ./test/setup-env.mjs --test-name-pattern=... test/m19.test.mjs`,
run bare `... > /tmp/claude-1000/sl-out 2>&1; echo "exit $?"`. Then the whole of
test/m19.test.mjs and test/cli.test.mjs once each; report totals including skipped.
If any existing test asserts stderr exactly and breaks, stop and report it, do not edit it.

## Out of scope

Anything else noticed: report, do not fix.

## How the orchestrator verifies

Revert in a scratch copy, see red; m19 and cli test files in a real shell; a real pty run
showing the line right after `^C`.
