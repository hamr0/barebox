# M19 POC brief: one end path, two folders

Module 0 of M19 part A (PRD section 9, "M19. Ends cleanly, sets up easily"). A go/no-go probe, never shipped. Scratch only: write everything under `<scratchpad>/m19poc/` (the orchestrator gives the path). Never edit `src/` or `test/` in the repo. Work in a scratch copy of the repo when a probe needs changed code (`cp -r` the repo minus `node_modules`, then `npm ci` or symlink `node_modules`). Every changed `src` file must be in the copy, or a "red" means nothing.

## What is decided (do not reopen)

- Every catchable ending (the agent's command exits, a limit kills it, the user stops `sbx` with SIGINT, SIGHUP or SIGTERM) runs one end path. It stops the agent and its scope, refuses held requests, deletes their bodies, closes the sockets, removes the live dir, writes the audit's end line and prints the end line. SIGKILL of `sbx` is out of scope.
- On stop: SIGTERM to the agent, wait 5 s, then SIGKILL. A second SIGINT during the ending ends at once.
- Asks still waiting when the user stops `sbx` are refused, and the audit marks them as refused because `sbx` ended (not a person's deny).
- Two folders per run. Live dir: short, under `/tmp` (socket paths cap at 107 bytes), holds `socks/`, `asks/`, `answers/`, `held/`, `certs/`, `ca-bundle.pem`; removed at the end. Kept dir: `<parent>/<agent>-<profile>-<run id>` (for example `agent-default-20261206T0904Z-3f2a`), parent `/tmp/barebox/` by default or a config path (`runsDir`); holds `gate.jsonl` and the undo layer (`overlay/<agent>/upper`, `work`, `manifest.json`).
- The undo layer becomes the default where bwrap is 0.11 or newer.

## Facts checked by the orchestrator (Dec 6, this laptop: Fedora 44, bwrap 0.12.0, systemd 259)

- `run()` (`src/run.js`) waits for the spawned child's `close`, then `proxy.removeAgent(agent)` and `proxy.close()`. `src/cli.js` has no signal handler: SIGINT to `sbx run -- sleep 300` killed `sbx` with no end line; the agent died through bwrap's `--die-with-parent` (`src/launcher.js:214`); no `barebox-*` unit was left; the runtime dir stayed whole (`answers asks ca-bundle.pem certs gate.jsonl held owner socks`).
- The agent runs with `--new-session` (`src/launcher.js:238`), so a terminal's Ctrl-C reaches `sbx` only, never the agent.
- With limits applied, the spawned child is `systemd-run --user --scope ... -- env -i ... bwrap ...` (`src/launcher.js:342`, `src/limits.js`), and the scope is `barebox-<agent>.scope` (`unitName`); with limits off it is bwrap itself.
- A held body spools to `<runtime>/held/<id>` and is dropped when its upstream stream closes (`src/proxy.js:1061`) or when the hold is settled (`src/holds.js:430`); a new queue deletes leftovers at start (`src/holds.js:287`).
- The undo layer path is `<runtime>/overlay/<agent>/{upper,work,manifest.json}` (`src/runtime.js:371`); bwrap gets `--overlay-src <proj> --overlay <upper> <work> <proj>` (`src/launcher.js:231`).
- A normal run's `gate.jsonl` has no start or end line (one HTTPS request gave exactly two lines: `phase: gate` and `phase: record`).

## Questions the POC answers (each must be able to fail)

**P1. Grace to the agent, with and without the scope.** Can `sbx` deliver SIGTERM to the agent's own process (not only to bwrap) and SIGKILL after 5 s, in both shapes? Probe: an agent `sh -c 'trap "echo got-term >> <kept>/t; exit 0" TERM; while :; do sleep 0.2; done'` inside the box. Try, in order, and report which works: (a) `systemctl --user kill --signal=SIGTERM <scope>` (scope shape only); (b) SIGTERM to every host-side descendant of the spawned child (read `/proc/<pid>/task/*/children` recursively); (c) SIGTERM to bwrap itself. Pass: the trap's line is written in both shapes, then the box ends within 5 s plus 1 s. Red check: an agent that ignores TERM (`trap "" TERM`) is gone by 6 s, and nothing of it is left (`pgrep -f` on an exact marker such as `^sleep 4242`, never a loose pattern).

**P2. One end path from every catchable ending.** In a scratch copy, add a minimal handler in `src/cli.js` for SIGINT, SIGHUP and SIGTERM that runs the same end steps as a normal exit (P1's stop, then `removeAgent`, `close`, end line). Drive five endings: normal exit, a limit kill (memory, small `limits` with `swapMB: 0`, run once and warn: it pops a desktop notice), SIGINT, SIGHUP, SIGTERM. Pass: each prints the end line naming how it ended, leaves no live dir, no `barebox-*` unit and no box process. Red: remove the handler in the copy and show SIGINT leaves the live dir and prints no end line.

**P3. Waiting asks are refused on stop and marked.** Run `--mode ask`, have the agent `curl -X POST` to a host so a request is held, then SIGINT `sbx` while it waits. Pass: the agent's curl gets a refusal (record the exact status and curl exit code), the held body file is gone, and the audit has a line that tells "refused because sbx ended" apart from a person's deny (propose the field; bareguard's line shape: `phase`, `decision`, `rule`, `run_id`, `agent`, `ts`). Also confirm on a normal run that a held body file is deleted after an allow and after a deny.

**P4. The undo layer from a kept dir.** With the kept dir outside the live dir, check that `--overlay-src` with upper and work under (a) `/tmp/barebox/<name>/overlay/agent/` and (b) `~/.local/state/barebox-poc/<name>/overlay/agent/` (the home filesystem) works inside the user namespace: write a file inside, end the run, then `diff` and `commit` from that kept dir in a later process. Report the filesystem type of each (`stat -f -c %T`). Red: if (b) fails, say exactly how (bwrap's message), since a `runsDir` on such a filesystem would then need a refusal at start.

**P5. Start and end lines in the audit.** Propose the two lines (fields, one example each) in bareguard's line shape, written by the runtime's own `sbx` gate path that already appends to the audit, with the kept dir's path in both. Show one real run's full `gate.jsonl` with them. Do not change bareguard.

## Cost to measure

`sbx run -- true` start-to-end median over 10 runs, before and after the P2 handler and the two-folder split (the M18 baseline was 862 ms). Report both numbers.

## How the orchestrator verifies

The orchestrator reruns P1-P4 in a real shell (bwrap and unix sockets do not run in the worker's sandbox, so mark every probe that could not run there as "not run", never as a pass). Keep runtime paths short (`/tmp/claude-1000/<short>`). The orchestrator checks for leftover `barebox-*` units and `^sleep <marker>` processes after each run.

## Done when

- `m19poc/README.md` lists P1-P5, each with the command run, the full output lines that decide it, and go or no-go; plus the start-cost numbers.
- Each red check was shown red, or is marked "not run" with why.
- A one-paragraph go/no-go with the open risks for the build brief.
