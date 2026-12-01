# M14 build brief: hosts allow and deny, first-contact ask (2026-11-30)

Worker: code-developer (Sonnet). Branch `m14` in the repo. Do **not** commit; the orchestrator commits.
Rules: `CLAUDE.md`, `.claude/remember/AGENT_RULES.md`, `LIBRARY_CONVENTIONS.md` if present. If a fact below is wrong, **stop and report**. Do not work around it.
Decisions: PRD `docs/product/agent-sandbox-prd.md`, sections "M14 design" and "M14 decisions" (rounds 1-3, POC result). Read both first; this brief must not contradict them. If it does, the PRD wins: stop and report.

Two parts, in order. **Stop after Part A** and report; the orchestrator verifies it in a real shell before Part B starts.

## Facts (checked by the orchestrator on m14 at aa50d70)

- `checkUpstream(host, gate, port)` resolves DNS (`src/wall.js:208`). Called at `src/proxy.js:321` (`forward`), `:737` (`handleRequest`), `:1110` (`handleConnect`). Every `forward` call is inside `handleRequest` (`:801`, `:909-916`), and every request (tunnelled too) enters `handleRequest` (`:454-458`). **So the host decision goes in `handleRequest` and `handleConnect` only.** The POC proved a copy in `forward` is dead (equivalent mutant).
- `hostMatcher(patterns)` from `bareguard` (0.38.0, `node_modules/bareguard/src/host-match.js:41`): exact host or `*.domain` (subdomains only), lowercase only; constructor throws `TypeError` naming the index; `match(host)` returns the pattern or `null`, and throws on a host that could be another spelling (uppercase, leading/trailing dot, `..`, `:`, `/`). `src/lists.js:9` already imports it; `stripDot` (`src/lists.js:19`) is the one trailing-dot rule but is not exported.
- Config: validators in `KEYS` (`src/config.js:84`), the `floor` validator `checkFloor` is the pattern to copy; `resolveConfig` (`:161`) merges flags over file.
- Gate flags: `FLAGS` (`src/policy.js:143`) maps an action field value to `'ask'` or `'deny'`; `gateFor` (`:176`) builds one gate per agent from `mode`. `TOOLS` (`:30`) maps a tool to its rwx letter.
- M12 pattern to reuse for one ask per host: `keyAsks` (`src/proxy.js:501`), the waiter loop with `holds.wait(agent)` and 429 `denied: hold queue full` (`:824-847`), `settleKey` (`:850-856`, `:895-900`).
- The human channel: `askHuman` finds the request by `action.rid` in `inflightCtx` and calls `holdRequest(ctx, event)` (`src/proxy.js:579-586`). `RequestCtx` fields at `:545-569`; `ctx.answered` is true for a person's answer **or the hold timeout**.
- Ask payload fields: `askPayload` (`src/holds.js:394`). Ask records returned by `run()`: `AskRecord` (`src/run.js:39`) with `rule`, `url`, `decision`.
- `sbx run` decides "a person is here" at `src/cli.js:242` (`interactive`) and picks the hold default from it at `:244`; `run()` builds the proxy at `src/run.js:147`; the run ends at `src/cli.js:322-326`.
- Prompt reasons by rule: `src/prompt.js:97-104`.
- Exempt hosts (never a first-contact ask): built-in model endpoint hosts (`MODEL_PATHS`, `src/policy.js:40`: `api.anthropic.com`, `api.openai.com`), each secret's `hosts`, and the `localLlm` hosts (`allowLocal`, host part of `host:port`).

## Part A: config, proxy, policy, run (the module alone)

1. **Config key `hosts`** (`src/config.js`): `{ allow?: string[], deny?: string[], unknown?: 'ask' | 'deny' }`. Validate each entry by building `hostMatcher([entry])` and report its error with the path (`hosts.allow[2]: ...`); unknown field → error; `unknown` other than `ask`/`deny` → error. Add to the `loadConfig`/`resolveConfig` JSDoc return types.
2. **One normaliser.** Export `stripDot` from `src/lists.js` (or add `hostName(h)` there that lowercases and strips one dot); reuse it, never a second copy.
3. **Proxy option `hosts`** (`createProxy`): `{ allow?: string[], deny?: string[], unknown?: 'ask' | 'deny' | 'allow' }`. **Default `unknown: 'allow'`** at this level: `createProxy` without `gateFor` forwards everything today, and the existing tests rely on that. `'allow'` is not a config value; `run()` uses it for `trust`.
4. **`hostDecision(host)`**: the one owner, in `src/proxy.js`, returns `{ d: 'allow' | 'deny' | 'unknown', reason }` in this order:
   1. `hosts.deny` match → deny, reason `denied: host` (the audit names the entry);
   2. denied by a person earlier this run → deny, `denied: host`;
   3. `hosts.allow` match, allowed earlier this run, or exempt → allow;
   4. `unknown`: `'allow'` → allow; `'deny'` → deny, `denied: host not in hosts.allow`; `'ask'` → unknown.
   A `match` that throws → deny `denied: host not checkable` (fail closed, as the floor at `:865`).
   One writer for the run's answers: `rememberHost(host, 'allow' | 'deny')`, a Map shared by every agent of the proxy.
