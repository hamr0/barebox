# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

## [0.19.0] - 2026-12-07

### Added

- `sbx run --port <n>` (repeatable) opens a dev server running inside the sandbox on your machine's `127.0.0.1`: the same port number, or the next free one (up to ten tries). Each port prints `port 3000: http://127.0.0.1:3001 (3000 was busy; the page runs in your browser, outside the box)` once it is open (with `--json`, a `{"ev":"port","box","host","url"}` event), and the audit gets one `port` note per port. Only your machine connects, the agent gets no new way out, and nothing stays open after the run ends. A client that half-closes (sends its request, then its end) still gets the whole reply, for up to 60 s, and a socket file left by an earlier killed run no longer breaks `--port`. It needs socat 1.8.0 or newer, for `--port` only; an older socat, or ten busy ports in a row, exits 2 before the box starts.

### Changed

- The end line lists at most 100 refused hosts (`hosts refused (not in hosts.allow): [...] +N more refusals (see the audit)`); every refusal is still in the audit with its method and URL. The result's `hosts` gains `refusedMore` (the refusals past the 100 names), and the `--json` `hosts` event carries it too.

### Fixed

- Node programs inside the box no longer print the `UNDICI-EHPA` "EnvHttpProxyAgent is experimental" warning on every start. Only that one warning is silenced (through `NODE_OPTIONS`); your own `NODE_OPTIONS` from `env.set` or `env.pass` still applies, with the flag added after it. A Node older than 20.11 that an agent switches to inside the box refuses to start (`node: --disable-warning= is not allowed in NODE_OPTIONS`); the guide's env section has the fix.
- A kept folder from `sbx run --overlay` can be removed with `rm -rf`: the kernel's mode-000 `work/work` scratch folder is emptied when the run ends. The undo layer is untouched (`sbx diff`, `commit` and `rollback` work as before).
- A refused `sbx run` (for example `--name` with `SBX_RUNTIME` set, exit 2) no longer leaves an empty kept folder behind.
- A card number used as a field name in a body no longer shows unmasked in an ask's effect lines.

## [0.18.0] - 2026-12-07

### Added

- Every run ends the same clean way: the command exits, a limit kills it, you press Ctrl-C, the terminal closes or someone sends `kill`. Every ask still waiting is refused as `sbx ended` (the agent sees the refusal), the agent gets SIGTERM and then SIGKILL after 5 s, the live runtime folder is removed, and one end line prints: `done exit N` (or `done stopped by SIGINT (agent exit N)`), then `kept: <folder>` and, with `--overlay`, `undo: changes waiting — review with: sbx diff --run <folder>` or `undo: no changes`. `sbx` exits 128 plus the signal (130 for Ctrl-C, 129 for a closed terminal, 143 for `kill`), otherwise the agent's own exit code. `run({ signal })` aborts a run the same way, and the result carries `how` (`exit`, `signal` or `limit`), `signal`, `graceMs`, `asksRefused` and `kept`.
- A kept folder per run, `<agent>-<profile>-<run id>` (for example `agent-default-20261206T0904Z-3f2a`), holds the run's audit and its undo layer and stays after the run. By default it sits in `/tmp/barebox-<uid>/`, which a reboot clears (the end line says `(cleared on reboot)`); the new config key `runsDir` (an absolute path or `~/...`, top level only) keeps them elsewhere. The folder is owner-only and masked inside the sandbox. The audit gets a start line and an end line per run, both naming the kept folder.
- A terminal Ctrl-C runs that stop sequence. The first prints `sbx: stopping the agent (up to 5 s; Ctrl-C again to kill it now)`; a second prints `sbx: second Ctrl-C: not waiting for the agent, killing it now` and kills at once.
- Ubuntu 24.04 fails loud. When bubblewrap cannot start the sandbox, `sbx` prints `sbx: the sandbox could not start: <bwrap's own line>` and, when AppArmor restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns` is 1), a line pointing to the new "Ubuntu 24.04" section of the guide, which has a one-time AppArmor profile fix. barebox never changes AppArmor or sysctls itself. The run result gains `boxError` (the bwrap line, set only when bubblewrap reports the command never ran, else `null`), and the `--json` `done` event always carries `boxError`.

### Changed

- **Breaking:** `sbx diff`, `sbx commit` and `sbx rollback` find a run by `--run <kept folder>` (the end line of `sbx run` prints it) or by `--name <n>` (that name's newest run). They no longer find a run through `SBX_RUNTIME`, and with neither flag they say which run to name.
- **Breaking:** the `run()` result's `diff` (a list of changes) is now `changed` (a boolean: whether the undo layer holds anything). The list is `diffOverlay`.
- The undo layer stays opt-in with `--overlay`; without it the project is read-only to the agent. The live runtime folder is removed when the run ends (a folder you named with `--name` or `SBX_RUNTIME` stays, emptied).

## [0.17.0] - 2026-12-02

### Added

- A size limit per sandbox. Each sandbox runs in a systemd user scope with memory capped at the smaller of 4096 MB and half the host's RAM, swap at 2048 MB and 2000 processes, so one runaway agent cannot take the machine. New config key `limits: { memoryMB, swapMB, programs }`, top level only (a profile may not set it); `swapMB: 0` means no swap. Bounds: `memoryMB` and `swapMB` at most 1048576, `programs` at most 4194304, and `memoryMB` at most the host's RAM, else `run failed: limits.memoryMB N is more than this host's RAM (M MB)` and exit 1. `sbx run` prints `limits: memory N MB + M MB swap, P processes` at the start (`no swap,` when `swapMB` is 0) and `limits: none hit` or `limit hit: memory (killed), processes (N refused)` at the end; `--json` gives `limits` events. With no systemd user session the run goes ahead unlimited and says `limits: off (<reason>)`. `run({ limits })` takes the same shape (`null` means unlimited) and the result carries `limits`.
- An orphaned box ends itself. If `sbx` is killed in bubblewrap's first milliseconds, before `--die-with-parent` is armed, the sandbox now notices the proxy is gone, stops and exits 99 instead of running on. Exit 99 is documented: the sandbox could not reach the proxy at start and the command did not run.

