# M19 fix brief: option C and the five answers

These follow `docs/logs/m19-build-brief.md`, on the same branch (`plan-m19`) and working tree. The decisions are in the PRD, M19 part A, under "Build result and decisions (Dec 6, user, option C)". The rules are the same as in the build brief: no commit, no push, no CHANGELOG; run only the test files you touch; show every new or changed test red, then green.

## Facts (checked Dec 6)

- `upperIsEmpty(upper, ignore)` already exists (`src/overlay.js:334`, not exported). Today it is used at `:414` and `:694`.
- `result.diff` is read by the CLI end line (`src/cli.js:445`) and documented in `run()`'s return type (`src/run.js:162`) and `barebox.context.md`.
- `test/setup-env.mjs` only scrubs proxy variables today.
- `examples/demo-a/run.sh`, `examples/demo-b/run.sh` and `examples/demo-gif/record.sh` read `gate.jsonl`.
- Measured by the orchestrator on a quiet machine: `sbx run -- true` takes about 1.9 s with undo on and 0.72 s with `--no-overlay`.

## Steps

1. **Undo is opt-in again.** `--overlay` turns it on, and the project is read-only without it. Remove `--no-overlay` and the `undo: off (...)` fallback line. An explicit `--overlay` on bwrap older than 0.11.0 fails loudly, as on main. Update the tests that assumed the default.
2. **Cheap end check.** At the end, `run()` asks only whether the upper holds anything: export and reuse `upperIsEmpty`, and never run a full `diffOverlay` at the end. `run()`'s result gets `changed: boolean` in place of `diff`. Update the type, the CLI end line (`undo: changes waiting — review with: sbx diff --run <dir>`, or `undo: no changes`) and `barebox.context.md`. Write a test that is red when the end calls `diffOverlay`; for example, a stub or spy shows it is not called.
3. **Default parent `<tmpdir>/barebox-<uid>`.** Change the one function that names it (`keptParent`), its test and the docs.
4. **Tests leave nothing behind.** `test/setup-env.mjs` makes a short per-process temp dir (`mkdtemp(join(os.tmpdir(), 'bt-'))`), points `TMPDIR` at it and removes it on exit. Keep the path short: socket paths cap at 107 bytes. Proof: run two test files, then `ls /tmp/barebox-*` shows no new kept dir, and `ls /tmp/bt-*` shows nothing left.
5. **Demo scripts** read the audit from the kept dir. Derive the path from the run's own output or `--json`, not a guessed path. Run `bash -n` on each script.
6. **Docs.** README, guide and `barebox.context.md` say undo is opt-in, describe the new end line, and use `/tmp/barebox-<uid>`. Revert the speed-table relabel from the build so the numbers match what is measured: 0.72 s without `--overlay`.
7. **Measure again.** Time the agent's exit to `sbx` exiting with `--overlay` and a 3-file change, 5 runs, and report the median. The target is under 0.5 s over a run without `--overlay`.

## Report

Tick each step with the command and its deciding lines. Give the red and green lines for each changed test, and the files changed. Run typecheck, build:types and check:primitives, each exiting 0.
