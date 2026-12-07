```
  ┌──────────────┐
  │ agent inside │
  │  r   w   x   │── doorman ──▶ world
  └──────────────┘
   read undo ask

  barebox
```

> A safe, lightweight sandbox for agents that spawns in under a second. Reads pass, file writes can be undone, and anything that can't be undone (pay, send, publish, push) waits for your yes.
> For solo devs and small teams: up to 40 sandboxes share one proxy, one gate and one audit file.

<p align="center">
  <img src="https://img.shields.io/github/package-json/v/hamr0/barebox?label=version&color=2a4f8c" alt="version (auto from package.json)">
  <img src="https://img.shields.io/badge/license-Apache%202.0-2a4f8c" alt="license: Apache 2.0">
  <img src="https://img.shields.io/badge/platform-Linux-2a4f8c" alt="platform: Linux">
</p>

<img src="assets/demo.gif" width="800" alt="A scripted agent books a trip inside barebox: the search goes out free, a payment asks and gets the real key only after a yes, an email is allowed, a second payment is denied and never leaves, an unanswered upload is denied after 8 s, then the report of what barebox decided">

## What you get

- **Spawn in 0.7 s,** about 8 MB per sandbox. No root, no daemon, no image: the agent uses your installed tools.
- **Three modes, one flag:** `ask`, `auto` (default), `trust`.
- **Your payment and email domains ask in every mode,** `trust` included. List them once in the config file.
- **Keys the agent never holds:** it gets a placeholder, and the real key goes in only after the gate allows the request.
- **Up to 40 sandboxes share one proxy,** in about 95-245 MB for all of them.
- **One config file** (`~/.config/barebox/config.json`) and **one audit file** (`gate.jsonl`).

