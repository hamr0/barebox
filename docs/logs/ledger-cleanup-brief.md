# Ledger cleanup brief: six confirmed fixes after 0.18.0

Branch fix/ledger-cleanup, base 9f64f35 (chore/fix-ledger, on top of main 497619c = v0.18.0).
Worker: build the six changes and tests below, one item at a time, in this order. Do not commit.
Every item was reproduced by the orchestrator or the ledger worker on 2026-12-07 (evidence quoted).

Rules for every item:
- Each new or changed test is shown RED against the code before your fix (paste the failing
  assertion line), then GREEN after. A test that passes before the fix proves nothing.
- Run only the test files you touch: `node --test --import ./test/setup-env.mjs <file> > <scratch>/out 2>&1; echo "exit $?"`
  (bare, not piped). Never the full suite (peer sessions share the machine). Scratch files go
  under /tmp/claude-1000/s/664287126507/scratchpad/cleanup/ only; remove them at the end.
- JSDoc or a result shape changed in src: run `npm run typecheck`, `npm run build:types`,
  `npm run build:primitives` then `npm run check:primitives` (bare, report each exit code).
- Reuse before you add: name the existing function you reused per item. No new dependency.
- One change per item; nothing outside the item. A side finding goes in the report, not the code.
- Docs: update barebox.context.md, docs/wiki/guide.md and CHANGELOG.md (a new `## [Unreleased]`
  section above `## [0.18.0]`, headings Added/Changed/Security as the file uses) only where the item
  says so. Never list a fix to unreleased code under Fixed; these all fix released 0.18.0 code, so
  `### Fixed` is correct here.
- Stop and report (do not improvise) if a step below does not match the code you find.

## 1. An `--overlay` kept folder cannot be removed with `rm -rf`

Repro (orchestrator, real sbx, 0.18.0):

    sbx run --mode trust --overlay --name v13 -- bash -c 'rm f.txt; mkdir d; echo y > d/z'
    stat -c %a <kept>/overlay/v13/work/work   -> 0
    rm -rf <kept>   -> rm: cannot remove '.../overlay/v13/work/work': Permission denied, exit 1

Cause: overlayfs makes `work/work` mode 000 in the kernel's scratch dir. `work` is kernel scratch,
"safe to drop, never user data" (src/overlay.js setupOverlay, `emptyDir(work)`); setupOverlay and
commitOverlay already empty it with `emptyDir` (src/overlay.js:360, which chmods and retries).

Fix: when a run with the undo layer ends, empty that agent's `work` dir with the existing `emptyDir`
(export it, or a one-line exported helper in src/overlay.js if that reads better; do not copy it).
Place it in src/run.js after the box has ended (the `finally` block around `endRuntime`, src/run.js
~345-355), only when `overlay` is on, path `runtimePaths(keep).overlay(agent).work`, inside a
try/catch like `endRuntime`. The upper layer and manifest are untouched (diff/commit/rollback still
work: prove it).

Test (test/m19.test.mjs, in the "a run ends one way (needs bwrap...)" describe): an `--overlay` run
that deletes a project file and makes a dir; after the run `fs.rmSync(kept, { recursive: true })`
does not throw, and before that `diffOverlay` still lists the deletion. Red before the fix (EACCES).

## 2. A refused `sbx run` leaves an empty kept folder

Repro (orchestrator): `SBX_RUNTIME=/tmp/claude-1000/x sbx run --name v14 -- true` prints
`give --name or SBX_RUNTIME, not both`, exit 2, and leaves an empty `/tmp/barebox-1000/v14-default-<stamp>-<hex>/`.

Cause: src/cli.js run() makes the kept dir (`keptDir(...)`, line ~310) before
`needRuntime(name, true)` (line ~317), which can exit 2 (SBX_RUNTIME + --name, or a bad/foreign
named dir, src/cli.js:86-100).

Fix: do every check that can exit before making the kept dir. Shape: call `needRuntime(name, true)`
for the `--name` case before `keptDir`; keep `createRuntime()` (the no-name case, which cannot fail
on user input) where it is, after `keptDir`, so a keptDir failure never leaves a made runtime behind.
No other behaviour change; messages and exit codes stay the same.

Test (test/m19.test.mjs "kept dir (no sandbox needed)" or test/cli.test.mjs, whichever already spawns
the CLI without bwrap): with `runsDir` set to a fresh test dir through the config file (see the
XDG_CONFIG_HOME pattern in test/config.test.mjs), `SBX_RUNTIME=<dir> sbx run --name t2 -- true`
exits 2 with that message and `runsDir` holds no entry. Red before the fix.

