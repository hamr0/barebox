# barebox.context.md — complete adopter contract (independent quickstart)

barebox is a lightweight local sandbox for AI agents: every write undoable,
nothing leaves the machine without passing the doorman.

## Install

Requires Node >= 22.21 and Linux with unprivileged user namespaces (bwrap)
for sandboxes; the proxy and CLI run anywhere Node runs.

```bash
npm install barebox
```

`primitives.json` (shipped at package root) lists every public primitive
with its contract. Use it to pick imports; the JSDoc on each export is
the full reference.

## 60-second quickstart

```bash
npx sbx --help
```

```js
import { createProxy, launch } from "barebox";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// one sandboxed agent: walls up, front door on, locked drawers masked.
// The agent's socket must already be listening: create the front door,
// then add the agent to it.
const runtime = mkdtempSync(join(tmpdir(), "sbx-"));
const proj = mkdtempSync(join(tmpdir(), "proj-"));
// No `hosts` here, so every host passes with no first-contact ask. For asks pass `hosts: { unknown: "ask" }`
// and a `gateFor`; `run()` and `sbx` ask by default.
const proxy = createProxy({ runtime, port: 0, logFile: join(runtime, "mitm.log") });
await proxy.ready;
const child = launch({ runtime, agent: "fx", proj, command: ["bash", "-c", "echo hi"], socket: proxy.addAgent("fx"), caFile: proxy.caFile });
await new Promise((r) => child.on("close", r));
await proxy.close();
```

```js
import { createProxy } from "barebox";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// the front door: terminates agent TLS, logs every request, parks holds.
// The TCP port is opt-in for tests (bound to 127.0.0.1); agents connect
// over their own unix socket: proxy.addAgent("fx") -> <runtime>/socks/fx.sock
const runtime = mkdtempSync(join(tmpdir(), "sbx-"));
// No `hosts` here, so every host passes with no first-contact ask. For asks pass `hosts: { unknown: "ask" }`
// and a `gateFor`; `run()` and `sbx` ask by default.
const proxy = createProxy({ runtime, port: 0, logFile: join(runtime, "mitm.log") });
await proxy.ready;
await proxy.close();
```

## Holds (human approval)

When a request needs a decision (see "Modes and the gate" below), it parks.
`sbx run` with a terminal (stdin and stderr are TTYs, no `--json`) asks in place:
the sandbox name, what it wants to do and why, the URL, a masked body
preview, then `Allow? [y/N] (hold h3)`. `y` or `yes` allows; anything else, Enter
included, denies with `denied at the terminal`. A line typed before a question
appears answers nothing. `→ sent` prints at once when your answer is written, and the
outcome is appended on the same line when the proxy decides (`✓ allowed`, `✗ denied`,
`✗ timed out (denied)`, `✗ agent gone (denied)`, `✗ sbx ended (denied)`, `✓`/`✗ answered
elsewhere`), so a `y` that arrives after the deadline shows `→ sent ✗ timed out (denied)`. Name the sandbox with `sbx run --name docs-bot`: the
name is the agent name and picks the runtime dir
(`$XDG_RUNTIME_DIR/barebox/<name>`, else `<tmpdir>/sbx-<uid>/<name>`, kept
after the run), and every other command takes `--name docs-bot` instead of
`SBX_RUNTIME` (giving both is a usage error).

A second terminal can answer at the same time through the file checkpoint
(`<runtime>/asks` + `<runtime>/answers`); the first answer wins and the
prompt prints `✓ answered elsewhere (allowed)` or
`✗ answered elsewhere (<reason>)` when the proxy decides. A write that fails
prints `✗ not sent (<code>), try again:` with the same question, and the next
line typed retries; the hold also stays open for another terminal or its
deadline:

```bash
npx sbx pending --name docs-bot
npx sbx approve h1 --name docs-bot
npx sbx deny h2 "reason here" --name docs-bot
# or, for a runtime made by the library: SBX_RUNTIME=/tmp/sbx npx sbx pending
SBX_RUNTIME=/tmp/sbx npx sbx pending
SBX_RUNTIME=/tmp/sbx npx sbx approve h1
SBX_RUNTIME=/tmp/sbx npx sbx deny h2 "reason here"
```

