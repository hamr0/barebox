# M18 build brief: a size limit per sandbox (2026-12-02)

Worker: code-developer (Sonnet). Branch `m18` (already created; df4bc7b holds the PRD and POC brief). Build in the repo on this branch. Do **not** commit, push or touch GitHub; the orchestrator commits.
Rules: `.claude/remember/AGENT_RULES.md` and the Dev Rules in `CLAUDE.md`. If a fact below is wrong, stop and report it. Do not work around it.
Spec: PRD section 9, "M18 resource limits" (decisions, POC result, server finding). The POC code (`<scratchpad>/m18poc/repo/src/m18.js`, the launcher edit) is reference only: **never copy it in as is**; it uses `spawnSync`/`execFileSync`, which is banned here (below).

## What to build (decided)

1. **Limits per sandbox**, in a systemd user scope around the bwrap spawn:
   - `TasksMax` = `programs` (default 2000).
   - `MemoryMax` = `memoryMB` (default `min(4096, floor(MemTotal/2 MB))`).
   - `MemorySwapMax` = `swapMB` (default 2048). No `MemoryHigh`.
   - CPU unlimited.
2. **Config key** `limits: { memoryMB?, swapMB?, programs? }` in the one config file, top level only (a profile with `limits` is a config error, like `floor`). Each value is a positive integer; an explicit value is used as given (the half-RAM cap applies to the default only). Add it to `KEYS` (`src/config.js:121`), the `Settings` typedef (`:152`), and validation errors in the existing style.
3. **Wrap**: `systemd-run --user --scope -q --unit=barebox-<agent>-<sbx pid> --description="barebox sandbox <agent> (memory and process limits)" -p MemoryMax=<n>M -p MemorySwapMax=<n>M -p TasksMax=<n> -- /usr/bin/env -i PATH=/usr/bin:/bin <bwrap> <args...>`. systemd-run is spawned with env `{ PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR }` only. bwrap must still start with only `PATH` (it is `/proc/1/environ` inside; see the comment at `src/launcher.js:331-333`). `<agent>` already matches `AGENT_RE` (`src/runtime.js:15`), which is safe in a unit name.
4. **Off with a reason** (run goes ahead, unlimited): no `XDG_RUNTIME_DIR`; no `$XDG_RUNTIME_DIR/bus` socket; or a preflight `systemd-run --user --scope -q -- /usr/bin/true` that fails or takes over 5 s (reason = its first stderr line). 
5. **Read back** what was hit: while the box runs, find its cgroup dir from `/proc/<bwrap pid>/cgroup` (wait until the path ends in the `barebox-…scope` unit; for the first ms bwrap is still in the parent's cgroup) and poll `pids.events` `max` and `memory.events` `max` every 50 ms, keeping the largest seen (the dir vanishes at exit). After exit run `systemctl --user show <unit>.scope -p Result --value`: `oom-kill` means the memory limit killed something; then `systemctl --user reset-failed <unit>.scope` (that unit only, never a bare `reset-failed`). Both calls get the same env as systemd-run.
6. **Lines** printed by `sbx run` (stderr, like the existing start lines at `src/cli.js:291-295`):
   - start: `limits: memory <m> MB + <s> MB swap, <p> processes` or `limits: off (<reason>)`;
   - end, after `done exit N` (`src/cli.js:327`): `limits: none hit`, or `limit hit: <list>` with `memory (killed)` and/or `processes (<n> refused)`. With `--json`: `{ ev: 'limits', … }` at start and end, in the existing event style.
7. **Library**: `run()` (`src/run.js:110`) takes a `limits` option (the resolved numbers, or `null` for off). Default when not given: the same defaults as `sbx` (safe by default). `run()`'s result carries `limits: { applied, reason?, hit }`. Library code never writes to stderr itself; `sbx` prints.

## Hard rules

- **No sync child processes anywhere** in this code path (`spawnSync`, `execFileSync`, `execSync`): the proxy runs in the same process and a sync client there deadlocks. Use async `spawn`/`execFile` with timeouts.
- **One owner**: put the limit logic in one new module (e.g. `src/limits.js`: defaults, preflight/why-off, wrap args, watch, read-back). `launch` and `run` call it; nothing else computes limits.
- **No real OOM kill in the test suite.** Every OOM kill in a user scope pops a desktop "system is low on memory" notice on the user's KDE session, and the suite runs 3x per gate. Test the `oom-kill` read-back by injecting the `systemctl show` result (a seam on the module, like `nodeExec` on `launch`). Real limits in tests: only the process limit (small `programs`, e.g. 30, hit it, see it reported) and a memory limit that is set but not reached (read `memory.max`/`memory.swap.max` from the scope while it runs).
- Tests that need a systemd user session must not skip silently: CI's runner has one (proven, PRD). If `XDG_RUNTIME_DIR` is missing, the test fails with a message saying why (CI fails on any skip).
- Every new test must be able to fail: show each red (revert or mutate the source) then green.
- Coding runs targeted tests only. Machine is shared: before any heavier run check `uptime` (1-min load < 15). Do not run the full suite; the orchestrator does.
- Tests with `--name` leave `SBX_RUNTIME` unset; keep runtime paths under 107 bytes.

## Required tests (each shown red then green)

1. Config: `limits` accepted with good values; each bad value (0, -1, 1.5, string, unknown sub-key) is a config error; `limits` inside a profile is a config error.
2. Defaults: from a fake meminfo (seam), 32 GB host → 4096/2048/2000; 4 GB host → 2048/2048/2000.
3. Wrap: the spawned argv has the unit name, description, the three `-p` values, and `env -i PATH=…` before bwrap; the env given to systemd-run has only `PATH` and `XDG_RUNTIME_DIR`.
4. Real sandbox: inside, `/proc/1/environ` holds only `PATH`; the box's cgroup is the `barebox-…scope`; `memory.max`, `memory.swap.max`, `pids.max` read back as set; the `sbx` process is not in the scope.
5. Process limit hit: `programs: 30`, the agent starts 60 sleepers → end line `limit hit: processes (N refused)`, N > 0; a run that stays under → `limits: none hit`.
6. OOM read-back by injection: `Result=oom-kill` → `limit hit: memory (killed)`; `reset-failed` called with that unit only.
7. Off with reason: no `XDG_RUNTIME_DIR` → `limits: off (…)`, run completes, box not in a `barebox-…scope`.
8. `--die-with-parent` still works: SIGKILL the `sbx` process, the box's processes are gone within 2 s and no `barebox-…` unit is left running.

## Report

Files changed; each required test with its red and green evidence (command + result); targeted test totals; typecheck, build:types and check:primitives exit codes (the README/context docs are the orchestrator's); anything in the brief you found wrong; and what you reused (e.g. `AGENT_RE`, config validation helpers) vs. added.
