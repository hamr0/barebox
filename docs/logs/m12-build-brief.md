# M12 + upgrade 403 build brief (branch m12)

Spec: PRD section 9, row "Small release decisions (Nov 30, user)". Probe facts: findings.md "2026-11-30 Probe: inner CONNECT and WebSocket upgrades" and "2026-11-30 POC: Claude Code's model key". Read both first. If anything here contradicts the code or the PRD, stop and report; do not work around it.

You write code and tests only. You cannot run bwrap or unix-socket tests in your sandbox: write them, run what you can, list the ones you could not run as pending. The orchestrator runs the full suite in a real shell.

## Part A: upgrades and inner CONNECT get an immediate 403

Facts (verified on 48f5261):
- The inner `http.Server` (`src/proxy.js:449`) has no `upgrade` and no `connect` listener.
- With no `connect` listener node destroys the socket: an inner CONNECT closes in 5-12 ms with no status line and no audit line.
- With no `upgrade` listener node hands an upgrade to the request handler: it is gated as an `r` GET, `checkUpstream` resolves the host, and it is forwarded with `Upgrade` stripped (301 from upstream on plain http; a 20 s hang inside a TLS tunnel).

Do:
1. Add `server.on('upgrade', ...)` and `server.on('connect', ...)`. Each writes `HTTP/1.1 403 Forbidden` with the body `denied: upgrade` / `denied: connect` (reuse whatever the raw-socket deny path already uses, `src/proxy.js` near line 285, before writing a new helper) and ends the socket. Nothing is resolved, gated or dialed. Every mode; every host; model hosts included.
2. One proxy log line per refusal (`log({ ev: ..., agent, ... })`, the proxy's own log, not the gate), with the agent and the target. No headers or body.

Tests (each shown red first, on the unchanged code, then green):
- A WebSocket upgrade as a plain proxy request: status 403, body `denied: upgrade`, reply under 2 s, and a local upstream server records zero connections.
- The same inside a TLS (MITM) tunnel.
- CONNECT inside a plain tunnel and inside a TLS tunnel: status 403, body `denied: connect`, under 2 s.
- Each socket test has its own timeout so a hang fails by name.

## Part B: M12, model calls need the run's key

Facts:
- Model endpoints: built-ins in `src/policy.js:40` (`MODEL_PATHS`), local ones from `localLlm` (`LOCAL_LLM_PATHS`). `toolFor` (`src/policy.js:125`) returns a model tool name; `models` (`src/proxy.js:146`) is the set of model tool keys; model calls skip the card scan (`src/proxy.js:772`).
- Placeholders: `findPlaceholders(headers, host, secrets)` in `src/secrets.js:86` returns `{ name, header, bound }`; unbound ones are already refused 403 before this point (`src/proxy.js:689-695`).
- Claude Code (2.1.332, subscription sign-in) sends `Authorization: Bearer <token>`, one token for the whole run, no `x-api-key`.
- The hold line sits after the gate decision (`decideAction`, `src/proxy.js:650`, then holds): parallel calls each reach `askHuman` on their own.

Rule (decided):
- A call to a **built-in** model endpoint is the model tool (`r`, free, no card scan) when either:
  - its key header carries a bound placeholder of this run's secrets, or
  - its key is in this run's allowed-key set.
- Otherwise it is `http.POST` (`x`): it asks in `ask` and `auto`, passes in `trust`, and the card floor applies as for any `x`.
- The key: the value of `x-api-key`, or of `Authorization` with a leading `Bearer ` removed. Kept only as a SHA-256 in memory. Never logged, never in the audit, never in an ask; only its last 4 characters appear in the question.
- No key at all: `x`, nothing remembered.
- On an allow of such an ask, its key hash goes into the run's set (one owner: one function writes the set). A deny is not remembered: the next call with that key asks again.
- **One ask per key even under parallel calls:** while an ask for key K is open, further calls with K wait for its answer instead of asking again; an allow lets them through as model calls, a deny denies them.
- The set lives in the proxy (per runtime), in memory, dropped with the proxy. No config key, no file, no command.
- `localLlm` endpoints are untouched: always the model tool, no key check.
- A label tool that shares a key still wins (`modelTools` already handles that).
- Question text: `Why:  a model call with a key that is not this run's (…abcd)`. Add the last-4 to the ask record (`AskRecord` in `src/prompt.js:32`); `sbx pending` shows it too (follow how `floorTail` does it).
- The audit action carries `modelKey: 'other'` for these calls (no key bytes).

Tests (each red first, then green):
- placeholder key to `api.anthropic.com/v1/messages` in `auto`: free, no ask;
- an unknown Bearer key in `auto`: one ask whose question shows the last 4; allow, then a second call with the same key is free;
- the same unknown key denied: 403, and the next call with it asks again;
- a second, different key after the first was allowed: asks;
- three parallel calls with one unknown key: exactly one ask; after allow all three succeed;
- `trust`: an unknown key passes with no ask;
- no key header: asks, never remembered;
- `localLlm` endpoint with an unknown key: free;
- the key bytes appear nowhere in `gate.jsonl`, the ask file or the proxy log (grep for the full key and its first 12 characters).

Then run your own mutation on each property (for example, remember a deny; drop the in-flight wait; skip the placeholder check) and show the matching test goes red. Report every mutation and its result.

## Docs

- `barebox.context.md`: the two refusals and the M12 rule, in the sections that already describe model endpoints and denies.
- `README.md` and `docs/wiki/guide.md`: drop "model API calls pass with any key" from the gaps; add the rule in one line where model calls are described; add `denied: upgrade` / `denied: connect` to "What it blocks by default" in the guide, with "WebSocket is not supported" in the gaps.
- CHANGELOG `[Unreleased]`: Security entries for both.
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0.

## Done when

Every test above shown red then green (paste both), mutations reported, gates exit 0, pending socket tests listed by name. Do not commit. The orchestrator verifies: full suite 3x in a real shell (0 fail, 0 skip), its own mutations, and a real Claude Code run in `auto` that shows exactly one ask and then none.
