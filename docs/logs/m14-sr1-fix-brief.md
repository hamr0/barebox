# M14 self-review round 1 fix brief (2026-11-30)

Worker: code-developer (Sonnet). Branch `m14` at 1e6ad62. Do **not** commit.
Picked by the user from self-review round 1 (ledger items dated 2026-11-30 @ 1e6ad62). These are fixes to unreleased M14 code, with a behaviour change, so they are not ledger-mode refactors. If a fact below is wrong, **stop and report**.

## Fix 1 (change): a hold timeout denies the waiters, as M12

PRD "M14 decisions" round 1: parallel requests to one new host share one ask "(at most 16 waiters per agent, as M12)". M12 (PRD, CHANGELOG 0.14.0): "only a person's answer or the hold timeout denies them, a client that goes lets the next one ask".

Today (`src/proxy.js`, the `while (hd.d === 'unknown')` loop in `handleRequest`): the `hostAsks` promise resolves with nothing, and every waiter re-runs `hostDecision`. After a timeout the host is still unknown, so each waiter becomes the next leader and asks again. Reproduced by the orchestrator: 5 parallel requests, hold 600 ms, nobody answers → 5 asks, responses at 657, 1263, 1869, 2474, 3079 ms (`scratchpad/p1.mjs serial`).

Change: the leader settles `hostAsks` with `'allow' | 'deny' | 'timeout' | 'none'`, from the `askHost` result (`'timeout'` = `ctx.timedOut`; `'none'` = cancel, close or channel failure; a person's deny is already remembered, so waiters re-deciding get `deny`). A waiter that gets `'timeout'` answers `403 denied: hold timeout` at once, with **nothing remembered** (the next new request to that host asks again). `'none'` keeps today's behaviour (the next waiter asks). `'allow'` and `'deny'` keep re-running `hostDecision` (the remembered answer decides). Mirror M12's `settleKey` shape; do not add a second mechanism.

Test (in `test/hosts.test.mjs`, red against 1e6ad62, then green): 5 parallel requests to one new host, hold ~600 ms, nobody answers → exactly **1** ask, all 5 get `403` with `hold timeout` within one hold window (say < 1.5 x the hold); then one more request to the same host asks again (timeout not remembered). Keep the existing A3/A4 tests green.

## Fix 4 (nit, behaviour): the URL line covers userinfo too

`askUrl` (`src/prompt.js`) masks cards and cuts to 200 only after the `scheme://authority` head, so `http://4111111111111111:<3000 chars>@new.test/x` prints 3038 chars with the card unmasked. The question's header line already shows the true host from `new URL(url).host`, so the URL line need not keep the authority whole.

Change: for a `flags.newHost` ask, keep only the scheme (`http://` / `https://`) as the head; `maskCards` over everything after it, then cut to 200, then `safe()`; the `… (N chars)` length stays the original URL length. Other asks unchanged.

Test (in `test/prompt.test.mjs`, red then green): the userinfo URL above → no unmasked 16-digit run, line length ≤ scheme + 200 + the length tail. Existing B3 tests stay green.

## Fix 3 (idea → docs): say the createProxy default where it is shown

`barebox.context.md:35` and `:51` show `createProxy({ runtime, port: 0, logFile })` with no `hosts`; only `:138` says `createProxy` defaults unknown hosts to allow. Add one short comment or sentence at each example: without `hosts`, every host passes (no first-contact asks); pass `hosts: { unknown: 'ask' }` plus a `gateFor` for them; `run()` and `sbx` ask by default. `test/context-doc.test.mjs` checks this doc's code blocks: run it.

## Done when (paste evidence)

- Fix 1 and Fix 4 tests red at 1e6ad62 (scratch copy outside the repo, every changed src file replaced) and green now.
- `node --test --import ./test/setup-env.mjs` on `test/hosts.test.mjs`, `test/prompt.test.mjs`, `test/context-doc.test.mjs`, `test/hosts-cli.test.mjs`, `test/cli-prompt.test.mjs`: exit 0, 0 skipped.
- `npm run -s typecheck`, `build:types`, `check:primitives` exit 0.
- `git diff --stat`.

## How the orchestrator verifies

Reruns `scratchpad/p1.mjs serial` (expects 1 ask, 5 denials in one window), mutates the `'timeout'` branch back to a re-ask (Fix 1 test red), reruns the targeted files in a real shell, then the full suite.
