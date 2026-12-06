# M19 part B brief: Ubuntu 24.04 fails loud, known limitation documented

Branch plan-m19. Worker: build the change, tests and docs below. Do not commit.
Decided by the user (Dec 6): a known limitation, not a setup barebox performs; fail loud with the reason.

## Facts (orchestrator, GitHub probes, PRD "Part B" Probe results)

- Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns = 1` and ships no AppArmor profile for bwrap. Every `sbx run` then fails before the agent starts, and all the user sees is bwrap's own line and `done exit 1`:
  ```
  bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
  done exit 1
  ```
  With `--overlay` the end line adds a misleading `undo: no changes`.
- Ubuntu 26.04 sets the same value 1 but ships `/etc/apparmor.d/bwrap-userns-restrict` for `/usr/bin/bwrap`, so apt's bwrap 0.11.1 works with no setup.
- The bwrap version does not matter for this failure (0.12.0 from source failed the same way); it only decides `--overlay` (>= 0.11.0).
- Fix proven on GitHub's 24.04 runner (run 47695289756), with the sysctl still 1: this profile, loaded with `sudo apparmor_parser -r /etc/apparmor.d/barebox-bwrap`, made apt's 0.9.0 run plain and 0.12.0 in /usr/local/bin run plain and `--overlay`:
  ```
  abi <abi/4.0>,
  include <tunables/global>
  profile barebox-bwrap /usr/{local/,}bin/bwrap flags=(unconfined) {
    userns,
    include if exists <local/barebox-bwrap>
  }
  ```
  Loading this same profile on 26.04 BROKE apt's bwrap there (it takes /usr/bin/bwrap from Ubuntu's own profile). Not tested: a desktop 24.04, after a reboot, a real agent.

## Change (one detector, one message owner)

1. `src/run.js`: while forwarding the box's stderr, remember the first line matching
   `/^bwrap: .*(Operation not permitted|Permission denied)$/m` and return it as a new
   additive result field `boxError` (string, or null). Do not change what is forwarded.
   Document the field in the run() JSDoc (then build:primitives must be rerun).
2. `src/cli.js` endLines (around line 432): when `result.boxError` is set and the run did
   not end by a signal:
   - print, after the done line, on stderr:
     `sbx: the sandbox could not start: <boxError>`
     and, only when the AppArmor restriction reads `1`:
     `sbx: Ubuntu's AppArmor blocks unprivileged sandboxes here (kernel.apparmor_restrict_unprivileged_userns=1); one-time fix: "Ubuntu 24.04" in docs/wiki/guide.md`
   - do not print the `undo:` line (nothing ran, so "no changes" says nothing).
   - in `--json` mode add `boxError` to the done event; keep both lines on stderr.
   The restriction is read by one small function reading
   `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` (missing file or any error = not
   restricted). For tests only, `SBX_UNSAFE_TEST_USERNS_FILE` overrides that path, in the same
   style and comment as `SBX_UNSAFE_TEST_ALLOW_LOOPBACK` (src/cli.js:30). Reuse before adding:
   look for an existing small /proc or file-read helper first and say what you reused.
3. Docs:
   - `docs/wiki/guide.md`: a new section "Ubuntu 24.04" (near "How a run ends" or wherever
     setup fits best; say where) with: the symptom lines above; why (the sysctl, no profile);
     the profile and the two commands (`sudo tee /etc/apparmor.d/barebox-bwrap`, `sudo
     apparmor_parser -r ...`); the quick system-wide alternative `sudo sysctl -w
     kernel.apparmor_restrict_unprivileged_userns=0` and that it turns the protection off for
     every program (and does not survive a reboot unless written to /etc/sysctl.d);
     `--overlay` needs bwrap >= 0.11.0, which 24.04's apt does not have; Ubuntu 26.04 needs
     nothing, and this profile must NOT be added there (it breaks apt's bwrap). State plainly
     what was tested: GitHub's ubuntu-24.04 runner, not a desktop, not after a reboot.
   - `README.md` line ~120 (requirements): one short clause pointing Ubuntu 24.04 users to that
     guide section.
   - `barebox.context.md`: the new `boxError` result field, one clause where result fields are listed.

## Required tests (each shown RED, then GREEN; paste the failing assertion lines)

Use a fake `bwrap` early on PATH in the test's own dir (barebox finds bwrap on PATH,
src/launcher.js:105): a shell script that prints
`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` to stderr and exits 1 (answer
`--version` with `bubblewrap 0.12.0` if anything asks). Check how limits wrap bwrap
(systemd-run) and make sure the fake is the one run, or run the test with limits off; say which.
1. restricted file containing `1`: exit 1; stderr has the `could not start` line and the AppArmor line; no `undo:` line with `--overlay`; `--json` done event carries `boxError`.
2. restricted file containing `0` (and a missing file): the `could not start` line, no AppArmor line.
3. a normal run with the real bwrap: no `could not start` line, `boxError` null (and `undo:` still printed with `--overlay`).
4. Red: show 1 failing with the cli.js change reverted, and that the undo assertion fails with only the undo skip reverted.

Targeted runs only: `node --test --import ./test/setup-env.mjs --test-name-pattern=... <file>`,
bare `... > /tmp/claude-1000/ub-out 2>&1; echo "exit $?"`. Then the whole files you touched
once each, and `npm run typecheck`, `build:types`, `build:primitives`, `check:primitives`.
grep here is ugrep: use `command grep -a`.

## Out of scope

Anything else: report, do not fix. barebox never changes AppArmor or sysctls itself.

## How the orchestrator verifies

Mutations in a scratch copy (detector, AppArmor line, undo skip); the test files 3x in a real
shell; a manual run with the fake bwrap; docs read against the probe facts.
