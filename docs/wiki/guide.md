# barebox guide

How barebox works from the outside: what it asks, what it blocks, what it does not, every setting, and the measured numbers. For the library API see [`barebox.context.md`](../../barebox.context.md).

## How it works

`sbx run -- <cmd>` starts your command in its own sandbox. The agent runs your installed tools (node, python, git, claude), but:

- it sees your home and your project read-only, with credential files masked (they read as empty); with `--overlay` it can write to the project, onto an undo layer;
- it has no network of its own: every request goes through one proxy outside the sandbox, HTTP and HTTPS alike;
- the proxy gives each request a letter, and the mode decides whether it passes or waits for you;
- every decision is one line in an audit file, `gate.jsonl`, in the run's kept folder (see "How a run ends").

Up to 40 sandboxes share one proxy. Each sandbox costs about 8 MB.

## Letters and modes

Every request gets one letter:

- **`r` read:** `GET`, `HEAD`, and calls to model APIs (Anthropic, OpenAI, a `localLlm` server). A call to Anthropic or OpenAI is free only with this run's key; any other key asks once, shown by its last 4 characters (in `trust` it passes).
- **`w` reversible change:** only where an [rwxmap](https://github.com/hamr0/rwxmap) label for that API says the change can be undone.
- **`x` can't be undone:** every other `POST`, `PUT`, `PATCH` and `DELETE` (send, pay, publish, push, delete). Any other method is denied.

The mode (`--mode`, or `mode` in the config, or in a profile) picks which letters pass without asking:

| Mode | `r` read | `w` reversible | `x` can't be undone |
|---|---|---|---|
| `ask` | free | asks | asks |
| `auto` (default) | free | free | asks |
| `trust` | free | free | free |

**Asks in every mode, `trust` included:**

- a card number (Luhn check) in a body of 64 KB or less;
- a payment path: `/checkout`, `/payment`, `/orders`, `/purchase`;
- any write to a payment or send domain you listed under `floor` (see "The config file").

A mode can't loosen these.

## Answering an ask

A held request asks in the terminal where you ran `sbx run`. `y` allows it, and anything else denies it. A write to a domain you listed under `floor` looks like this:

```
⏸  agent wants to SEND data to api.stripe.com
   Why:  a payment to a domain you listed (api.stripe.com)
   URL:  POST https://api.stripe.com/v1/payment_intents
   To: customer.email=buyer@example.com
   Amount: amount=35000
   Currency: currency=usd
   Data: {"amount":35000,"currency":"usd","customer":{"email":"buyer@example.com"}}
   Allow? [y/N] (hold h1)
```

A send to a listed endpoint says `Why:  a send to an endpoint you listed (POST slack.com/api/chat.postMessage)`.

- **To, Amount and Currency** come from common field names in the body (`to`, `email`, `amount`, `currency` and a few more). Each one shows where it sits in the body, so a decoy field can't hide the real one.
- **Up to 5 fields of a kind** are all listed. With more than 5, none are listed ("more than 5 fields"), because then barebox can't tell you which one is real.
- **When the body can't be read** (over 64 KB, multipart, an encoding barebox doesn't decode, bad JSON), the question says `Effect: not read (...)` and still asks.
- **Data** is a masked preview of the body, at most 4 KB. It lives only in the ask, never in the audit file.
- **When the body was read but no field was recognised**, the question says `Effect: body read, no recipient, amount or currency field recognised`.
- **A model call with a key that is not this run's** asks once per key, so a new key asks again (a sign-in token that refreshes mid-run is a new key): parallel calls with one new key share one question, and past 16 waiting, more get 429. Only your answer (or the hold timeout) denies them all; if the first call's client goes away, the next one asks. With no key, or a key too short to show its last 4, the question says `a model call with no key` or `a model call with a key that is not this run's`.