Held requests wait, counting from arrival, until a deadline: the library's default is 120 s (`createHolds`/`createProxy`; `'never'` supported), while `sbx run` waits until answered when a terminal is attached and denies after 180 s without one (`--hold <seconds|never>` or `holdTimeoutSec` overrides either):
time spent in line and reading the body counts too, and a request past its
deadline is denied `hold timeout` whether waiting, sending, or parked. Each
agent holds at most one request being read or parked; later ones wait in
line, unread, in order — at most 16, the next gets `429 hold queue full`.
Approve forwards, deny and timeout answer 403 with the reason. A held body is spooled to `<runtime>/held/<id>` (never kept in memory, deleted when the hold ends); one over `hold.maxBody` (default 50 MB) is denied `403 body too large to hold`. These commands
need the proxy to be alive: with no live proxy on the runtime `sbx pending`,
`approve` and `deny` exit 1 and say so, because nothing would read the answer.
`approve` and `deny` wait briefly to learn what the proxy did: an answer for a hold that already ended exits 1 with `<id> already decided`; if the proxy has not read it yet they print `answer written, the proxy has not read it yet` and still report `approved` / `denied`. `--name` for a sandbox that never ran exits 1 with `no sandbox named <n>` and creates nothing. The terminal question is colored only when stderr is a TTY and `NO_COLOR` is unset.

Unattended runs (cron, CI, `--json`, stdin or stderr not a TTY; redirecting only stdout still counts as a terminal): nobody answers on the terminal, so by default a held request is denied after 180 s instead of hanging the run. Pass `--hold <seconds|never>` (or set `holdTimeoutSec`) to change that, with or without a terminal.

## One call: `run()` and `sbx run`

`run()` starts the proxy, sandboxes one command, answers holds and returns
the exit code with the ask and audit trail. Modes: `ask`, `auto` (default),
`trust`; see "Modes and the gate" below. `run()` takes `heldBodyMaxBytes` to
change the held-body cap and `allowLocal` (the `localLlm` setting) to let
exact `host:port` pairs, such as a local model server, past the wall.
`run()` ends one way however it ends. Pass `signal` (an `AbortSignal`; `abort('SIGTERM')` names the
signal) to stop it cleanly: every waiting ask is refused as `sbx ended`, the agent's processes get
SIGTERM, SIGKILL after 5 s (`hurry`, a second `AbortSignal`, skips the wait). The result then has `how`
(`exit` | `signal` | `limit`), `signal`, `graceMs`, `asksRefused`, `boxError` (bwrap's own `bwrap: ...` error line when bwrap reported that the command never ran, i.e. the kernel or AppArmor refused to start the box, else `null`) and `changed` (whether the undo layer holds anything; the list is `diffOverlay`) and `kept` (the dir with the audit and
the undo layer: your own `runtime` dir unless you pass `kept`, else a new `<tmpdir>/barebox-<uid>/<agent>-default-<run id>`).
A `runtime` you pass is emptied of `socks/`, `asks/`, `answers/` and `held/` at the end and kept
(`ownsRuntime: true` removes it, as for one `run()` made itself).

```js no-run
import { run } from "barebox";
const { exit, asks, audit, changed, runtime, hosts } = await run({
  proj: "/path/to/project",
  command: ["bash", "-c", "echo hi"],
  mode: "auto",
  overlay: true,        // writes land on the undo layer; `changed` says whether it holds anything
  // hosts: { allow: ["registry.npmjs.org"] },  // `hosts` in the result: { allowed, refused, refusedMore }
  onAsk: async (ask) => ({ decision: "deny", reason: "not today" }), // omit for the file checkpoint
});
```

```bash
sbx run [--name <n>] [--mode ask|auto|trust] [--profile <name>] [--hold <seconds|never>] [--json] [--overlay] [--port <n>]... -- <cmd> [...]
```

`--port <n>` (repeatable) opens the box's port n on the host's `127.0.0.1` so a dev server inside shows in your browser: the same number, else the next free one (ten tries), and `port 3000: http://127.0.0.1:3001 (3000 was busy; the page runs in your browser, outside the box)` prints per port once it is open (`--json`: one `{"ev":"port","box","host","url"}` event). It needs socat 1.8.0 or newer (exit 2 otherwise, and when ten ports in a row are busy). `sbx run` uses the current directory as the project and `--name`'s runtime or
`SBX_RUNTIME` as the live runtime dir (a short temp dir otherwise, printed on stderr; it goes when the run ends, and a named or `SBX_RUNTIME` dir keeps its place but is emptied). Each run also has a kept dir, `<agent>-<profile>-<run id>` under `runsDir` (default `<tmpdir>/barebox-<uid>`), holding the audit and the undo layer; the undo layer is opt-in (`--overlay`; bubblewrap older than 0.11.0 fails the run with a message). Ctrl-C, SIGHUP and SIGTERM end the run the same way as the command's own exit: waiting asks are refused as `sbx ended`, the agent gets SIGTERM, SIGKILL after 5 s (`sbx` says it is stopping and that a second Ctrl-C does not wait), the live dir goes and one end line prints (`done exit N` or `done stopped by SIGINT (agent exit N)`, then `kept: <dir>` and, with `--overlay`, `undo: changes waiting — review with: sbx diff --run <dir>` or `undo: no changes`); `sbx` exits 128 + the signal (130, 129, 143), else the agent's code. With a
terminal it asks each held request in place (see above); without one, or with `--json`, it
prints an `ask` line when a request parks. Either way a `decided` line follows when it ends,
then `done`; with `--json` stdout carries only JSON lines and nothing is ever prompted.
Its exit code mirrors the agent's.

