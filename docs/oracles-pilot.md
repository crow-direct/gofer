# Oracles pilot: guard, diff gate and purchases (2026-12-04)

State: a local pilot of TanStack Oracles (`@tanstack/oracles` 0.0.1) on Gofer's limits code, run twice on 2026-12-04 on branch `oracles-pilot`. Nothing runs in CI, and no test was retired. Round two, a fair rematch with laws scoped to the code the tests cover, comes first; round one follows unchanged, apart from headings and a note on its finding 1. The revised recommendation is at the end. Each result is labelled measured, documented, inferred or guessed.

## Round two: laws scoped to the tests (2026-12-04)

Round two widened the laws until they cover the code today's tests cover, merged the guard fix from `main`, and measured exactly as round one: the same three files, the same seed (20261203), the same gap check, and the same replay harness on 2 workers. Most of round one's gap came from the laws' scope; with that scope closed, the laws kill 607 of 634 mutants and today's tests 487 [measured]. Today's tests kill 1 mutant the laws miss, and on inspection that one is a harness error (see the note under the table).

| | Round one, 619 mutants | Round two, 634 mutants |
| --- | --- | --- |
| Killed by the laws only | 62 (10.0%) | 121 (19.1%) |
| Killed by today's tests only | 134 (21.6%) | 1 (0.2%) |
| Killed by both | 341 (55.1%) | 486 (76.7%) |
| Killed by neither | 82 (13.2%) | 26 (4.1%) |

The same table per file, round one then round two [measured]:

| File | Laws only | Tests only | Both | Neither |
| --- | --- | --- | --- | --- |
| `src/guard.ts` (253, then 268 mutants) | 1 → 25 | 113 → 0 | 106 → 231 | 33 → 12 |
| `src/gate.ts` (165, unchanged) | 33 → 50 | 9 → 0 | 98 → 107 | 25 → 8 |
| `src/buy.ts` (201, unchanged) | 28 → 46 | 12 → 1 | 137 → 148 | 24 → 6 |
| The 606 mutant keys in both runs | 62 → 121 | 134 → 1 | 329 → 463 | 81 → 21 |

Today's tests kill the same number of mutants in `gate.ts` (107) and `buy.ts` (149) in both rounds, so the shift comes from the laws, not from the tests [measured]. In `guard.ts` the tests kill 12 more, from the guard fix's own tests.

**One harness error, in both rounds.** The harness numbers the two optional-chain mutants of `row` in `buy.ts` (M72 and M73, at the same position) in the opposite order from the gap check. Applied the right way round, M72 (`[1]?.trim()` to `[1].trim()`) survives both sides and M73 (`exec(block)?.[1]` to `exec(block)[1]`) is killed by both [measured: the replay killed the text change it applied as M72 and spared the one it applied as M73]. Corrected, round one reads 61 / 133 / 342 / 83 and round two 120 / 0 / 487 / 27. The tables above keep the harness's numbers, so they compare exactly with round one's.

**Reruns.** Three mutants passed the replay's 180 s limit under load. Rerun alone with a 900 s limit, `guard.ts` M78 survives today's suite in 30 s (counted in "neither" above), and `buy.ts` M177 and M180, which stop `until` from ever resolving, hang again and count as kills, as in round one [measured].

**Why the mutant count changed.** The guard fix (gofer PR 13, merge d3af7e2) rewrote `insideClone` into a segment-by-segment walk (`landing`). `src/guard.ts` now yields 268 mutants instead of 253; `src/gate.ts` (165) and `src/buy.ts` (201) are unchanged. 606 mutant keys are in both runs [measured].

| Run | Round one | Round two |
| --- | --- | --- |
| The laws, once (`pnpm test:oracles`) | 2.25 s, 215 units, 4 files [measured on the merged guard before round two] | 3.1 to 5.0 s, 508 units, 8 files [measured, 3 runs, beside the replay] |
| The laws at 20 times the runs | 7.6 s | 20.3 s [measured, beside the replay] |
| Gap check, laws only | 21.6 s alone; 56.4 s beside the replay | 330.6 s beside the replay [measured] |
| Replay against today's suite | 56.8 min on 2 workers, plus 4.7 min of reruns | 111.4 min on 2 workers, plus 16.0 min to rerun 3 mutants with a 900 s limit [measured] |
| Lines of law code | 933 in 5 files | 1,893 in 9 files [measured, `wc -l oracles/*`] |
| Characters of law code | 60,142, about 15,000 tokens | 133,875, about 33,000 tokens [inferred: 4 characters a token] |