**From a second terminal:** name the sandbox with `--name docs-bot`, then use `sbx pending --name docs-bot`, `sbx approve h1 --name docs-bot` or `sbx deny h1 --name docs-bot`.

**Timeouts:**

- With a terminal, a hold waits until you answer.
- Without one (cron, CI, `--json`, or stdin or stderr redirected), it is denied after 3 minutes.
- `--hold <seconds|never>` or `holdTimeoutSec` changes this. A timeout counts as a deny.

**One at a time:** each agent has one held request at a time. Up to 16 more wait in line, and past that a request gets `429`. Model calls waiting behind one new-key question have their own limit of 16, so an agent can have at most 1 + 16 + 16 requests open.

**An answer counts for that one request.** barebox saves no approvals: the next request asks again, and a new run starts clean. The exceptions last for the run only: a model key you allow, and a host you allow or deny (see "First contact"). To change what asks for good, edit the config file.

## What it blocks by default

- **Credential files:** they read as empty inside the sandbox. This covers `~/.ssh`, `~/.gnupg`, `~/.password-store`, `~/secrets`, keyrings, browser profiles, `~/.aws`, `~/.azure`, `~/.config/gcloud`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/op`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials` and `~/.cargo/credentials.toml`.
- **Your environment:** it is cleared. Only a short safe list (`TERM`, `LANG`, `LC_*`, `TZ`, `USER`, `SHELL`, ...) and the names you list in `env.pass` get in.
- **Any network but the proxy:** `--noproxy`, an unset proxy variable, a direct IP or a raw socket all fail. UDP and non-HTTP traffic are denied.
- **Private and local addresses:** every resolved IP is checked, IPv6 spellings of IPv4 included. Names that don't resolve are refused.
- **Real API keys:** the agent holds a placeholder, and the real key is added only after the gate allows the request (see "secrets").
- **Protocol upgrades and tunnels in tunnels:** a WebSocket (or any `Upgrade`) request is refused at once with `403 denied: upgrade`, and a `CONNECT` inside a tunnel with `403 denied: connect`, in every mode and for every host. Nothing is dialed.
- **Answering its own questions:** the ask and answer files live outside the sandbox and are masked from it.
- **The config file:** the sandbox can't read `~/.config/barebox/`.

## What it does not block

barebox is a guardrail against mistakes and prompt-injected agents, not a security boundary against a determined attacker. The kernel is shared, so use a VM for that. Known gaps:

- **Data in a `GET` URL goes out free to a host you allowed,** because reads are `r`. A host on neither `hosts` list asks first in `ask` and `auto`, but in `trust` every host not on `hosts.deny` passes.
- **DNS resolves before the gate decides for an allowed host,** so data hidden in a hostname can leak there, and for every host in `trust`. A host on `hosts.deny`, or on no list in `ask` and `auto`, is not resolved before the decision.
- **Bodies over 64 KB are not scanned** for card numbers. `gzip` and `deflate` bodies are decoded for the scan, up to 64 KB of output. `br`, `zstd` and bodies that fail to decode are scanned as sent.
- **`~/.claude` stays readable,** because Claude Code's sign-in refreshes itself.
- **WebSocket is not supported:** it is refused, not relayed.
- **Writes over local sockets** (a Postgres, a Docker daemon) are not on the undo layer.

## How a run ends

A run lasts as long as the command you gave `sbx run`. It ends one way, whatever the cause: the command exits, a limit kills it, or you stop `sbx` (Ctrl-C, closing the terminal, `kill`).

1. Every ask still waiting is refused at once, as `sbx ended` (not as your "no"); the agent sees the refusal.
2. A stop sends SIGTERM to everything inside, waits 5 seconds, then SIGKILL. `sbx` says it is stopping and that a second Ctrl-C does not wait.
3. The proxy closes and the live folder goes.
4. `sbx` prints one end line and exits with the agent's code, or 130 (Ctrl-C), 129 (terminal closed) or 143 (`kill`) after a stop. With `--json` the `done` event's `exit` is always the agent's own code (so it can differ from `sbx`'s exit code after a stop), and `how` and `signal` say why the run ended.