5. **`handleConnect`**: deny → `denyRaw(sock, 403, reason)`; allow → `checkUpstream` as today; unknown → send the 200 **without** `checkUpstream` (the first inner request decides, in `handleRequest`).
6. **`handleRequest`**, new order (orchestrator decision, Nov 30, after the worker's stop): parse the target, then the secret-placeholder refusals (`denied: secret.host`, `secret.scheme`, `secret.url`; they use only `url.hostname`, never the wall's verdict), then `creq.pause()` (moved up from its place after the secret checks), then the host decision, then `checkUpstream`. A request a secret rule refuses is refused with no DNS and no host ask. Host decision: deny → 403 with the reason (resume the body as the wall denial does); allow → continue as today; unknown → the host ask:
   - one ask per host: a `hostAsks` Map exactly like `keyAsks`, with the same waiter loop (`holds.wait(agent)`, 429 when full, waiter gone handling);
   - the leader builds a minimal `RequestCtx` (`hasBody: false`, an empty `chunks`, its own `makeTee()`, a no-op `freeWork`: `askHuman` and `holdRequest` read these; the body stays unread and paused) under a fresh `rid`, puts it in `inflightCtx`, and runs its agent's gate on the action `{ type: 'net', tool: 'net.host', url, method, agent, rid, newHost: true }`;
   - `src/policy.js`: `TOOLS['net.host'] = 'r'` (rwx never asks for it in any mode) and `FLAGS.newHost = { true: 'ask' }`;
   - allow → `rememberHost(host, 'allow')`, delete the ctx, then go on to `checkUpstream` and the normal path, which gates the request again (a write gets its own second ask: decided "two asks, host first");
   - a person's deny → `rememberHost(host, 'deny')` and 403; a hold-timeout deny, cancel, close or failure → 403 **not remembered**, and waiters get `'none'` so the next one asks. The hold layer cannot tell them apart today (worker stop, verified: `src/holds.js:568` timeout and `:530` answer both settle with `answered: true`). Add a `timedOut` boolean beside `answered`: set at the three timeout sites (`src/holds.js:356` via `:641`, and `:568`), carried through `onDeny`/`onExpire` and `holdRequest`'s `finish` onto `RequestCtx.timedOut`. The host ask remembers a deny only when `ctx.answered && !ctx.timedOut`. M12's `keyAsks` behaviour is unchanged. Test it red/green in `test/holds.test.mjs` (A9).
   - audit: the gate writes its decision line for the `net.host` action. Deny-list, remembered-deny and `unknown: 'deny'` refusals have no gate call: write one proxy `log` line `{ ev: 'host', agent, host, decision: 'deny', reason, entry? }`.
7. **Run report:** proxy method `hostsReport()` → `{ allowed: string[], refused: string[] }`: hosts a person allowed this run, and hosts refused by `unknown: 'deny'`, each sorted and unique.
8. **`run()`** (`src/run.js`): option `hosts` (config shape); passes `unknown: mode === 'trust' ? 'allow' : (hosts?.unknown ?? 'ask')` plus `allow` and `deny` to `createProxy`; returns `hosts: proxy.hostsReport()` in its result (add to the JSDoc).

### Part A tests (new file `test/hosts.test.mjs` unless named; each must be shown **red then green**: red = run against the source at aa50d70 or with the named line removed, paste both)

Every socket test gets its own timeout so a hang fails by name. DNS is observed with the `unsafeTestOnly.resolveUpstream` stub **and** a `node:dns` spy, as in the POC (scratchpad `m14poc/test/poc.test.mjs`; reuse its fixtures and spies).