## [0.16.1] - 2026-12-01

### Changed

- bareguard pin 0.38.0 to 0.40.0. bareguard now closes its defaults: an unset `net.allowDomains` asks or denies, and `denyPrivateIps` is on by default (which also denies `localhost.`, `*.localhost` and a trailing dot). barebox already decides hosts itself (the `hosts` lists, then the wall's check of every resolved IP after DNS, which is stricter), so each agent's gate sets `net { allowDomains: ['*'], denyPrivateIps: false }` and nothing changes for you.
- `denyPrivateIps` stays off in the gate because bareguard's check would otherwise refuse a `localLlm` host such as `localhost:11434` before the wall's local-model exception applies.

## [0.16.0] - 2026-12-01

### Added

- `profiles` config key (`{ "<name>": { mode?, hosts?, secrets? } }`) and `sbx run --profile <name>`: one config file gives each sandbox or group its own policy, so two runs can sit side by side with different rules. A profile's `mode`, `hosts.allow`, `hosts.unknown` and whole `secrets` map replace the top level's; `hosts.deny` is the union, so a profile can add a denied host but never remove one; `--mode` beats the profile's mode; `floor` stays top-level and applies to every profile. Errors are loud: an unknown `--profile` exits 2 and lists the defined ones, and a bad profile stops every run, even one that picks another. `sbx run` prints `profile <name> (mode <mode>)` at the start, and an ask names the profile (a `profile=<name>` tail, a `profile` field with `--json`, `(profile <name>)` in the terminal question). A `fromEnv` secret is now checked only when the run's effective secrets use it.

### Fixed

- A request refused at the CONNECT step, mostly an HTTPS host refused before any path is sent, now has `method: "CONNECT"` and its `host:port` target on its audit `deny` line. 0.15.0 said every refused request's deny line names its method and URL, but these lines named neither; only the `host` line next to them named the host. Upgrade and inner `CONNECT` refusals now name their method too.

## [0.15.0] - 2026-12-01

### Added

- `hosts` config key (`allow`, `deny`, `unknown`): a `deny` host is refused in every mode before any DNS lookup; an `allow` host never gets the first-contact question; any other host asks once on first contact in `ask` and `auto` (allow for this run, or deny) and passes in `trust`. With no terminal (CI, `--json`, piped) `sbx run` refuses such a host at once with `403 denied: host not in hosts.allow`. Answers last for the run only: nothing is stored, and a typed deny is kept while a hold-timeout deny is not. `sbx run` prints a `hosts:` summary line at the start and, at the end, the hosts you allowed (to paste into `hosts.allow`) and the hosts refused; `--json` gives one `hosts` event. The question shows the host, the method and the URL (userinfo and card numbers masked) cut to 200 characters with the full length. Model endpoint hosts, hosts bound to a secret and `localLlm` hosts are exempt. When a first-contact question ends by the hold timeout, every request waiting on that host is denied at once (`403 denied: hold timeout`) and nothing is remembered, so the next request asks again. `run({ hosts })` and `createProxy({ hosts })` take the same shape; `run()` returns `hosts: { allowed, refused }`.

### Changed

- `run()` now asks on first contact with a new host by default (`hosts.unknown` ask); `createProxy` still lets every host pass unless you pass `hosts`.

### Security

- The first request to a host you never chose no longer leaves unasked in `ask` and `auto`, and its name is not resolved before the decision (a tunnel to it opens with no DNS and asks on its first request). Data sent to a host you allowed, and every host in `trust`, is still unchecked.
- Every refused request's audit `deny` line names its method and URL, refusals before the gate included (a bad target, a host deny, the wall, a hold timeout, a full hold queue). In barebox's own audit lines the URL has userinfo masked whole and card numbers masked to their last 4 digits. bareguard's gate decision lines still keep the URL as sent.

## [0.14.0] - 2026-11-30

### Security

- A call to a built-in model endpoint (Anthropic, OpenAI) is free only with this run's key: a key header holding a bound secret placeholder, or a key a human allowed in this run. Any other key, or none, is a plain `POST` that asks in `ask` and `auto` (the question shows only the key's last 4 characters), passes in `trust` and keeps the card floor. An allow is remembered by SHA-256 in the proxy's memory for this run only; a deny is not remembered, and parallel calls with one unknown key share one ask (at most 16 waiting per agent, then 429; only a person's answer or the hold timeout denies them, a client that goes lets the next one ask). The question says `no key` or `not this run's` when there is no last 4 to show. A floor question says when the body was read but no recipient, amount or currency field was recognised. `localLlm` endpoints stay free. Key bytes are never logged or written to the audit.
- A request with an `Upgrade` header (WebSocket, h2c) and a `CONNECT` inside a tunnel are refused at once with `403 denied: upgrade` / `403 denied: connect`, in every mode and for every host, and never resolved or dialed. Before, an upgrade was forwarded as a `GET` and an inner `CONNECT` closed the socket with no reason and no log line. WebSocket is not supported.