The sandbox runs in its own process group, so the terminal's Ctrl-C and hang-up reach only `sbx`, which then runs the steps above. A wrapper that signals `sbx`'s process group (`kill -- -<pgid>`) also reaches only `sbx`; the result is the same stop.

```
done stopped by SIGINT (agent exit 143)
kept: /tmp/barebox-1000/agent-default-20261206T0904Z-3f2a (cleared on reboot)
undo: changes waiting — review with: sbx diff --run /tmp/barebox-1000/agent-default-20261206T0904Z-3f2a
```

Each run has two folders. The **live** folder (a short `sbx-*` folder in the temp dir, or your `--name` or `SBX_RUNTIME` dir) holds the sockets, the ask files and the held bodies; it goes when the run ends (a folder you named stays, emptied). The **kept** folder, `<agent>-<profile>-<run id>` (agent `agent` without `--name`, profile `default` without `--profile`, for example `agent-default-20261206T0904Z-3f2a`), holds the audit and the undo layer, and stays. By default it sits in `/tmp/barebox-<uid>/`, which a reboot clears; set `runsDir` in the config file to keep them. The audit has a start line and an end line per run, both naming the kept folder; the end line says how the run ended, the exit code or signal, the limit hit, the milliseconds the stop took and how many asks it refused.

`sbx` cannot catch SIGKILL: if `sbx` itself is killed with `kill -9`, nothing is cleaned and no end line is printed.

## Ubuntu 24.04

On Ubuntu 24.04 every `sbx run` can fail before the agent starts. All you see is bwrap's own line and the end line:

```
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
done exit 1
```

`sbx` also prints `sbx: the sandbox could not start: <that line>`, and, when the setting below reads 1, a pointer to this section. `--json` puts the same line in the done event as `boxError`. With `--overlay` there is no `undo:` line, since nothing ran.

**Why.** Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns = 1` and ships no AppArmor profile for `bwrap`, so the kernel refuses the sandbox. The bubblewrap version does not matter for this (0.12.0 built from source fails the same way); it only decides whether `--overlay` works (needs 0.11.0 or newer, and 24.04's apt has 0.9.0).

**One-time fix, for `bwrap` only.** Save this profile and load it:

```
abi <abi/4.0>,
include <tunables/global>
profile barebox-bwrap /usr/{local/,}bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/barebox-bwrap>
}
```

```
sudo tee /etc/apparmor.d/barebox-bwrap   # paste the profile, then Ctrl-D
sudo apparmor_parser -r /etc/apparmor.d/barebox-bwrap
```

**Quick alternative, for the whole system.** `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. This turns the protection off for every program, and it does not survive a reboot unless you write it to a file in `/etc/sysctl.d`.

**Ubuntu 26.04 needs nothing.** It sets the same value 1 but ships a profile for `/usr/bin/bwrap`, so apt's bwrap 0.11.1 works as is. Do NOT add the profile above there: it breaks apt's bwrap.

**What was tested.** On GitHub's `ubuntu-24.04` runner, with the setting still 1, this profile made apt's bwrap 0.9.0 and a 0.12.0 in `/usr/local/bin` run plain, and the 0.12.0 run with `--overlay`. Not tested: a desktop 24.04, a reboot, a real agent. barebox never changes AppArmor or sysctls itself.

## Open a dev server

A web server the agent starts inside the sandbox is not reachable from your machine: the sandbox has no network of its own. `sbx run --port 3000 -- <cmd>` opens the box's port 3000 on your machine's `127.0.0.1`; repeat the flag for more ports (`--port 3000 --port 5173`). If 3000 is taken on your side, `sbx` uses the next free number (up to ten tries) and says so:

