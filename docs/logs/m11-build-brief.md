# M11 build brief: your floor domains ask in every mode, the question shows the effect (2026-11-29)

Worker: code-developer (Sonnet). Branch `m11` (already checked out). Do **not** commit; the orchestrator commits on the user's word.
Rules: `.claude/remember/AGENT_RULES.md`, `.claude/remember/LIBRARY_CONVENTIONS.md`. Every new or changed test is shown **red** (against the old code or the mutation named) and then **green**; paste both outputs. Run a mutation in a scratch copy of the repo (scratchpad), never in the repo tree, and copy every changed src file into the copy (a partial copy gives a false "green red").
Loop one test with `node --test --import ./test/setup-env.mjs --test-name-pattern='<name>' <file>`. Do **not** run the full suite. Socket and bwrap tests may skip in your sandbox: list each skipped test as **pending**, never as passed; the orchestrator runs them in a real shell.
If a fact below is wrong, stop and report it. Do not work around it.

Spec: PRD section 9, the "M11 decisions" rows (rounds 1-4) and "M11 POC result and decisions". POC (reference only, never copy it into src): `docs/logs/m11-poc-brief.md`, scratchpad `m11poc/`.

## The rule M11 adds (one sentence)

A request to a domain the user listed in `floor.pay` or `floor.send` asks in every mode, `trust` included: any write (method other than GET/HEAD) for a host or `*.domain` entry, only that endpoint for a `"METHOD host/path"` entry; the question shows every recipient, amount and currency field found in the body, labelled by its path, or says why none was read.

## Order and the blocker

Part 0 (the bareguard pin) waits for the guard session's release of `hostMatcher` (version not picked yet, likely 0.38.0; tested green at commit b41d7ce). **Parts 1 and 5 do not need it: start there.** Parts 2-4 need Part 0. The orchestrator tells you the version.

## Facts (checked in a real shell, 2026-11-29, main 458de48 / m11 58c07a5)

- `package.json:53` pins `"bareguard": "0.34.0"`. The new release also brings 0.35.0-0.37.0 (check helpers, itemShape rubric rule; `git -C /home/hamr/PycharmProjects/bareguard log --oneline v0.34.0..b41d7ce`).
- bareguard `hostMatcher(patterns)` (root export, from b41d7ce): frozen `{ match(host) }` returning the pattern as given or `null`. Patterns: exact host or `*.domain` only, a-z 0-9 `-` `_` `.`; uppercase, ports, `/`, a mid `*` throw a TypeError at construct. `match()` throws on non-string, empty, uppercase, whitespace, a leading/trailing `.`, `..`, or `:` `/` `[` `]` outside a bracketed IPv6; a bracketed IPv6 returns `null`. Exact beats wildcard; longest wildcard wins. `*.stripe.com` does not match `stripe.com`.
- `src/lists.js:19` `normalizeUrl` strips one trailing dot; `src/lists.js:54` `endpointList(entries)` matches `"METHOD host/path"` and parses the URL on every call (`new URL` twice), which costs about 4 µs.
- `src/proxy.js:141-144` builds the label matcher and model lists once per proxy; `src/proxy.js:753-765` builds `tool`, `cardLike` and the gate action `{ type: 'net', tool, url, method, agent, cardLike, paymentPath, rid }`; the action is written to the audit file.
- `src/proxy.js:865-872` `scanBody(ctx)` runs `viewBody` in its own frame (M10 retention fix: nothing in the long-lived request handler may hold the body); it sets `ctx.decodedHead`.
- `src/proxy.js:611-615` `queue.add({ ..., preview: bodyPreview(ctx.decodedHead ?? ctx.tee.head), note: event.rule ?? 'ask', ... })`; `src/holds.js:376-390` `askPayload` writes `asks/<id>.json` (`bodyPreview`, masked by `maskCards`, `src/holds.js:70`).
- `src/policy.js:143` `FLAGS = { cardLike: { true: 'ask' }, paymentPath: { true: 'ask' } }`; bareguard flags match `String(action[field])` against the map keys and skip an absent field (`node_modules/bareguard/src/primitives/flags.js`). The floor asks in trust today: `test/gate.test.mjs:264` 'the floor asks in trust mode'.
- `src/prompt.js:41-70` `questionLines(ask)`: the `Why:` line maps `flags.cardLike` and `flags.paymentPath` to words; `Data:` shows the preview.
- `src/config.js:69-83` `KEYS`: one validator per config key, returning an error string or `null`.
- `src/cardscan.js:85` `maskCards(text)`.
- The Adyen docs example body carries a test card number (4111111111111111): effect values can hold card numbers.