## [0.13.0] - 2026-11-30

### Docs

- README: the suite section is now a short map of the bare suite (Hands / Rails / Apps) plus what this pairs well with, linking the full list on github.com/hamr0.

### Added

- `floor` config key (`floor.pay`, `floor.send`): your own payment and email or chat domains ask in every mode, `trust` included, for any write (a method other than GET or HEAD) to a listed host or `*.domain`, or to a listed `"METHOD host/path"` endpoint. The question shows every recipient, amount and currency field found in a JSON or form body, labelled by its path (shallowest first), or says why none was read (body over 64 KB, multipart, undecoded encoding, bad JSON). No built-in entries: only what you list. A host the floor cannot check is refused with 403. The audit records the floor kind and entry, never body values.
- New README demo GIF (`assets/demo.gif`): one unedited take of a scripted agent in a real `sbx run --mode auto --hold 8`, showing a free search, a payment allowed (real key swapped in only after the yes), an email allowed, a second payment denied, an unanswered upload denied after 8 s, and the end-of-run report. `examples/demo-gif/record.sh` records a take and fails unless the audit shows exactly those outcomes; `render.mjs` turns it into the GIF with ffmpeg (no new dependency).

### Changed

- bareguard pin 0.34.0 to 0.38.0 (the precompiled host-pattern matcher the floor uses).

### Security

- The floor's effect list cannot hide the real recipient: up to 5 recipient, amount or currency fields are all listed, and more than 5 lists none ("more than 5 fields") instead of a first few. Each list is capped while the body is read, and paths are cut at 200 characters, so a 64 KB body cannot make the question slow or large.
- A floor endpoint entry matches the path however it is spelled: case, `%XX` of unreserved characters and `;params` no longer slip past it (`/v1/%63harges`, `/V1/charges`, `/v1/charges;x=1`). The model-endpoint list stays exact.
- `sbx pending` and the non-terminal `ask` line name the floor entry (`floor=pay entry=...`), and `sbx pending` prints the recipient, amount and currency lines, so an approver in a second terminal sees what the same-terminal question shows.

### Removed

- `assets/demo-a.gif` (the Nov 3 live take stays as `assets/demo-a.webm`, linked from the README).

## [0.12.0] - 2026-11-12

### Changed

- `sbx run` on a terminal answers at once with `→ sent` and appends the outcome when the proxy decides (`✓ allowed`, `✗ denied`, `✗ timed out (denied)`, ...): a `y` typed just before the `--hold` deadline shows `✗ timed out (denied)`, never `✓ allowed`, and no plain `decided` line repeats it. An answer that cannot be written prints `✗ not sent (<code>)` instead of nothing.
- After `✗ not sent` the same question stays open for a retry; a second hold never prints into an open `→ sent` line.
- `sbx run` without a terminal (cron, CI, `--json`, stdin or stderr redirected) now denies a held request after 3 minutes instead of waiting forever; with a terminal it still waits. `--hold` or `holdTimeoutSec` sets either.

## [0.11.0] - 2026-11-11

### Added

- Card numbers are found in `gzip` and `deflate` request bodies up to 64 KB of decoded output, and the ask preview shows such bodies decoded. The body as sent is always scanned too, so a false `Content-Encoding` cannot hide a plain card. `br`, `zstd`, raw deflate sent as `deflate`, a gzip member followed by extra bytes, and stacked encodings are not decoded; they are scanned as sent.

## [0.10.1] - 2026-11-11

### Changed

- bareguard 0.34.0 and rwxmap 0.11.1, pinned exactly; no behaviour change in barebox.

### Fixed

- A host written with a trailing dot (`api.anthropic.com.`) now matches its labels and the built-in model endpoints; before, it fell back to the method's letter.
- Parallel first connections to a new host no longer lose some tunnels to a half-written certificate, and a crash while creating the CA no longer leaves a broken CA.

## [0.10.0] - 2026-11-10

Docs only; no code or behaviour changes.

### Changed

- README rewritten: what barebox is and its scope (up to 40 agents per proxy), how it works (one proxy for HTTP and HTTPS, one gate, one `gate.jsonl` audit file you can stream), how letters `r`/`w`/`x` are assigned and what each of the three modes lets through, what it blocks by default, real output samples (the terminal question, a run summary, an audit line), one table of measured numbers, known limits, and how to replay Demo A and Demo B from a clone. The roadmap section is removed.
- The PRD is split into a current spec and four reference pages (built modules M0-M7, evidence and memory budget, the hackathon plan, scope and questions); the previous version is archived unchanged. The spec now carries the post-hackathon build order (M8-M16) and the known gaps it closes.

## [0.9.0] - 2026-11-03

### Added

- `sbx run --hold <seconds|never>` sets how long a held request waits, per run, overriding the `holdTimeoutSec` config key.
- Terminal colors in the `sbx run` question and answers, only when stderr is a terminal and `NO_COLOR` is unset: yellow header with the agent name in bold, bold labels, cyan URL, dim data and hold id, green for allowed, red for denied or timed out. `--json` and piped output stay plain.
- The hold id shows in the question as `(hold hN)`.
- `sbx approve` and `sbx deny` on a hold that already ended print `<id> already decided` and exit 1; when the answer is written but the proxy has not read it yet, they print `<id>: answer written, the proxy has not read it yet`.
- `--name` for a sandbox that never ran exits 1 with `no sandbox named <n>` and creates nothing.
- Demo A (`examples/demo-a`): a scripted flight-booking run in ask, auto and trust modes, and a live driver (`--driver muse`) where you answer the holds. The README carries the measured numbers and a captioned demo.

