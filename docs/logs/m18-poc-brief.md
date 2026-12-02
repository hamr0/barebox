# M18 POC brief: a size limit per sandbox (2026-12-02)

Worker: code-developer (Sonnet). This is a POC: write everything under
`/tmp/claude-1000/-home-hamr-PycharmProjects-barebox/f88acbcc-e1d6-4108-9e76-595058215eb5/scratchpad/m18poc/`,
never in the repo tree. POC code is never shipped. Do **not** commit, push or open anything on GitHub.
Rules: `.claude/remember/AGENT_RULES.md`. If a fact below is wrong, stop and report it. Do not work around it.

## What M18 is (decided, PRD section 9 "M18 resource limits", Dec 2)

- Per sandbox: process limit 2000 (`TasksMax`), memory soft limit 4 GB (`MemoryHigh`: slows, never kills), hard limit 6 GB (`MemoryMax`: kernel kills the biggest process in the box). Neither memory limit above half of host RAM. CPU unlimited.
- Mechanism: wrap the bwrap spawn in a systemd user scope (`systemd-run --user --scope`); the scope holds the agent and all its children; the proxy (the `sbx` node process) stays outside.
- No systemd user session: run anyway, start line `limits: off (<reason>)`.
- End of run: say which limit was hit, if any.
- One config key `limits: { memoryMB, programs }` (build later, not in the POC).

## Riskiest assumption (module 0 go/no-go)

One mechanism sets and enforces these limits on (a) this laptop, (b) a Fedora home server reached over ssh with no desktop session, (c) the GitHub Actions `ubuntu-latest` runner — and wrapping bwrap in it changes nothing else about the sandbox.

## Facts (checked by the orchestrator, main at 08f7410)

- bwrap is spawned at `src/launcher.js:330` with `env: { PATH: '/usr/bin:/bin' }` on purpose: bwrap's pid-1 keeps its start environment (`/proc/1/environ` inside), so the host's env must not be it. bwrap args include `--unshare-pid --unshare-uts --unshare-ipc --unshare-net --die-with-parent` (`:210-211`) and `--new-session` (`:235`).
- `systemd-run --user` finds the user manager through `XDG_RUNTIME_DIR` (bus at `$XDG_RUNTIME_DIR/bus`). With the clean env above it cannot; whatever env it needs must not end up in bwrap's environment.
- On this laptop: `systemd-run --user --scope -q -p MemoryMax=64M -p TasksMax=20 -- bash -c ...` set `memory.max=67108864`, `pids.max=20`; the 21st fork failed. cgroup v2; user manager delegates `cpu io memory pids`; systemd 259; bwrap 0.12.0.
- Measured: full suite in a scope peaked 611 MB / 178 pids; a Claude Code session 390-560 MB / ~13 processes.
- A scope is garbage-collected when its last process exits, so its `memory.events` / `pids.events` may be gone by the time `sbx` sees bwrap exit.
- Peer sessions share this machine: before any full suite or heavy load, check `uptime` (1-min load < 15) and keep memory tests small (use small limits like 200 MB to prove behaviour; only the "real work" check uses the real defaults).

## What to build and prove (each must be able to fail; show the failing case)

1. **probe.sh** — one self-contained bash script (no deps beyond coreutils/systemd) that prints, one `key: value` per line: OS, systemd version, cgroup v2 yes/no, delegated controllers for the user manager, whether `systemd-run --user --scope` works (and the exact error if not), and inside a test scope with small limits: memory.high/memory.max/pids.max as set, a fork test stopping at the limit, a memory hog between high and max that survives (slowed), one above max that is killed, and the events counters (`memory.events` high/max/oom_kill, `pids.events` max). Exit 0 always; the output is the evidence. Run it here and save the output. This is the script the user runs on the home server and that CI runs later.
2. **Wrapped launch** in a scratch copy of the repo (`cp` the tree to the POC dir): spawn `systemd-run --user --scope -q -p MemoryHigh=.. -p MemoryMax=.. -p TasksMax=.. -- <bwrap ...>` with the smallest env systemd-run needs, and make sure bwrap itself still starts with only `PATH` (e.g. `-- /usr/bin/env -i PATH=/usr/bin:/bin <bwrap>`). Prove inside the sandbox:
   - `/proc/1/environ` has no `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` or other host value (show it red when the env wrapper is removed);
   - the agent cannot reach the user bus or the user manager: `systemctl --user status` and `systemd-run --user true` from inside both fail;
   - the box's processes are in the scope cgroup, the `sbx` node process is not;
   - `--die-with-parent` still works: SIGKILL the `sbx` process and the box's processes are gone within 2 s.
3. **Read back the hit limit.** Find a reliable way for `sbx` to learn, at the end of a run, whether `MemoryMax`/`oom_kill`, `MemoryHigh` or `TasksMax` was hit — despite the scope being collected when its last process exits (options to try: read the scope's events files while the box runs, keyed by the child's `/proc/<pid>/cgroup`; a scope property that keeps it after exit; others). Prove each of the three cases, and the "nothing hit" case.
4. **Real work inside the real defaults**: in the scratch copy, `sbx run` with the defaults (4 GB / 6 GB / 2000) wrapping (i) `npm test` of the scratch repo copy and (ii) a real Claude Code run `claude -p "list the files in this directory"` with `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`. Both must behave as without limits (same exit, suite totals). Report peak memory and pids.
5. **Fork bomb at the default**: a bomb inside the box stops at 2000 processes; the host stays responsive (time a host-side `true` during it, < 1 s); the box can be ended cleanly afterwards.
6. **Fallback**: make `systemd-run --user` unavailable (e.g. no `XDG_RUNTIME_DIR`) and show the run goes ahead unlimited with a clear reason string you would print.
7. **Cost**: median and max of 10 starts, `sbx run -- true` with and without the scope wrapper (ms).
8. **Half-RAM rule**: show how the defaults are computed from `/proc/meminfo` MemTotal (on this 31 GB host: unchanged; simulate a 4 GB host).

## Done when

A report with: probe.sh output from this laptop; each of items 2-8 with the command run, its numbers, and its red case; GO/NO-GO per item; open questions. Note anything that would make the GitHub runner or a headless ssh server differ (and why), but do not run anything on GitHub.