## Part 0 (blocked): bump bareguard

1. Read bareguard's CHANGELOG for every version after 0.34.0 up to the release. List anything that touches `Gate`, `check()`, `flags`, rwx, the audit shape or `humanChannel`.
2. Pin the release exactly (`npm install bareguard@<version> --save-exact`); nothing else in `package.json` changes.
3. Report: the list from 1, and whether any barebox test changes result (single files you can run; the orchestrator runs the full suite 3x).

## Part 1: `src/effect.js` — find the effect in a body (start now)

`findEffect(text, contentType, state)` → `{ recipient: Field[], amount: Field[], currency: Field[], notRead: string|null }`, `Field = { path, value }`.
- Parse `application/json` / `+json`, or `application/x-www-form-urlencoded` (a form key like `metadata[x]` is named by its last bracket segment; the path is the key as sent). Walk every key at every depth. Key names match case-insensitively against: recipient `to, recipient, recipients, email, channel, chat_id, phone`; amount `amount, value, amount_money, total`; currency `currency, currency_code`. A matched object or array is walked into, not shown; only scalar values are fields.
- Return **every** match, ordered shallowest path first (stable within a depth). Never only the first: a decoy top-level `to` must never hide a nested real one.
- `notRead` (and empty lists) for: `state === 'unread'` ("encoding not decoded"), a content type other than the two ("<type> not read", e.g. multipart), a parse failure ("body is not valid JSON" / form), a body over 64 KB (the caller passes `state: 'over'`: "body over 64 KB").
- Values are capped (200 chars each) and passed through `maskCards`.
- Tests (`test/effect.test.mjs`, pure, no sockets), each red then green: a SendGrid-shaped body shows both nested recipients plus `from.email`, shallowest first; the decoy body shows the decoy and both real recipients (red against a first-match mutation); a Stripe form body gives amount and currency; a PayPal nested `purchase_units[0].amount.value` is found; multipart, unread state, bad JSON and `over` each give their `notRead`; a card number in a field value is masked.

## Part 2: config `floor` (needs Part 0)

- New key `floor: { pay?: string[], send?: string[] }` in `KEYS` (`src/config.js:69`). Each entry is a host or `*.domain` (validated by constructing `hostMatcher`; its TypeError message is the error), or `"METHOD host/path"` (validated by `endpointList`). An unknown sub-key, a non-array or a bad entry is a config error naming `floor.pay[i]` or `floor.send[i]`. Zero built-in entries: an absent `floor` means no floor lists.
- Carry it through `resolveConfig` and `src/run.js` to `createProxy` the way `localLlm` travels (`src/run.js:67`, `:91`; `src/proxy.js:57`). Add the JSDoc on every option you add; `check:primitives` reads it.
- Tests: valid config loads; each bad shape gives its error string; red against the old `KEYS` (unknown key error).

## Part 3: `floorList` in `src/lists.js` (needs Part 0; one owner of list matching)

