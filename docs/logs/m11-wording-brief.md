# M11 wording brief: an endpoint entry is not "a domain" (2026-11-29)

Worker: code-developer (Sonnet). Branch `m11`. Do **not** commit.
Rules: `.claude/remember/AGENT_RULES.md`. The new test is shown **red** against the current code, then **green**; paste both. Loop single test files only. If a fact below is wrong, stop and report it.

## Facts (checked 2026-11-29 at eaf9e1d)

- `src/prompt.js:73`: the `Why:` line is `` `${ask.floor.kind === 'send' ? 'a send' : 'a payment'} to a domain you listed (${safe(ask.floor.entry)})` ``.
- A real run with `floor.send: ["POST httpbin.org/anything/mail/send"]` printed `Why:  a send to a domain you listed (POST httpbin.org/anything/mail/send)`: the user listed an endpoint, not a domain.
- An endpoint entry is a `"METHOD host/path"` string: it has a space; a host or `*.domain` entry never does (`isEndpoint` in `src/lists.js`, not exported).
- `test/prompt.test.mjs:50` and `:56` assert the host-entry wording; both stay as they are.

## Rule

The `Why:` line says "an endpoint you listed" when the entry is an endpoint entry, else "a domain you listed". The kind word ("a payment" / "a send") is unchanged.

## Steps

1. Reuse the one "is this an endpoint entry" rule: export `isEndpoint` from `src/lists.js` and call it in `src/prompt.js`; do not write a second space check.
2. `test/prompt.test.mjs`: add a test that a `send` ask with entry `POST httpbin.org/anything/mail/send` renders `Why:  a send to an endpoint you listed (POST httpbin.org/anything/mail/send)`; red against the current code.
3. Check README.md and barebox.context.md for the old wording (none expected: grep showed it only in src/prompt.js and its tests).

## Done when

- [ ] The new test red then green; `test/prompt.test.mjs` and `test/lists.test.mjs` whole files green.
- [ ] `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0.
