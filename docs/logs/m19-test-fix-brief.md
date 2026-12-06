# M19 test-fix brief: three stale tests, one leak, and the owed red/green

This follows `docs/logs/m19-fix-brief.md` (option C), which is fully built in the working tree on `plan-m19`. The rules are the same as before: no commit, no push, no CHANGELOG. Run targeted test files only, never the full suite or a bench, because peer sessions share the machine. Change no file under `src/` unless a test shows a real product bug; if one does, stop and report it instead.

## Facts (orchestrator, full suite 3x on Dec 6, 828/831 each run, 0 skipped)

- `test/cli.test.mjs:549` (`--json emits an ask line then a done line ...`) expects `/barebox\/agent-default-.../`. The kept parent is now `barebox-<uid>`, so the actual value is `/tmp/bt-XXXX/barebox-1000/agent-default-...`.
- `test/cli.test.mjs:611` and `:619` (`run --overlay [--json] sanitizes agent-chosen bytes on the failure line`) expect exit 1 with `run failed`. That failure came from the full `diffOverlay` at the run's end, which option C removed, so the run now exits 0. The bad name (`EVIL_SH`: ESC, U+202E and a non-UTF-8 file) surfaces only at `sbx diff --run <kept>`.
- Each full suite run leaves 3 kept dirs in `/tmp/barebox-1000/`, all `undo: false`, all created about 30 s into the run. Some test spawns `sbx` with an `env` that drops `TMPDIR`, so the child falls back to `/tmp`. `test/setup-env.mjs` points `TMPDIR` at a per-process `bt-*` dir, and an explicit `env: { PATH, HOME, ... }` without `TMPDIR` skips it.

## Steps

1. Fix the regex at `:549` to match `barebox-\d+/`.
2. Rewrite `:611` and `:619` so they check what they protect: every line `sbx` prints is sanitized. Run the same `EVIL_SH` with `--overlay`. The run now exits 0, so assert that. Then run `sbx diff --run <kept dir from the end line>`, which refuses the bad name. Assert that its output (and the `--json` run's lines, which must still parse) carries no C0 control byte, ESC or U+202E. Keep the same `assertClean`.
3. Find the leaking tests: list `/tmp/barebox-*/` before and after each test file run alone. Then make each of them pass the per-process `TMPDIR` (or its own temp dir that it removes). Proof: the file run alone adds no new kept dir.
4. Owed red/green, each shown with the old line restored in a scratch copy, not in the repo:
   - the cheap end check: a run must not call `diffOverlay` at the end;
   - `keptParent` is `barebox-<uid>`;
   - `setup-env` leaves no `bt-*` dir after the process exits;
   - `--no-overlay` is now a usage error, and an explicit `--overlay` on bwrap older than 0.11.0 fails loudly;
   - the three tests from steps 1 and 2.

## Report

Tick each step with the command and its deciding lines. Name the leaking tests you found. List the files you changed.
