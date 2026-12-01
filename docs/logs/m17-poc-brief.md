# M17 POC brief: two sandboxes, two profiles, each follows only its own (2026-12-01)

Worker: code-developer (Sonnet). This is a POC: write everything under
`/tmp/claude-1000/-home-hamr-PycharmProjects-barebox/24819d68-26d1-45d6-81e3-1ea07f4ae732/scratchpad/m17poc/`,
never in the repo tree. POC code is never shipped. Do **not** commit.
Rules: `.claude/remember/AGENT_RULES.md`. If a fact below is wrong, stop and report it. Do not work around it.

## What M17 is (decided, PRD section 9 "M17 profiles", interview Nov 30 - Dec 1)

- Config key `profiles: { "<name>": { mode?, hosts?, secrets? } }` in the one config file. `sbx run --profile <name>` picks one; no `--profile` means the top-level config, exactly as today.
- Merge, per key, profile over top level:
  - `mode`: profile replaces top-level; the `--mode` flag beats both.
  - `hosts.allow`, `hosts.unknown`: profile replaces top-level when set.
  - `hosts.deny`: **union** of top-level and profile. A profile can add denies, never remove one.
  - `secrets`: profile's map replaces the top-level map whole (no per-name merge).
  - Any other key inside a profile (`floor`, `env`, `localLlm`, ...) is a config error naming the profile and key. The floor is the same for every profile.
- Unknown profile name: exit 2, message names the profile and lists the defined ones.
- A `fromEnv` secret must be set only if the run uses it: check the effective secrets after the merge, not every map in the file.
- Library API unchanged: only `sbx` learns `--profile`. No inheritance between profiles, no default-profile key.
- Out of the POC (build later): profile name on the start line, ask line and `sbx pending`.

## Riskiest assumption (module 0 go/no-go)

Two `sbx run`s started at the same time with different `--profile`s each enforce **only their own** merged rules (hosts allow/deny, secrets, mode), with nothing from the other run or the dropped top-level values reaching the proxy. Today `resolveConfig` (`src/config.js:179`) is the only config reader on the run path and every run is its own process with its own runtime, so the risk is the merge and its wiring, not shared memory. The POC proves it end to end through real runs and their audits.

## Facts (checked by the orchestrator, branch fix-connect-deny at e039086)

- `loadConfig` `src/config.js:138` validates each top-level key through `KEYS` (`:101-118`) and throws on an unknown key; it also checks every top-level `fromEnv` secret is set (`:159-164`). `resolveConfig(flags, env)` `:179` lays `--mode`/`--hold` over it.
- The only callers: `src/cli.js:224` (`resolveConfig({ mode, hold })`) and `src/launcher.js:243` (`configPath` only, to mask the config dir). `sbx run` flags are parsed at `src/cli.js:205` (`parseArgs`, `strict: true`).
- `sbx run` passes `cfg.hosts`, `cfg.secrets`, `cfg.floor`, `mode` into `sandboxRun` at `src/cli.js:300-303`.
- Every run has its own runtime (`--name` or `SBX_RUNTIME`), its own proxy, certs dir and `gate.jsonl` (`src/runtime.js:369`).
- Real-run e2e pattern to reuse: `test/hosts-cli.test.mjs` (spawns `node src/cli.js run`, its own `XDG_CONFIG_HOME`, `HOME`, `SBX_RUNTIME`, `SBX_UNSAFE_TEST_ALLOW_LOOPBACK=1`, fixture from `test/fixtures/upstream.mjs`). Host lists match the URL host name, so `127.0.0.1` and `localhost` are two hosts on one fixture.
- Secrets: see `test/secrets.test.mjs` and `test/run.test.mjs` for how a placeholder reaches the agent and is swapped (https and bound hosts only); reuse their https fixture and CA handling.

## Build