`sbx run` reads one optional config file,
`${XDG_CONFIG_HOME:-$HOME/.config}/barebox/config.json`, with keys `mode`,
`holdTimeoutSec` (positive integer or `"never"`; unset: `"never"` with a terminal, 180 without; overridden per run by `--hold`), `heldBodyMaxMB`
(positive integer), `runsDir` (absolute path or `~/...`, top level only: where kept dirs go) and `localLlm` (array of `"host:port"`). A flag beats the file, the file beats the default; an
unknown key, bad value or bad JSON exits 2 naming the file and key. The file
is hidden inside the sandbox wherever it resolves. The library does not read it.
`hosts` (`{ allow?: string[], deny?: string[], unknown?: "ask"|"deny" }`; entries are a lower-case host or `*.domain`) decides which hosts the agent may reach: a `deny` host is refused in every mode before any DNS lookup, an `allow` host never gets the first-contact question, and any other host asks once on first contact in `ask` and `auto` (allow for this run, or deny; `trust` lets it through). `unknown: "deny"` refuses such hosts at once, which `sbx run` does by default with no terminal. Model endpoints, secret hosts and `localLlm` hosts never ask. In the library, `run({ hosts })` takes the same shape and its result carries `hosts: { allowed, refused, refusedMore }` (`refused` holds at most 100 names, `refusedMore` counts the refusals past them; every refusal is in the audit); `createProxy({ hosts })` also takes `unknown: "allow"`, its default. `sbx run` prints a `hosts:` summary line at the start, and at the end the hosts you allowed as a line to paste into `hosts.allow` and the hosts refused (`+N more refusals (see the audit)` after the first 100). Two more keys, `labels` and `tenants`, are described under "Labels and model endpoints". `floor` (`{ pay?: string[], send?: string[] }`) lists your own payment and send domains: an entry is a host, `*.domain` (subdomains only) or `"METHOD host/path"`; any write to a listed host, or the one listed endpoint, asks in every mode, `trust` included, and the question shows the recipient, amount and currency fields found in the body (labelled by path), or says why none was read. Each of the three lists in the effect holds at most 6 fields, and 6 means "more than 5": a list of more than 5 is shown as "more than 5 fields", none listed. Endpoint entries match the request path case-insensitively, with `%XX` of unreserved characters decoded and `;params` dropped; `sbx pending` shows the floor entry and the effect lines. There are no built-in entries; an absent `floor` lists nothing. Two more, `env` and `secrets`, are described under "Keys the agent never holds". `profiles` (`{ "<name>": { mode?, hosts?, secrets? } }`, names as for `--name`) lets `sbx run --profile <name>` lay one set over the top level for that run: its `mode`, `hosts.allow`, `hosts.unknown` and whole `secrets` map replace the top level's, `hosts.deny` is the union (a profile can add a deny, never remove one), and `--mode` beats both; `floor` and every other key stay top-level. A bad profile stops every `sbx run`; an unknown `--profile` exits 2 and lists the defined ones. `sbx run` prints `profile <name> (mode <mode>)` before the `hosts:` line, and its ask lines carry the profile (` profile=<name>`, a `profile` field with `--json`). The library does not read profiles. `limits` (`{ memoryMB?, swapMB?, programs? }`, top level only; refused inside a profile) sizes each sandbox in a systemd user scope: memory defaults to `min(4096, half the host's RAM)` MB, swap to 2048 MB and processes to 2000; `memoryMB` and `programs` are positive integers, `swapMB` is a whole number where `0` means no swap; `memoryMB` is at most the host's RAM, `swapMB` at most 1048576 and `programs` at most 4194304 (a larger value is refused with a plain message). Where the host has no systemd user session the run goes ahead unlimited and `sbx run` prints `limits: off (<reason>)` at the start; otherwise it prints `limits: memory N MB + M MB swap, P processes` at the start and `limits: none hit` or `limit hit: memory (killed), processes (N refused)` at the end (`--json`: `limits` events). The library takes the same shape as `run({ limits })`, where `null` runs unlimited.

## Modes and the gate

Every request becomes one bareguard `gate.check()`; `run()` builds one gate
per agent (and one for the TCP door's `tcp` agent), all sharing one tools
table. The mode picks the agent's rwx letters:

| Mode | Letters | Asks for |
|---|---|---|
| `ask` | `r--` | `w`, `x` |
| `auto` (default) | `rw-` | `x` |
| `trust` | `rwx` | nothing |

`GET`/`HEAD` are `r`; `POST`/`PUT`/`PATCH`/`DELETE` are `x`; any other method
is denied in every mode (`rwx.unlisted`). Without a label a request is the tool
`http.<METHOD>` (see "Labels and model endpoints"). The gate runs with empty
content patterns, so no word in a URL or method asks or denies on its own: the
mode letters, the labels and the floor decide. The floor is three bareguard flags,
`cardLike` (a body of 64 KB or less holding a card number: 13-19 digits,
optional single space or dash, first digit 2-6, Luhn-valid) and `paymentPath`
(`/checkout`, `/payment`, `/orders`, `/purchase`), and `floor` (`pay` or
`send`: the request hit a `floor` config entry); all three ask in every mode,
`trust` included. Nothing is denied because of a card. One exception: a call
to a model endpoint (see "Labels and model endpoints") is never card-scanned,
in any mode. `gzip` and `deflate` bodies are decoded for the scan and the ask preview (decoded output capped at 64 KB; the upstream still gets the original bytes); `br` and other encodings are scanned as sent. Bodies over 64 KB stream through unscanned. The body never enters the gate's action.

barebox's hold queue is each gate's `humanChannel`: the ask files, `onAsk`
and `sbx approve|deny` work as above, and the ask carries the gate's `rule`
(`rwx.ask`, `flags.cardLike`, `flags.paymentPath`) and `letter`. A request
with a body of 64 KB or less is read in the agent's working slot before the
gate decides. Denials read `403 denied: <rule>[: reason]` (a human or timeout
denial reads `denied: <reason>`). Two refusals never reach the gate, in every mode and for every host, model hosts
included: a request with an `Upgrade` header (WebSocket, h2c) is answered `403 denied: upgrade`, and a `CONNECT` inside
a tunnel `403 denied: connect`. Nothing is resolved, gated or dialed; each leaves one `deny` line in the proxy's own
log with the agent and target (no headers).

`createProxy` takes `gateFor(agent, { humanChannel, tools })`, called once per agent,
returning a bareguard `Gate` or any object with `async check(action)` that
resolves `{ outcome: "allow" | "deny" | "askHuman", rule?, reason? }`;
`askHuman` from a plain object goes to the same queue. Without `gateFor`
nothing is checked and everything forwards. `policy.js` exports `MODES` and
`gateFor({ agent, mode, auditPath, humanChannel })`; the mode is the whole policy, so
`BAREGUARD_RWX_LETTERS` and `BAREGUARD_BUDGET_FILE` in the calling shell do not change it. bareguard writes its
decisions to `<runtime>/gate.jsonl`, the one audit file (see "The audit file"
below). `close()` waits up to 3 s for requests
still inside a `check()`.

`localLlm` (config key; `allowLocal` on `run()` and `createProxy()`) is an
array of `"host:port"` strings. Only those exact pairs pass the wall's
private/loopback check, never link-local (cloud metadata).
An entry names no scheme and drops a default port, so `localhost:80` also
matches an https server on `localhost` (port 443), and `127.0.0.1:443` over
plain http is not matched (it asks as a plain POST); use a non-default port.

## Keys the agent never holds

The sandbox does not get your environment. The agent sees only barebox's own
variables (`HOME`, `PATH`, the proxy and CA variables, `NODE_USE_ENV_PROXY=1`, so Node's `fetch` reaches `http://` and `https://` URLs, local models included, through the proxy; `NODE_OPTIONS` gets `--disable-warning=UNDICI-EHPA` appended to yours), a short default list
(`TERM`, `COLORTERM`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `USER`, `LOGNAME`,
`SHELL`, `EDITOR`, `PAGER`), the host variables you name in `env.pass`, the
values in `env.set`, and one placeholder per secret. Nothing else reaches it,
`/proc/1/environ` included.

