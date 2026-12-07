# M19 fix brief: "could not start" only when the box really never started

Branch plan-m19, base b446904. Worker: build the change and tests below. Do not commit.

## The bug (self-review round 2, reproduced by the orchestrator)

`boxError` (src/run.js BOX_ERROR + spot) matches ANY stderr line starting `bwrap: ` and ending
in `Operation not permitted` / `Permission denied`, without checking that the box failed to start:

    sbx run --overlay -- bash -c 'echo hi > f.txt; echo "bwrap: setting up uid map: Permission denied" >&2; exit 0'
    -> done exit 0
    -> sbx: the sandbox could not start: bwrap: setting up uid map: Permission denied
    -> (no `undo:` line, yet `sbx diff` shows `A f.txt`)

An agent that runs its own nested bwrap gets a false message and its changes go unnoticed.

## The rule (orchestrator POC, scratchpad jsfd/, bwrap 0.12.0)

bwrap's `--json-status-fd FD` writes JSON documents to FD. Observed:
- the command ran (exit 3, or killed by SIGKILL/SIGTERM with --unshare-pid): `{ "child-pid": N, ... }` then `{ "exit-code": 3 | 137 | 143 }`;
- bwrap's own setup failed (`--ro-bind /nonexistent /x`, child-side, like loopback setup): `{ "child-pid": N, ... }` only, NO `exit-code` document, bwrap exit 1;
- through `systemd-run --user --scope ... -- /usr/bin/env -i ... bwrap` the fd passes and both documents arrive.
`--json-status-fd` exists in bwrap 0.9.0 (Ubuntu 24.04 apt): check `bwrap --help` on 0.9 is not possible here; the option dates from bwrap 0.4 (2019). If you find evidence otherwise, stop and report.

Rule: **the box started if and only if bwrap wrote an `exit-code` document.**
`boxError` = the last stderr line matching `/^bwrap: /` **and** no `exit-code` document, else null.
(The exit-99 path, a dead proxy at start, runs inside the box after exec: it has an exit-code
document, so it is not a boxError; keep it as it is.)

## Change

1. `src/launcher.js` launch(): add `--json-status-fd 3` to the bwrap args and spawn with stdio
   `['ignore', 'pipe', 'pipe', 'pipe']`. Same for the limits wrap (wrapSpawn needs no change: the
   fd is inherited). Nothing else in launch changes.
2. `src/run.js`: read `child.stdio[3]` to the end; `started` = the text contains `"exit-code"`.
   Keep remembering the last line matching `/^bwrap: /` from stderr (the existing forwarding stays
   byte-for-byte; the line splitting may stay as is). `boxError` = that line when `!started`, else
   null. Drop the `Operation not permitted|Permission denied` ending from the regex: the status fd
   now decides, the line is only the message. Make sure the status pipe is fully read before
   `boxError` is computed (wait for its 'end' as well as the child's 'close'), and that an
   unread pipe can never hold the run open.
3. `src/cli.js`: no change expected (it already prints only when boxError is set and skips `undo:`
   then). If you find it needs one, stop and report.
4. JSDoc for `boxError` in run(): say it is set only when bwrap reported no exit of the command
   (the box never started). Rebuild primitives.

## Required tests (test/m19.test.mjs, "box cannot start" describe; each RED then GREEN)

1. NEW, the self-review repro with the real bwrap: `--overlay`, agent writes f.txt, prints
   `bwrap: setting up uid map: Permission denied` to stderr, exits 0 -> exit 0, NO
   `could not start` line, the `undo: changes waiting` line IS printed, `--json` done has
   `boxError: null`. RED on b446904's code, GREEN after.
2. The existing fake-bwrap tests must keep passing: the fake fails before running anything and
   writes no exit-code document. Update the fake only as needed: it must accept
   `--json-status-fd 3` and write `{ "child-pid": 1 }` to fd 3 before failing (as real bwrap does),
   or nothing. Cover both: one fake writes the child-pid document, one writes nothing.
3. A fake that writes `{ "child-pid": 1 }` and `{ "exit-code": 1 }` to fd 3 and prints the bwrap
   line to stderr (= the command ran and failed by itself): no `could not start` line.
4. Mutation proof: with `started` forced false, test 1 goes red; with the exit-code check removed
   (boxError from the line alone), test 1 goes red.

Targeted runs only: `node --test --import ./test/setup-env.mjs --test-name-pattern=... test/m19.test.mjs`,
bare `... > /tmp/claude-1000/bf-out 2>&1; echo "exit $?"`; then test/m19.test.mjs, test/run.test.mjs,
test/launcher.test.mjs and test/cli.test.mjs whole, once each; `npm run typecheck`, `build:types`,
`build:primitives`, `check:primitives`. grep here is ugrep: use `command grep -a`.

## Out of scope

Docs (the orchestrator edits them). Anything else noticed: report, do not fix.

## How the orchestrator verifies

Mutations in a scratch copy; the four test files 3x in a real shell; a real run of the repro;
the fake-bwrap manual run still shows both lines; a real `sbx run` with and without limits.