1. Copy `src/` to `m17poc/src/`; keep `m17poc/src-orig/` untouched. Copy `test/fixtures/` as needed; tests import from `m17poc/src/cli.js`.
2. In `m17poc/src/config.js`: accept and validate `profiles` (reuse `KEYS.mode`, `checkHosts`, `checkSecrets`; reject other keys), add `profile` to `resolveConfig`'s flags, do the merge above, move the `fromEnv` check to the effective secrets. In `m17poc/src/cli.js`: a `--profile <name>` flag passed to `resolveConfig`; unknown name exits 2. Nothing else changes.
3. Smallest code that shows it. POC quality, but say where each rule lives.

## Scenarios (one test each, own timeout so a hang fails by name; real `sbx run`, no terminal)

Config for all: top level `hosts: { allow: ['127.0.0.1'], deny: ['blocked.test'], unknown: 'deny' }`, `secrets: { TOP: { value: 'top-real', hosts: [<https fixture host>] } }`; `profiles.web: { hosts: { allow: ['localhost', 'blocked.test'] }, secrets: { KEY: { value: 'web-real', hosts: [...] } } }`, `profiles.strict: { hosts: { allow: ['localhost'], deny: ['127.0.0.1'] }, secrets: { KEY: { value: 'strict-real', hosts: [...] } }, mode: 'ask' }`. Adjust hosts so the secret fixture is reachable; say how.

| # | What | Expect |
|---|---|---|
| 1 | `--name a --profile web` and `--name b --profile strict` **started together**, each command sleeps ~2 s then curls `localhost`, `127.0.0.1`, `blocked.test` and the secret fixture with its placeholder; the two runs must overlap (log start/end times) | a: localhost 200, 127.0.0.1 refused (web's allow replaced top-level and unknown is deny), blocked.test 403 deny. b: localhost 200, 127.0.0.1 403 deny (profile deny added), blocked.test 403. Fixture sees `web-real` from a, `strict-real` from b, never `top-real`; each run's `gate.jsonl` shows only its own decisions |
| 2 | no `--profile` | top-level exactly: 127.0.0.1 200, localhost refused, `TOP` swapped as `top-real` |
| 3 | `--profile web` with `blocked.test` in web's allow | still 403 deny (profile cannot remove a top-level deny) |
| 4 | `--profile strict` start line / effective mode, and `--profile strict --mode trust` | strict runs in `ask`; the flag wins (`trust`) |
| 5 | `--profile nope` | exit 2, names `nope`, lists `web, strict` |
| 6 | profile with `floor` or `env` inside | config error naming the profile and key |
| 7 | top-level `fromEnv` secret unset, `--profile web` (replaces secrets) | run starts; same file with no `--profile` refuses as today |

Also a small unit check of the merge function alone (pure, no sockets) for the rules above.

## Red run (the test must be able to fail)

1. Against `src-orig/`: scenarios 1, 3-7 fail (no `--profile`). Report which pass and why.
2. Three mutations of `m17poc/src/config.js`, each in its own scratch copy (replace every changed src file): (m1) `hosts.deny` replaced instead of unioned -> 1 and 3 red; (m2) `secrets` merged per name instead of replaced -> 1 red (`TOP` reachable); (m3) profile `mode` beats `--mode` -> 4 red. Report each red.

## Done when (paste evidence for each)

- [ ] Scenario table with real results for the patched POC (or `NOT RUN in agent sandbox` with the error).
- [ ] Overlap proof for scenario 1 (both runs' start/end times).
- [ ] `diff -u src-orig src` for `config.js` and `cli.js`.
- [ ] Red-run and mutation results.
- [ ] A list of anything in this brief that was wrong or unclear.

Your sandbox may skip or fail bwrap and unix-socket tests: run what runs (the merge unit check must run), mark the rest `NOT RUN in agent sandbox` with the error, never as passed. The orchestrator runs the full POC in a real shell.

## How the orchestrator verifies

Reruns the POC 3 times in a real shell when load is under 15, reruns the red run and the three mutations itself, and reads the diff for any reader of the top-level config that bypasses the merge.
