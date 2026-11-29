# M11 POC brief: your floor domains, and reading the effect from the body (2026-11-29)

Worker: code-developer (Sonnet). This is a POC: write everything under
`/tmp/claude-1000/-home-hamr-PycharmProjects-barebox/1e100ec7-1306-4fb1-9408-40b1167eb40c/scratchpad/m11poc/`,
never in the repo tree. POC code is never shipped. Do **not** commit.
Rules: `.claude/remember/AGENT_RULES.md`. If a fact below is wrong, stop and report it. Do not work around it.

## What M11 is (decided, PRD section 9, "M11 decisions" rounds 1-4)

- The user lists their own domains in config: `floor.pay` and `floor.send`. Zero built-in entries.
- An entry is a host (`api.stripe.com`), a `*.domain` pattern (subdomains only, never the bare domain), or an exact endpoint `"METHOD host/path"` (`{name}` = one path segment) for a send on a shared host.
- A host or `*.domain` entry: any write (method other than GET/HEAD) asks in every mode. An endpoint entry: only that endpoint asks.
- The ask question names recipient, amount and currency found in the body **by common field names, no per-vendor map**. When a field is not found it says which and why.

## Riskiest assumption (module 0 go/no-go)

Common field names find the recipient, amount and currency in real provider request bodies, and never show a wrong value in place of the real one.

## Facts (checked in a real shell, 2026-11-29)

- `src/bodyview.js:78` `viewBody(buf, headers)` returns `{ text, state }`; `text` is the body (decoded for gzip/deflate), `state` is `'plain'`, a decoded state, or `'unread'`.
- `src/lists.js:54` `endpointList(entries)` matches `"METHOD host/path"` entries and returns the matched entry or `null`; it rejects `*` in a host.
- `node_modules/bareguard/src/glob.js:39` `matchAny(name, globs)`: `matchAny('api.stripe.com', ['*.stripe.com'])` is true; `'stripe.com'`, `'evilstripe.com'` are false; `'a.b.stripe.com'` is true. It compiles a RegExp per glob on every call.

## Part A: field finder (the go/no-go)

1. `fixtures/`: one request per provider, **copied from the vendor's own docs or SDK example** (put the source URL in each file): Stripe PaymentIntent create (form body), PayPal create order (JSON, `purchase_units[0].amount`), Adyen payments (JSON `amount: {value, currency}`), Square payments (`amount_money`), SendGrid mail send (`personalizations[0].to[0].email`), Mailgun messages (form `to`), Postmark email (`To`), Resend emails (`to`), Twilio Messages (form `To`), Slack chat.postMessage (`channel`), Gmail messages.send (`raw`, base64url MIME). Each fixture records the method, URL, content-type, body and the hand-labelled true recipient, amount and currency (or "none in body").
2. `finder.mjs`: `findEffect(text, contentType)` → `{ recipient: [{path, value}], amount: [...], currency: [...], notRead: [reason] }`. Parse JSON (`application/json`, `+json`) or `application/x-www-form-urlencoded`; for a form key like `metadata[x]` the key name is the last bracket segment. Walk every key at every depth; match key names case-insensitively against one short list per field (start with: recipient `to, recipient, recipients, email, channel, chat_id, phone`; amount `amount, value, amount_money, total`; currency `currency, currency_code`). Return **every** match with its path, never only the first. Anything else (other types, parse failure, `state: 'unread'`) gives an empty result plus a `notRead` reason.
3. `decoy.mjs`: a SendGrid body with a fake top-level `"to": "decoy@x.test"` plus the real nested recipient. Pass = both values shown. Show it **red** first against a first-match variant of the finder, then green.
4. `report.mjs` prints one table: provider, true values, found values with paths, missed, wrong (a shown value that is none of the true ones counts only if it hides a true one).

Pass (go): recipient-or-amount found for at least 8 of the 11 providers, every true value present in the body appears in the shown list, the decoy test passes. Report every miss with its reason; do not tune the key list to a single fixture without saying so.

## Part B: lookup cost

1. `floor.mjs`: `floorList({ pay, send })` → `match(method, url)` returning `{ kind: 'pay'|'send', entry }` or `null`. Host and `*.domain` entries match writes only; endpoint entries go through `endpointList` (reuse, import from the repo by absolute path). **Reuse first:** match hosts with bareguard `matchAny`.
2. `bench.mjs`: the sample config below; median ns per `match()` for a GET and a POST to a host on no list, 100,000 calls after 10,000 warmup, 5 runs; also for a hit. Gate: a miss costs 5 µs or less. Only if `matchAny` misses the gate, add an exact-host Set plus a label-suffix walk and measure both.

Sample config (also used by Part C):
```json
{ "pay": ["api.stripe.com", "*.paypal.com", "*.adyen.com", "connect.squareup.com"],
  "send": ["api.sendgrid.com", "api.mailgun.net", "api.postmarkapp.com", "api.resend.com", "hooks.slack.com",
           "POST slack.com/api/chat.postMessage",
           "POST gmail.googleapis.com/gmail/v1/users/{userId}/messages/send",
           "POST api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json"] }
```

## Part C: replay tool (the orchestrator runs the gate)

`replay.mjs <gate.jsonl> <floor.json>`: for every audit line with `action.type === 'net'`, run `floorList.match(action.method, action.url)` and print each hit (method, url, kind, entry) and the count. Prove it on a hand-made 5-line jsonl with one hit. The orchestrator replays a real Claude Code `sbx run`, Demo A and Demo B audits; gate: zero hits on non-send traffic.

## Done when (paste evidence for each)

- [ ] Part A table, and the decoy test red (first-match variant) then green.
- [ ] Part B medians for miss GET, miss POST, hit; which matcher was used.
- [ ] Part C output on the hand-made jsonl.
- [ ] A list of anything in this brief that was wrong or unclear.

## How the orchestrator verifies

Reruns `report.mjs`, `decoy.mjs` and `bench.mjs` in a real shell on a quiet machine (load under 15), checks three fixtures against their source URLs, and runs Part C on real audits.
