# M19 part A build brief: one end path, two folders

Spec: PRD section 9, "M19. Ends cleanly, sets up easily", part A, with every decision and the POC result listed there. POC: `docs/logs/m19-poc-brief.md`; its scratch copy (`<scratchpad>/m19poc/repo`, switches `M19_*`) is reference only. **Never ship POC code**: write the build fresh, in the repo's own style. Part B (Ubuntu) is not in this brief.

Branch: `plan-m19` (the PRD changes are already on it, uncommitted). Do not commit, push or touch `CHANGELOG.md`.

## Rules

- Reuse before you add. One owner per piece of state. Name each owner you reuse in the report.
- Every new test is shown **red** first (against today's code, or with the fix reverted in a scratch copy), then green. Paste the red and the green lines.
- Tests that need bwrap or unix sockets may not run in your sandbox. Write them anyway, mark them "not run (sandbox)", and never report them as passing. The orchestrator runs them in a real shell.
- Exact process markers in tests (`^sleep <unique number>`), never loose `pgrep -f` patterns. Every socket test has its own timeout. Use `command grep -a` (grep here is ugrep).
- Run targeted test files only (`node --test --import ./test/setup-env.mjs <file>`); never the full suite (peer sessions share the machine).
- Stop and report if a fact below is wrong in the code. Do not work around it.

## Facts (checked Dec 6, main at 9fe1499 plus the plan-m19 docs)

- `runtimePaths(dir)` (`src/runtime.js:337`) is the one map of the runtime layout. `.audit` is read only at `src/run.js:137`. `.overlay(agent)` is read only in `src/overlay.js:401`, `:436` and `:1000`, and the launcher addresses the same paths (`src/launcher.js:344`).
- `createRuntime()` (`src/runtime.js:120`) makes `<tmpdir>/sbx-XXXXXX`. `namedRuntime()` (`:135`) maps `--name` to `$XDG_RUNTIME_DIR/barebox/<n>` or `<tmpdir>/sbx-<uid>/<n>` and owns the ownership check.
- `run()` (`src/run.js:115`) waits for the child's `close`, then `proxy.removeAgent`, `proxy.hostsReport`, `proxy.close`. `sbx run` (`src/cli.js:198`) prints `done exit N` and the limits line. It has no signal handler.
- The refusal string `'proxy closing'` is at `src/holds.js:706`, `:711`, `src/proxy.js:740`, `src/prompt.js:176` and in the comment at `src/run.js:211`.
- The launcher masks the runtime dir wherever it shows through the home or project binds (`src/launcher.js:248-268`).
- `--overlay` is opt-in (`src/cli.js:214`, `:248`). Without it the project is `--ro-bind` (`src/launcher.js:232`). The bwrap version gate is in `src/overlay.js:41-66`.
- The config top-level keys are in `KEYS` (`src/config.js:135`). Profile keys are `PROFILE_KEYS` (`:117`).

## Steps

1. **Kept dir.** Add one function in `src/runtime.js` that names and creates a run's kept dir: `<parent>/<agent>-<profile>-<run id>`. The run id is UTC `YYYYMMDDTHHMMZ` plus 4 hex characters. Profile is `default` without `--profile`. The parent is config `runsDir`, or `<tmpdir>/barebox` by default. Create it `0700` and refuse a parent you do not own, reusing `namedRuntime`'s ownership check (extract it; do not copy it). `runtimePaths(kept).audit` and `.overlay(agent)` then point into the kept dir. The live dir (`createRuntime`, or `namedRuntime` with `--name`, or `SBX_RUNTIME`) keeps sockets, asks, answers, held bodies and certs.
2. **Config `runsDir`.** Top-level only, not in profiles. Accept an absolute path or a leading `~/`. Validate it like the other keys. Document it in `docs/wiki/guide.md` (the config section) and `barebox.context.md`.
3. **Mask.** Extend the existing runtime mask in the launcher so the kept dir is masked too wherever it shows through the home or project binds. Write the test first: an agent `cat`s `<kept>/gate.jsonl` with `runsDir` under `$HOME`, and it is red today (the POC read it).
4. **One end path.** `run()` takes an `AbortSignal` (`signal`). On abort, in this order:
   - (a) refuse every held and queued request with reason `sbx ended`, so the agent sees the refusal;
   - (b) SIGTERM every host-side descendant of the spawned child (`/proc/<pid>/task/*/children`, recursive), never bwrap itself and never `systemctl kill`;
   - (c) after 5 s, SIGKILL the same set. The timer is cleared or `unref`ed, so a fast stop never waits 5 s.

   After either ending (abort or the child's own close): `removeAgent`, `close` (make it idempotent), and remove the live dir. Remove a live dir only when `sbx` created it (`createRuntime`). For `--name` and an explicit `SBX_RUNTIME`, empty `socks/`, `asks/`, `answers/` and `held/` and keep the dir. The result gains `how` (`exit` | `signal` | `limit`), `signal`, `kept` and the counts the end line needs.
5. **CLI signals.** `sbx run` maps SIGINT, SIGHUP and SIGTERM to the abort. A second SIGINT during the ending skips the grace (SIGKILL at once) and says so. `sbx` exits 128 + the signal on a stop (130, 129, 143), and the agent's own code otherwise.
6. **End line.** It has one owner, prints once and always prints. It says how the run ended, the kept dir, `cleared on reboot` when the kept dir is under the tmp dir, and the exact review command when the undo layer has changes. Keep today's `limits:` line.
7. **Audit lines.** Write a start line and an end line through the existing `annotate` path (`verdict: 'start' | 'end'`). Both carry `meta.kept`. The end line carries `how`, exit, signal, limit hit, grace used in ms, and the number of asks refused. Do not change bareguard.
8. **Rename.** Rename `'proxy closing'` to `'sbx ended'` at every site above, plus the tests that match it. The prompt's wording at `src/prompt.js:176` stays plain (`✗ sbx ended (denied)`).
9. **Undo by default.** `--overlay` becomes the default, and `--no-overlay` turns it off. When bwrap is older than 0.11.0, the run goes on with the project read-only and a start line `undo: off (bubblewrap X < 0.11.0)`. Reuse the version gate in `src/overlay.js`; do not add a second one.
10. **Review commands.** `sbx diff`, `commit` and `rollback` take `--run <kept dir>`. `--name <n>` picks that name's newest kept dir under the parent. `SBX_RUNTIME` stops being how these three find a run; say so in `--help` and in the docs.
11. **Docs.** README, `docs/wiki/guide.md` and `barebox.context.md` describe the end line, the kept dir, `runsDir` and undo by default, in plain words. Keep `test/context-doc.test.mjs` green. Run `npm run typecheck`, `npm run build:types` and `npm run check:primitives`.

## Required tests (each red, then green)

- SIGINT, SIGHUP and SIGTERM each: the end line printed once, the audit's end line, the live dir gone, no `^sleep <marker>` process, no `barebox-*` unit, and exit code 130/129/143.
- An agent that ignores TERM is gone within 5 s plus 1 s. A second SIGINT ends it within 2 s.
- A fast-stopping agent: `sbx` exits within 1 s of the agent (the grace timer must not hold it).
- A waiting ask on SIGINT: the agent's `curl` sees the refusal (assert the exact status and curl exit code), the held body and ask files are gone, the upstream gets no request, and the audit has `deny` with `sbx ended`.
- A normal exit and a limit kill (inject the limit `Result` as the suite already does; never a real OOM kill) each write the end line with the right `how`.
- Kept dir: the name shape, `0700`, `runsDir` honoured, a parent you do not own refused, and the `runsDir`-under-`$HOME` mask (step 3).
- Undo by default: a write inside lands in the kept dir's upper, `sbx diff --run <dir>` shows it from a later process, and `--name` finds the newest run. `--no-overlay` gives the read-only project. An injected old bwrap version prints `undo: off`.
- `run({ signal })` from the library ends cleanly the same way.

## Measure

- End cost of undo by default: the time from the agent's exit to `sbx` exiting, on this repo with a 3-file change, 5 runs. Report the median. Raise it if it is over 1 s.
- Do not measure start cost; the orchestrator does that on a quiet machine.

## How the orchestrator verifies

- Rerun every bwrap and socket test in a real shell.
- Revert each fix in a scratch copy and watch its test go red.
- Run the full suite 3x with peers' agreement at normal load, plus typecheck, build:types and check:primitives.
- A real `sbx run` of Claude Code, stopped with Ctrl-C.
- The start-cost rerun on a quiet machine.

## Done when

Every step and every test line above is ticked in your report, each with the command and its output lines. Anything not run is marked "not run" with why. List what you reused.