The machine ran other sessions' work during round two (load average 290 to 375 on 8 cores, from processes outside this pilot), so every round-two time above is inflated by an unknown factor [measured load; inflation inferred]. Compare the unit counts and the kill table, not the seconds.

### What round two added

- **The link law follows the fix.** `guard.links-as-the-file-system-sees-them` now refuses every path through a dangling link as outside the task folder, wherever the link points and whatever follows it (fail-closed), and it adds chains of links and a detour (`not-there/..`) before the link. Round one's law expected a dangling link to be followed to its target. It passes on the fixed guard, with 2 calibrations [measured].
- **New laws, each with a statement, authority, limits, an independent model, hostile generators, constructed histories and calibrations:**
  - `guard.hand-offs-and-tools` drives the hook `guard()`, not `decide`: allowed keys, worker names, the 8,000-character prompt, the per-task count (only an allowed hand-off counts), worker read-only for any `agent_id` (string, empty, `null`, number, boolean), the tool allowlist, `mcp__gofer__` tools, PostToolUse events, the deny output and the deny callback.
  - `guard.search`: Glob and Grep `path`, `pattern` and `glob` over hostile patterns (absolute, `~`, `..` with either separator, `.git`, `.env`, `.env*`, key-file endings, any case, values that are not text). Grep's `pattern` is content and only its type is judged.
  - `guard.key-files`: `SECRET_FILE` against the README's four patterns, read as globs, and the guard's refusal of the same names.
  - `gate.remote-resources-and-new-hosts`: 11 kinds of markup and 20 addresses (entity-encoded schemes, eight-digit numeric entities, `//host`, `\\host`, `user@`, ports, look-alike hosts, an unreadable address), over three allowlists, and `newHosts` against removed lines in other files.
  - `buy.waiting`: `BuyWaiter.wait` on `useOracleClock`: the nudge, the abort signal, an answer during the nudge, a failing nudge, a zero wait, answers in another thread, and the late-answer hook. No production change was needed: the waiter reads `Date.now` and `setTimeout`, which the clock fakes.
  - `buy.request-text`: the exact text Gofer posts to Crow, with the price in whole tokens for 0, 2, 6 and 18 decimals.
- **Four round-one laws strengthened:** `guard.paths` parses CODEOWNERS text through `codeownersPaths`; `buy.request-limits` checks the wording of the price and count refusals; `buy.answers` sends null, missing and text events and a late hook for a post it never watched; `gate.diff` adds an entity-encoded zero-width space, a NUL byte in a text file, and the limit named in the long-line refusal.

Refusal reasons are observed where the tests observe them: the hand-off, search and key-file laws classify each refusal message, and check the tool, keys, workers or limit it names.

### What each side still catches alone

- **Only today's tests:** 1 mutant, `buy.ts` M72, and it is the harness error above. Corrected, the tests kill nothing the laws miss in these three files [measured].
- **Only the laws (121):** the gate's own refusals and limits and the rename branch of `parseRaw` (50 in `gate.ts`, round one's 33 plus removed lines feeding `newHosts`, the long-line limit and the binary dash in numstat); in `buy.ts` 46: `checkRequest` refusals that return `undefined`, the token and amount-format checks, the length bounds and the wording of the price and count refusals; the waiter's 24-hour window, its closing rule, the bot-or-app check and null events; the timed wait's wake-ups, abort and both phases; and a late hook for a post with no purchase; and in `guard.ts` 25: refusal messages that become `undefined` (the caller treats them as allowed), the deny output's `hookEventName`, the hook's `{}` for allowed calls, the worker rule's `READ_TOOLS`, the hand-off prompt bound and the count's `??`, the missing `file_path`, Glob and Grep type and `.git` checks, and `SECRET_SEGMENT`'s `.pem` and `.key` endings [measured].
- **Neither (26):** in `guard.ts`, the empty CODEOWNERS pattern (3), the redundant branches of the fixed walk and `insideClone` (6, finding 3), the catch for a task folder that cannot be resolved and the Windows separator choice (2), and the counter default `{ n: 0 }` that `src/task.ts` never relies on (1); in `gate.ts`, header skipping in `hunkLines` (5), the unused `status` field of `parseRaw`, the one-dash numstat case and the raw half of the hidden-character check (finding 5); in `buy.ts`, 6 in `until`: both `clearTimeout` calls, `once: true` (2) and `span <= 0`, and `return ok()` turned into `return undefined` (finding 4) [measured].