- A1 config: valid `hosts`; each of: uppercase entry, `*` mid-pattern, unknown field, `unknown: 'maybe'`, non-array → error naming the path.
- A2 zero DNS (port the POC scenarios): deny list on plain HTTP and at CONNECT; unknown + person deny on plain HTTP, CONNECT+TLS, plain HTTP in a tunnel, inner Host other than the CONNECT host, the TCP door, a redirect; unknown + allow resolves only after the answer.
- A3 run-wide: agent A's allow frees agent B with no second ask; a person's deny is kept (second request: 403, no ask); a hold-timeout deny is not kept (next request asks again).
- A4 one ask per host: 5 parallel requests to one new host → exactly one ask record; all 5 follow the answer. The 17th waiter of one agent → 429.
- A5 `run()` modes: `trust` → unknown host passes with no ask, a `hosts.deny` host still 403; `unknown: 'deny'` → 403 at once, no ask, host in `hostsReport().refused`.
- A6 exempt: a model endpoint host, a secret-bound host and a `localLlm` host never raise a host ask.
- A7 two asks: in `auto`, a POST to a new host → a host ask (`rule` names `newHost`), then after allow the usual `x` ask; two ask records in that order.
- A9 `test/holds.test.mjs`: a timeout settles with `timedOut: true`, a person's deny (file answer and `onAsk`) with `timedOut: false`; both still `answered: true`.
- A10 a request with an unbound secret placeholder to an unknown host is refused `denied: secret.host` with no host ask and 0 lookups.
- A8 the existing suite: `npm test` must stay green with `createProxy`'s default `unknown: 'allow'`; report totals and skips.

Done when (Part A): A1-A8 with red and green pasted; `npm run -s typecheck`, `npm run -s build:types`, `npm run -s check:primitives` exit 0 (regenerate `primitives.json` if JSDoc changed, and say so); `git diff --stat`; a list of anything wrong or unclear here.

## Part B: sbx, prompt, docs (after the orchestrator's go)

1. **`sbx run`** (`src/cli.js`): pass `cfg.hosts` to `run()`, with `unknown` defaulting like the hold timeout: `cfg.hosts?.unknown ?? (interactive ? 'ask' : 'deny')`; `trust` is handled by `run()`.
   - Start line (stderr, after the sandbox line): `hosts: <A> allowed, <D> denied in config; other hosts <ask on first contact | are refused (no terminal) | pass (trust)>`.
   - End line (after `done exit N`), only when non-empty: `hosts allowed this run (add to hosts.allow): ["a.com","b.com"]` and `hosts refused (not in hosts.allow): ["c.com"]`, from `result.hosts`; with `--json` one `{ ev: 'hosts', allowed, refused }` line instead.
2. **Prompt** (`src/prompt.js`): rule `flags.newHost` reads as a host new in this run, answer allow = for this run; shows host, method and the URL path and query cut to 200 characters plus its full length (`… (1834 chars)`), all through `safe()`. The non-terminal `ask ...` line and `sbx pending` show the same cap.
3. **Docs** (Part B may edit docs): `docs/wiki/guide.md` config table row for `hosts` and a short "First contact" section with a copy-paste starter `hosts.allow` (npm registry, GitHub and its content hosts, pypi; mark it a starting point, not a default); `barebox.context.md` config section; PRD section 10: the GET-data and DNS-before-gate gaps now say what M14 closes (hosts you never chose, in `ask`/`auto`) and what stays open (data to a host you allowed, `trust`), never "closed"; CHANGELOG `[Unreleased]` entry under Added/Security.

### Part B tests (red then green, as Part A)

- B1 cli: start line for each of the three tails; end line lists allowed and refused; `--json` gives the `hosts` event; no line when both are empty.
- B2 cli without a terminal: an unknown host is refused at once (no 180 s wait), listed on the end line.
- B3 prompt: `flags.newHost` wording; a 1000-char query is cut to 200 with its length; an escape sequence in the URL is neutralised by `safe()`.
- B4 the full suite, typecheck, build:types, check:primitives, as Part A.

## How the orchestrator verifies

- Part A: reruns `test/hosts.test.mjs` in a real shell (socket tests do not count from the agent sandbox), then mutations in a scratch copy with every changed src file replaced: (1) the `handleRequest` decision moved after `checkUpstream` (A2 red); (2) `rememberHost` deny dropped (A3 red); (3) the `hostAsks` lookup removed (A4 red); (4) exempt list emptied (A6 red); (5) the timeout deny remembered (A3 red). Then `npm test` 3x in a real shell, 0 fail 0 skip, on a quiet machine with peers told the UTC window.
- Part B: same, plus a real `sbx run` of Claude Code in `auto` (asks for new hosts, end line printed) and one with no terminal (refused at once), reading `gate.jsonl` for the `net.host` and `ev: 'host'` lines.
