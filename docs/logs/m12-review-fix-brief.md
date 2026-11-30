# M12 self-review fixes brief (branch m12)

From /self-review of 48f5261..16cef25 (Fix now 1 and 2, Later 3; user: "spec and fix now"). The M12 rule itself is in PRD section 9, row "Small release decisions (Nov 30, user)", and docs/logs/m12-build-brief.md. If anything here contradicts the code or the PRD, stop and report; do not work around it.

You write code and tests only. You cannot run bwrap or unix-socket tests in your sandbox: write them, run what you can, list the ones you could not run as pending. The orchestrator runs the full suite in a real shell. Do not commit.

The working tree has uncommitted refactor changes (ledger nits, among them `other` renamed `unknownKey` in src/proxy.js). Build on top of them; do not revert them.

## Facts (src/proxy.js, current tree)

- `keyAsks` (about line 538): hash → promise of `'allow' | 'deny' | 'none'`. The leader sets it; waiters `await` it in the loop in `handleRequest` (about lines 812-830): `'deny'` → `403 denied: model key`; anything else → loop again.
- The leader settles after `decideAction` (about lines 878-880): `keyAsk = ctx.asked && !String(ctx.askRule).startsWith('flags.')`; it settles `'deny'` for every non-allow outcome of a key ask.
- `holdRequest` (about lines 590-690) denies for reasons that are not an answer: `'proxy closing'`, `'client gone'` (before parking, and via `cres` close → `endAsk`), `'hold queue full'` (429), `'cannot hold body: ...'` (500), `'body too large to hold'`, `'client body failed'` (502). The queue (`src/holds.js`) also ends a parked hold with `'client gone'` (holds.js about line 653) and with the hold timeout.
- Waiters take no work slot and no hold-line place; `MAX_WAITING_PER_AGENT = 16` (holds.js:77) bounds only the hold line.
- `questionLines` (src/prompt.js about line 99) uses the key wording only when `ask.keyLast4` is non-empty; `otherKey` gives `last4: ''` for no key and for a key under 8 characters.

## Fix 1: only an answer (or the hold timeout) denies the waiters

Rule: the leader settles `'deny'` for its key only when its ask was decided by a person (y/n at the terminal, `sbx deny`, an answers file) or by the hold timeout. Every other ending (the list above, and `'request gone'`) settles `'none'`, so a waiter leads the next ask.

Find the one place that knows where a decision came from (the hold queue's decision path) and carry that fact to the leader; do not match reason strings in proxy.js if a structured fact can be carried instead. If no such place exists without touching bareguard's `humanChannel` shape, stop and report the options.

Tests (each red on the current tree, then green):
- three parallel calls with one unknown key; the leader's client is destroyed while its ask is parked: the other two are NOT 403 `denied: model key`; one of them asks next (one new ask appears), and an allow lets both through;
- the same with the hold line full (17th request → 429 for the leader): waiters are not denied by that;
- regression: a human deny still denies all waiters (the existing parallel-denied test stays green);
- regression: a hold timeout still denies all waiters.

## Fix 2: waiters count toward the agent's line

Rule: a request waiting behind an open key ask counts against the same per-agent limit as the hold line (`MAX_WAITING_PER_AGENT`, 16). Past it the request gets `429` with the same body the full hold line gives (`hold queue full`), at once, without waiting. Count per agent (an agent's waiters, whatever key). One owner for the count; it drops when a waiter leaves for any reason (answer, close, error).

Reuse before you add: if the hold queue can own this count (it already owns the line per agent), prefer that over a second counter in proxy.js; if not, say why.

Tests (red then green):
- 18 parallel calls from one agent with one unknown key: one ask, 16 waiting, the 18th gets 429 fast (under 2 s), and after an allow the 16 succeed;
- a waiter whose client closes frees its place (a new call then waits instead of 429).

## Fix 3: wording for no key or a short key

- No key header at all: `Why:  a model call with no key`.
- A key under 8 characters (no last 4 shown): `Why:  a model call with a key that is not this run's`.
- Carry a flag on the ask record (for example `modelKey: true`, beside `keyLast4`) instead of inferring from `keyLast4`; `sbx pending` / the non-terminal `ask` line show ` key=none` or ` key=other` for these (follow `keyTail`).

Tests: prompt unit tests for both lines; one proxy test that a no-key model call's ask record carries the flag.

## Fix 4: a floor question says when nothing was recognised

From the ledger triage (user: fix in this release, no new field names). Seen by the orchestrator: `findEffect('{"destination":"acct_9","payee":"bob"}', 'application/json')` gives `{recipient:[],amount:[],currency:[],notRead:null}` and `effectLines` gives `[]`, so the question shows nothing, the same as a body nobody checked.

Rule: when a floor ask has an effect that was read (`notRead === null`) and all three lists are empty, `effectLines` returns one line: `Effect: body read, no recipient, amount or currency field recognised`. No change to the recognised field names. `sbx pending` prints the same line (it already prints `effectLines`).

Tests (red then green): the `effectLines` unit test for that body; one existing floor test (or a new one) whose question now carries the line; a body with an amount only still shows just `Amount:` (no extra line).

## Mutations (yours, report each)

Settle `'deny'` for every non-allow again (Fix 1 test red); drop the waiter count (Fix 2 test red); never free a place on close (the close test red); drop the flag (Fix 3 tests red).

## Docs

- docs/wiki/guide.md: in "Answering an ask", one line: parallel calls with one new model key share one question; past 16 waiting, more get 429.
- CHANGELOG `[Unreleased]`: fold into the existing M12 Security entry (no new heading).
- barebox.context.md: the same rule where M12 is described.
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0.

## Done when

Each test above shown red then green (paste the decisive lines), mutations reported, gates exit 0, pending socket tests listed by name. The orchestrator verifies: full suite 3x in a real shell (0 fail, 0 skip), its own mutation, and one real Claude Code run in auto (one ask, then none).