```json
{
  "env": { "pass": ["MY_TOOL_HOME"], "set": { "FOO": "bar" } },
  "secrets": {
    "STRIPE_API_KEY": { "fromEnv": "REAL_STRIPE_KEY", "hosts": ["api.stripe.com"] },
    "JIRA_TOKEN": { "value": "...", "hosts": ["acme.atlassian.net"] }
  }
}
```

- `env.pass` refuses a name with `KEY`, `TOKEN`, `SECRET` or `PASSWORD` in it
  (any case): `env.pass: "GITHUB_TOKEN" looks like a secret; use "secrets" for
  it`. There is no override; `env.set` covers a harmless match.
- A secret has exactly one of `fromEnv` (a host variable; missing at startup
  exits 2 naming the secret) or `value` (inline; the config file is hidden
  inside the sandbox), and a non-empty `hosts` list of hostnames (no scheme,
  no port).
- The agent sees a random placeholder, `sbx-ph-<16 hex>`, under the secret's
  name, new on every run. It uses it as it would the key: `curl -H
  "Authorization: Bearer $STRIPE_API_KEY"`, `-u "$STRIPE_API_KEY:"`, an
  `x-api-key` header.
- The proxy looks for each placeholder in every request header value (as a
  substring, also inside a decoded `Basic <base64>`). It swaps in the real
  value only after the gate allowed the request (by mode or by your approval)
  and only for a host the secret is bound to. A denied request never carries
  it: it does not leave at all.