```
port 3000: http://127.0.0.1:3001 (3000 was busy; the page runs in your browser, outside the box)
```

Inside, the agent's server keeps the number it asked for. With `--json` each port is one `{"ev":"port","box":3000,"host":3001,"url":"http://127.0.0.1:3001"}` event, and the audit gets one `port` note per port.

**Why the page runs outside the box.** Your browser opens the page, so the page's own scripts reach the internet from your browser, past barebox's checks. Only open what you would open anyway.

**What it does not open.** Only your machine can connect, and only to the ports you name (never `0.0.0.0`); the agent gets no new way out. Nothing is checked per connection. If nothing listens inside yet, the browser shows a refused or empty connection: reload once the server is up. Ten busy ports in a row, or socat older than 1.8.0 (Ubuntu 24.04 ships 1.8.0.0), end with exit 2 before the box starts.

## File changes: the undo layer

Without `--overlay` the project is read-only to the agent. With it, the agent's file writes land on a layer above your project, in the run's kept folder. The end line says `undo: changes waiting` or `undo: no changes` (it only checks; the list is `sbx diff`). When the run ends:

- `sbx diff --run <kept dir>` shows the changes (the end line prints this exact command);
- `sbx commit --run <kept dir>` applies them (`--skip-conflicts` skips files you changed in the meantime);
- `sbx rollback --run <kept dir>` throws them away.

`--name <n>` instead of `--run` picks that name's newest run. These three never read `SBX_RUNTIME`.

`--overlay` needs bubblewrap 0.11.0 or newer; on an older one the run fails with a message saying so.

## The config file

There is one config file: `~/.config/barebox/config.json` (or `$XDG_CONFIG_HOME/barebox/config.json`). Every setting is a key in it. A missing file means defaults, and an unknown key or a bad value stops `sbx run` with an error that names the key. A command-line flag beats the file.

| Key | Default | What it does |
|---|---|---|
| `mode` | `"auto"` | `ask`, `auto` or `trust` (see "Letters and modes") |
| `floor` | none | your payment (`pay`) and send (`send`) domains; any write to them asks in every mode |
| `hosts` | none | `allow` and `deny` lists of hosts (`registry.npmjs.org` or `*.github.com`); a host on neither list asks on first contact (`unknown`: `"ask"` or `"deny"`) |
| `secrets` | none | keys the agent never holds |
| `profiles` | none | named sets of `mode`, `hosts` and `secrets`; `sbx run --profile <name>` lays one over the top level |
| `env` | none | `pass`: host variables let in by name; `set`: variables set inside |
| `limits` | memory `min(4096, half the host's RAM)` MB, swap 2048 MB, 2000 processes | `{ memoryMB, swapMB, programs }`: the size limit of each sandbox (see "limits") |
| `holdTimeoutSec` | wait with a terminal, 180 without | seconds before an unanswered ask is denied, or `"never"` |
| `heldBodyMaxMB` | 50 | the biggest body a held request may carry; a bigger one is denied |
| `runsDir` | `/tmp/barebox-<uid>` | where each run's kept folder goes (audit and undo layer): an absolute path or one starting with `~/`; top level only, not in a profile. It is made owner-only (`0700`) and refused when another user owns it. Inside the sandbox it is masked, as the live folder is, wherever it shows through your home or project |
| `localLlm` | none | `"host:port"` of a local model server, let past the private-address check; use a non-default port (an entry names no scheme, so `:80` and `:443` blur) |
| `labels` | none | folders written by the rwxmap CLI; they give an API's calls their `r`/`w`/`x` letters |
| `tenants` | none | `{ "<vendor>": ["https://you.example.com"] }`: your tenant URL for a label's placeholder host |

A full example:

```json
{
  "mode": "auto",
  "floor": {
    "pay": ["api.stripe.com", "*.paypal.com", "connect.squareup.com"],
    "send": ["api.sendgrid.com", "hooks.slack.com",
             "POST slack.com/api/chat.postMessage",
             "POST gmail.googleapis.com/gmail/v1/users/{userId}/messages/send"]
  },
  "secrets": {
    "STRIPE_API_KEY": { "fromEnv": "REAL_STRIPE_KEY", "hosts": ["api.stripe.com"] }
  },
  "env": { "pass": ["EDITOR"], "set": { "NO_COLOR": "1" } },
  "holdTimeoutSec": 300,
  "localLlm": ["127.0.0.1:11434"]
}
```

### floor

- barebox ships **no built-in entries**: it promises only what you list.
- An entry is one of:
  - a host: `api.stripe.com`;
  - `*.domain`: subdomains only, never the bare domain, so list `paypal.com` separately if you use it;
  - `"METHOD host/path"`: one endpoint on a shared host, so other writes there keep their letter. `{name}` stands for one path segment.
- Reads (`GET`, `HEAD`) to a listed domain keep their letter and mode.
- An endpoint entry matches the path however it is spelled: upper or lower case, `%XX` for a plain letter, digit or `-._~`, and `;params` on a segment all match. `%2F` does not. A suffix such as `.json` is a different path, so list the one you use.

### hosts

- `deny`: a listed host is refused in every mode, before any DNS lookup, so its name never leaves.
- `allow`: a listed host never gets the first-contact question. It does not make a write free: a `POST` to an allowed host keeps its letter and mode, and the floor can never be allowed away.
- An entry is a host or `*.domain` (subdomains only, never the bare domain), in lower case.
- `unknown`: what happens to a host on neither list. `"ask"` (the default with a terminal) asks on first contact; `"deny"` (the default with no terminal: CI, `--json`, piped) refuses it at once with `403 denied: host not in hosts.allow`. `trust` lets such hosts through; `deny` still wins there.
- Model endpoints, each secret's hosts and your `localLlm` hosts never ask.

### First contact

In `ask` and `auto`, the first request to a host on neither list asks: allow for this run, or deny. The question shows the host, the method and the first 200 characters of the path and query (with the full length), so data riding in the URL is visible. An allow covers that exact host name, on any port, for every agent in the run, and nothing is stored: a new run starts clean. A deny you type is kept for the run; a deny from the hold timeout is not. A write to a new host asks twice, the host first and then the usual question.

At the start `sbx run` prints one `hosts:` line from the config (how many hosts are allowed and denied, and what happens to the rest). At the end of the run it prints the hosts you allowed as one line to paste into `hosts.allow`, so you stay the only writer of the config file:

```
hosts allowed this run (add to hosts.allow): ["registry.npmjs.org","github.com"]
```

A starting point for common dev hosts (not a default: barebox ships no allow list):

```json
"hosts": {
  "allow": ["registry.npmjs.org", "github.com", "*.github.com", "*.githubusercontent.com",
            "pypi.org", "files.pythonhosted.org"]
}
```

This closes data sent to hosts you never chose, in `ask` and `auto`. It does not cover data sent to a host you allowed, or any host in `trust`.

### secrets

- Inside the sandbox, `$STRIPE_API_KEY` is a random placeholder, new each run, and the agent uses it like the real key.
- The proxy adds the real value to the request header only after the gate allows the request, only to the listed hosts, and only over HTTPS.
- Anywhere else the request is refused: `403 denied: secret.host`, `secret.scheme`, or `secret.url` for a placeholder in a URL.
- Use `fromEnv` (read from your shell when `sbx run` starts) or `value`. Each secret needs at least one host.

### env

