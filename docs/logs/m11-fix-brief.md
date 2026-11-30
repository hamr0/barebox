# M11 fix brief: two nits from the orchestrator's review (2026-11-29)

Worker: code-developer (Sonnet). Branch `m11`. Do **not** commit.
Rules: `.claude/remember/AGENT_RULES.md`. Every changed test is shown **red** (old code or the named mutation, in a scratch copy under the scratchpad, every changed src file copied in) and then **green**; paste both. Loop single test files only. If a fact below is wrong, stop and report it.

## A. A host the floor cannot check is denied, not asked as "a payment to a domain you listed"

Facts (checked 2026-11-29 on the m11 working tree):
- `src/proxy.js` in `handleRequest`: `try { floorHit = floors.match(method, url.hostname, urlStr); } catch { floorHit = { kind: 'pay', entry: '(host not checkable)' }; }`.
- `src/prompt.js` `questionLines` then says `a payment to a domain you listed ((host not checkable))`: the user never listed it, and the brackets double.
- `floors.match` throws only when bareguard `hostMatcher` refuses the hostname (e.g. `a..b`); such a host also fails DNS in `checkUpstream` before the gate, so the path is reachable only with a stubbed resolver (worker report, M11 build).

Rule: **a hostname the floor cannot check is refused with 403 `denied: floor: host not checkable`, before the gate, and logged like any other deny.** No ask, no `floor` field on an action. It fails closed and makes no claim about the user's list.

Steps: replace the catch with that refusal (reuse `denyRes`); change the existing test 'a host the matcher cannot check fails closed' to assert the 403 and its reason, red against the current code.

## B. Remove `floorList`'s unused `makeMatcher` parameter

Facts: `src/lists.js` `floorList({ pay, send } = {}, makeMatcher = matcherFrom)`; its JSDoc says "a test counts its `match` calls", but no test passes it any more (the miss test now uses an unparseable URL). Rule: every line earns its place. Remove the parameter and its JSDoc line; `endpointList` keeps its own `makeMatcher`. No test should change; run `test/lists.test.mjs` and paste it.

## Done when

- [ ] A: the test red then green; `test/gate.test.mjs` whole file green.
- [ ] B: `test/lists.test.mjs` green.
- [ ] `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0.

## How the orchestrator verifies

Reruns both files and the gates, its own mutation of A (the catch restored to an ask) must turn the test red, then the full suite once in a real shell.

## Outcome (2026-11-29)

- A done: 403 `denied: floor: host not checkable`, no ask. Orchestrator mutation (the old ask restored) turns the test red: expected the 403 reason, got `denied: hold timeout`.
- B dropped: the brief's fact was wrong. `test/lists.test.mjs:102` passes `makeMatcher` to count matcher builds, so the parameter earns its place. The orchestrator took "no remaining use" from a worker report without checking the test.
