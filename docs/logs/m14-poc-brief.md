# M14 POC brief: zero DNS before the host decision (2026-11-30)

Worker: code-developer (Sonnet). This is a POC: write everything under
`/tmp/claude-1000/-home-hamr-PycharmProjects-barebox/d97d156c-bf1b-4caf-87c8-2fac2bb4142d/scratchpad/m14poc/`,
never in the repo tree. POC code is never shipped. Do **not** commit.
Rules: `.claude/remember/AGENT_RULES.md`. If a fact below is wrong, stop and report it. Do not work around it.

## What M14 is (decided, PRD section 9, "M14 design" and "M14 decisions" rounds 1-3)

- Config `hosts: { allow: [...], deny: [...], unknown: 'ask' | 'deny' }`. Entries are a host or `*.domain` (subdomains only), matched through `src/lists.js`.
- `deny`: refused before DNS, every mode. `allow`: no first-contact ask. Neither: first-contact ask (allow for this run / deny) in `ask` and `auto`; `trust` skips it.
- HTTPS: a denied host gets 403 at CONNECT; an unknown host opens its tunnel with **no DNS** and asks on the first request inside it; `checkUpstream` at CONNECT runs only for an already-allowed host.

## Riskiest assumption (module 0 go/no-go)

Putting one host decision before each `checkUpstream` call, and skipping `checkUpstream` at CONNECT for a host not yet allowed, means **no path resolves a name** for a denied or not-yet-allowed host. After an allow, the host resolves exactly as today (one wall check per request, pinned dial).

## Facts (checked by the orchestrator in a real shell, m14 at 29becb1)

- `checkUpstream(host, gate, port)` is `src/wall.js:208`; it resolves through `resolveAllUpstream(host, gate.resolveUpstream)`, default `dns/promises.lookup` (`src/wall.js:19`).
- It is called at three places only: `forward` `src/proxy.js:321` (every request, including each request inside a tunnel, by that request's own host), `handleRequest` `:737` (plain HTTP), `handleConnect` `:1110` (the CONNECT line, before `200 Connection established`).
- Test-only resolver stub: proxy option `unsafeTestOnly.resolveUpstream` (`src/proxy.js:71`); fixtures on 127.0.0.1 also need `unsafeTestOnly.allowLoopback`.
- The upstream dial is pinned (`src/proxy.js:360`): its `lookup` answers from the checked IPs. If `pinned` were ever empty, node's own `dns.lookup` would run, outside the stub.
- The TCP door: proxy option `port` opens `127.0.0.1:<port>`, admitted as agent `'tcp'` (`src/proxy.js:1175-1186`); it carries the same HTTP and CONNECT traffic.
- Existing proxy tests (`test/proxy.test.mjs`, `test/upgrade.test.mjs`) show how to start a proxy with fixture servers and the CA; reuse their setup, do not invent a new one.

## Build

1. Copy `src/` to `m14poc/src/` (all of it). Keep `m14poc/src-orig/` as an untouched copy for the red run.
2. In `m14poc/src/proxy.js` only, add the smallest host decision that can show the order, POC quality:
   `hostDecision(host)` → `'deny'` (in a `deny` list passed as a proxy option), `'allow'` (in `allow`, or allowed this run), else `'unknown'`. For `'unknown'`, stand in for the human with a proxy option `answer: (host) => Promise<'allow'|'deny'>` that the test controls (the real ask comes later; the POC proves the order, not the ask).
   - `forward` and `handleRequest`: decide **before** `checkUpstream`; deny → 403 `denied: host`, unknown → await `answer`, then deny or continue to `checkUpstream`.
   - `handleConnect`: `'deny'` → 403 at CONNECT. `'allow'` → `checkUpstream` as today. `'unknown'` → send `200`, **skip** `checkUpstream`, and let the first inner request reach `forward`, which decides.
3. Two DNS spies, both counting per host name:
   - the `resolveUpstream` stub (answers 127.0.0.1 for every test name);
   - a patch of `node:dns` `lookup` and `dns/promises` `lookup` in the test process, so a lookup that bypasses the stub is also caught.
   **Prove each spy can fail first:** one line showing the `node:dns` spy counts a plain `http.get('http://spy-check.test/')`, and one showing the stub counts a request through the unmodified proxy.

## Scenarios (one test each, each with its own timeout so a hang fails by name)

Host names under `.test`. For each, record lookups of the target host **before** the answer and **after** it.

| # | Path | Setup | Expect (patched) |
|---|---|---|---|
| 1 | plain HTTP via the unix socket | host in `deny` | 403 `denied: host`, 0 lookups |
| 2 | plain HTTP | unknown, answer deny | 0 lookups, 403 |
| 3 | plain HTTP | unknown, answer allow | 0 lookups before the answer, then the request succeeds; lookups only after |
| 4 | CONNECT + TLS (MITM) | host in `deny` | 403 at CONNECT, 0 lookups |
| 5 | CONNECT + TLS | unknown, answer deny | tunnel opens with 0 lookups, inner request 403, 0 lookups |
| 6 | CONNECT + TLS | unknown, answer allow | 0 lookups until the answer, then success |
| 7 | plain HTTP inside a CONNECT tunnel (first byte not 0x16) | unknown, answer deny | 0 lookups |
| 8 | CONNECT to `allowed.test`, inner Host `secret.test` (unknown, answer deny) | allow list has `allowed.test` | 0 lookups for `secret.test` |
| 9 | the TCP door (`port` option), plain HTTP and CONNECT | unknown, answer deny | 0 lookups |
| 10 | redirect: allowed host answers 302 to `new.test`, client follows | `new.test` unknown, answer deny | 0 lookups for `new.test` |
| 11 | hold: answer delayed 2 s, then allow | unknown | 0 lookups during the 2 s |

## Red run (the test must be able to fail)

Run the same scenarios against `src-orig/` (deny list and `answer` ignored there): scenarios 1, 2, 4, 5, 7, 8, 9 and 10 must show **at least one lookup** of the target. Report the counts. A scenario green on both sides proves nothing; say so.

## Done when (paste evidence for each)

- [ ] Both spy self-checks counting.
- [ ] A table: scenario, lookups before answer, lookups after, status, for patched and for orig.
- [ ] The diff of `m14poc/src/proxy.js` against `src-orig/proxy.js` (`diff -u`), so the orchestrator can see where each decision sits.
- [ ] Whether any path dialed with an empty `pinned` list.
- [ ] A list of anything in this brief that was wrong or unclear.

Your sandbox may skip or fail unix-socket and bwrap tests: run what runs, mark the rest `NOT RUN in agent sandbox` with the error, never as passed. The orchestrator runs the full POC in a real shell.

## How the orchestrator verifies

Reruns the POC 3 times in a real shell on a quiet machine (load under 15, peers told the UTC window), checks the red run against `src-orig`, reads the diff for any `checkUpstream` call or dial reachable before the decision, and mutates one call site (moves the decision after `checkUpstream` in `forward`) to see scenarios 3, 8 and 10 go red.
