# M17 build brief: profiles (2026-12-01)

Worker: code-developer (Sonnet). Branch `m17` (from `fix-connect-deny` at e039086). Work in the repo tree. Do **not** commit; the orchestrator commits.
Rules: `.claude/remember/AGENT_RULES.md`. If a fact below is wrong, stop and report it. Do not work around it.
The POC (`/tmp/claude-1000/-home-hamr-PycharmProjects-barebox/24819d68-26d1-45d6-81e3-1ea07f4ae732/scratchpad/m17poc/`, brief `docs/logs/m17-poc-brief.md`) proved the design. Read its `src/config.js` diff and `m17.test.mjs` for ideas, but **do not copy POC code**. Write it fresh, to the shipped standard.

## Decided (PRD section 9 "M17 profiles", interview and POC result Dec 1)

- Config key `profiles: { "<name>": { mode?, hosts?, secrets? } }`. `sbx run --profile <name>` picks one. With no `--profile`, the top level applies exactly as today.
- Merge, per key, profile over top level:
  - `mode`: the profile replaces the top level, and `--mode` beats both.
  - `hosts.allow` and `hosts.unknown`: the profile replaces the top level when it sets them.
  - `hosts.deny`: the **union**, without duplicates.
  - `secrets`: the profile's map replaces the top-level map whole.
- Any other key inside a profile is a config error naming the profile and the key. A bad profile blocks every run, whether or not it is picked.
- Profile names: reuse the rule `assertAgentName` applies to `--name` (`src/runtime.js:25`, `AGENT_RE`), validated at load. If that rule doesn't fit a config key, stop and report.
- Unknown `--profile` name: exit 2, naming it and listing the defined profiles (or saying none are defined). Never fall back to the top level.
- The `fromEnv` check (`src/config.js` `loadConfig`, after the key loop) moves to `resolveConfig` and runs on the **effective** secrets after the merge. Message unchanged: `${file}: secret NAME: host variable VAR is not set`.
- Library API unchanged. Only `sbx` learns `--profile`. No inheritance between profiles, no default-profile key, no per-profile floor.

## Build

1. `src/config.js`: `profiles` in `KEYS` (validator reuses `KEYS.mode`, `checkHosts`, `checkSecrets`). The merge sits inside `resolveConfig` (a private helper is fine). **No new export**; tests go through `resolveConfig`. `flags.profile` is added to its JSDoc. The effective config carries no `profiles` key.
2. `src/cli.js` `sbx run`: a `--profile <name>` option passed to `resolveConfig`, plus the `USAGE` string.
3. Start line: with `--profile`, print one line before the `hosts:` line: `profile <name> (mode <mode>)`, where `<mode>` is the effective mode (so the `--mode` override shows). With no `--profile`, output is unchanged. The name goes through `safe()`.
4. Ask lines name the profile. One writer: `emitAsk` in `src/cli.js` adds `profile` to the ask record it hands on (only when `--profile` was given). Then:
   - plain line: ` profile=<name>` at the end;
   - `--json`: a `profile` field;
   - terminal prompt (`questionLines`, `src/prompt.js`): the head reads `⏸  <agent> (profile <name>) wants to ...`. Add `profile?` to the `AskRecord` typedef.
   The library and the ask files are untouched, so `sbx pending` from another terminal doesn't show the profile (decided, out of scope).
5. Docs: `docs/wiki/guide.md`, a `profiles` row in the config table and a `### profiles` section (an example with two profiles, the merge rules, deny can only be added, the floor is shared, loud errors), and the `--profile` flag where `sbx run` flags are described. `barebox.context.md`: the `sbx run` usage line plus a short note. Plain words, match the existing style.

## Tests (each shown red against the code at e039086 or with your change reverted, then green)

- `test/config.test.mjs`, through `resolveConfig`:
  - each merge rule;
  - `--mode` beating the profile's mode;
  - an unknown name, with and without other profiles defined;
  - a disallowed key inside a profile (`floor`, `env`) naming the profile and key;
  - a bad profile blocking a run that picks another;
  - a bad profile name;
  - the input file not mutated;
  - `fromEnv`: unset and used by the effective secrets throws; unset at top level with a profile that replaces secrets passes; unset with no `--profile` still throws. Move the existing fromEnv test (`:183`) to `resolveConfig`; it must keep passing.
- `test/prompt.test.mjs`: the head with and without `profile`.
- New `test/profiles-cli.test.mjs`, real `sbx run` children, using the spawn pattern of `test/hosts-cli.test.mjs`:
  - (a) two runs `--name a --profile web` and `--name b --profile strict` started together, with asserted overlap (each prints start and end times inside), each enforcing only its own hosts and secrets, with no top-level secret reaching the upstream (POC scenario 1). With `--name`, leave `SBX_RUNTIME` unset and give each run its own short `TMPDIR`; runtime paths must stay under 107 bytes. The https secret fixture can sit on 127.0.0.2 as in the POC.
  - (b) a profile cannot remove a top-level deny;
  - (c) the start line, with and without `--profile`, and with `--mode trust` overriding;
  - (d) `--profile nope` exits 2 with the list;
  - (e) the plain ask line and the `--json` ask event carry the profile (use `hosts.unknown: 'ask'` and `sbx deny`/`approve` as in hosts-cli).
  Every test gets its own timeout.
- Your sandbox may run bwrap and sockets (the POC worker's did). Run what runs. Anything that can't run is `NOT RUN in agent sandbox` with the error, never passed.

## Gates (run before reporting)

`npm run typecheck`, `npm run build:types`, `npm run check:primitives` (regenerate `primitives.json` if a JSDoc change needs it, and say so). Run the targeted test files only, not the full suite. The machine is shared.

## Done when (evidence for each)

- [ ] Each test listed above, red output then green output.
- [ ] `git diff --stat` and the full diff of `src/`.
- [ ] Typecheck, build:types and check:primitives output.
- [ ] Docs changed (list of files and sections).
- [ ] Reused: what and where. New: what, and why nothing existing fit.
- [ ] Anything in this brief that was wrong or unclear.

## How the orchestrator verifies

- Reruns the new and changed test files in a real shell, then the full suite 3x (0 fail, 0 skip) when load is under 15.
- Mutates in a scratch copy: deny replaced instead of unioned, secrets merged by name, profile mode beating `--mode`, `emitAsk` not adding `profile`. Each must go red.
- Greps for any config reader that bypasses the merge.
- Does a real `sbx run --profile` in a terminal to see the prompt head.
