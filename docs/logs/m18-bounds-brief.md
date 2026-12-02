# Brief: bound the limits values (M18)

Decision (Dec 2, user): `memoryMB` may not be more than the host's RAM; a value systemd cannot take must fail with a plain message, never a raw systemd-run error. Turning limits off stays library-only (`run({ limits: null })`); the config gets no "off".

Branch `m18`, base 5eb7db6. Do not commit; the orchestrator commits.

## Facts (checked by the orchestrator)
- `src/config.js` `checkLimits` accepts any integer: `memoryMB`/`programs` > 0, `swapMB` >= 0. `1e20` passes `Number.isInteger`.
- `systemd-run --user --scope -q -p MemoryMax=99999999999999999999M -- /usr/bin/true` fails "Numerical result out of range", exit 1 (self-review worker ran it). The same holds for `MemorySwapMax` and `TasksMax`, which are 64-bit byte/task counts.
- `src/limits.js:53-60` `resolveLimits(given, meminfo)` already reads `MemTotal` for the default memory.
- `src/run.js:136-137`: `resolveLimits` runs after `createRuntime()` (line 134), so a throw there would leave a runtime dir; `loadSecrets` (line 132) throws before any runtime dir. `src/cli.js:325-329` prints `run failed: <message>` and exits 1 on a throw from run().

## Steps
1. `checkLimits` (config, static): `swapMB` at most 1048576 (1 TB) and `programs` at most 4194304 (the kernel's pid_max ceiling); `memoryMB` at most 1048576 too, so a typo like `1e20` is refused when the config loads. Messages name the key and the bound, in the existing style.
2. `resolveLimits`: an explicit `memoryMB` above the host's RAM (`MemTotal`, in MB, rounded down) throws `limits.memoryMB <N> is more than this host's RAM (<M> MB)`. When `MemTotal` cannot be read, do not throw (keep the value). Defaults are unchanged.
3. `src/run.js`: move the `wanted = ... resolveLimits(...)` line above `createRuntime()`, so a refused value leaves no runtime dir (same rule as `loadSecrets`). Nothing else moves.
4. Update the JSDoc of `checkLimits`, `resolveLimits` and run's `limits` option; regenerate primitives.json if `check:primitives` asks.
5. Docs: in `docs/wiki/guide.md` (`### limits`) and `barebox.context.md` (the `limits` paragraph), add the bounds in one clause each: memoryMB at most the host's RAM, swapMB at most 1048576, programs at most 4194304.

## Tests (test/limits.test.mjs), each shown red on 5eb7db6, then green
- config refuses `memoryMB: 1e20`, `swapMB: 1048577`, `programs: 4194305`; accepts `swapMB: 1048576`, `programs: 4194304`.
- `resolveLimits({ memoryMB: 9000 }, meminfo of 8 GB)` throws the RAM message; `{ memoryMB: 8192 }` on 8 GB does not; an unreadable meminfo (`''`) does not throw.
- `run({ limits: { memoryMB: <more than RAM> } })` rejects with that message and leaves no runtime dir (assert the runtime path you pass, or the temp dir run would create, does not exist afterwards; prove it red by keeping the line below createRuntime).
- `sbx run` with a config whose memoryMB is more than RAM prints `run failed: limits.memoryMB ...` and exits 1 (cli test, existing config-in-temp-XDG pattern).
Paste each red, then green.

## Runs (targeted only; no full suite)
- `node --test --import ./test/setup-env.mjs test/limits.test.mjs test/cli.test.mjs`
- `npm run typecheck`, `npm run build:types`, `npm run check:primitives`
No real memory kill; no bench; no full suite.

## Report
Diff summary, red and green per test, run results, docs touched.

## How the orchestrator verifies
Rereads the diff; reruns targeted tests; mutates the RAM check away and the run.js order back in a scratch copy and expects red; a real `sbx run` with memoryMB above RAM (exit 1, message, no /tmp/sbx-* left) and one at the default (runs).