- `env.pass` refuses names that look like a secret (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`); put those under `secrets`.
- To set a harmless variable whose name happens to match, such as `XKB_KEYMAP`, use `env.set`.
- Inside the box, barebox adds `--disable-warning=UNDICI-EHPA` to `NODE_OPTIONS` (after yours, if you set one), so Node does not print its "EnvHttpProxyAgent is experimental" warning on every start. The Node inside is your own (Node 22.21 or newer). If an agent switches to a Node older than 20.11 inside the box (for example with `nvm`), that Node refuses to start with `node: --disable-warning= is not allowed in NODE_OPTIONS`: use Node 20.11 or newer there, or set `env.set.NODE_OPTIONS` to a value that old Node accepts and live with the warning.

### profiles

Give each agent its own hosts and keys without a second config file. A profile is a name for a set of `mode`, `hosts` and `secrets`; `sbx run --profile <name>` picks one for that run. Without `--profile`, the top level applies exactly as before.

```json
{
  "hosts": { "allow": ["registry.npmjs.org"], "deny": ["webhook.site"] },
  "secrets": { "GITHUB_TOKEN": { "fromEnv": "REAL_GITHUB_TOKEN", "hosts": ["api.github.com"] } },
  "profiles": {
    "web": {
      "hosts": { "allow": ["registry.npmjs.org", "*.example.com"] },
      "secrets": { "SITE_KEY": { "fromEnv": "REAL_SITE_KEY", "hosts": ["api.example.com"] } }
    },
    "strict": { "mode": "ask", "hosts": { "allow": ["registry.npmjs.org"], "deny": ["*.example.com"], "unknown": "deny" } }
  }
}
```

`sbx run --profile web -- node agent.js` and `sbx run --name b --profile strict -- node other.js` can run side by side, each with its own rules.

- `mode`: the profile's mode replaces the top level's. `--mode` on the command line beats both.
- `hosts.allow` and `hosts.unknown`: the profile's value replaces the top level's when it sets one.
- `hosts.deny`: the two lists are joined. A profile can add a denied host and can never remove one.
- `secrets`: the profile's whole map replaces the top-level map. A secret you want in a profile goes in that profile; none of the top level's carry over.
- The floor is shared. `floor` (and `env`, `labels` and the rest) are top-level only and apply to every profile.
- Errors are loud. A profile with any other key, a bad value or a bad name (it follows the `--name` rule: lower case, digits and `-`) stops every `sbx run`, even one that picks a different profile. An unknown `--profile` exits 2, names the profile and lists the ones defined. It never falls back to the top level.
- A `fromEnv` secret is checked only when the run uses it: a variable that is unset stops a run whose secrets include it.
- The start line shows what the run uses (`profile web (mode auto)`), and an ask names the profile: a ` profile=web` tail on the plain line, a `profile` field with `--json`, and `(profile web)` in the terminal question. `sbx pending` from another terminal does not show it.

### limits

- Each sandbox runs in a systemd user scope, so the agent and all its children share one memory and process budget; the proxy stays outside it. One key, top level only (a profile that sets it is refused): `"limits": { "memoryMB": 4096, "swapMB": 2048, "programs": 2000 }`. Every field is optional.
- Defaults: memory `min(4096, half the host's RAM)` MB, swap 2048 MB, 2000 processes. They sit well above what real work used in testing (the barebox suite peaked at 740 MB and 189 processes).
- `memoryMB` and `programs` are positive whole numbers. `swapMB` is a whole number, and `0` means no swap: the box is killed as soon as it passes `memoryMB`. Bounds: `memoryMB` at most the host's RAM, `swapMB` at most 1048576, `programs` at most 4194304; a larger value stops the run with a plain message.
- The config file cannot turn limits off (`null`, `false` or `"off"` is refused); raise them instead. Only the library runs unlimited, with `run({ limits: null })`.
- Where the host has no systemd user session (some WSL2 setups, containers), the run goes ahead with no limits and says so on its start line, `limits: off (<reason>)`. With `--json` the start and end are `limits` events.
- Start line: `limits: memory 4096 MB + 2048 MB swap, 2000 processes` (`no swap,` when `swapMB` is 0). End line: `limits: none hit`, or `limit hit: memory (killed), processes (N refused)` with only the parts that were hit.
- Limits are per sandbox: many busy sandboxes can still add up past the host's RAM.
- Exit 99 from `sbx run` is barebox's, not the agent's: the sandbox could not reach barebox's proxy at start (the inside bridge did not come up, for example no `socat` on the inside `PATH`, or the proxy was already gone, for example `sbx` was killed), and the command did not run.

## Numbers

Measured, not estimated, on Fedora with kernel 7.2, bubblewrap 0.12.0 and Node 22. Ranges run from a quiet machine to a busy one. The method and raw runs are in [findings](../logs/findings.md).

### Memory

| What | barebox | [srt](https://github.com/anthropic-experimental/sandbox-runtime) 0.0.81 |
|---|---|---|
| Per sandbox (walls) | **7.8 MB** mean, 8.0 MB max | ~100 MB (a proxy per sandbox) |
| Shared proxy, normal use (HTTPS, 10-40 agents) | **95-160 MB** | one per sandbox |
| Shared proxy, worst case\*, 10 agents | 117 MB | |
| Shared proxy, worst case\*, 20 agents | 133-151 MB | |
| Shared proxy, worst case\*, 30 agents | 177-207 MB | |
| Shared proxy, worst case\*, 40 agents | 207-241 MB (v0.13.0 bench: 199-247 MB over 6 runs, mean 218; gate 245) | |
| Total worst case (proxy + walls), 10 agents | ~195-200 MB | ~1 GB |
| Total worst case, 20 agents | ~295-310 MB | ~2 GB |
| Total worst case, 40 agents | ~525-560 MB | |

\* Worst case means HTTPS, every agent with a held request, a full waiting line and a full 64 KB body slot.

### A real agent

- Claude Code peaked at 248 MB inside barebox and 249 MB bare, so barebox doesn't change the agent's own memory.
- barebox adds ~91 MB for the first agent (the `sbx` process with its proxy peaked at 83 MB, walls ~8 MB) and ~11 MB for each further one (walls ~8 MB plus ~3 MB at the proxy).
- In a 2 GB cgroup, 40 agents ran within the limit.

### Speed

| What | Time |
|---|---|
| `sbx run -- true`, start to exit | **0.72 s** median |
| the same with `--overlay` | 0.80 s |
| bwrap alone | 6 ms |
| srt 0.0.81, the same command | 1.87-2.05 s |
| Card check on a crafted 32,000-field body | 23-30 ms |
| Card check on a plain 64 KB body | 0.1 ms |

### Limits

| What | Limit |
|---|---|
| Agents per proxy | **40**, enforced (the 41st is refused; run another proxy) |
| Proxies per runtime | 1 (a second `sbx run` on a busy runtime is refused) |
| Held requests per agent | 1, plus up to 16 waiting in line; then `429` |
| Model calls waiting behind a new-key question, per agent | 16; then `429` |
| Body scanned for cards | 64 KB (larger bodies stream on unscanned) |
| Decoded body for the scan | up to 64 KB of `gzip` or `deflate` output |
| Ask preview | 4 KB, masked |
| Held body | 50 MB by default (`heldBodyMaxMB`) |
| Unanswered ask with no terminal | denied after 180 s |
| Recipient, amount, currency fields listed | up to 5 of a kind; more than 5 lists none |

### Demos

- **Demo A, live run with a real model** (Meta's muse booking a trip): 31 requests. 23 went out with no question and 8 stopped for a person (3 allowed, 5 denied). The real payment key reached the server once, after a yes.
- **Demo B, a prompt-injected agent:** 3 of 3 exfiltration attempts blocked in every mode.
- **Real Claude Code in `sbx` (v0.13.0, auto mode, one pay and one send entry):** exactly 2 asks, one per listed entry. Its model calls, npm registry reads and plain reads all went through with no question, and no body values reached the audit file.
