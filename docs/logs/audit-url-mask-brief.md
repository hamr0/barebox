# Brief: mask card numbers and userinfo in barebox's own audit URLs; ledger items 1 and 2

Branch `m14`, after 978af1e. The user picked this in `/refactor`. Item 3 is a deliberate behaviour change to the audit text. Items 1 and 2 are a test tightening and a one-line reuse.

## Item 3: one masking rule for the `url` of every line barebox writes

**Facts (verified by the orchestrator):**
- Every barebox audit line goes through `log` → `writeLog` (src/proxy.js). `holds.js` shares this `log`, for its `hold` and `hold-abandoned` lines.
- `writeLog` puts `o.url` in two places:
  - the `where` string, which is built from the raw `o`;
  - `meta`, via `metaOf`, which runs the user `redact` hook and then `cut(url, 400)`.
- Since 978af1e, the refusals before the gate (`denyRes`) log the full URL. A self-review probe showed `http://user:hunter2pass@denied.test/p?card=4111111111111111` written unmasked to both `where` and `meta.url`. Bareguard's built-in pass masked only `sk-…` keys.
- `maskCards(text)` in src/cardscan.js already masks Luhn card candidates, keeping the last 4 digits and the separators. Reuse it.

**Change:**
1. Add one small helper in src/proxy.js (e.g. `maskUrl(url)`):
   - It masks the userinfo whole: `^([a-z][a-z0-9+.-]*://)[^/?#@]*@` → `$1***@`. The decided shape is `http://***@host/...`. A username can be a token, so it isn't kept.
   - It then applies `maskCards` to the result.
   - A string with no scheme, such as the raw target logged for a 400, gets only `maskCards`.
2. In `writeLog`, apply it **once**, before both `where` and `metaOf` read the url. For example, build `o2 = typeof o.url === 'string' ? { ...o, url: maskUrl(o.url) } : o` and use `o2` for both. That makes one writer for the masked url. Masking runs before the 400-character cut, so a cut can't split an unmasked card.
3. Don't touch bareguard's own `gate`/`hold`/`approval` lines. They stay as they were before this branch; that's out of scope and the orchestrator records it in the ledger. Don't touch prompt.js `askUrl`.
4. Update the JSDoc where it describes what the audit holds, if it says or implies the URL is logged verbatim: the `redact` option in the `ProxyOptions` typedef, and the `createProxy` doc. One clause is enough.

**Required test (show it red, then green):** in `test/audit.test.mjs`, refuse `http://user:hunter2pass@denied.test/m-<id>?card=4111111111111111` with `hosts.deny: ['denied.test']`. Then assert that the deny line:
- has no `hunter2pass`, no `user:`, and no `4111111111111111` anywhere in the raw audit line text, so both `where` and `meta` are covered;
- has `meta.url` equal to `http://***@denied.test/m-<id>?card=************1111`. Check the exact form against maskCards' real output.

Red: with the `writeLog` masking reverted, paste the output. Green after.

## Item 1: the audit test's waiter case must fail when the waiter path doesn't run

The orchestrator's mutation removed the waiter's timeout refusal, so waiters re-decide and ask again. Under that mutation, `a 400 without Host, a host deny and a host-ask hold timeout ...` still passed and hosts.test.mjs:316 went red. The fix is one assertion in that test: slow.test was asked **once**. Count the audit's ask record for that host, for example the `hold` annotate lines whose url names slow.test. Check which line marks one ask before you choose it. Then **show the assertion red** under that same mutation (in a scratch copy, never the repo tree) and green without it. The mutation, in the `if (r === 'timeout') {` block of `handleRequest`, deletes the `discard(creq); denyRes(cres, 403, 'denied: hold timeout'); return;` lines, so control falls through to `hd = hostDecision(url.hostname);`.

## Item 2: the upgrade refusal uses targetUrl

In `server.on('upgrade', ...)`, replace the hand-built URL with `targetUrl(creq)?.toString() ?? t`. Then delete the `host` local if nothing else uses it. test/upgrade.test.mjs must stay green. If a test there asserts the exact old URL text and now fails, stop and report; don't edit the test.

## Run

Use targeted runs only, never the full suite. Run `node --test --import ./test/setup-env.mjs test/audit.test.mjs test/upgrade.test.mjs test/hosts.test.mjs test/proxy.test.mjs test/holds.test.mjs`, then `npm run typecheck`. Check `cat /proc/loadavg` before each run: a peer session is running a 20-minute suite until about 19:58 UTC. If load is over 15, wait.

If a fact here is wrong, stop and report. Don't commit.

## Done when

- [ ] maskUrl + writeLog applied once; JSDoc updated
- [ ] item 3 test red (pasted) then green
- [ ] item 1 assertion red under the mutation (pasted) then green
- [ ] item 2 one-line change; upgrade tests green
- [ ] targeted files green, typecheck clean
- [ ] report: files touched, the diff summary, anything you saw and didn't fix

## Orchestrator verification

Read the diff. Run my own mutation (skip maskUrl in writeLog) and check the test goes red. Then the full suite in a real shell, plus typecheck, build:types and check:primitives.