**[The guide](https://github.com/hamr0/barebox/blob/main/docs/wiki/guide.md)** covers every setting, what is and isn't blocked, how asks work, and all the numbers.

## Quick start

```
npm install -g barebox
sbx run -- claude -p "your task"       # auto mode: reads pass, sends ask (the agent gets no terminal, so -p)
sbx run --mode ask --overlay -- node agent.js   # --overlay: file writes land on an undo layer
sbx run --port 3000 -- npm run dev      # open the dev server inside at http://127.0.0.1:3000 on your machine
sbx diff --run <kept dir> && sbx commit --run <kept dir>   # keep the changes, or: sbx rollback --run <kept dir>
```

## Modes

| Mode | `r` read<br>GET, HEAD, model calls | `w` reversible<br>where an [rwxmap](https://github.com/hamr0/rwxmap) label says so | `x` can't be undone<br>every other POST, PUT, PATCH, DELETE |
|---|---|---|---|
| `ask` | free | asks | asks |
| `auto` (default) | free | free | asks |
| `trust` | free | free | free |

**Asks in every mode, `trust` included:** a card number in the body, a payment path (`/checkout`, `/payment`, `/orders`, `/purchase`), and any write to a domain you listed under `floor`:

```json
{
  "floor": {
    "pay":  ["api.stripe.com", "*.paypal.com"],
    "send": ["api.sendgrid.com", "POST slack.com/api/chat.postMessage"]
  }
}
```

Then a payment stops like this, with the recipient, amount and currency pulled from the body:

```
⏸  agent wants to SEND data to api.stripe.com
   Why:  a payment to a domain you listed (api.stripe.com)
   URL:  POST https://api.stripe.com/v1/payment_intents
   To: customer.email=buyer@example.com
   Amount: amount=35000
   Currency: currency=usd
   Allow? [y/N] (hold h1)
```

`y` allows it, anything else denies it (403, nothing leaves). An answer counts for that one request; nothing is saved. The exceptions last for the run only: a model key you allow, and a host you allow or deny on first contact. One held request per agent at a time; up to 16 more wait in line, plus up to 16 model calls waiting behind one new-key question; past either, `429`.

## Blocked by default

- **Credential files** (`~/.ssh`, `~/.aws`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, keyrings, browser profiles, ...) read as empty.
- **Your environment** is cleared; only names you pass get in, and names like `*_TOKEN` and `*_KEY` are refused.
- **Any network but the proxy:** a direct IP, a raw socket or `--noproxy` fails. UDP is denied.
- **Private and local addresses,** checked after DNS on every resolved IP.
- **Real API keys,** swapped in only after a yes, only over HTTPS, only to the key's own hosts.
- **The agent answering its own asks,** and reading the config file.
- **A runaway sandbox:** each one runs in a systemd user scope capped at memory `min(4 GB, half your RAM)` + 2 GB swap and 2000 processes (the `limits` key); with no systemd user session it runs unlimited and says so.
- **A host you never chose:** the first request to it asks (`ask` and `auto`), before its name is resolved; `hosts.deny` refuses a host in every mode. With no terminal an unknown host is refused at once.

## Not blocked yet

barebox is a guardrail against mistakes and prompt-injected agents, not a VM. Known gaps (details in [the guide](https://github.com/hamr0/barebox/blob/main/docs/wiki/guide.md#what-it-does-not-block)):

- data in a `GET` URL, and data hidden in a hostname, to a host you allowed or in `trust` (DNS resolves before the gate there);
- bodies over 64 KB are not scanned for card numbers;
- `~/.claude` stays readable.

## Numbers

Measured on Fedora with Node 22 ([all numbers](https://github.com/hamr0/barebox/blob/main/docs/wiki/guide.md#numbers)):

- **0.70 s** start to exit, vs 1.87-2.05 s for [srt](https://github.com/anthropic-experimental/sandbox-runtime);
- **~8 MB** per sandbox, vs ~100 MB for srt (a proxy each);
- **95-160 MB** for the shared proxy in normal use at 10-40 agents, and at most 245 MB in the worst case;
- **40 agents** per proxy, enforced;
- **3 of 3** exfiltration attempts blocked in every mode (Demo B).

## Demos

```
git clone https://github.com/hamr0/barebox && cd barebox && npm install
bash examples/demo-a/run.sh     # book a trip, all three modes, every cell asserted
bash examples/demo-b/run.sh     # a prompt-injected agent tries 3 exfiltrations in every mode
```

The GIF above is a scripted agent in real barebox, one unedited take. In a live run with a real model (Meta's muse), 31 requests went out: 23 with no question, and 8 stopped for a person (3 allowed, 5 denied). The real payment key reached the server once, after a yes ([video](assets/demo-a.webm)).

## Install

```
npm install barebox
```

Linux. Node.js >= 22.21 (also the Node an agent gets inside the box; a Node older than 20.11 that an agent switches to inside will not start, see `env` in the guide), `bwrap`, `socat` (1.8.0 or newer for `--port`), `openssl`; bubblewrap >= 0.11.0 for `--overlay` (Ubuntu 24.04 ships 0.9.0, and needs a one-time AppArmor step: see "Ubuntu 24.04" in [the guide](https://github.com/hamr0/barebox/blob/main/docs/wiki/guide.md#ubuntu-2404)). Two dependencies, [bareguard](https://npmjs.com/package/bareguard) and [rwxmap](https://npmjs.com/package/rwxmap), pinned exactly. The `sbx` CLI comes with it; the API is in [`barebox.context.md`](barebox.context.md).

## bare suite

- **Hands** · [barebrowse](https://github.com/hamr0/barebrowse) · [baremobile](https://github.com/hamr0/baremobile) · [beeperbox](https://github.com/hamr0/beeperbox)
- **Rails** · [bareagent](https://github.com/hamr0/bareagent) · [bareguard](https://github.com/hamr0/bareguard) · **barebox** · [litectx](https://github.com/hamr0/litectx)
- **Apps** · [fwdloop](https://github.com/hamr0/fwdloop) · [bareloop](https://github.com/hamr0/bareloop)

Built on [bareguard](https://github.com/hamr0/bareguard) and [rwxmap](https://github.com/hamr0/rwxmap). → [The whole suite](https://github.com/hamr0)

## License

Apache 2.0. See [LICENSE](LICENSE).
