# Brief: allow `limits.swapMB: 0` (M18)

Decision (Dec 2, user): `swapMB: 0` is allowed and means "no swap": the sandbox is killed as soon as it passes `memoryMB`. `memoryMB` and `programs` stay positive integers (0 there makes no sense).

Branch `m18`, base 0b1f478. Do not commit; the orchestrator commits.

## Facts (checked in a shell by the orchestrator)
- `src/config.js:102-110` `checkLimits` rejects every value `<= 0` with `limits.<k> must be a positive integer`.
- `src/limits.js:59` `resolveLimits` uses `given.swapMB ?? 2048`, so 0 already passes through (`??`, not `||`). Keep it that way.
- `src/limits.js:123` `wrapSpawn` emits `-p MemorySwapMax=${swapMB}M`; `MemorySwapMax=0M` is valid systemd and is what the POC used to prove the kill (PRD line 260).
- `src/limits.js:197-199` `startLine` prints `limits: memory N MB + S MB swap, P processes`.

## Steps
1. `checkLimits`: `swapMB` accepts integers `>= 0`; `memoryMB` and `programs` stay `> 0`. Error for swapMB: `limits.swapMB must be a whole number, 0 or more`. Update the JSDoc on line 102 to say so.
2. `startLine`: when `swapMB === 0` print `limits: memory N MB, no swap, P processes`; otherwise unchanged.
3. If a JSDoc or exported shape changed, regenerate `primitives.json` (`npm run check:primitives` must pass).
4. Search docs (README.md, docs/ except docs/product/agent-sandbox-prd.md, barebox.context.md) for where `limits` / `swapMB` is documented to users and add one line: `swapMB: 0` means no swap. Report the files touched. Leave the PRD to the orchestrator.

## Tests (test/limits.test.mjs), each shown red on the current code, then green
- config loads `{ limits: { swapMB: 0 } }` and keeps `swapMB: 0`.
- config still rejects `swapMB: -1`, `swapMB: 1.5`, `memoryMB: 0`, `programs: 0`.
- `resolveLimits({ swapMB: 0 }, ...)` gives `swapMB: 0` (guards against a future `||`).
- `wrapSpawn` with `swapMB: 0` contains `MemorySwapMax=0M`.
- `startLine` with `swapMB: 0` gives `limits: memory 1 MB, no swap, 3 processes`.
Show the red by running each new test against the unchanged code (paste the failing lines), then green after the change. For the `resolveLimits` test, show red by temporarily changing `??` to `||` and reverting.

## Runs (targeted only; no full suite)
- `node --test --import ./test/setup-env.mjs test/limits.test.mjs test/cli.test.mjs`
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives`
No real memory kill: it pops a desktop notice. Do not run benches or the full suite (machine is shared and loaded).

## Report
Diff summary, red and green output per test, the four run results, docs touched.

## How the orchestrator verifies
Rereads the diff; reruns the targeted tests; mutates `>= 0` back to `> 0` and the `no swap` branch away in a scratch copy and expects red; runs a real `sbx run` with `swapMB: 0` and reads the start line and the live scope's `MemorySwapMax`.
