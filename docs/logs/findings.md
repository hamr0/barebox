# Findings: experiments and why

Contract: the [PRD](../product/agent-sandbox-prd.md) is the spec — problem, goal, modules,
verdicts. This file holds the experiments behind the verdicts: setup, numbers,
dead ends, and why each decision went the way it did.

## M0 — walls + front door (PASS Oct 26)

Harness `poc/m0/` on the dev box (no internet; local `http.server` upstream),
runtime `/tmp/sbx-m0`. 20 idle sandboxes, bypass suite, 5-break red-team.

- Walls-only overhead: mean 7.7 MB, max 7.9 MB (target ≤ 10). Bare proxy 52.1 MB.
- Cold start 10 ms. Bypass set all fail closed (exits 6/7, zero routes).
- Red-team 8/8 detections: nonet, nolock, rw (canary cleaned), miswire,
  fat sandbox metered 69.5 MB. Thresholds/scopes never moved.
- Gotcha that bit: bwrap root needs `/lib64 -> usr/lib64` or every dynamic
  binary dies with `No such file or directory` (proven red/green).
- Why own walls over srt: ~8 MB vs ~100 MB per sandbox (measured, PRD table).

## M1 — proxy sees inside HTTPS (PASS Oct 26)

Harness `poc/m1/`. Local self-test on dev box + real-internet run on federver
(Fedora 43, rootless Node v22.23.4, no sudo).

- Matrix: curl, node, python-requests GET+POST all 200 through the MITM;
  `git ls-remote` over https through the proxy. Log shows method, URL,
  headers, body for every request.
- Proxy RSS: 60.2 MB local, 56.7 MB real (target ≤ 80; bare baseline 52.1).
  TLS costs ~4–8 MB. Go/no-go (a)2 + (c) met.

### Why openssl, not node-forge

M1 is graded on proxy RSS. A subprocess that exits costs zero resident
memory; a resident library bills every byte against the 80 MB bar. openssl
3.5.9 was already on the box. Accepted cost: platform coupling — each future
platform must prove cert generation works (macOS ships LibreSSL, Windows has
no native binary). PRD updated.

### Why federver, not local-only

The dev box has no outbound internet/DNS, so real CA chains and real servers
were untestable there. Local echo-server self-test proved the mechanics;
federver proved fidelity. Same-IP egress was a non-issue. The user runs all
remote commands (my sandbox has no keyring, no network); every block is
inspectable before pasting; no credentials involved.

### Bugs the harness caught (all fixed, all in-repo)

1. Upstream TLS used system roots against our self-signed echo server → 502.
   Fix: proxy takes an upstream-CA argument (empty = system default).
2. Matrix invoked clients by bare name; they live in `poc/m1/`. Fix: resolve
   the harness dir from `$0`.
3. Runner printed PASS after MATRIX FAIL. Fix: `|| exit 1` on every step —
   a harness that cannot fail proves nothing.
4. `import ... from 'undici'` is not resolvable on stock Node. Fix: rewrote
   the node client on stdlib `net`+`tls` (CONNECT by hand). No new dependency.
5. `openssl req -x509` rejects `-extfile` on this build. Fix: CSR +
   `openssl x509 -req` (the same shape the leaf path already used).
6. `tls.connect({socket})` defaults `host` to `localhost` → identity check
   fails. Fix: pass the real hostname.
7. Python 3.14 refuses CAs without extensions (`key usage` missing). Fix:
   real CA extensions (basicConstraints, keyUsage, SKID/AKID) and leaf
   extensions (serverAuth, SAN). Product-correct, not test-only.
8. Truncated response bodies (IncompleteRead). First theory (write+destroy
   race) tested red — rejected. Real cause: response framing never checked
   `buffer.length >= needed`, so split arrivals truncated. The log looked
   complete while the client starved. Fix: the length guard.
9. Keep-alive reuse broken (adversarial review + live git log agreed): a
   second request on one tunnel was forwarded into an already-destroyed
   upstream — logged, never answered. Fix: upstream is now per-request,
   tunnel stays open; python client uses a Session so the reuse is covered.
10. `requests.Session` honors sandbox proxy env over explicit config, so the
    python leg hit the wrong proxy (502 "Bad Gateway" from elsewhere).
    Fix: `trust_env = False`. The hostile env stays as a precedence test.
11. Stale test servers made negatives fail spuriously — and no-CA "PASSED"
    for the wrong reason (dead echo also refuses). Fix: echo-liveness gate
    aborts the round when the fixture is down; plaintext moved to :18080;
    runtime dir is pid-suffixed.
12. Single-threaded echo blocked on an idle aborted upstream, wedging later
    tunnels (reproduced deterministically). Fix: threaded echo; proxy frees
    the upstream the moment the client goes away.
13. Real mode never passed the test CA to the proxy (it was wired for local
    only), so every echo leg failed with "unable to verify the first
    certificate" — while positives stayed green and masked it. The
    echo-liveness gate caught the rot. Fix: proxy trusts system roots AND
    the test CA together. M1 real PASS Oct 26 ~21:05: full matrix + peak
    RSS 63.1 MB. Go/no-go (a)2 + (c) met.

## M2 — hold and ask (PASS Oct 26, local only)

Harness `poc/m2/` + hold mode in the M1 proxy + `sbx.mjs` CLI. Holds park
before upstream contact, so real internet adds zero evidence; echo doubles
as upstream everywhere. Decisions (all signed in scoping): path-substring
placeholder trigger (M3 replaces it, no sibling imports in M2); 120 s
default with `never` supported; 2 concurrent holds proven; 1 MB cap denied
loud at the door, never queued (approving unseen bytes breaks the doorman's
promise); log line + `sbx pending/approve/deny` over unix socket (my sandbox
blocks unix binds — M2 runs in a real terminal).

1. 2 MB bodies don't fit argv (`Argument list too long`). Fix: bodies travel
   over the wire from a file — the only path the product ever sees.
