# Brief: every refused request's audit line names its method and URL

Branch `m14`. Pre-existing gap found while checking a disproven M14 self-review round-2 claim.

## Problem (verified by the orchestrator)

- `createProxy` docs (src/proxy.js, JSDoc above `createProxy`) promise: "Every request is audited with its method and URL".
- `denyRes` (src/proxy.js, `function denyRes`) logs `{ ev: 'deny', agent, code, note }`, with no method or URL.
- A request refused before the gate leaves only that deny line, so its audit has no method or URL. Examples: the 400s ("bad request target", "bad request method"), `secret.*`, the host-ask waiter's 429 "hold queue full" and 403 "hold timeout", host deny and the wall.
- `denyRaw` already logs `url`. `writeLog`/`metaOf` already redact the `url` meta field and cut it to 400 characters, so no new masking is needed.
- Verified in node 22.22.2: `cres.req === creq` for an http server response.

## Change: one rule in one place

1. Extract the URL build at the top of `handleRequest` into one helper, e.g. `targetUrl(creq)`. It returns a `URL` or `null` and keeps the same logic: an absolute `http(s)://` target is parsed as-is; anything else is built as `${secure ? 'https' : 'http'}://${creq.headers.host}${target}`, using `creq.socket[SECURE]`; no host means `null`. `handleRequest` calls it and keeps its own 400 when the result is `null`. No near-duplicate: both places use the one helper.
2. `denyRes` reads `cres.req` and adds `method` (when present) and `url` to its log line: the helper's `toString()`, else the raw `req.url` when the helper gives `null` (the 400 case). Use conditional spreads so absent values add no keys. No call-site edits.
3. Fix the comment at the host-ask settle (the `// A person's answer is remembered, so the waiters re-decide; ...` line, about :893). Today it says a cancel or a close gives `'none'`, but the code gives `'deny'` for those: `settled = d.timedOut ? 'timeout' : d.outcome === 'allow' ? 'allow' : 'deny'`. Only a throw leaves `'none'`. The behaviour is right; only the comment is wrong. Rewrite it so that: a person's answer is remembered and the waiters re-decide; the hold timeout denies them; a cancel or a close settles `'deny'` without remembering, and a failure leaves `'none'`, so in both cases the waiters re-decide, find the host still unknown, and the next one asks. Check the waiter loop yourself before writing it.

Touch nothing else. Match the existing style. Update the `createProxy` JSDoc only if it becomes untrue (it shouldn't).

## Required test (show it red, then green)

Add one test in `test/audit.test.mjs`, using that file's existing audit-parsing helper, real proxy and real sockets. Give it its own timeout. It triggers at least these refusals and asserts that **each one's** deny audit record carries the request's method and URL (in `meta.method` / `meta.url`, matched to that request's unique path, never just "some line exists"):

- a 400 "bad request target": a raw socket sends `GET /only-path-<unique> HTTP/1.0\r\n\r\n` with no Host. Expect `url` to be the raw target. (HTTP/1.1 without Host is refused by node itself before `handleRequest`; check this.)
- a 403 from the host decision (hosts deny list or `unknown: 'deny'`, whichever the options allow).
- a host-ask waiter refused by the hold timeout (403 "denied: hold timeout"): two requests to one unknown host while the ask is open, with a short hold timeout. hosts.test.mjs has the pattern from commit 69f594b; reuse it.

Red: with only the `denyRes` change reverted (helper kept), the test fails on the missing method/URL. Paste both outputs. Run the test alone with
`node --test --import ./test/setup-env.mjs --test-name-pattern=<name> test/audit.test.mjs`, then the touched files (`test/audit.test.mjs`, `test/hosts.test.mjs`, `test/proxy.test.mjs`). Also run `npm run typecheck`. Do not run the full suite; the orchestrator does that.

If a fact here is wrong (a line, a behaviour, node's Host handling), stop and report. Don't work around it.

## Done when

- [ ] helper extracted, used by `handleRequest` and `denyRes`
- [ ] `denyRes` logs method + URL; no call sites changed
- [ ] :893 comment matches the code
- [ ] test red (pasted) then green (pasted); touched test files green; typecheck clean
- [ ] report: diff summary, every file touched, anything you saw and did not fix

## Orchestrator verification

Diff read line by line; own mutation (drop `url` from `denyRes`) must turn the test red; full suite 3x in a real shell, 0 fail 0 skip; typecheck, build:types, check:primitives.