`floorList({ pay = [], send = [] })` → `{ match(method, hostname, url) }` returning `{ kind: 'pay'|'send', entry }` or `null`.
- Host and `*.domain` entries: one `hostMatcher` per kind, consulted only for methods other than GET/HEAD. Endpoint entries: one `endpointList` per kind, called **only** when `hostname` is in that kind's Set of endpoint hosts (so a miss never parses the URL).
- `hostname` is the proxy's already-parsed `url.hostname` with one trailing dot stripped (reuse the rule in `normalizeUrl`; do not write a second trailing-dot strip). A `hostMatcher` throw is caught by the caller and fails closed: the request asks as a floor request with entry `"(host not checkable)"`.
- If an entry is in both `pay` and `send`, `pay` wins.
- Tests: write to a host entry hits; GET and HEAD to it miss; `*.domain` hits a subdomain, misses the bare domain and a lookalike; an endpoint entry hits only its method and path; a miss on an endpoint-free list never calls `endpointList` (count calls with the injectable `makeMatcher`, `src/lists.js:54`).

## Part 4: wire it (needs Parts 2-3)

1. `src/proxy.js` near `:141`: build `floorList` once per proxy from the option.
2. `src/proxy.js:763-765`: compute the floor match for **every** request (a body is not needed to decide) and add `floor: kind` and `floorEntry: entry` to the action only when it hits (absent otherwise, so flags skip it). The action goes to the audit: it must carry no body value.
3. `src/policy.js:143`: add `floor: { pay: 'ask', send: 'ask' }` to `FLAGS`.
4. Effect: for a floor hit with a body, compute `findEffect` inside `scanBody`'s own frame (or a sibling function of the same shape), never in `handleRequest`; store only the small result on `ctx` (`ctx.effect`). Over 64 KB, pass `state: 'over'`. No body: no effect lines. A model call is still not card-scanned, but a floor hit on a model host still gets its effect.
5. `src/proxy.js:611-615` / `src/holds.js:376-390`: carry `effect` into the queue entry and `askPayload` (ask file only; never the audit, never a log line).
6. `src/prompt.js:41-70`: for `flags.floor`, `Why:` says "a payment to a domain you listed (<entry>)" or "a send to a domain you listed (<entry>)" by `kind` (carry `kind`/`entry` on the ask). Then one line each for recipient, amount, currency that has fields: `To:` / `Amount:` / `Currency:` followed by `path=value` pairs joined by `; `, at most 5, then `+N more`; or one `Effect: not read (<reason>)` line. Every value through `safe()`. `--json` ask events carry the same `effect` object.
7. Tests (socket tests may be pending for you): in `trust`, a POST to a `floor.pay` host asks and a GET to it passes free; a POST to a `floor.send` endpoint asks, a POST to another path on that host does not ask in trust; the ask file carries the effect with paths, masked; the audit line for that request has `floor` and `floorEntry` and no effect values (grep the run's own `gate.jsonl` by rid); a body over 64 KB asks with `notRead`; `questionLines` renders the To/Amount/Currency lines and `+N more` (pure test); `test/bodies.test.mjs` 'held bodies are not kept in memory' still passes.

## Part 5: docs (start now, fill in after the code)

README Known limits / config section: the `floor` key, a sample to copy (the sample in `docs/logs/m11-poc-brief.md` Part B), "zero built-in entries: only what you list", what asks (writes to listed hosts, listed endpoints) and what the question shows. `barebox.context.md` config keys. CHANGELOG `[Unreleased]` `Added`. Wrap at about 72 columns where the file does.

## Done when (paste evidence for each)

- [ ] Part 0 changelog list and pin (after release).
- [ ] Every test in Parts 1-4 red then green, with outputs; pending socket tests listed by name.
- [ ] `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0.
- [ ] A list of anything in this brief that was wrong or unclear.

## How the orchestrator verifies

Full suite 3x in a real shell (0 fail, 0 skip), typecheck/build:types/check:primitives; its own mutation of `floorList` (GET counted as a write) and of `findEffect` (first match only) must turn a test red; the 40-agent bench A/B against main within 245 MB; the 5 µs gate re-measured through `floorList` with a parsed hostname; a real `sbx run --mode trust` with `floor.pay: ["httpbin.org"]`: POST asks with the effect lines, GET goes free; the audit read by rid shows `floor` and no body values.