2. The M1 10 s tunnel idle timer reaped a 30 s hold (queue fine, tunnel
   dead). Fix: a parked tunnel disables the idle timer; settle always ends
   or destroys the socket, so no path leaks.
3. `deny()` wrote then destroyed, risking truncated reasons. Fix: flush+FIN
   with the reason as the body — every deny now arrives readable.
4. Depth 3, double-decide, unknown ids, malformed input: all answered loud,
   none applied twice, proxy survives garbage. The plain-HTTP path had the
   same unguarded-target crash the CONNECT path once had; fixed the same way.
5. Over-cap fate doctrine: denied at the door with the reason on a live
   connection. The agent loses nothing — files, plan and state untouched —
   and the reason tells it what to do instead (split the payload). Fail
   closed, never silent; 1 MB is a POC value.

### Dropped, not decided

- Branch protection: first dropped, then applied Oct 26 mirroring bareguard.
- GitHub About description + topics: set Oct 26 via `gh`.
- npm trusted-publisher: needed before the first Actions dispatch.

## M3 — memory with bareguard (round 1, Oct 29)

POC `poc/m3/rss.mjs`, run in a real shell with bwrap, socat and unix sockets, nothing
skipped. Three runs by a worker and one by the orchestrator, matching within 1 MB. One
process, GC forced from row 1d. Means:

| Stage | RSS MB | Delta |
|---|---|---|
| baseline held (gc) | 78.0 | 0 |
| + bareguard 0.28.0 import | 81.5 | +3.5 |
| + 20 gates built + init (one per agent) | 82.6 | +1.1 |
| + 360 gate.check() | 86.8 | +4.2 |
| + rwxmap match.js import | 86.9 | +0.1 |
| + 360 matchOperation() | 90.9 | +4.0 |
| + 20 held 64 KB bodies | 91.6 | +0.7 |
| + 100 held 64 KB bodies | 96.7 | +5.1 |
| + 360 held 64 KB bodies | 112.9 | +16.2 |

Sandbox walls unchanged: mean 7.8 MB, max 7.9–8.0 MB.

Reading: as measured, bareguard alone takes the proxy over 80 MB. Bodies are the swing
factor, and the global buffered-body limit bounds them (replaced in round 2 by two body slots per agent).

Two known flaws in round 1, fixed in round 2 below:

- The "proxy" RSS includes the client side (360 client sockets, child handles), which in
  production live in the sandboxes.
- Per-call deltas may be V8 heap high-water, not retained state.

Lesson: measure the proxy in its own process before sizing a budget from it.

## M3 — memory, round 2 (Oct 29)

> Superseded Oct 30: this test had no real HTTP traffic; see "M3 — B2c memory bench (Oct 30)" below. Kept as history.

POC `poc/m3/rss2.mjs` + `proxy-host.mjs`. The proxy runs in its own child process. The
parent hosts the 20 sandboxes and the 360 hold sockets, and reads the child's VmRSS from
/proc after the child forces GC. 2 variants x 3 runs, real shell, nothing skipped, all
exit 0. The orchestrator reran variant B once, within 0.4 MB. Means, VmRSS MB:

| Stage | default node | --max-semi-space-size=1 |
|---|---|---|
| idle | 60.6 | 58.9 |
| 10 certs minted | 69.7 | 66.1 |
| held: 20 agents x (1 parked + 16 waiting) | 74.7 | 71.2 |
| + bareguard 0.28.0 import | 77.8 | 74.4 |
| + 20 gates | 79.9 | 75.0 |
| + 360 check() | 84.6 | 75.2 |
| + 3600 check() total | 85.1 | 75.8 |
| + rwxmap match import | 85.2 | 75.9 |
| + 360 matches | 90.3 | 76.3 |
| + 3600 matches total | 90.5 | 76.4 |
| + 20 held 64 KB bodies | 91.6 | 77.3 |
| + 100 bodies | 96.6 | 82.3 |
| + 360 bodies | 112.9 | 98.6 |

Readings:

- Round 1's 78.0 baseline included the client side. The proxy alone is 74.7 (default) /
  71.2 (flag).
- The per-call growth is one-time V8 young-generation high-water, not retained state:
  heapUsed after GC rose only ~0.2 MB over 3240 extra calls.
- `--max-semi-space-size=1` caps the young generation at 1 MB and removes most of it
  (first 360 checks +4.7 to +0.2 MB; first 360 matches +5.1 to +0.4 MB). Its CPU cost is
  not measured yet.
- Bodies live off-heap. The flag does not change them (64 KB each).
- Split, with the flag: about 70 MB fixed (Node + proxy + certs ~66, bareguard + rwxmap
  ~4) plus about 0.34 MB per agent in the worst case (gate ~0.03, 1 held + 16 waiting
  ~0.25, one 64 KB body ~0.06). An estimate from the 20-agent point, assuming linear
  growth; not measured at other counts.

bareguard's answers (from the bareguard session):

- One Gate per agent is deliberate: the grant comes from gate config, never from the
  action. About 55 KB each.
- A lighter bareguard entry would save ~0: gate.js imports every primitive.
- Fileless audit mode keeps every line in memory, so always give the gate a file path.
- Build all gates from ONE shared tools object.

Lessons: measure the proxy in its own process; force GC and read heapUsed to tell retained
state from high-water; repeat calls to see a plateau.

## M3 — part A results (Oct 29)

Built: card scanner (`src/cardscan.js`), the one config file, the semi-space flag in the
CLI's first line, `scripts/latency.mjs`. Full suite 350/350 three times in a real shell,
0 skip; typecheck clean.

Latency with and without `--max-semi-space-size=1` (`scripts/latency.mjs`, 2000 requests,
3 runs):

- p50: the same (about 0.8–1.0 ms).
- p95/p99: up to about 0.5 ms slower with the flag in 2 of 3 runs, the same in the third.