### Changed

- `sbx run` waits for your answer by default (was 120 s); `--hold <seconds|never>` sets a deadline per run, and the `holdTimeoutSec` config key sets one for all runs. The library's `createHolds`/`createProxy` default stays 120 s. Unattended runs need `--hold <seconds>`.

## [0.8.0] - 2026-11-02

### Added

- `sbx run` asks in its own terminal. When stdin and stderr are terminals, a held request prints a plain-language question (what the agent wants to do, why, the URL, a masked body preview) and waits for `y`; anything else denies. A second terminal can still answer; the first answer wins.
- `sbx run --name <n>` names the sandbox: the agent name and a runtime dir that persists after the run. `sbx pending|approve|deny|diff|commit|rollback --name <n>` address it instead of `SBX_RUNTIME` (giving both is a usage error).
- `~/.local/bin` is on the agent's inside `PATH` when it exists, after the system dirs, so tools installed there (Claude Code's native `claude`) run by bare name. The dir was already visible through the read-only `$HOME` bind; nothing new is exposed.

### Changed

- The proxy builds one MITM TLS context per host (cached, at most 256, oldest evicted) instead of one per tunnel. Over HTTPS at 40 agents this cut about 37 MB; the budget is now about 205-245 MB in the full HTTPS worst case, quiet to busy machine.
- Calls to a model endpoint are no longer card-scanned. A card number in the conversation held a Claude Code call and killed the agent, while its larger calls passed unscanned. Every other request keeps the floor, in every mode.

### Fixed

- `sbx approve` and `sbx deny` no longer overwrite an earlier answer: the first answer to a hold wins, and a later one prints `<id> already answered` and exits 1. The terminal prompt prints `answered elsewhere` when it loses.
- The sandbox bridge no longer prints socat connection errors (`E write(…): Broken pipe`, `Connection reset by peer`) on the agent's stderr when a connection closes early, such as a denied hold.
- `#!/bin/sh` scripts and Node's `exec` failed inside the sandbox on merged-`/usr` hosts (`/bin`, `/sbin` and `/lib` did not exist; only `/lib64` was recreated). The sandbox now mirrors the host's top-level `/bin`, `/sbin`, `/lib` and `/lib64`. This shipped in 0.7.0 and earlier.

## [0.7.0] - 2026-11-01

### Added

- The agent's `node` is the host's: the Node install that runs barebox (`process.execPath`, or `launch({ nodeExec })`) is bound read-only and its `bin` dir put first on the inside `PATH` when it lives outside `/usr`, `$HOME` and the project (nvm, fnm, asdf, a CI toolcache). An exec in a `bin/` dir binds the dir above it, where npm and global CLIs live; any other layout binds only its own dir. It is never bound when that dir is `/`, `$HOME` or above it (then it is not on `PATH` either, and `sbx run` says so on stderr).

### Changed

- A secret's placeholder in the URL path or query is refused `403 denied: secret.url` in every mode, before the gate. Keys are swapped in headers only; before, the placeholder was sent as is and the API answered 401 with no hint why.
- A runtime or project under the bound Node install is safe: the runtime is masked like one under `$HOME` (its `asks/`, `answers/` and `socks/` are not visible), a project there keeps its overlay writable, and `launch()` throws when the runtime IS the Node install dir (or `/etc`, `/usr`).

### Fixed

- Node's built-in `fetch` to an `http://` URL failed inside the sandbox (`UND_ERR_SOCKET`), local models such as Ollama included: with `NODE_USE_ENV_PROXY=1` Node tunnels plain http with `CONNECT`, and the proxy treated every tunnel as TLS. The first byte inside a tunnel now decides; plain HTTP is checked like any request (a placeholder there gets `403 denied: secret.scheme`). A certificate is minted only for a TLS tunnel; a plain one mints nothing. The same holds when the first bytes (a TLS ClientHello, or a plain request) arrive in the same write as the `CONNECT` line: the hello was dropped and the handshake never answered.
- `node` (and npm-installed CLIs) from nvm, fnm or a toolcache were `not found` inside the sandbox (exit 127).

### Security

- A locked drawer or `maskDirs` folder under `/etc` or `/usr` (or the bound Node install) is now hidden like one under `$HOME`; before, only paths under `$HOME` and the project were masked, so such a folder stayed readable.

## [0.6.0] - 2026-11-01

### Added

- Keys the agent never holds. Config keys `secrets` (`NAME` -> `{ fromEnv` or `value, hosts }`) and `env` (`{ pass, set }`); `run()` takes `secrets` and `env`, `createProxy()` takes `secrets` (the list `loadSecrets` in the new `src/secrets.js` builds), `launch()` takes `env: { pass, set, placeholders }`. The sandbox gets a random placeholder per secret, new each run, under the secret's name. The proxy swaps the real value into request headers (a substring, also inside a decoded `Basic <base64>`) only after the gate allowed the request and only for the secret's hosts, and only into a request that goes upstream over TLS. A placeholder headed for any other host is refused `403 denied: secret.host`, and one headed for a bound host over plain http `403 denied: secret.scheme`, in every mode. Each hit is a `secret` annotate line in `gate.jsonl` (`meta: { agent, rid, name, host, swapped }`); the value is never in the audit, an ask or an error body. `env.pass` refuses names matching `KEY|TOKEN|SECRET|PASSWORD` (any case); a `fromEnv` variable that is unset exits 2 naming the secret. Headers only; the agent's own sign-in in `~/.claude` stays readable.
- The sandbox sets `NODE_USE_ENV_PROXY=1` next to the proxy variables, so Node's built-in `fetch` uses the proxy.
- `loadLabels` is exported from `barebox`: an embedder builds the `labels` value `run()` and `createProxy()` take (`{ matcher, tools, dirs }`) without the `sbx` CLI.

