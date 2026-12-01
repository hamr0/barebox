# Brief: a refusal at CONNECT names its method and target (0.15.1)

Branch `fix-connect-deny`, from main b374094 (v0.15.0).

## Problem (found by the orchestrator in a real Claude Code run on v0.15.0)

An HTTPS host refused at the CONNECT step wrote `deny 403 denied: host not in hosts.allow` with no `method` and no `url`; only the adjacent `host` line named the host. The 0.15.0 CHANGELOG and barebox.context.md say every refused request's deny line names its method and URL, host deny included.

**Verified in src/proxy.js:**
- `handleConnect(sock, target, rest, agent)` has three refusals: `denyRaw(sock, 400, 'bad connect line')`, `denyRaw(sock, 403, hd.reason)` after `hostRefusal`, and `denyRaw(sock, 403, verdict.reason)` after `checkUpstream`. None passes `target`.
- `denyRaw(sock, code, note, url)` logs `url` only. The `upgrade` refusal passes a URL, and the inner `connect` refusal passes `creq.url`. Neither logs a method.
- `writeLog` already masks any string `url` (`maskUrl`). A `host:port` string has no scheme, so it gets only the card mask; no new masking is needed.
- `head too large` is refused before any request line is parsed, so it has no method or target. It stays as it is.

## Change: one rule, in denyRaw

1. `denyRaw` gains a `method` and logs it the same way as `url`, as a conditional spread: absent means no key. Choose the smallest shape that matches the file's style, for example `denyRaw(sock, code, note, url, method)`. Update its comment to say "`url` and `method` are the target and method the proxy saw, for the proxy log only".
2. `handleConnect`: all three refusals pass `target` as the url and `'CONNECT'` as the method. That's the raw request target: for the bad-line 400 it's whatever was sent, and the 400-character cut in `metaOf` bounds it.
3. The `upgrade` refusal passes `creq.method`. The inner `connect` refusal passes `'CONNECT'`.
4. Leave `head too large` alone. Touch nothing else.

## Required test (show it red, then green)

In `test/audit.test.mjs`, in the describe `a refused request names its method and URL`, add one test, reusing `withProxy` and its `proxyOpts`. It sends raw CONNECT lines over `net` to the proxy port and asserts each refusal's deny line. Match each line by its unique host; never just "some line exists".
- `CONNECT denied-<id>.test:443 HTTP/1.1` with `hosts.deny` containing that host. The 403 deny line has `meta.method === 'CONNECT'` and `meta.url === 'denied-<id>.test:443'`.
- A bad connect line, e.g. `CONNECT bad_host!<id>:443 HTTP/1.1`, gives a 400 deny line with method CONNECT and url equal to that raw target. Check what `HOST_RE` rejects first, and pick a target it rejects.
- The wall refusal at CONNECT, an allowed host whose name resolves to a private IP. Use the existing DNS stub option (`resolve`, or whatever the createProxy option is called; check `ProxyOptions`) with `hosts.allow` for that host. Expect a 403 deny line with method CONNECT and url `<host>:443`. If the stub can't be passed through `withProxy` with `proxyOpts`, stop and report.

Red: in a scratch copy, revert only `handleConnect`'s three call sites to their old form, and show the test failing on the missing method or url. Then green.

Also run test/upgrade.test.mjs, which must stay green. If an existing test asserts the exact old deny-line shape and now fails, stop and report; don't edit it.

## Run

Targeted only: `node --test --import ./test/setup-env.mjs test/audit.test.mjs test/upgrade.test.mjs test/hosts.test.mjs test/wall.test.mjs test/proxy.test.mjs`, then `npm run typecheck`. Check `cat /proc/loadavg` first and wait if it's over 15. Run mutations in a scratch copy under /tmp/claude-1000/-home-hamr-PycharmProjects-barebox/d1c88415-15fd-4067-b637-5389e7cb88f1/scratchpad/ (copy src, test and package.json; symlink node_modules). Never in the repo tree. Don't commit. If a fact here is wrong, stop and report.

## Done when

- [ ] denyRaw logs method; handleConnect's 3 refusals, upgrade and inner connect pass it
- [ ] test red (pasted), then green
- [ ] targeted files green, typecheck clean
- [ ] report: files touched, diff summary, anything seen and not fixed

## Orchestrator

Docs wording (barebox.context.md, CHANGELOG 0.15.1); my own mutation; full suite; a real `sbx run` CONNECT refusal checked in gate.jsonl.