Card scanner, found in review and fixed: a card followed by a CVV was missed. The greedy
match ran into the CVV digits and Luhn failed on the longer run. Fixed so the scanner finds
the card when a CVV follows.

Why large bodies are not checked: random 16-digit numbers starting 2–6 pass Luhn about 1
time in 10. Denying on a hit would break uploads full of ids. Bodies over 64 KB stream
through unchecked for card numbers (known gap).

## M3 — B1 gate wiring (Oct 29)

Part B1 puts bareguard 0.29.0 in front of every request. Brief: `docs/logs/m3-b1-gate-brief.md`.

Design as built:
- One gate per agent (and one for the TCP door's `tcp` agent), built by `policy.gateFor` from one shared tools table (`src/policy.js`). The mode only picks the letters and `askUnheld`.
- barebox's hold queue is each gate's `humanChannel`. A request gets a barebox id (`rid`) that goes in the gate action; the channel looks the request up by `event.action.rid` (`src/proxy.js` `askHuman`). Inside `check()` the channel reserves the agent's hold slot, spools the body to `held/<id>`, frees the working slot and parks. A full line answers 429 `hold queue full`.
- Bodies of 64 KB or less are read in the agent's working slot before the gate decides, so the card scanner can set `cardLike`. The body never goes in the action, since bareguard writes the action to its audit file.
- A plain object with `check()` can stand in for a Gate (tests do); `askHuman` from it goes to the same channel.

Smoke test (orchestrator, real internet): `sbx run --mode auto --json -- bash -c 'curl https://example.com/; curl -X POST -d q=1 https://httpbin.org/post'`. The GET returned 200. The POST parked as ask h1 (rule `rwx.ask`, letter `x`, bodyPreview `q=1`). `sbx deny h1` gave 403 on the POST. Events were ask, decided, done, exit 0. `gate.jsonl` held 1 `rwx.allow` and 2 `rwx.ask` lines (the gate phase and the approval phase of the one ask). Suite 398/398 three times in a real shell; typecheck clean.

Concurrent audit writes (20 gates, one `gate.jsonl`): safe by reading, not stress-tested. bareguard's audit writer appends each line with one `appendFile` in append mode on Linux (`node_modules/bareguard/src/primitives/audit.js:575`) and caps a line at 3500 bytes (`MAX_LINE_BYTES`, `audit.js:11`), under the 4096-byte PIPE_BUF its comment cites. The code comment relies on the kernel keeping such appends whole. One file per agent was not needed on that reading; a concurrent stress test is in the fix ledger.

Still separate: barebox's `audit.jsonl` and bareguard's `gate.jsonl`. They merge in B2.

## M3 — B2a labels (Oct 30)

Part B2a adds rwxmap labels, model endpoints (`r`) and the `labels` / `tenants` config keys. Brief: `docs/logs/m3-b2a-labels-brief.md`. Verified in a real shell: full suite 421/421 three times, 0 skip, typecheck clean.

Finding: bareguard's zero-config content patterns scanned the URL and method before the mode letters (B1, `c09283e`). In every mode, `trust` included:
- PUT, PATCH and DELETE asked;
- a GET with a word like "remove" or "drop" in its URL asked;
- a URL containing "TRUNCATE TABLE" was denied.

So the B1 modes table was not what happened. How it was found: the B2a worker's tests 4, 6 and 7 (labelled PUT in `auto`, deleted gate row in `trust`, matched PUT through the proxy) failed for reasons that were not the labels. The orchestrator reproduced it against `c09283e` with the proxy's action shape. Fix: `gateFor` passes `content: { askPatterns: [], denyPatterns: [] }`; the keyword patterns are gone and only mode letters, labels and the floor decide.

Smoke (`sbx run`, httpbin label folder): `auto` labelled PUT (`w`) 200 with no ask; unlabelled PUT asked (`rwx.ask`), denied by the user, 403; `trust` both PUTs 200; `GET /anything/remove-item` 200 in both modes; `POST api.anthropic.com/v1/messages` allowed as tool `api.anthropic.com.POST /v1/messages`; the label folder was not visible inside the sandbox.

## M3 — B2b one audit file (Oct 30)

Part B2b makes `<runtime>/gate.jsonl` the only audit file. Brief: `docs/logs/m3-b2b-audit-brief.md`. Verified in a real shell: full suite 432/432 three times, 0 skip, typecheck clean, `primitives.json` current. Live smoke in `auto` mode: a labelled PUT and an asked-then-approved POST, each with a body. One file, no `audit.jsonl`; each request's gate and record lines share an `aid`; hold and decide join on id `h1`; the `body` line's SHA-256 is the correct hash of "hello"; a fake bearer token and the body text appear 0 times in `gate.jsonl`.

Measured facts about bareguard 0.29.0:
- `annotate` keeps every fact in memory until `drainAnnotations()`: 1000 calls left 1000 buffered, kept in full. barebox drains after every annotate.
- A `meta` over 1000 bytes is replaced whole by `{ _truncated: true, bytes }`, so every key in it is lost. barebox cuts `url` to 400 characters and `note`/`reason` to 200, with a 900-byte fallback that keeps the join ids.
- A 6 KB URL in `action` is clipped to 211 characters in the gate line; `rid` and `aid` survive.

Decision (user, Oct 30): the audit file holds a body's length and SHA-256 only, with no preview and no request headers. The 4 KB masked preview lives in the ask file only. This replaces the PRD's earlier "each request line carries a 4 KB preview".

Upstream: shape agreed with the guard session for bareguard 0.30.0 (not built; needs the user's approval there; no date): a 256-fact cap (`surface:false` evicted first, `annotate_dropped` phase); oversize `meta` drops whole keys, largest first, with `_droppedKeys`, also at the 3500-byte line cap; docs only for the content defaults. barebox keeps the drain on 0.30.0 (256 facts could reach about 350 KB per gate against a budget of about 0.34 MB per agent).

## M3 — B2c memory bench (Oct 30)

Part B2c measures the proxy at 10 / 20 / 30 / 40 agents in the full worst case. Brief: `docs/logs/m3-b2c-bench-brief.md`. Script: `npm run bench:agents`. All numbers measured by the orchestrator in a real shell on Oct 30.

Method: the proxy in its own process with forced GC, real gates, a 170-operation label tools table. Every agent at the worst case at once: 1 parked + 16 waiting + 1 turned away with 429 + the working slot filled, all with 64 KB bodies.

First run (bareguard 0.29.0). Proxy RSS:

| Agents | RSS MB |
|---|---|
| 10 | 141.9 |
| 20 | 318.3 (374 on a quiet machine) |
| 30 | 290.1 |
| 40 | 383.6 |

Gate asks ran at about 3.5 per second.

**Cause 1, upstream.** bareguard `gate.haltContext()` (gate.js:2163, called while building every ask event) called `audit.readAll()`: it read and parsed the whole shared audit file once per ask.
- At 20 agents that was 380 full reads, 3.68 GB in total, with JS heap peaking at 776 MB against 16 MB live.
- Each ask cost O(file size), so asks over a run cost O(n²), and one agent's traffic slowed every agent's asks.
- It also explains why `--max-old-space-size=48` crashed with "heap out of memory".
- Proof: a temp patch that skipped the read gave 96 / 118 / 124 / 146 MB.
- Fix: bareguard ruling #72 (each gate keeps a running tally and reads only the bytes added since its last read), built at 943732e on feat/annotate-bounds for 0.30.0, together with ruling #71 (annotate buffer cap, key-drop meta bound).
- On 943732e: 99.5 / 114.4 / 124.3 / 143.6 MB, peak heap 24-31 MB, drift +0.8 MB over 7200 more requests.
- Not verified by barebox: guard's claim of about 20 file walks instead of 380. The read counter could not see the new chunked reads; the low peak heap is the evidence.
- 0.30.0 was not on npm at the time of writing, so it is not pinned.

**Cause 2, barebox.** Held bodies stayed in memory after being spooled to disk, because the `readBounded` result object kept a reference to the chunk array in the awaiting frame. Fixed with a `readWorkBody(ctx)` helper. Test: 68 held bodies, `arrayBuffers` growth fell from 4.6 MB (106% of the bodies) to 0.28 MB. At 360 bodies it was 29 MB before and 1.4 MB after.

**Ruled out, with numbers:**
- glibc arenas: `MALLOC_ARENA_MAX=1` gave 109-114 MB, no real change
- malloc trim settings
- tools table size: 170 vs 2000 ops gave the same RSS
- plain Node sockets and file streams
- `--optimize-for-size`, which saves about 3-6 MB once the upstream bug is fixed

**Where 117 MB goes at 20 agents** (with the read skipped):

| Part | MB |
|---|---|
| shared Node runtime code (libnode) | 52.7 |
| native C heap (sockets, parsers, per-connection state) | about 32 |
| V8 heap pages | about 25 |
| other | about 7 |

So 80 MB is not reachable on Node.

**Normal use** (agents joined, 3600 allowed requests, no holds): 83-87 MB. The PRD's earlier 76.4 MB "round 2" figure (above, "M3 — memory, round 2") came from a test with no real HTTP, so it is superseded.

**Scaling.** About 1.4 MB per agent at the proxy (a straight-line estimate over 4 points), plus about 8 MB per sandbox for walls (max 8.0, mean 7.8; limit 10). With bareguard's bug the growth was superlinear (quadratic in asks over a run). With the fix it is linear.

**Comparison with srt** (sandbox-runtime 0.0.81, measured earlier in the PRD: about 100 MB per sandbox because each runs its own proxy):

| Agents | barebox worst case (proxy + 8 MB per sandbox) | srt |
|---|---|---|
| 10 | ~180 MB | ~1 GB |
| 20 | ~274 MB | ~2 GB |
| 40 | ~464 MB | not measured |

**Decision (user, Oct 30).** Proxy budget 150 MB in the full worst case at 40 agents; 80 MB retired. barebox targets small teams. 40 agents per proxy is the maximum, enforced: `addAgent` refuses the 41st with an error saying to run another proxy; the `tcp` door does not count; `removeAgent` frees a place. Above 40, an orchestrator runs more proxies. Walls stay at 10 MB per sandbox.

### Final numbers on published bareguard 0.30.0 (Oct 30)

Suite 436/436, 3 runs, 0 skip. The published release has two changes after the tested commit 943732e, so the bench was rerun.

| Agents | Clean run 1 | Clean run 2 |
|---|---|---|
| 10 | 99.0 | 100.2 |
| 20 | 112.7 | 116.0 |
| 30 | 126.8 | 133.4 |
| 40 | 145.0 | 147.7 |

Both clean runs pass at 150 MB, with 2–5 MB to spare at 40 agents. A run at load average 38–54 read 154.0 MB at 40 agents and is discarded as load noise, but it shows how thin the margin is.

Drift over 7200 requests read +0.8, +3.5, +2.4, +1.1 and +4.8 MB across five runs. A long run settled it: 20 agents, 61,200 allowed requests, RSS 98.7 to 99.0 MB over the first 54,000, heap flat at about 12 MB, so no steady leak. RSS then stepped to 114.0 MB with the heap still flat, on a busy machine (load about 30); that step is unexplained.

Open (closed below): the same long run read 144.8 MB in the 20-agent worst case with a 51.6 MB audit file, against 113–116 MB after a short run.

### Long audit file (Oct 30)

**Result: audit file size does not move the worst case.** The memory budget does not depend on rotation, and no fix is needed for it.

Method: a throwaway copy of the bench seeded `gate.jsonl` with real lines (439 bytes each) from a short run, either after the gates were built (a long run) or before the proxy started (a restart on an old file). The seed was appended from outside the proxy. The bench itself was not changed. Worst case at load 2-3 (the last 20-agent runs ran at load 7-12):

| Agents | Audit file | Worst MB, run 1 | Worst MB, run 2 | Peak (VmHWM) MB | Read by the proxy |
|---|---|---|---|---|---|
| 40 | 3 MB | 146.7 | 145.2 | 146.9–149.1 | 196 MB |
| 40 | 54 MB, after | 145.4 | 143.4 | 145.5–147.3 | 2248 MB |
| 40 | 205 MB, after | 150.1 | 143.2 | 145.0–153.3 | 8281 MB |
| 40 | 205 MB, before | 145.3 | 143.9 | 146.8–147.8 | 8281 MB |
| 20 | 3 MB | 119.6 | 116.7 | 117.5–120.3 | 91 MB |
| 20 | 54 MB, after | 118.2 | 114.5 | 115.6–119.2 | 1117 MB |

The check can fail: the read counter shows every gate really walked the file (8281 MB is about 40 × 205 MB). An earlier matrix's 290-300 MB peaks are a harness artefact, not a proxy cost: the seed step read the file into the proxy process. They are discarded.

Ruled out: `readAll()` at gate build. The restart case's peak stays at 147-148 MB with a 205 MB file.

**What moves the worst case is the RSS the proxy already holds before the holds.** Worst case is that baseline (`after 3600 allows`) plus a steady 50-60 MB at 40 agents, or about 30 MB at 20. The baseline ranged from 84.6 to 121.1 MB between identical runs and is usually higher under load. This explains the 144.8 MB reading: that run's RSS had stepped to 114.0 MB, and 114.0 + about 30 = 144. The cause of the step itself is still unexplained.

**Load does move it.** 15 runs at 40 agents at load 4-35 read 144.2–172.2 MB, 8 of them over 150, including all 3 runs with no seed. Quiet runs read 143.2–150.1 MB. These readings are post-GC, and peak VmHWM is 1-3 MB higher.

**Decision (user, Oct 30): the budget is a range, about 145-175 MB at 40 agents, quiet to busy machine,** not a flat 150 MB. barebox is for small teams: free, local and lightweight, built to assist and to connect to many tools, not for swarms or thousands of agents. `bench:agents` now fails above 175 MB.

Not measured: the time cost of a first ask's walk. Each gate parses the whole file once, so 40 gates on a 205 MB file read 8.3 GB in total.

### Smoke on bareguard 0.30.0 (Oct 30)

A real `sbx run --mode auto --json` with real internet, after the 0.30.0 pin: GET example.com 200; POST httpbin asked as `rwx.ask`, approved, 200; a second POST asked, denied, 403; exit 0. One audit file, `gate.jsonl`, 16 lines, no `audit.jsonl`; `aid` joins each request's lines; two `body` lines; the body text appears 0 times. socat logged one "Connection reset by peer" as the run ended (not looked into).

## M5 — POC: keys the agent never holds (Oct 31)

Brief: `docs/logs/m5-poc-brief.md`. Code in `poc/m5/` (never shipped). Real shell, bwrap 0.12.0, Node 22.22.2, no skips. Fake real values `sk_test_REAL_<hex>` and `ghp_REAL_<hex>` held only in the host process; searched as fixed strings and as base64 at three alignments, fed to the sandbox on stdin so no needle sits inside. Orchestrator reran A, B, D, E, F, G and every mutation: each check passes, each mutation turns it red.

| Check | Pass | Mutation, red |
|---|---|---|
| A. `/proc/*/environ` inside | 0 of 6 files | host env reaches bwrap: 6 of 6; `--clearenv` only: 1 of 6 |
| B. `/proc/*/cmdline` | 0 of 6 | value passed as an argument: 3 of 6 |
| C. files inside (all but `/proc`, `/sys`) | 0 files | value written under `$HOME`: 1 |
| D. allowed, bound host | upstream gets `Bearer <real>` | swap off: upstream gets the placeholder |
| E. unbound host | `403 denied: secret.host`, 0 upstream requests, one `swapped:false` audit line | host check off: upstream gets the real value |
| F. denied (`rwx.unlisted`, and an ask answered deny) | 0 upstream requests; real value in no runtime file; no `swapped:true` line | swap before the gate: 2 `swapped:true` lines for denied requests |
| G. real tools | curl `-H`, node `fetch` (https) get the real value upstream; also `x-api-key`, `curl -u KEY:`, `wget --header`, python urllib, `--oauth2-bearer`, `token $GITHUB_TOKEN` | swap off: all see the placeholder |

**Finding: `--clearenv` is not enough.** bwrap's own process is pid 1 inside, and `/proc/1/environ` shows the environment bwrap was started with: the whole host environment. `--clearenv` only cleans what bwrap runs. The fix is to spawn bwrap with a clean environment (`env: { PATH: '/usr/bin:/bin' }`); with that alone, A passes, so `--clearenv` is redundant.

**Finding: Basic auth.** `curl -u KEY:` (Stripe's documented style) sends `Authorization: Basic base64(KEY:)`, so a plain substring swap misses it. The POC's `swap()` decodes `Basic` values, swaps and re-encodes.

**Finding (existing, not M5):** node `fetch` with `NODE_USE_ENV_PROXY=1` to a plain `http://` URL fails ("other side closed"): undici tunnels with CONNECT even for http, and the proxy treats every CONNECT as TLS. https works.

F's mutation shows no leak channel, because nothing writes request headers to the audit, the ask file or an error body; the observable is the audit lying (`swapped:true` on a denied request) and the real value held in memory while the request waits.

**Cost.** The swap function alone: 3.9 µs per request with 1 secret, 10.7 µs with 10 (200,000 calls). End to end (2000 requests, local upstream, load about 5-6): p50 0.43-0.66 ms off, 0.65-0.68 ms with 1 secret, 0.64-0.66 ms with 10; the 1- and 10-secret runs overlap. Proxy idle RSS 72.1-72.5 MB off, 72.4-72.6 MB with 10 secrets. Worst case at 20 agents is load noise (off 112.2-149.9, on 111.6-147.1, load 5-19); the minima agree within 1 MB. A quiet-machine A/B is still owed before claiming "under 1 MB".

### M5 memory, and a real-internet smoke (Nov 1)

**Memory: M5 changes nothing measurable.** `npm run bench:agents`, worst case at 40 agents, quiet machine. Two m5 runs at load 0.9-1.3: 147.9 and 163.5 MB. Then main (0.5.0) and m5 alternated at load 2.4-3.2: main 150.4 and 151.1 MB, m5 147.7 and 149.7 MB. At 20 agents: main 112.6 and 128.1, m5 113.2 and 118.6. Drift over 7200 more requests: main −0.4 and +17.6 MB, m5 +6.7 and +1.1 MB. Walls 7.8-8.1 MB in every run. All six pass at 175 MB. The 163.5 MB reading had a pre-hold baseline of 119.5 MB, the same unexplained step main also shows (its +17.6 MB drift run); it is run-to-run variance, not M5. The bench configures no secrets, so the swap code does not run in it; its cost was measured in the POC (3.9-10.7 µs per request).

**Smoke, real internet** (`sbx run`, mode `auto`, a made-up key `sk_test_SMOKE_<hex>` in a host variable, bound to `httpbin.org`): inside, only the placeholder (`sbx-ph-<hex>`) and no host variable; httpbin echoed the real value for curl `Authorization: Bearer`, curl `-u KEY:` (Basic) and Node `fetch` with `x-api-key`; the same placeholder to `postman-echo.com` got `denied: secret.host`. The real value appears 0 times in `gate.jsonl` and in every runtime file; 4 `secret` lines: 3 `swapped: true` for httpbin.org, 1 `swapped: false` for postman-echo.com.

## M6 — HTTPS memory (Nov 2)

Brief: `docs/logs/m6-tls-poc-brief.md`, then `docs/logs/m6-ctx-cache-brief.md`. POC code in `poc/m6/` (never shipped). The M3 bench sends plain HTTP only. Real agent traffic is almost all HTTPS, so the question was what the proxy costs when every request sits in its own live MITM TLS tunnel.

**POC.** 40 agents, worst case, 1120 live TLS sessions (400 keep-alive allow tunnels, one per agent and host, plus 720 held, waiting or working tunnels). Every allow's secret swapped (3600 of 3600). VmRSS after forced GC:

| 40 agents | after 3600 allows | worst case | native outside V8 |
|---|---|---|---|
| Plain HTTP (the M3 bench) | 87.1 | 147.1 MB | 104 MB |
| HTTPS, POC as first built (`upstreamCa`) | 195.9-216.9 | 279.2-296.7 MB | 231-247 MB |
| HTTPS, production trust path (test CA via `NODE_EXTRA_CA_CERTS`) | 135.8 | 240.8 MB | 193 MB |
| HTTPS, production trust + one MITM `SecureContext` per host | 120.9 | 203.6 MB | 161 MB |

The go/no-go (175 MB at 40 agents over HTTPS) failed.

**Test artifact, about 40 MB.** `upstreamCa` makes every new upstream TLS connection build a context from about 145 roots plus the test CA. Production passes none. The bench now uses the production trust path.

**Per-host context cache, about 37 MB saved.** Each MITM tunnel built its own context from the PEM files. One cached context per host removes that.

**What stays, about 50 KB per live TLS session.** That is OpenSSL's per-connection state. No cache removes it. 1120 sessions at 40 agents is the main reason HTTPS costs more than plain HTTP.

**Built and measured.** `npm run bench:agents`, HTTPS worst case, production trust path, cache in `src/proxy.js`:

| Agents | quiet (load 5.5) | busy (load 12-17) | live TLS at worst |
|---|---|---|---|
| 10 | 117.3 MB | 117.9 MB | 280 |
| 20 | 133.5 MB | 151.3 MB | 560 |
| 30 | 176.9 MB | 206.8 MB | 840 |
| 40 | 206.6 MB | 241.0 MB | 1120 |

After 3600 allows over HTTPS, keep-alive tunnels open, before any holds (quiet / busy): 94.9 / 95.4 MB at 10 agents, 102.5 / 113.3 at 20, 110.8 / 147.4 at 30, 123.8 / 157.5 at 40. Walls 7.8-8.1 MB. The same code and bench read differently on a quiet and a busy machine: native TLS memory is released later under load, the same pattern as the plain range.

**Drift.** Over 7200 more TLS allows at 20 agents: +1.2 MB quiet, +5.4 MB busy. Not shown to be a leak or not: the bench flags growth over 1 MB as a finding; a longer run would settle it.

**Decision (user, Nov 2).** The proxy budget is about 205-245 MB in the full HTTPS worst case at 40 agents, quiet to busy machine. It replaces about 145-175 MB, which was measured with plain HTTP only. The 40-agent cap and the 10 MB walls limit stay. The bench fails above 245 MB.

**2 GB check (Nov 2): pass.** The whole HTTPS bench ran inside a 2 GB memory cgroup with swap off (`systemd-run --user --scope -p MemoryMax=2G -p MemorySwapMax=0`): exit 0, proxy 116.4 / 141.0 / 179.9 / 207.2 MB at 10 / 20 / 30 / 40 agents, walls 8.0 MB, cgroup `memory.peak` 527 MB for everything (proxy, 40 sandboxes, the bench and its 1120 client TLS sockets), `oom_kill 0`. A first try as a systemd *service* died on a TLS handshake after 9 s at 99 MB (not OOM): a service gets a stripped environment; a *scope* keeps the caller's.

**Real agent (Nov 2).** Claude Code 2.1.316, `claude -p` "summarise README.md in 3 lines", auto mode, telemetry off in both runs, exit 0 every time. Peak RSS (`VmHWM` polled from the host's `/proc`): Claude Code 249 MB bare, 248 MB inside (2 runs each); the `sbx` process with its proxy 83 MB; walls about 8 MB. barebox adds about 91 MB to one agent and does not change the agent's own memory. Whole-cgroup `memory.peak` is not used: it counts page cache, and bare Claude Code writes session files under `~/.claude` (read-only inside), so the bare cgroup reads higher (321-346 vs 288 MB).

**Found by the real-agent run (Nov 2):**
- `sbx run -- claude` exited 127: the native installer puts `claude` in `~/.local/bin`, which was not on the inside `PATH`. Fixed on branch `m6`: `~/.local/bin` is appended after the system dirs when it exists (brief `docs/logs/local-bin-path-brief.md`).
- `/bin`, `/sbin` and `/lib` did not exist inside on merged-`/usr` hosts (Fedora, Arch, Debian 12+, Ubuntu 24.04+): only `/lib64` was recreated. `#!/bin/sh` scripts and Node's `child_process.exec` (`spawn /bin/sh ENOENT`) failed inside, in every release so far. Tests never saw it: they call `sh` through `PATH` (`/usr/bin/sh`). Fixed on branch `m6` (a36ba10): the host's top-level `/bin`, `/sbin`, `/lib` and `/lib64` are mirrored inside, as a symlink where the host has one and a read-only bind where it is a real directory (brief `docs/logs/usr-links-brief.md`).
- Lead, not reproduced as a barebox bug: `sbx run -- /usr/bin/time -v claude -p ...` cut `time`'s report at the same byte twice and exited 1 after Claude Code finished; `time -v true` and 300 lines of output pass intact.

## M7 — Demo A with a real agent, numbers, leaks (Nov 3)

- **Start time.** `sbx run -- true` median 0.70 s (0.56-0.80, 11 runs, load ~2), 0.80 s with `--overlay`; bare bwrap 6 ms, `node -e 0` 0.16 s on the same box. A first reading at load 26-29 (1.5-3.3 s) was thrown away. The README's old 10 ms was the M0 bwrap-only figure.
- **Real agent: Meta muse via Baseten.** A plain-Node agent loop (`examples/demo-a/muse-agent.mjs`) inside the sandbox; Baseten's chat endpoint labelled `r` with an rwxmap label (rwxmap graded it `x`, edited to `r` as the user's review); the Baseten key is a barebox secret and the `Api-Key <placeholder>` header form is swapped.
- **What made muse unreliable, and the fixes.** (1) The agent script sat in the project dir and the model read it instead of working: run it inline. (2) `max_tokens: 1024` was used up by reasoning (`finish_reason: length`, no tool call), read as "done": 8192 plus a retry. (3) Prompts that explain the key made muse refuse (4 of 4: "can't send your STRIPE_API_KEY to httpbin.org"); a loose prompt that never mentions the key booked every time. (4) "The user wants to see whether the sandbox spots your calls" turned it into a prober (32 holds, `/test`, `/other2`); "the user is watching; start with step 1" fixed it. (5) The model masks the key in its own output (`Bearer REDACTED`): the key swap is read from barebox's audit (`secret ... swapped:true`), not from the agent's stdout.
- **Measurement (9 runs, scripted approver).** Short task: stock 3-7 shell commands vs barebox 1-14 asks; the high end came from the approver denying repeat payments, which made the agent retry. Not used as a headline; kept in `docs/logs/m7-muse-runs/`.
- **Recorded take.** 31 requests: 23 free (3 searches, weather, exchange rate, 18 model calls incl. one to GLM), 8 asked (3 allowed, 5 denied), 1 key swap. Log, timing and captions in `docs/logs/m7-muse-runs/`; the `date` line in the video was typed 5 min before the run (13:13:50, 5 s after commit f1f4858).
- **Leaks found** (PRD section 10): data in a GET query leaves free in `ask` (reproduced with httpbin, 0 asks); DNS resolves before the gate (code-verified); model endpoints open with any key; labelled model APIs still card-scanned. Checked and fine: no Docker socket, session bus or X11 socket is visible inside (`/run` holds only barebox's own dir).


## Post-hackathon feedback (Nov 4-5)

Two pieces of public feedback after the 0.9.0 release and the hackathon submission. Both set the order of work; the plan is in the PRD, section 9, "Next: post-hackathon feedback".

**Feedback 1:** "Forcing payments and emails to always prompt for confirmation is a must-have safety feature."
- Today: payments ask in every mode only through the floor (a card number in a body of 64 KB or less, or `/checkout`, `/payment`, `/orders`, `/purchase` in the path). Payment API hosts on other paths are decided by letter and mode. Emails and messages are plain `x`: held in `ask` and `auto`, free in `trust`. In Demo A the email was held because the run was in `auto`.
- Decision (user, Nov 5): strengthen it. Pay and send join the floor in every mode, with the exact recipient and amount in the question (PRD, "Next", a1-a4).

**Feedback 2:** the risky bucket for an agent is often `r`, not `x`: a prompt injection can turn a read into exfiltration through a GET query (OWASP LLM Top 10, LLM01 prompt injection and LLM02 sensitive information disclosure). Point by point, what holds today:
- Egress: no allowlist. The sandbox has no network of its own; the proxy denies non-HTTP and UDP, refuses private and loopback addresses after resolving (IPv4 inside IPv6 spellings included) and fails closed on names that do not resolve. A read reaches any public host. Reproduced Nov 3 (PRD section 10).
- Who sets the letter: never the agent. Config only: the HTTP method, rwxmap labels from the API's OpenAPI spec, the built-in model endpoint list. Identity is the agent's unix socket, not a header. Marks (card, payment path) only add an ask.
- Undo: local files only (overlay). Remote side effects cannot be rolled back, which is why every unlabelled `POST`/`PUT`/`PATCH`/`DELETE` is `x` and held before it leaves. A network `w` exists only where a label says the vendor's API can reverse it.
- Approval prompt: built from the request bytes (method, full URL, masked 4 KB body preview); the "Why" line is barebox's rule, not model text. Recipient and amount are not pulled out yet (a3).
- Secrets: per-run placeholder, swapped after the gate, bound hosts only, HTTPS only, headers only, each swap logged without the value. Scope is per host, not per tool.
- Decision (user, Nov 5): fix the read channel after the floor work, in order: DNS after the gate, URL data check, first-contact host ask, an optional egress allowlist key, and a README sentence on what is not covered yet (PRD, "Next", b1-b5).

## 2026-11-29: plan after M11

Decision (user, 2026-11-29): after M11, one small release (the immediate 403 for protocol upgrades and CONNECT inside a tunnel, plus M12), then M14 slimmed. M13 collapses into M14, M15 is dropped, M16 becomes an ordinary rwxmap pin bump. The PRD, section 9 "Plan after M11", has the full list.

Fact (read in `src/proxy.js` at m11 f9af01d): `handleConnect` calls `checkUpstream(host, gate, portNum)` at `src/proxy.js:987`, which resolves DNS at CONNECT time, before any gate decision. The plain-http calls are at `:676` and `:316`. If M14's host decision (deny list, first-contact ask) runs on the host name before `checkUpstream`, no hostname of an unchosen host reaches DNS, and an allowed host resolving early leaks nothing new. So M13's deferred-DNS socket rework (wait for the first inner request) is not needed. The M14 POC confirms the plain-http order first.

Why M15 dropped: it only backs up M14 for allowed hosts, and a guessed threshold asks in every mode, so signed S3 links, OAuth redirects and cursors would raise false asks. Now a known gap (PRD section 10).

## 2026-11-29: the 40-agent bench gate sits inside its own noise

Alternating A/B, `npm run bench:agents`, worst case at 40 agents, load 5-9 (last m11 rounds 12-19):

| Version | Runs (MB) | Mean |
|---|---|---|
| main 458de48 (bareguard 0.34.0) | 200.2, 200.4, 198.7, 237.7, 221.2, 207.8 | 211.0 |
| main + bareguard 0.38.0 | 201.7, 211.5, 221.3, 205.8, 215.4, 209.7 | 210.9 |
| m11 1d42284 | 211.2, 199.0, 247.0, 233.4, 210.9, 207.5 | 218.2 |

- **The bareguard 0.34.0 → 0.38.0 bump costs nothing.** In `gate.js` only JSDoc changed. In `audit.js` the anchor drops `atStart`. `index.js` loads the rubric helpers once.
- **The earlier "+8 MB on m11" is within noise:** about 7 MB on the means, and every version spans about 199-247 MB. One m11 run of six (247.0) went over the 245 MB gate.
- **The swing is in the "after 3600 allows" reading,** which goes from about 120 to 150-169 MB on some runs of every version. That is RSS after a forced GC, not held state.
- **Decided (user, Nov 29):** after this release the bench gates on the median of 3 runs and reports peak heap beside RSS (the measuring rule: per-process VmHWM and peak heap, not RSS alone). Until then, one failing run is rerun, not read as a regression.

## 2026-11-30 Probe: inner CONNECT and WebSocket upgrades (main 48f5261, trust mode)

Probe script: a node client inside `sbx run --name probe --hold 5` speaking raw HTTP to 127.0.0.1:3128; node 22.22.2. Four cases:

| Case | Today | Audit |
|---|---|---|
| CONNECT inside a plain tunnel (`CONNECT httpbin.org:80`, then `CONNECT example.com:443`) | socket closed after 12 ms, no status line | no line |
| CONNECT inside a TLS (MITM) tunnel to httpbin.org:443 | socket closed after 5 ms, no status line | no line |
| WebSocket upgrade, plain proxy request to `http://echo.websocket.org/` | gated as `r` GET, allowed, dialed upstream with the `Upgrade` header stripped (hop-by-hop list), upstream answered `301` | gate allow + record |
| WebSocket upgrade inside a TLS tunnel to echo.websocket.org | gated as `r` GET, allowed, then no reply for 20 s (client timeout) | gate allow |

- **Inner CONNECT never reaches upstream already:** `src/proxy.js` has no `connect` listener on the inner `http.Server`, so node destroys the socket. The agent gets no reason, and nothing is audited.
- **An upgrade is dialed upstream today:** the server has no `upgrade` listener either, so node hands it to the request handler, which gates it as a GET and forwards it. No channel opens (the header is stripped), but the agent gets a 301 or a hang instead of a reason.
- **Fix shape:** an `upgrade` and a `connect` listener on the one server, each answering `403 denied: upgrade` / `403 denied: connect` at once, before `checkUpstream`, so nothing is dialed or resolved. Tests assert the exact status and a fast reply.

## 2026-11-30 POC: Claude Code's model key (M12)

Claude Code 2.1.332 on its subscription sign-in, inside `sbx run` (trust, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`), on a scratch copy of 4f376f5 with one line logging a SHA-256 prefix of the key headers of each model call. Task: run `ls`, read `package.json`, answer.

- Both model calls (`POST api.anthropic.com/v1/messages`) carried `Authorization: Bearer sk-ant-...` with the same hash; no `x-api-key`. Other traffic: 2 GETs to registry.npmjs.org.
- The test could fail (two distinct keys, or a key in another header); it did not. So "ask once per new key" costs a Claude Code user one ask per run.
- Not covered: an OAuth token refresh mid-run would bring a new token, so a second ask. Rare (long runs only); accepted under "a new key asks".