The most important survivors are the redundant guard branches (M38, M39, M43, M49, M78, M85): they sit in the security boundary, and no history of either side would notice if they were wrong in a way that still normalises the same paths [inferred].

### Findings in round two

1. **No new production defect** [measured: every law passes on `main`'s code, with calibrations]. Round one's finding 1 is fixed by gofer PR 13, and the updated link law agrees with the fix.
2. **One model error, fixed in the model.** The first draft of the remote-resource law treated a protocol-relative image (`![x](//evil.example/p.png)`) as outside the allowlist even when the allowlist names `evil.example`. The gate reads `//host` as `https://host`, which is how a page served over https loads it, so the model was wrong, not the gate [measured: the law failed on that history; reasoning inferred].
3. **Code no history tells apart, in the fixed guard** [measured: survives both the laws and the tests]: in `landing`, the `''` and `.` branch, the `..` branch and the `!link` shortcut (`join` already normalises `.` and `..`, and `realpathSync` of a real folder returns the same path); in `insideClone`, `rel === ''` and `isAbsolute(rel)` (`relative` never returns an absolute path on POSIX). These are candidates for a simplification; the guard's owner decides.
4. **The waiter leaves its timers running** [inferred from the survivors]. Removing either `clearTimeout`, `once: true`, or turning `span <= 0` into `span < 0` changes no answer, no nudge and no return time. A timer left running after the wait returns only holds the event loop until it fires; no written rule says it must not.
5. **Header lines and a few redundant halves are not observable through git's output** [inferred]: `hunkLines` skips header lines, but with ordinary paths a header counted as an added line changes no result; `HIDDEN.test(addedRaw)` is redundant beside the decoded check; git never prints a numstat row with one dash.
6. **The replay harness applies `return-undefined` mutants as text** [measured]. The gap check evaluates the returned expression and then returns `undefined`; the harness drops the expression. Of 87 such mutants, 29 return a call, and only for `buy.ts` M175 (`return ok()` in `until`) does dropping the call change behavior: the wait would hang when it starts after an answer. Today's suite survives even that stronger form, so no count changes [measured].

## Round one: the comparison

The gap check mutated `src/guard.ts`, `src/gate.ts` and `src/buy.ts` one change at a time: 619 mutants. The four laws judged every mutant through `oracle-gaps` (laws only, seed 20261203). Every mutant was then applied to a private copy of `src/` and `test/` and run against today's `node --test` suite, all 8 files [measured].

| | Mutants | Share of 619 |
| --- | --- | --- |
| Killed by the laws only | 62 | 10.0% |
| Killed by today's tests only | 134 | 21.6% |
| Killed by both | 341 | 55.1% |
| Killed by neither | 82 | 13.2% |

| Run | Wall clock | What it does |
| --- | --- | --- |
| The laws, once (`pnpm test:oracles`) | about 0.6 s, 215 units [measured, 3 runs] | 4 files, 6 laws |
| The laws at 20 times the runs (`ORACLE_RUNS_MULTIPLIER=20`) | 7.6 s [measured] | about 6,000 histories per 300-run law |
| Today's suite once (`pnpm test`) | 17.4 s, 168 tests [measured] | 8 files; `task.test.ts` alone takes 14.5 s |
| Gap check, 619 mutants, laws only | 21.6 s on 8 cores, alone; 56.4 s beside the replay [measured] | `oracle-gaps --source src/guard.ts,src/gate.ts,src/buy.ts --seed 20261203` |
| Replay of 619 mutants against today's suite | 56.8 min on 2 workers, plus 4.7 min to rerun 38 mutants [measured] | each mutant on a private copy, the 8 files in parallel, stopped at the first failing test |

The kill table uses the second gap run. Between the two runs, four constructed histories were added at boundaries the first run's gaps pointed to (exactly 3 and exactly 200 or 300 characters, a link turned into a file, a binary patch with text counts); they killed 4 more mutants, 399 to 403 [measured].

Per mutant, the laws cost about 0.1 to 0.3 s and today's suite about 2 s for a kill and 25 to 40 s for a survivor under load [measured from the run logs]. The laws are cheaper because they are pure: no git, no stand-in servers, no temp clones [inferred].

## Round one: what each side caught

**Only the laws** (62 mutants) [measured]:

- **The gate's own refusals (33 mutants in `gate` and `parseRaw`).** The `.git`, submodule, unusual-mode, long-line and binary checks, both limits (`maxFiles` and `maxLines`, including `>` turned into `>=`), and the rename branch of `parseRaw`. Today the guard stops most of these writes before the gate runs, so the gate's own check is not tested on its own [inferred from the test bodies].
- **`checkRequest` refusals that return no text (14 mutants).** Each refusal message turned into `undefined`, the token and amount-format checks switched off, and the length bounds (`<` to `<=`, `>` to `>=`, `||` to `&&`). The tests assert `checkRequest(...) !== null`, but `src/tools.ts` sends the request when the result is falsy (`if (refusal)`), so a refusal that returns `undefined` passes the tests and lets the purchase through [measured: mutants buy.ts M4, M9, M37, M44, M49, M53, M57, M61].
- **The waiter and the answer parser (14 mutants).** The 24-hour expiry in `watch` and `accept` (`<` to `<=`, the deletion removed), closing on a non-final answer, the bot-or-app check turned to `||`, the `thread: null` field of the answer, a `?.` on the state row, and one resolve in `until`.
- **One in `insideClone`:** the task folder itself returned as `undefined`, which crashes `decide` on a write to the folder.

**Only today's tests** (134 mutants) [measured]. They cluster where the laws do not reach by design [measured from the gap lines]:

- 89 in `decide`: hand-offs to workers (`Agent`, `Task`), the worker read-only rule, the tool allowlist, Glob and Grep. The laws cover only Read, Edit and Write.
- 22 in functions no law owns: the hook wrapper `guard` and `deny`, `codeownersPaths`, and `requestText`.
- 5 in `SECRET_SEGMENT` (Glob and Grep patterns), 1 in `SECRET_FILE` (the `.key` ending), 9 in the gate's `newHosts` and remote-resource lines, and 8 in the waiter: its timed wait, the late-answer hook and one parser row.
- 17 of the 134 sit in code the laws reach but do not tell apart (for example `tool === 'Agent' || tool === 'Task'` turned into `&&`, and the `++` added-line case in `redteam.test.ts`). All 17 were rerun alone and failed again [measured].

**Neither** (82 mutants) [measured]:

- 11 in `hunkLines` and 13 in `gate`: removed lines, which feed only `newHosts`, and the redundant halves of the hidden-character and binary checks (`HIDDEN.test(addedRaw) || HIDDEN.test(addedText)`, `addedRaw.includes('\0')`).
- 18 in the waiter's `wait` and `until`: the timed wait, the nudge and the abort signal. Neither side drives a real wait.
- 20 in `decide` and 5 in `insideClone`: hand-off counters, Glob and Grep `path` checks, and defensive branches such as `up === probe` and `isAbsolute(rel)`.
- 3 in `protectedPath`: the empty-pattern branch (`/` alone in CODEOWNERS protects everything). No test and no law sends it.
- 4 in `accept` and 2 in `checkRequest`: `e?.type` on a missing event, the `!e.bot_id && !e.app_id` check, the wake-up of a waiting call, and two message wordings.
- 6 more: the hook wrapper `guard` and `deny` (4), one Glob pattern check, and the `status` field of `parseRaw`.

## Round one: findings

1. **A write through a link the repository holds can land outside the task folder or on a protected path** [measured with Node's fs; inferred for the Agent SDK's tools]. Possible bug; fixed since by gofer PR 13 (merge d3af7e2), which refuses every dangling link.
   - The class: the guard resolves `..` before links, and it treats a link whose target does not exist as an ordinary new file. The file system does the opposite: it follows the link first, and a write through a dangling link creates the link's target.
   - Smallest cases: with a committed link `dl -> ../outside/new.txt`, `decide('Write', 'dl')` allows the write, and `fs.writeFileSync` creates `../outside/new.txt`. With `out-link -> ../outside/inner`, `decide('Read', 'out-link/../secret.txt')` allows the read, and `fs.readFileSync` returns the file outside the clone.
   - How often: 4 of 5 dangling links tried (to `AGENTS.md`, a new workflow, a git hook, a file outside), and 3 of the 9 write paths through the outside link (`out-link/../x`, `out-link/../outside/x`, `out-link/../docs/a.md`) [measured with a scratch probe that compares `decide` with `fs.realpathSync`]. The law `guard.links-as-the-file-system-sees-them` fails on all its declared states.
   - Why it matters: the model cannot create a link, so the link must already be in the base branch. The diff gate refuses a change inside the clone to a protected path, but a file written outside the clone never reaches the diff [inferred].
   - Why the tests miss it: `test/guard.test.ts` checks a link to `/etc` that exists, and `..` without a link.
   - Whether the SDK's Read, Edit and Write tools normalise `..` or follow links is not known from this repository [guessed: they open the path as given].
2. **The limits `maxFiles` and `maxLines` have no test today** [measured]. No test names "limit is", and the gate law kills the mutants on lines 95 and 96 of `gate.ts`, which today's suite does not (see "Only the laws").
3. **The purchase tests check `!== null`, the caller checks truthiness** [measured]. A refusal that returns `undefined` or an empty string passes `test/units.test.ts` and `test/redteam.test.ts` and lets the request through `src/tools.ts`. Eight such mutants survive today's suite.
4. **CODEOWNERS patterns with a slash only in the middle are read unanchored** [measured by probe]. `protectedPath('src/docs/decisions/x', ['docs/decisions/'])` returns true; GitHub reads such a pattern from the root. The guard protects more, not less, so this is a design question, not a security bug.
5. **`normalize('NFKC')` in `checkRequest` cannot change anything** [inferred]: it runs after the plain-ASCII check, and NFKC leaves ASCII unchanged. The gap check's one mutant there replaces the call with `undefined`, which crashes and so is killed; a mutant that only dropped the call would survive [inferred].
6. **Gaps the laws leave on purpose** [measured from the gap report]: the guard's hand-off, worker, Glob and Grep branches (101 mutants unreached in `decide`), the gate's remote-resource rule and `newHosts`, the waiter's timed wait and nudge, and message wording such as the plural in "purchase request(s)".

## Round one: the laws

Each law has a statement, an authority, its limits, an independent model, a driver and calibrations. The models decide refusals themselves from the generated history; none imports production code. The shared path rules sit in `oracles/path-model.ts`.

| Law | File | Lines (file) | Tokens (file, about 4 characters each) | Calibrations | Result |
| --- | --- | --- | --- | --- | --- |
| `guard.paths`: every Read, Edit or Write path, in any spelling, is allowed exactly when it resolves inside the task folder and no rule refuses it | `oracles/guard.oracle.test.ts` | 260, shared with the next law | about 4,000 | 3, all rejected | passes [measured] |
| `guard.links-as-the-file-system-sees-them`: a path through a link is judged where the file system would open it | same | same | same | 1 | **fails: finding 1** [measured] |
| `gate.diff`: the gate passes a diff exactly when no rule or limit refuses it, and reports its paths and line counts | `oracles/gate.oracle.test.ts` | 209 | about 3,300 | 3, all rejected | passes [measured] |
| `buy.request-limits`: `checkRequest` lets a request through exactly when token, base-unit amount, counts and the two free-text fields all pass | `oracles/buy.oracle.test.ts` | 188 | about 3,500 | 3, all rejected | passes [measured] |
| `buy.answers`: the waiter takes only Crow's readable answers in open threads, reports state and base-unit amount exactly, and closes on a final answer or after 24 hours | `oracles/buy-answers.oracle.test.ts` | 218 | about 3,600 | 3, all rejected | passes [measured] |
| Shared path rules | `oracles/path-model.ts` | 58 | about 700 | | |

The token counts are the files' size in characters divided by 4 [inferred], not the session's cost. The whole pilot, laws, gap runs, replay and this write-up, ran in one Opus session at high effort; its per-law token cost was not recorded [measured: no per-law split exists].

How the models stay independent [inferred from the code]:

- `guard.paths` walks a model of the fixture tree segment by segment and decides each rule from the README's list. It predicts an allowed set of refusal reasons, because the README does not order the rules.
- `gate.diff` renders each history in git's `--raw -z` and `--numstat -z` formats and a unified patch, and predicts from the history's structure, not from those strings.
- `buy.request-limits` builds the free text from plain words and at most one tagged phrase per field; each phrase carries the rules it breaks. Amounts are compared as BigInt, with constructed histories past 2^53.
- `buy.answers` steps a virtual clock and a model of the two threads; amounts are converted with BigInt arithmetic.

## New dependencies and supply chain

- **Added, dev only, exact versions:** `@tanstack/oracles` 0.0.1, `vitest` 5.1.1, `fast-check` 4.10.2. pnpm added 145 packages to the lockfile [measured].
- **Release age:** `vitest` 5.1.1 (2026-11-18) and `fast-check` 4.10.2 (2026-09-19) are older than the 14-day rule [documented: npm]. `@tanstack/oracles` 0.0.1 was published on 2026-12-03, so `pnpm-workspace.yaml` on this branch excludes exactly `"@tanstack/oracles@0.0.1"` [measured].
- **The installed package matches the copy read before install,** byte for byte, apart from pnpm's own `node_modules` link [measured with `diff -r`]. Crow's pilot read that copy: no install scripts, no network calls, no `.env*` reads, `spawn` only of `process.execPath`, Unix sockets only under the OS temp folder [documented: Crow's T-679 write-up].
- **No build scripts ran;** `strictDepBuilds` and an empty `allowBuilds` stayed in force [measured].
- **Agent skills:** pnpm reports "Agent skills awaiting approval: @tanstack/oracles". They were not approved [measured].
- **CI is unchanged.** The `check` job installs with `--no-optional`, which skips Vite's native `rolldown` binding, so Vitest would not run there as configured; it does not need to, because CI runs only `pnpm typecheck` and `pnpm test` [inferred]. The `dependency-scan` job will scan the new lockfile entries on this pull request [documented: `.github/workflows/dependency-scan.yml`].
- **Known incident:** TanStack's release pipeline published malicious versions of other TanStack packages on 2026-05-11 (advisory GHSA-g7cv-rxg3-hmpx) [documented: Crow's T-679 review]. The release-age rule is the control this branch lifts for one version.
- **The gap check writes outside the repository:** reports under the OS temp folder, and a scratch folder `.oracle-gaps-<pid>/` inside the package while a run lasts [measured in Crow's pilot; here it was gone after each run].

## Flakiness

- **Round two:** the 8 law files passed 5 full local runs, a run at 20 times the histories, and both gap-check baselines, with every determinism unit passing [measured]. `buy.waiting` runs on the controlled clock and steps it timer by timer, so machine load cannot change its result [inferred from the driver].
- **Round one, fixed seeds and random seeds:** 10 consecutive runs gave the same result, 205 units passing and the 10 units of the failing link law failing; a run at 20 times the histories gave the same [measured].
- **Determinism:** every law passed its determinism units: each history run twice gave the same trace [measured].
- **The file system matters to the guard law.** macOS folds letter case and Linux does not. The model reads that once, from the fixture folder, so the same law runs on both [measured on macOS only; Linux inferred].
- **Today's suite under load:** the replay ran the 8 files in parallel on two copies at once. Every baseline passed [measured]. Two mutants made the suite hang past 180 s and were counted as kills (`buy.ts` M177 and M180, in `until`). The 17 tests-only kills in code the laws reach were rerun alone and all failed again [measured].
- **A failing law blocks nothing here:** the gap check reported 0 mutants blocked by the failing link law, [measured]; `guard.paths` owns the same code and passes, which is the likely reason [inferred].

## Round one: limits of this comparison

- **Kills are not weighted.** A mutant in a message's wording counts the same as one that lets a purchase through.
- **The laws own only part of each file.** 101 of the guard's mutants sit in hand-off, Glob and Grep branches no law covers, so "tests only" is high there by design [measured].
- **One model family wrote the laws, the models, the harness and this triage.** Laws reviewed only that way can share the production code's blind spots [inferred].
- **The replay harness is outside the repository.** Its first pass applied 21 property-removal mutants with a stray comma, a syntax error that counted as a test kill. Those 21 were rerun with the comma removed, and the table uses the rerun [measured].
- **Mutation testing cannot model a missing check.** Finding 1 came from the law, not from a mutant [inferred].

## Recommendation, revised after round two

This replaces round one's recommendation (keep every test, treat finding 1 as a bug, add the laws as a second layer locally, hold CI until 2026-12-17). Finding 1 is fixed, and the second-layer framing no longer fits: on these three files the laws now cover everything the tests cover.

1. **Keep every test, still, until a leave-one-file-out replay runs.** On these three files the tests now kill nothing the laws miss [measured], which is the precondition round one lacked. The retirement rule below still needs its leave-one-file-out replay, and most test files also cover other modules (`task.test.ts`, `intake.test.ts`, `models.test.ts`). The first candidates are the cases in `test/guard.test.ts`, `test/units.test.ts` and `test/redteam.test.ts` that only call `decide`, `gate`, `checkRequest` or `parseAnswer`; every such case already lives on as a constructed history or a law [inferred].
2. **Treat the laws as the specification of the guard, the diff gate and purchases, locally, now.** They kill 607 of 634 mutants, 120 more than the tests (corrected count), and run in a few seconds [measured]. A change to these files runs `pnpm test:oracles` and, for a change that adds behavior, the gap check.
3. **Hold CI as before:** `@tanstack/oracles` reaches 14 days on 2026-12-17; then, with Rafa's approval of the CI change, one step runs `pnpm test:oracles` on fixed seeds. The gap check stays manual or nightly; it takes minutes, not seconds [measured: 330.6 s under load].
4. **Decide on the redundant guard branches and the waiter's timers** (findings 3 and 4). Either simplify the code, or keep it and write down why; a law cannot hold code that no observation distinguishes [inferred].
5. **Budget for the cost.** Covering the tests' scope doubled the law code, 933 to 1,893 lines, and took one Opus session, including three full gap runs and a 111-minute replay [measured]. Laws are cheaper to run than the suite (seconds against 17 s or more) but not cheaper to write [inferred].

Retire a test only when all five hold:

- no doc, rule or finding names the test;
- a leave-one-file-out replay adds no surviving mutant;
- its cases live on as fixed histories;
- the law's model decides the behavior;
- coverage holds.

None qualifies today, because no leave-one-file-out replay has run [measured].

## How to rerun

```
pnpm install
pnpm test                    # today's suite, unchanged
pnpm test:oracles            # the laws (Vitest, separate config)
pnpm typecheck:oracles       # the oracle files and src
pnpm exec oracle-gaps --package . --source src/guard.ts,src/gate.ts,src/buy.ts --seed 20261203 --config vitest.oracle.config.ts
```

A failing law prints its own replay line (`ORACLE_SEED=… ORACLE_PATH=… vitest run -t …`). The replay against `node --test` used a scratch harness outside the repository, the same in both rounds; it applied each mutant from the gap report's `results.json` to a private copy of `src/` and `test/` on 2 workers, stopping at the first failing test or after 180 s. Round two's 8 law files: `guard`, `guard-handoff`, `guard-search`, `gate`, `gate-links`, `buy`, `buy-answers` and `buy-wait`, each `oracles/<name>.oracle.test.ts`, with `oracles/path-model.ts`.