### Changed

- The host environment no longer reaches the sandbox. The inside gets barebox's own variables (`HOME`, `PATH`, the proxy and CA variables), `TERM`, `COLORTERM`, `LANG`, `LANGUAGE`, `LC_*`, `TZ`, `USER`, `LOGNAME`, `SHELL`, `EDITOR`, `PAGER`, the config `env.pass` names, `env.set`, one placeholder per secret, and `extraEnv`. A caller that relied on an inherited variable lists it in `env.pass` (or passes `launch({ env })` / `extraEnv`). `launch()` still looks `bwrap` up on your `PATH` but starts it with `PATH=/usr/bin:/bin`.
- Requires Node.js >= 22.21 (was >= 22): the sandbox sets `NODE_USE_ENV_PROXY=1`, honoured from v22.21.0 (the test suite also uses `tls.setDefaultCACertificates`, v22.19.0).

### Fixed

- A held request refused for being over the body cap could answer 500 instead of 403 when a body write was still in flight.

### Security

- The host environment no longer reaches the sandbox: before, every host variable (an exported API key, `SBX_RUNTIME`) was readable inside, in `env` and in `/proc/*/environ`. `bwrap` is started with a clean environment, so `/proc/1/environ` inside is clean too.
- The mode no longer changes with `BAREGUARD_RWX_LETTERS` or `BAREGUARD_BUDGET_FILE` in the host environment: the gate gets its letters explicitly and no shared budget file, so a user shell or parent process that exports them cannot widen, break or budget-deny a run.

## [0.5.0] - 2026-10-30

### Added