- A placeholder headed for a host its secret is not bound to is refused in
  every mode: `403 denied: secret.host`. Nothing goes upstream.
- A real value is swapped only into a request that goes upstream over TLS. A
  placeholder to a bound host over plain http is refused in every mode, before
  the gate: `403 denied: secret.scheme`. Nothing goes upstream.
- Headers only. A key in a body is not swapped. A placeholder in the URL (path
  or query string) is refused in every mode, before the gate: `403 denied:
  secret.url`. Nothing goes upstream.
- Audit: one `annotate` line per hit, `verdict: "secret"`,
  `meta: { agent, rid, name, host, swapped }`, joined to the gate line by
  `rid`. The value is never written to the audit, an ask file or an error body.
- The same path covers plain requests, decrypted HTTPS (CONNECT) and the TCP
  door.

Library callers pass the same shapes to `run()` (no `loadSecrets` call; `run()`
makes the placeholders once per run):

```js no-run
import { run } from "barebox";
await run({
  proj: "/path/to/project",
  command: ["bash", "-c", 'curl -H "Authorization: Bearer $STRIPE_API_KEY" https://api.stripe.com/v1/balance'],
  secrets: { STRIPE_API_KEY: { fromEnv: "REAL_STRIPE_KEY", hosts: ["api.stripe.com"] } },
  env: { pass: ["MY_TOOL_HOME"], set: { FOO: "bar" } },
});
```

`createProxy({ secrets })` takes the loaded list (`loadSecrets` in
`src/secrets.js`, internal) and `launch({ env: { pass, set, placeholders } })`
takes the environment. Known gaps: the agent's own sign-in in `~/.claude`
stays readable; an upstream that echoes a request header back in its response
hands the real value to the agent.

## The audit file

`gate.jsonl` in the run's kept dir (`runtimePaths(kept).audit`; `run()` returns it as
`audit` and the dir as `kept`) is the only log, one JSON object per line, all in bareguard's shape.
It is never rotated. Every `sbx run` gets a fresh kept dir, so a fresh log each run. `run()` without
`kept` uses your own `runtime` dir when you pass one (the log grows across runs: delete it between
runs, no proxy running), else a new `<tmpdir>/barebox-<uid>/<agent>-default-<run id>`.
- Start and end: one `annotate` line `verdict:"start"` (`meta.kept`, `mode`, `undo`) and one
  `verdict:"end"` per run (`meta.kept`, `how`: `exit` | `signal` | `limit`, `exit`, `signal`,
  `limit`, `graceMs`, `asksRefused`). Asks refused at a stop are `decide` lines, `deny`, reason `sbx ended`.
- Decisions: bareguard's gate lines carry the action (`method`, `url`, `tool`,
  `agent`, `rid`) and an `aid`.
- Response status: a `phase:"record"` line with the same `aid` and
  `result.status`.
