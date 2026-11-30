# M11 review fix brief: the effect list can't hide, endpoint spellings, second-terminal approver (2026-11-29)

From `/self-review` of m11 (458de48..d10e700). Decided by the user on 2026-11-29: fix items 1-4 now, plus docs. Branch m11. Do not commit.

## Facts (checked by the orchestrator in a real shell, m11 d10e700)
- `src/prompt.js` effectLines shows `f.slice(0, EFFECT_SHOWN)` then `+N more`. A body with 5 shallow decoys (`to`, `recipient`, `email`, `chat_id`, `phone`) and the real `x.to` prints `To: to=a@d.test; recipient=b@d.test; email=c@d.test; chat_id=d; phone=e +1 more`. The real recipient is hidden.
- `src/effect.js` `add()` pushes every match with no count cap, and `walkJson` grows `path` with no cap. Reviewer measured `{"to":[1,…×32000]}` (64 KB) giving 32,000 entries, 238 ms. A 31,990-deep array gives a 95,972-char path, 137 ms.
- `src/lists.js` floorList → `endpointList(...).match` is exact on path. With `POST api.x.com/v1/charges`, `/v1/%63harges`, `/V1/charges` and `/v1/charges;x=1` return null. Prototype (orchestrator): decode unreserved `%XX`, drop `;params` per segment, lowercase the path, with entry paths lowercased at build. All of these then hit, `/v1/charges%2Fx` and `/v1/other` still miss, and a Twilio `{sid}` template still matches.
- `endpointList` is shared with the M9 model-endpoint list (a hit there skips the card floor). Normalisation must apply to the floor only, or a broader match widens the card-floor exemption.
- `src/cli.js` `sbx pending` (`rule=${safe(h.rule)} body=${body}`) and the non-terminal `ask` line (`ask ${c.id} … rule=${c.rule}`) print no floor entry and no effect.

## Rules (user, 2026-11-29)
1. **One limit, `LIST_MAX = 5`, owned by `src/effect.js` (exported).** Per kind, findEffect keeps at most `LIST_MAX + 1` matches and stops adding after that. Shown: up to 5 → list every one. More than 5 → list none: `To: more than 5 fields (not listed: too many to tell the real one)` (same wording for Amount:/Currency:). No "first N then +N more" anywhere. `EFFECT_SHOWN` goes; prompt.js imports `LIST_MAX`.
2. **Path capped like values,** at 200 chars. Once a path reaches the cap, children reuse it as is, with no further concatenation, so memory stays bounded on deep nesting.
3. **The floor only normalises endpoint paths** before matching. Per path segment: drop `;…` params, decode `%XX` only for unreserved chars (`A-Z a-z 0-9 - . _ ~`), lowercase. Entry paths are lowercased the same way when floorList is built. The entry returned (floorEntry, the question, the audit) is **the string the user wrote**, not the lowercased one. `endpointList` itself and the M9 model list stay exact.
4. **`sbx pending` and the non-terminal `ask` line name the floor.**
   - Both single lines gain ` floor=<kind> entry=<entry>` when `floor` is set. Both values go through `safe()`.
   - `sbx pending` then prints the effect lines under its line, using the same formatter as the terminal question. Reuse it: export effectLines, don't copy it. No color.

## Steps
1. `src/effect.js`: add `LIST_MAX`, the count cap and the path cap. Update the header comment so the rule reads "every match up to LIST_MAX + 1".
2. `src/prompt.js`: rule 1's display, importing `LIST_MAX`. Export the effect-line formatter for step 4.
3. `src/lists.js`: rule 3 in floorList only. Keep a map from lowercased entry back to the original.
4. `src/cli.js`: rule 4.
5. Docs:
   - README floor section: the "more than 5" rule, and endpoint spellings matched by case, `%XX` and `;params`. Add one known limit: a suffix such as `.json` is a different path. Add a line on `sbx pending` showing the effect.
   - `barebox.context.md` where the effect shape is described: each list holds at most 6, and 6 means "more than 5".
   - CHANGELOG Unreleased: describe what ships under Added/Security, never "Fixed". Add a Changed line for the bareguard 0.34.0 → 0.38.0 pin.
   - PRD section 9 M11 decisions: one line for rules 1-3, "decided Nov 29, user, after self-review".

## Required tests, each shown red (before your src change) then green: paste both
- prompt: 6 recipient matches (5 decoys + nested real) → the "more than 5 fields" line, and no recipient value anywhere in the To: line. 5 matches → all 5 listed.
- effect: `{"to":[1,…×32000]}` → recipient length exactly 6. A 30,000-deep nested array under `to` → every path ≤ 200 chars.
- lists (floor): with `POST api.x.com/v1/charges`, these four hit and return the entry exactly as written: `/v1/%63harges`, `/V1/charges`, `/v1/charges;x=1`, and an entry written `POST api.twilio.com/2010-04-01/Accounts/{sid}/Messages.json` matched by `/2010-04-01/Accounts/AC1/Messages.json`. `/v1/charges%2Fx` and `/v1/other` miss.
- lists (M9 stays exact): a model-endpoint list built with `endpointList` misses `/V1/messages` where `/v1/messages` is listed, so the card-floor exemption is not widened.
- cli: `sbx pending` with a parked floor ask file shows `floor=pay entry=…` and a `To:` line. The non-terminal ask line shows `floor=…`. If a test needs bwrap or unix sockets and skips in your environment, say so and list it as pending. A skip is not a pass.

## Measure (prove, don't assert)
Time `findEffect` on the 32,000-entry body and the 30,000-deep body: before and after, 5 runs each, median. Report the numbers. Expected after: each ≤ 20 ms on this box. If not, stop and report; don't tune to pass.

## Done when
- Every required test red then green, pasted.
- Scoped test files pass: `node --test --import ./test/setup-env.mjs <file> > /tmp/out 2>&1; echo "exit $?"`, for effect, prompt, lists, config, gate and the cli test file(s) you touched. Do not run the full suite.
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives` exit 0 (regenerate primitives if a JSDoc change requires it, and say so).
- `git status --porcelain` lists only: src/effect.js, src/prompt.js, src/lists.js, src/cli.js, their tests, README.md, barebox.context.md, CHANGELOG.md, docs/product/agent-sandbox-prd.md, primitives.json if regenerated.
- If a fact above is wrong against the code, stop and report. Don't work around it.

## How the orchestrator verifies
- Reruns your scoped tests and the timing.
- Runs its own mutations, each of which must turn a test red:
  - restore "first 5 then +N more";
  - remove the count cap;
  - remove the floor normalisation;
  - apply normalisation inside endpointList (M9 widened);
  - return the lowercased entry.
- Repeats the reviewer's decoy body through the real terminal question.
- Then the full suite 3x in a real shell, when the machine is free.

## Outcome (2026-11-29)
- Built by a worker and checked by the orchestrator:
  - five mutations, each red (restore "first 5 then +N more", remove the count cap, remove the floor normalisation, normalise inside endpointList, return the lowercased entry);
  - the reviewer's decoy body now prints `To: more than 5 fields (not listed: too many to tell the real one)`.
- Timing (orchestrator, load 7, median): the 32,000-field body went from 214 ms to 23-30 ms, and the 30,000-deep body to about 32 ms. JSON.parse alone is 1.6 ms and 9.5 ms; the rest is walking every field. A plain 64 KB body takes 0.1 ms. The 20 ms target is missed. Accepted by the user (Nov 29): only a crafted body pays it, and memory is bounded. No field-count stop was added.