- One config file, `${XDG_CONFIG_HOME:-$HOME/.config}/barebox/config.json`, read by the CLI only (`sbx run`). Keys: `mode`, `holdTimeoutSec` (a positive integer or `"never"`), `heldBodyMaxMB` (a positive integer), `localLlm` (an array of `"host:port"`). A flag beats the file, the file beats the default. An unknown key, a bad value or bad JSON makes `sbx run` exit 2, naming the file and the key.
- The card floor now looks inside bodies: an allowed request whose body is 64 KB or less and holds a card number (13-19 digits, optional single space or dash between digits, first digit 2-6, Luhn-valid) parks as an ask with rule `flags.cardLike` in every mode, `trust` included. Nothing is denied because of a card. Bodies over 64 KB stream through unchecked for cards (known gap). Each agent has one 64 KB working slot, so allowed body-carrying requests read their body one at a time per agent.
- Held bodies are spooled to `<runtime>/held/<id>` (a 0600 file in an owner-only dir), never kept in memory, and deleted whenever the hold ends. `runtimePaths` gains `heldDir` and `heldFile(id)`; `run()` gains the `heldBodyMaxBytes` option.
- The `sbx` CLI starts Node with `--max-semi-space-size=1` (caps the V8 young generation to hold proxy memory down; latency unchanged).
- `holds.js` exports `ASK_BODY_LIMIT`, `DEFAULT_HOLD_MAX_BODY` and `bodyPreview`.
- bareguard decides every request: one `gate.check()` per request, one gate per agent (and one for the TCP door's `tcp` agent), all sharing one tools table. `src/policy.js` exports `MODES` and `gateFor`. Modes: `ask` holds `r--` and asks for w and x; `auto` holds `rw-` and asks for x; `trust` holds `rwx`. GET/HEAD are r; POST/PUT/PATCH/DELETE are x; any other method is denied (`rwx.unlisted`).
- The floor is two bareguard flags, `cardLike` and `paymentPath` (`/checkout`, `/payment`, `/orders`, `/purchase`), which ask in every mode, `trust` included.
- `createProxy` option `gateFor(agent, { humanChannel })`: returns a bareguard `Gate` or any object with `async check(action)` resolving `{ outcome, rule?, reason? }`; `askHuman` from a plain object goes to the same hold queue. Without it nothing is checked.
- One audit file: `<runtime>/gate.jsonl` (`runtimePaths(runtime).audit`; `createProxy`'s `logFile` names it). Every line is in bareguard's shape. bareguard's gate lines carry the decision; a response status is a `record` line joined to its decision line by `aid`; barebox's own facts are `annotate` lines with `surface:false`, keyed by `verdict`: `deny`, `hold`, `decide`, `hold-abandoned`, `hold-queue-full`, `stale-answer`, `malformed-answer`, `body`, and `resp` in forward-all mode. A request with a body gets one `body` line with `meta: { agent, rid, bodyBytes, bodySha256 }`, joined to its gate line by `rid`.
- A runtime-level audit-only `sbx` gate takes lines for agents whose gate is not built, and every line when `gateFor` is omitted. `close()` waits up to 3 s for pending audit writes; later lines are dropped.
- `GateLike` gains optional `record`, `annotate` and `drainAnnotations`; `check` may return `aid`.
- Config key `localLlm` and the `allowLocal` option of `run()` and `createProxy()`: exact `host:port` pairs (such as a local model server) pass the wall's private/loopback check; link-local (cloud metadata) never does. `checkUpstream` takes a port argument.
- New dependency: `bareguard` 0.30.0 (exact).
- rwxmap labels. Two config keys: `labels` (folders the rwxmap CLI wrote) and `tenants` (vendor -> server URLs, replacing placeholder hosts such as `your-domain.atlassian.net`). `src/labels.js` exports `loadLabels({ labels, tenants })`, which reads each `<v>.rwxmap.review.json` for request keys (via `rwxmap/match`). The letters come only from the matching `<v>.rwxmap.json` file's `bareguard.tools`, the file you review and can edit; rwxmap's own guessed letter is never used. A bad or missing label file fails `sbx run` before any agent starts.
- The tool for a request is the label's key when a label documents it, else a model endpoint key (`r`), else `http.<METHOD>`. A key a label documents but the gate file lacks (a row you deleted) is denied (`rwx.unlisted`).
- Model endpoints are `r`: Anthropic `/v1/messages` and `/v1/messages/count_tokens`; OpenAI `/v1/chat/completions`, `/v1/responses` and `/v1/embeddings`; and on each `localLlm` host:port `/api/chat`, `/api/generate`, `/api/embed`, `/v1/chat/completions` and `/v1/completions` (http only).
- `src/policy.js` exports `buildTools`, `toolFor` and `emptyMatcher`; `gateFor` takes `tools`; `createProxy` and `run()` take `labels`; `launch()` takes `maskDirs`.
- `npm run bench:agents` (`scripts/bench-agents.mjs`): the proxy's memory at 10 / 20 / 30 / 40 agents, each at the full worst case (1 parked + 16 waiting + a filled body slot), proxy in its own process with forced GC. Exits 1 above 175 MB at up to 40 agents, or above 10 MB per sandbox walls.
- One proxy serves at most 40 agents: `addAgent` throws an error naming the limit and telling you to run another proxy. The TCP door's `tcp` agent does not count; `removeAgent` frees a place.
- Held bodies are spooled to disk and released from memory as soon as they are written (68 held bodies grow `arrayBuffers` by 0.28 MB).
- New dependency: `rwxmap` 0.8.0 (exact). Label files written before rwxmap 0.8.0 fail to load with rwxmap's "regenerate" message.

### Changed

- The proxy memory budget is a range, about 145-175 MB in the full worst case at 40 agents (was 80 MB, retired: about 53 MB is Node's own code). barebox is for small teams: free, local and lightweight, built to assist and to connect to many tools, not to run swarms or thousands of agents. Measured about 100 / 113-120 / 127-133 / 143-172 MB at 10 / 20 / 30 / 40 agents, quiet to busy machine; normal use about 85-120 MB.
- `hold.maxBody` now defaults to 52428800 (50 MB), was 1048576. A body over the cap is denied `403 body too large to hold`.
- The audit file carries a body's length and SHA-256 only (the `body` line), never its content. The ask payload carries the 4 KB `bodyPreview` (card numbers masked except the last 4).
- Long audit fields are cut before they reach bareguard (`url` to 400 characters, `note` and `reason` to 200), so the ids that join an ask to its outcome survive bareguard's 1000-byte `meta` limit.
- A denial reads `403 denied: <rule>[: reason]`; an ask carries the gate's rule (`rwx.ask`, `flags.cardLike`, `flags.paymentPath`) and letter.
- Request bodies of 64 KB or less are read in the agent's working slot before the gate decides; a waiting request's body is spooled to `<runtime>/held/<id>` when it enters the hold line.
- `holds.add` takes `preview`, `bodyBytes` and `bodyFile` in place of `body` (internal shape).

### Known

- Memory varies with machine load: identical 40-agent runs read 143-172 MB. Audit file size does not move it (205 MB of audit read the same as 3 MB), though the first ask of each gate still reads the whole file. Under 54,000 more allowed requests memory stayed flat (98.7–99.0 MB).
- `BAREGUARD_RWX_LETTERS` set in the shell that starts `sbx` overrides the mode letters (for example `--mode ask` then allows a POST without asking), because barebox passes no explicit letters. The sandboxed agent cannot set it.
- Held bodies can add up to about 2 GB on disk in the runtime dir (50 MB cap per request, 40 agents).
- API keys inside a body still show in the ask file's 4 KB preview.

### Removed

- **Breaking:** the `createProxy` option `maxLogBody`.
- **Breaking:** the separate `<runtime>/audit.jsonl` and the `runtimePaths().gateAudit` path; `runtimePaths().audit` is now `gate.jsonl`.
- The `req` audit line and request-header logging: no request header is written to the audit file. `scrubSecrets` and `SENSITIVE_HEADERS` are gone; the `redact` hook stays and now shapes annotate `meta`.
- **Breaking:** `hold.shouldHold` and `hold.match` (replace with `gateFor`); `run()`'s internal `shouldHoldForMode` and `holds.js`'s `matchPath` / `ShouldHold` type.

### Security

- The audit file holds no request header and no body content. Card numbers are masked in the ask files' 4 KB preview. Known gap: other secrets inside a body still show in the ask file's preview until bareguard redaction lands.
- The config file is hidden inside the sandbox wherever it resolves (the mask follows `XDG_CONFIG_HOME`).
- Label folders are hidden inside the sandbox the same way, so the agent cannot rewrite a letter for the next run.
- The modes decide, with no keyword patterns: the gate runs with empty content patterns, so no word in a URL or method (`remove`, `drop`, `TRUNCATE TABLE`) asks or denies on its own. Only the mode letters, the labels and the floor (card number, payment path) decide.

## [0.4.0] - 2026-10-29

### Changed

- Held requests are one per agent (pre-1.0 behaviour change): each agent has at most one held request being read or parked; later ones wait in line, unread, in order. At most 16 wait; the next gets `429 hold queue full`.
- The hold deadline counts from arrival (default 120 s, `never` supported), time in line and reading the body included; a request past its deadline is denied `hold timeout` whether waiting, sending, or parked.
- `proxy.removeAgent(name)` ends that agent's open connections, and its held requests end `deny` / `client gone` at once. `run()` calls it when the sandbox exits, so shutting down no longer races a held request into a `proxy closing` log line.
- An existing runtime dir you don't own (e.g. `SBX_RUNTIME=/tmp`, which 0.3.0 accepted) is now refused with a message naming the dir, its owner and a subdir to use, such as `/tmp/sbx`.
- The TCP door is one agent: every connection through `createProxy`'s TCP `port` counts as the agent `tcp` and shares one hold line. Use `addAgent` sockets (`sbx run` does) for separate lines.

### Security

- The upstream wall checks an IPv4 embedded in IPv6 in every spelling: IPv4-mapped (`::ffff:7f00:1` as well as `::ffff:127.0.0.1`) and compat forms, uncompressed loopback (`0:0:0:0:0:0:0:1`), NAT64 `64:ff9b::/96` (local-use `64:ff9b:1::/48` denied outright) and 6to4 `2002::/16`. NAT64 and 6to4 of public sites stay reachable.
- Runtime folders are owner-only (0700) whatever the umask: the runtime root, `asks/`, `answers/` and `socks/`. A runtime dir you own is tightened to 0700.
- Each minted certificate gets a random 128-bit serial instead of a shared serial file (`ca.srl`) that concurrent mints could corrupt (a failed mint reached the agent as a 502); at most 4 mints run at once.

### Fixed

- `createProxy` throws synchronously on an unopenable `logFile` and releases the runtime. A later audit-log write error prints one `sbx: audit log … write failed` line to stderr and the proxy keeps running.
- The `sbx run` "answer with" hint quotes the runtime path, so it is safe to copy-paste.
- Overlay hashing reads files in 1 MiB chunks, so very large files no longer exhaust memory.
- `run()` releases the runtime when the agent socket can't be created; the claim no longer stays held refusing a second `run()` on the same runtime as "in use".

## [0.3.0] - 2026-10-28

Breaking changes (pre-1.0): the control socket, `createProxy`'s `certDir` and `allowUpstream`, `run()`'s low-level options, the hold queue's `approve`/`deny`/`size` and the top-level `allowLoopback` option are removed or moved; `runtime` is now required. Each is marked **Breaking** below.

### Added

- M2.5 integration seam: `ask`, `auto` (the default) and `trust` modes with the card/payment floor in every mode; the `onAsk` seam plus the file-checkpoint ask channel (`asks/<id>.json` → `answers/<id>.json`, control socket deleted); `run()` wrapping proxy + launch; `sbx run [--mode ask|auto|trust] [--json] [--overlay]`; a 0600 JSONL audit log (bareguard's line shape deferred to M3); `sbx pending` / `approve` / `deny` refuse when no live proxy owns the runtime.
- M4 undo layer: per-run overlay tracing paper with `sbx diff` / `commit` / `rollback`, conflict flagging (refuse by default, `--skip-conflicts`), and `node_modules` invisibility. Diff walks the merged view with node inside the mount (no shell); `commit` stages into the project and swaps by journaled rename, undoing every step on failure (a full undo reports nothing was applied; a partial one names the steps not undone and keeps the commit folder with the originals); it strips setuid/setgid bits, and committed files get fresh mtimes. `rollback` reports diff's answer, or raw upper paths when the project is gone. Needs bubblewrap ≥ 0.11.0; older bwrap gets a clear refusal.
- The agent always starts in the project dir.
- The commit applies under read-only project folders.
- Rollback always removes the overlay upper, whatever the agent left there.
- The walker has no output cap, and node is resolved wherever it is installed.
- One proxy per runtime, enforced by a kernel-held lock: `createProxy` binds an abstract unix socket named from the runtime's real path, device and inode and holds it while the proxy lives. A second live proxy throws "in use" naming the owner's pid, before touching sockets or `asks/`. The kernel frees the lock when the process dies (SIGKILL included), so there is no stale claim and no takeover. `<runtime>/owner` (0600) only names the pid.
- `sbx pending`, `approve` and `deny` need a live proxy on the runtime and refuse otherwise.
- `SBX_OVERLAY_IGNORE=a,b` extends the list of folders the overlay layer ignores (`node_modules` is always ignored).
- Locked credential paths: `launch` hides 21 credential stores from the agent (keys, password stores, keyrings, browser profiles, cloud/cluster/container credentials, `gh`/`op` CLIs, token files). Folders are masked with an empty tmpfs and files read empty; a symlinked drawer is masked at its real target inside `$HOME` or the project. `~/.claude` is deliberately left visible.
- The upstream wall lives in `src/wall.js`: every resolved IP is checked after DNS, unresolvable names fail closed, and the dial is pinned to the checked IPs. One writer (`denyRes`) produces every HTTP error response.
- The agent sandbox always runs with bwrap `--new-session`, so its stdin is never the terminal.

### Security

- The audit log is owner-only (0600) and scrubs sensitive header values to `[redacted]` before any user `redact` hook runs.
- Ask and answer files are owner-only (0600); `sbx approve`/`deny` accept only `h<n>` ids; `sbx pending` and `sbx run` strip terminal control sequences from agent-controlled fields before printing.

### Removed

- **Breaking:** Control socket (`createProxy`'s `controlSocket` option, `SBX_SOCK`): decisions flow through the file checkpoint (`<runtime>/asks` + `<runtime>/answers`) or `hold.onAsk`; the migration guards are deleted.
- **Breaking:** `createProxy`'s `certDir`. Certificates always live in `<runtime>/certs`, and `runtime` is now required.
- **Breaking:** `createProxy`'s `allowUpstream`. There is no escape hatch around the upstream wall.
- **Breaking:** `run()`'s `gate`, `match`, `shouldHold`, `pollMs`, `proxyPort` and `extraEnv`. Use `createProxy` + `launch` for low-level control.
- **Breaking:** The hold queue's `approve(id)`, `deny(id)` and `size()`, and `body` on `pending()` entries (the ask payload carries `bodyPreview`).
- **Breaking:** The library's `ASK OPEN <id>` write to stderr. The library never prints.

### Changed

- **Breaking:** Test-only options moved under one key: `createProxy({ unsafeTestOnly: { allowLoopback, resolveUpstream } })`, `run({ unsafeTestOnly: { allowLoopback } })`. The CLI variable is renamed from `SBX_ALLOW_LOOPBACK` to `SBX_UNSAFE_TEST_ALLOW_LOOPBACK`.
- `onEvent(e)` on `createHolds` / `createProxy`'s `hold` / `run()`: `{ type: 'ask', ask }` when a hold parks, `{ type: 'decided', id, decision, reason }` when it settles. `run()`'s `asks` result is built from these events.
- `sbx run` prints how each ask ended: `decided <id> <allow|deny> [(reason)]`, or `{"ev":"decided","id","decision","reason"}` with `--json`, between the `ask` and `done` lines. A hold whose client went away reports `deny` / `client gone` (also in `run()`'s `asks`).
- Decisions are written as `allow` / `deny` everywhere, the audit log included. `approve` is still accepted, as an alias in answer files only.
- `sbx` results go to stdout; every error, refusal and usage-on-error goes to stderr through `err`. `--help` stays on stdout, exit 0. Exit codes don't change.

## [0.2.0] - 2026-10-27

Graduation rewrite: the M0–M2 POCs become a library. The POCs (Oct 26, `poc/`, not shipped) passed all three go/no-go gates:

- walls + front door: 14/14 checks, red-team 8/8
- inspection inside HTTPS: curl, node, python requests and git over the real internet
- hold-and-ask: a 9-scenario matrix

### Added

- `createProxy`: TLS-inspecting front door with on-demand per-host certs (via `openssl`), per-agent unix sockets as identity (`addAgent`), an opt-in test TCP listener bound to 127.0.0.1 only, and `ready`/`close` lifecycle.
- Upstream wall: DNS is fail-closed (every answer checked, unresolvable names denied) and the checked IP is pinned into the dial, so there is no rebinding. Loopback, link-local, private LAN (RFC 1918, CGNAT, ULA) and host addresses are denied; `allowUpstream` and test-only `allowLoopback` are the opt-ins.
- Hold queue: requests park for approve/deny or time out; holds abandoned by a disconnecting client are dropped; `maxBody` caps queued bodies.
- `launch`: bwrap sandbox with locked paths, a CA trust bundle exported through the usual env vars, and the runtime sockets masked from the sandbox (including a runtime reached through a symlink).
- `sbx` CLI: `pending`, `approve`, `deny`, `--help`, defined exit codes; socket from `SBX_SOCK` or `SBX_RUNTIME`, with no cwd default.
- `npm run bench`: per-sandbox and proxy RSS benchmark. Measured with 20 agents: 7.8 MB mean per sandbox (budget 10), and proxy 60.1 MB idle, 71.9 MB with 20 parked holds (budget 80).
- TypeScript types, `primitives.json` and `barebox.context.md`.
- `package.json` `repository` field, which npm provenance needs. Published with SLSA provenance.

### Changed

- `createProxy` throws unless `certDir` and the control socket live inside `runtime` (real paths compared).
- HTTP handling uses the stdlib `http` server instead of hand-rolled framing.
- The `bin` path is written as `src/cli.js`, without `./`.

### Fixed

- POST/PUT bodies to real hostnames no longer hang; the client stream is paused until the upstream pipe is attached.
- HEAD requests no longer return 502 after 6 s, and slow upstreams are no longer killed at 10 s.
- Plain-HTTP requests now go through holds the same way HTTPS ones do.
- The publish workflow installs the same sandbox runner deps as CI (bubblewrap, socat, curl, openssl, userns sysctl).
- The adopter-gate quickstart uses the 0.2.0 API (`pending()`, a JSON import with `with { type: "json" }`).

### Security

- The proxy listens on 127.0.0.1 only, not on all interfaces.
- An agent can no longer approve its own holds. A read-only bind does not block `connect` on a unix socket, so the runtime is masked inside the sandbox and the control socket must live in the runtime.
- Loopback is no longer reachable through the proxy. A failed DNS lookup is denied, and the private LAN is blocked.
- `ca.key` can no longer leak through a `certDir` outside the runtime.
- Audit log is created 0600 and `Authorization` headers are scrubbed from logged lines.

## [0.1.0] - 2026-10-26

### Added

- Reserved `barebox` on npm; repo scaffold (docs, M0 throwaway POC, publish workflow).

[0.3.0]: https://github.com/hamr0/barebox/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hamr0/barebox/compare/1f144f4...v0.2.0
[0.1.0]: https://github.com/hamr0/barebox/commit/1f144f4