- barebox's own facts: `phase:"annotate"`, `surface:false`, keyed by `verdict`:
  `deny`, `hold`, `decide`, `hold-abandoned`, `hold-queue-full`, `stale-answer`,
  `malformed-answer`, `body`, `secret`, and `resp` (forward-all mode, no gate). A hold and
  its outcome share `meta.id`; a request with a body gets one `body` line,
  `meta: { agent, rid, bodyBytes, bodySha256 }`, joined to its gate line by
  `action.rid`.
- Every refused request has a `deny` line with `meta: { agent, code, note, method, url }`,
  refusals before the gate included (a bad target, a host deny, the wall, a hold
  timeout, a full hold queue). Without a `Host` header, `url` is the raw target. A
  refusal at the CONNECT step (an HTTPS host refused before any path is sent) has
  `method: "CONNECT"` and `url` set to the `host:port` target. A request head over 64 KB is
  refused before its first line is read, so its line has no method or url.
- In barebox's own lines, `url` (in `meta` and in `where`) has userinfo masked whole (`http://***@host/...`) and card
  numbers masked to their last 4 digits. bareguard's gate lines keep the URL as sent.
- Lines for an agent whose gate is not built, and every line when `gateFor` is
  omitted, are written by a runtime-level `sbx` gate (`meta.agent` names the
  agent).

```bash
# every request with its response status, joined by aid
jq -s 'group_by(.aid)[] | select(.[0].aid) | {url: .[0].action.url, status: (map(.result.status) | map(select(.)) | first)}' <runtime>/gate.jsonl
# a request's body size and hash, joined by rid
jq -c 'select(.verdict=="body") | .meta' <runtime>/gate.jsonl
# one ask from hold to decision
jq -c 'select(.meta.id=="h1")' <runtime>/gate.jsonl
```

## Labels and model endpoints

Two config keys turn on rwxmap labels. `labels` is an array of folders the
rwxmap CLI wrote (`rwxmap <spec> -o <dir> --vendor <v>`); a leading `~/` means
`$HOME`. `tenants` is `{ "<vendor>": ["https://tenant.example.com"] }` (a
non-empty array of http(s) URLs per vendor); it replaces that vendor's server
URLs, so a placeholder host such as `your-domain.atlassian.net` matches your
tenant. A `tenants` vendor that no label folder defines is an error.

`loadLabels({ labels, tenants })` (`src/labels.js`) reads each
`<v>.rwxmap.review.json` for request keys, through `rwxmap/match`. The letters
come only from the sibling `<v>.rwxmap.json` file's `bareguard.tools`, the file
you review and can edit; rwxmap's own guessed letter is never used. A folder
with no review file, a review file without its gate file, or two vendors
defining the same key fails `sbx run` before any agent starts. A label file
written before rwxmap 0.8.0 fails with rwxmap's "regenerate it with rwxmap
0.8.0" message.

The tool for a request is chosen in this order: the label's key when a label
documents the request; else a model endpoint key when known; else
`http.<METHOD>`. A label key the gate file lacks (a row you deleted) reaches the
gate unlisted and is denied (`rwx.unlisted`), in every mode: it fails closed.

Model endpoints are `r` (free in every mode): `api.anthropic.com`
`POST /v1/messages` and `/v1/messages/count_tokens`; `api.openai.com`
`POST /v1/chat/completions`, `/v1/responses` and `/v1/embeddings`; and on each
`localLlm` host:port `POST /api/chat`, `/api/generate`, `/api/embed`,
`/v1/chat/completions` and `/v1/completions` (over http or https). Any other path on
those hosts is a normal `POST`. A host written with a trailing dot
(`api.anthropic.com.`) is the same host for labels and model endpoints. Model calls skip the card floor (the
`paymentPath` mark still applies): a model call carries the whole conversation,
and a card number in it must not kill the agent.

