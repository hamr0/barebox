# Brief: bump bareguard 0.38.0 -> 0.40.0 (ruling #86, closed defaults)

Branch: `bump-bareguard-040` (already created from main 5aaeaed). Do not commit; the orchestrator commits.

## Why
bareguard 0.40.0 (npm integrity sha512-lrLd6Qjn...BwJFWQ==, tag v0.40.0 = a16c4a7) closes its defaults (ruling #86):
- unset `net.allowDomains` (and tools.allowlist / bash.allow) now ASK with rule `*.unset`, deny with no humanChannel;
- `net.denyPrivateIps` defaults ON, and now also denies `localhost.`, `*.localhost` and one trailing dot;
- `net` applies in rwx.

barebox owns host decisions itself (M14 hosts, the wall). bareguard must not second-guess hosts, so each agent gate opts out of net checks explicitly.

## Facts checked by the orchestrator (Dec 1)
- The only `check()`-running gate is built in `gateFor`, `src/policy.js:180-199` (`new Gate({...})` at line 185).
- `src/proxy.js:210` builds the runtime `sbx` gate with `{ audit }` only; it never runs `check()` (comment at proxy.js:204-206). Leave it unchanged.
- Pin lives in `package.json:53` (`"bareguard": "0.38.0"`, exact) and `package-lock.json`.
- Earlier consumer test on the #86 draft (da9b23b): without the net lines 646/773 pass (126 fail: net.denyPrivateIps x31 on loopback fixtures, net.allowDomains.unset x14 ...); with them 773/773.

## Steps
1. `npm install --save-exact bareguard@0.40.0` (package.json stays an exact pin, lock updated). Read `node_modules/bareguard/CHANGELOG.md` 0.39.0 and 0.40.0 and report anything else barebox touches.
2. RED: run the suite with the bump only. Record pass/fail counts and the failing rules (expect `net.denyPrivateIps` / `net.allowDomains.unset`).
3. Add to the `new Gate({...})` options in `gateFor`, with a one-line comment in the existing style:
   ```js
   // barebox decides hosts itself (hosts lists, the wall); bareguard's net check stays open.
   net: { allowDomains: ['*'], denyPrivateIps: false },
   ```
4. GREEN: full suite, plus `npm run typecheck`, `npm run build:types`, `npm run check:primitives`.
5. Check `test/` for any test that asserts the exact Gate options or a bareguard version string and report it.

## Required test evidence
- No new test: the existing suite is the red/green proof (step 2 red, step 4 green). Report both counts.
- The sandbox may skip bwrap/unix-socket tests: list every skip as pending, do not call it a pass.

## How the orchestrator verifies
- Full suite 3x in a real shell, 0 fail 0 skip; typecheck, build:types, check:primitives.
- Mutation: delete the `net` line in a scratch copy, suite must go red.
- Real `sbx run` smoke after the pin bump (curl to an allowed host and a loopback localLlm-style case), audit gate.jsonl shows no `net.*` rule.

## Done when
- package.json/package-lock pin 0.40.0 exact; gateFor has the net line; red and green counts reported; changelog notes reported.
