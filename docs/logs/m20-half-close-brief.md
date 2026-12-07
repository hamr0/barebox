# M20 fix brief: a client that half-closes loses the reply

Branch m20 at de8837b (clean). Worker: fix and test; do not commit. User decision (Dec 7):
"spec it now on m20".

## What the orchestrator reproduced (real shell, load ~27)

In-box server that tolerates half-close and replies 500 ms after the request:
`require('net').createServer({allowHalfOpen:true},(c)=>{c.on('error',()=>{});c.once('data',()=>setTimeout(()=>c.end('x'.repeat(200000)),500))}).listen(P)`.
A host client (`net.connect({allowHalfOpen:true})`, writes a request, then `end()` = half-close):
- no box (control, server on the host): full 200000 bytes, half-close 200000 bytes;
- through `sbx run --port P`: full-duplex 200000 bytes, half-close **0 bytes, ended after 26-56 ms**.
Repro scripts: /tmp/claude-1000/s/729201093315/scratchpad/m20fix/client.mjs and hc.sh.
(Note: Node's own `http` server drops a half-closed client even with no box; never use it as the
test server, it proves nothing.)

## Cause (host side, read from code; prove it)

`pipeTo` in src/ports.js: the host TCP server (`net.createServer(onConn)` in `listenHost`) and
`net.connect(link)` both run with Node's default `allowHalfOpen: false`. The client's FIN ends
`c`, Node then ends `c`'s write side itself, `c` closes, and `kill` destroys both ends before the
reply arrives.

Suspected second cut (box side, unproven): the box runs
`socat -lf /dev/null ACCEPT-FD:<n>,fork,shut-down TCP:127.0.0.1:<P>`. socat's default `-t` is
0.5 s: after one side's EOF it waits 0.5 s, then exits. So a reply later than 0.5 s after a
half-close may still be cut once the host side is fixed. Prove it with a reply delay of 2000 ms
after the host fix before changing socat.

## Fix

1. Host: `allowHalfOpen: true` on the host TCP server in `listenHost` and on `net.connect` in
   `pipeTo`. `pipe()` already forwards `end()` each way. Keep `kill` on `error` and on `close`
   (with allowHalfOpen, `close` comes only after both directions are done). Say whether any other
   change was needed and why.
2. Box, only if step "2000 ms" above is red after fix 1: add `-t 60` to the box socat line (next
   to `-lf /dev/null`). Why 60: a half-closing client's reply arrives within 60 s; a client that
   half-closes and a server that never answers leave one socat fork for at most 60 s (the
   2000-process cap and the run's end still bound it). If you find a reason 60 is wrong, stop and
   report instead of picking another number.
3. Update the existing shell-line tests that pin the exact socat string (test/ports.test.mjs,
   'the same number when free...' regex) only as far as `-t 60` requires.

No new helpers. No other behaviour change.

## Required tests (each RED on de8837b, paste the failing line, then GREEN)

1. test/ports.test.mjs, describe 'openPorts (no sandbox)': host side only. Reuse the `reopens`
   pattern (a child holds the fd as the box does), but the child is a half-close-tolerant server
   replying 200000 bytes 500 ms after the first data. A host client connects to the host port,
   writes, `end()`s, and must receive all 200000 bytes. Own timeout.
2. test/ports.test.mjs, the sandboxed describe (CAN_RUN): a real `run`/`sbx` with `--port`,
   the in-box server above with a 2000 ms delay; a half-closing host client receives all bytes;
   then a full-duplex client on the same port still gets its reply (the port keeps working after a
   half-close). Own timeout. If fix 2 was not needed, this test still stays (it proves socat's -t
   does not cut it).
3. A mutation check you run yourself: with fix 1 reverted, test 1 is red; with fix 2 reverted
   (if made), test 2 is red.

Pick ports with `freeRun`, as the file does. No http module servers in these tests.

## Rules

- Targeted runs only: `node --test --import ./test/setup-env.mjs --test-name-pattern=<name> test/ports.test.mjs`,
  bare, exit code read from the bare command; then the whole ports file once. Never the full suite
  or a bench (peer sessions; load is ~27, so give sandbox tests generous timeouts, not tight ones).
- Scratch only under /tmp/claude-1000/s/729201093315/scratchpad/m20fix/. Never delete anything
  under /tmp/barebox-1000/ except a kept dir your own run printed by exact path.
- `npm run typecheck` at the end.
- Stop and report anything that does not match this brief.

## Report

The diff; each test's RED and GREEN line with exit codes; whether fix 2 was needed (the 2000 ms
evidence either way); the ports file totals; typecheck exit code.

## How the orchestrator will verify

Read the diff; run its own mutations in a scratch copy (each fix removed turns its test red);
re-run the repro above through a real `sbx run --port` (half-close gets 200000 bytes, the next
full-duplex client too); then /self-review again until no Fix now.