A call to a built-in model endpoint (Anthropic, OpenAI) is a model call only with this run's key:
a key header (`x-api-key`, or `Authorization` without `Bearer `) that holds a bound secret placeholder, or a key
a human already allowed in this run. Any other key, or none, makes it a plain `http.POST` (`x`): it asks in `ask`
and `auto`, passes in `trust`, and the card floor applies. The ask shows only the key's last 4 characters; an allow
remembers the key's SHA-256 in the proxy's memory for this run (nothing is stored, a deny is not remembered, and
parallel calls with one unknown key share one ask: they wait behind it, at most 16 waiting per agent, past that 429 `hold queue full`; only a person's answer or the hold timeout denies them, a client that goes or a full hold line lets the next one ask). With no key the question says `a model call with no key`; with a key under 8 characters it shows no last 4. The audit action carries `modelKey: "other"`, never key bytes.
`localLlm` endpoints are always model calls, with no key check.

Label folders are hidden inside the sandbox like the config file, so the agent
cannot rewrite a letter. `run()` and `createProxy()` take `labels:
{ matcher, tools }` (what `loadLabels` returns); omitted means no labels and
only the built-in model endpoints. `loadLabels` is exported from `barebox`:
`import { loadLabels } from 'barebox'`.

## Undo layer

`overlay: true` (`sbx run --overlay`) mounts a per-run upper over the
project: the agent sees the real files, every write lands on the upper, in the run's kept dir.
The end line prints the exact review command. Review and press it down from the kept dir:

```bash
npx sbx diff --run <kept dir>                       # A/M/D, conflicts flagged
npx sbx commit --run <kept dir> [--skip-conflicts]  # refuses on conflicts by default
npx sbx rollback --run <kept dir>                   # throw the paper away
```

`--name docs-bot` instead of `--run` picks that name's newest run under `runsDir`. These three never read `SBX_RUNTIME`.

A path the project changed after the run started is a conflict: commit
refuses all of it unless `--skip-conflicts`. `node_modules` is invisible to
the layer (extend with `SBX_OVERLAY_IGNORE=a,b`). Commit strips setuid/setgid
and does not keep mtimes; a killed commit leaves a `.sbx-commit-*` folder in
the project that blocks the next diff/commit/run until you remove it. The
library equivalents are `diffOverlay`, `commitOverlay` and `rollbackOverlay`.
The undo layer needs bubblewrap >= 0.11.0 for `--overlay` / `sbx diff|commit|rollback` (Ubuntu 24.04 ships 0.9.0: build from source or use a newer distro); plain runs work with older bwrap.

## Gotchas

- Agent socket paths must fit the ~108-byte unix limit: `launch()` throws
  with the path and its length past 107 chars. Keep `runtime` short.
- `launch({ caFile })` is what makes HTTPS work inside: it binds a combined
  bundle (system roots + barebox CA) and sets `SSL_CERT_FILE`,
  `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`,
  `GIT_SSL_CAINFO`. Without it every HTTPS call from inside fails
  verification. Only `ca.pem` enters the sandbox, never the key.
- Certificates live in `<runtime>/certs` (`runtime` is required). There is no `certDir` option and no control socket: decisions flow through `<runtime>/asks` + `<runtime>/answers` or `hold.onAsk`. Each minted certificate gets a random 128-bit serial (no shared `ca.srl`), and at most 4 mints run at once. Keys and certs (the CA too) are written to temp names and renamed, key first and cert last, so a final name exists only as a complete pair and a crash mid-write leaves no broken CA.
- Memory and limits: one proxy serves at most 40 agents, enforced. `addAgent` throws `createProxy: agent limit reached (40 agents per proxy); run another proxy for more`; the TCP door's `tcp` agent does not count, and `removeAgent` frees a place. For more than 40 agents run more proxies. Measured worst case (every agent with 1 parked + 16 waiting + a filled 64 KB body slot): proxy about 117 / 133-151 / 177-207 / 207-241 MB at 10 / 20 / 30 / 40 agents with every request in its own HTTPS tunnel, quiet to busy machine (the budget at 40 agents is the range 205-245 MB; needs bareguard 0.30.0 or later, re-measured on the pinned 0.34.0 at 206 MB), plus about 8 MB per sandbox (limit 10). Normal use is about 95-160 MB over HTTPS with keep-alive tunnels open (about 85-120 MB for plain HTTP). Audit file size does not move these numbers. barebox is for small teams: free, local and lightweight, built to assist and to connect to many tools, not to run swarms or thousands of agents.
- The TCP door is one agent: every connection through `createProxy`'s TCP `port` counts as the agent `tcp` and shares one hold line. Use `addAgent` sockets (`sbx run` does) for separate lines per agent. `removeAgent(name)` ends that agent's open connections; its held requests end as deny / client gone. `run()` calls it when the sandbox exits, so a request still held then ends as client gone, not `sbx ended`.
- The upstream wall answers `403` for loopback, link-local (incl. `169.254.169.254`), the host's own addresses, private LAN ranges and unresolvable names. An IPv4 embedded in IPv6 is checked in every spelling: mapped, compat, uncompressed, NAT64 `64:ff9b::/96` (local-use `/48` denied outright) and 6to4 `2002::/16`; NAT64 and 6to4 of public sites stay reachable. Every DNS answer is checked and the dial is pinned to the checked IP; test-only options live under `unsafeTestOnly` (`allowLoopback`, `resolveUpstream`) and production never sets them.
- `createProxy` throws synchronously on an unopenable `logFile` (a directory, a missing parent, no permission) and releases the runtime. The runtime root, `asks/`, `answers/`, `held/` and `socks/` are owner-only (`0700`) whatever the umask. An existing runtime dir you own is tightened to `0700`; one you don't own (such as `/tmp`) is refused with an error naming the dir and its owner and suggesting a subdir like `/tmp/sbx`. The audit file (`logFile`, `gate.jsonl`) is set to `0600` every time a proxy starts. No request header and no body content is written to it: a body is logged as its length and SHA-256 only. The ask payload's `bodyPreview` (the first 4 KB, card numbers masked except the last 4) lives in the ask file only; other secrets inside a body still show there until bareguard redaction lands. Your `redact` hook shapes the `meta` of barebox's own annotate lines.
- One proxy per runtime: `createProxy` throws "in use by pid N" (`run()` rejects, `sbx run` exits 1) while a live proxy owns the runtime. The claim is held by the proxy process and the kernel frees it when the process dies, so a crashed proxy never blocks the runtime. Use another `SBX_RUNTIME`, or leave it unset for a fresh one.
- `launch()` starts the agent in the project dir, in a new session (no controlling terminal). Locked drawers are 21 credential stores (see `LOCKED_PATHS` in `src/launcher.js`); the agent's own model credentials in `~/.claude` stay readable (a known gap: its sign-in tokens refresh themselves, so `secrets` does not cover them). The host environment does not reach the inside: callers that relied on an inherited variable list it in `env.pass` (or pass `launch({ env })` / `extraEnv`). `launch()` finds `bwrap` on your `PATH` but starts it with a fixed `PATH`. The sandbox sees `/usr`, `/etc`, `$HOME` and the project read-only, with the host's `/bin`, `/sbin`, `/lib` and `/lib64` mirrored (symlinks into `/usr` on merged-/usr hosts, so `#!/bin/sh` and Node's `exec` work); the Node you run barebox with is visible too: a Node outside those (nvm, a CI toolcache) has its install bound read-only and its dir first on the inside `PATH`, so `node` and global CLIs run inside. `$HOME/.local/bin`, when it exists, is last on the inside `PATH` (after the system dirs; already visible through the `$HOME` bind), so tools installed there run by bare name. A node in a `bin/` dir binds the dir above it; any other layout binds only the node's own dir. It is never bound when that dir is `/`, `$HOME` or above it; then its dir is not on `PATH` either and `sbx run` prints `barebox: not exposing Node at <dir> ...` on stderr (the sandbox uses `/usr/bin/node` if present). `launch({ nodeExec })` overrides `process.execPath`. Locked drawers and `maskDirs` folders are hidden wherever they sit under any of these (`/etc` and the Node install included). So is the runtime tree: a runtime under any of them gets an empty mask, and a runtime that IS `/etc`, `/usr` or the Node install dir throws. A project under the Node install keeps its overlay (the install is bound before it).
- `sbx` exits 0 ok, 1 unknown id / refused / no live proxy / run failure, 2 usage; `sbx run` mirrors the agent's exit code. Exit 99 is barebox's own: the sandbox could not reach the proxy at start (the inside bridge did not come up, e.g. no `socat` on the inside `PATH`, or the proxy was already gone, e.g. `sbx` was killed) and the command did not run.
- Any listening unix socket under `$HOME` (IDE IPC, rootless-container sockets) is reachable from inside the sandbox: a read-only bind does not block `connect(2)`; the locked-paths list is the lever.

## What this package does not do

Per-API labels cover only the vendors whose rwxmap folders you list in
`labels`; every other request is `http.<METHOD>`. The card-in-body floor checks bodies of 64 KB or less (a `gzip` or `deflate` body is checked decoded, up to 64 KB of output; `br`, `zstd`, raw deflate sent as `deflate`, and a gzip member followed by extra bytes are checked as sent, so a card inside their compressed bytes is not found);
larger bodies stream through unchecked for cards. The removed `hold.shouldHold`
and `hold.match` are gone: pass `gateFor` instead. No Docker, no MCP server, no macOS/Windows —
Linux only. POC harnesses live in `poc/` in the repo and never ship.