## 3. A card number used as a key name shows unmasked in an ask

Repro (orchestrator): `findEffect('{"4111111111111111":{"to":"x"}}', 'application/json')` returns
`{"recipient":[{"path":"4111111111111111.to","value":"x"}],...}`; the form body key
`4111111111111111[to]` does the same.

Cause: src/effect.js:61 masks `value` with `maskCards` but not `path`.

Fix: `path: maskCards(path).slice(0, PATH_CAP)` (mask before the cut, as `value` does, so a cut can
never leave a partial card unmasked). Reuse `maskCards` from src/cardscan.js.

Test (test/effect.test.mjs): JSON and form bodies with a Luhn-valid card as a key; the path contains
the masked form (`************1111`, check what maskCards emits) and not the raw digits. Red before.

## 4. The refused-hosts list has no cap

Repro (ledger worker): 5000 distinct refused hosts -> `refused entries 5000 json bytes 400001`; the
CLI prints all of them on one end line (src/cli.js:467 `hosts refused (not in hosts.allow): [...]`).
Every refusal is already in the audit with method and URL, so the end line need not hold them all.

Fix (decided by the orchestrator; report if it does not fit):
- src/proxy.js: `refusedHosts` (line ~541, written only at ~576) keeps at most 100 names; past
  that it only counts (`refusedMore`, one counter, same writer). A name already in the set is not
  counted again.
- `hostsReport()` (~1466) returns `{ allowed, refused, refusedMore }`; `run()`'s result `hosts`
  carries `refusedMore` (src/run.js `hostsSeen` init ~262 and its JSDoc ~165).
- src/cli.js end line: when `refusedMore > 0`, append ` +N more (see the audit)` to the
  hosts-refused line. `--json`: check whether the done/hosts event carries the refused list; if it
  does, add `refusedMore` there too.
- Docs: barebox.context.md (where `hosts: { allowed, refused }` is described) and guide.md if it
  shows the end line; CHANGELOG Changed bullet.

Tests (test/hosts.test.mjs or test/hosts-cli.test.mjs, wherever hostsReport is already tested):
101+ distinct refused hosts (plus one repeat) -> `refused.length === 100`, `refusedMore === N-100`,
repeat not counted. Red before.

## 5. A named test for bareguard's open net check

src/policy.js:196 `net: { allowDomains: ['*'], denyPrivateIps: false }` has no test of its own: with
the line deleted, policy-content.test.mjs and gate.test.mjs give 54 `not ok` lines and none names
the cause (ledger worker, scratch mutation).

Test only (test/policy-content.test.mjs, or gate.test.mjs if gateFor is built there): one test named
"gateFor keeps bareguard's net check open: barebox decides hosts" that builds a gate with
`gateFor` the way the existing tests do and shows a GET to a non-listed domain and a GET to
`http://127.0.0.1/` are allowed in `auto` mode (or whatever decision the existing tests prove for an
allowed GET). Red: delete the line in a scratch copy of the repo (never in the tree), show this test
fails by name; restore. No src change.

## 6. The memory bench gates on one reading

scripts/bench-agents.mjs gates on one VmRSS reading per agent count against MAX_PROXY_MB 245
(line ~402), inside the bench's own noise (199-247 MB on every version, docs/logs/findings.md
2026-11-29). Decided Nov 29: gate on the median of 3 runs, and report peak heap beside RSS.

Fix:
- Run each agent count 3 times (each a fresh child, as now) and gate on the median of the 3
  worst-case/max readings per count; print all 3 and the median in the table.
- The child (scripts/bench-agents-child.mjs) also reports `process.memoryUsage().heapUsed` after
  the same forced GC at each reading; print peak heap (MB) beside RSS. The gate stays on RSS.
- Update the header comment (Method) to say so.
- Do NOT run the bench (needs a quiet machine; the orchestrator runs it). Check it parses:
  `node --check scripts/bench-agents.mjs scripts/bench-agents-child.mjs`, and typecheck if the
  scripts are in its scope.

## How the orchestrator verifies

- Re-run each red/green pair; run its own mutation per item (revert each src hunk in a scratch copy
  and see the named test go red).
- Real `sbx run --overlay` then `rm -rf <kept>` (item 1); the item 2 repro command (no kept dir left).
- Bench: 1 run on a quiet machine, announced to peers, to see it completes and prints median + heap.
- Full suite 3x in a real shell, typecheck, build:types, check:primitives, before /self-review.

## Report

Per item: files:lines changed, what was reused, the red line and the green totals, docs touched.
Then `git status --porcelain`, the exit codes of the four npm checks, and any stop or side finding.
