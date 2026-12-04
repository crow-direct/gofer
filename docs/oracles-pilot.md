# Oracles pilot: guard, diff gate and purchases (2026-12-04)

State: a local pilot of TanStack Oracles (`@tanstack/oracles` 0.0.1) on Gofer's limits code, run on 2026-12-04 on branch `oracles-pilot`. Nothing runs in CI, and no test was retired. The comparison is in the first table; the recommendation is at the end. Each result is labelled measured, documented, inferred or guessed.

## The comparison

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

## What each side caught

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

## Findings

1. **A write through a link the repository holds can land outside the task folder or on a protected path** [measured with Node's fs; inferred for the Agent SDK's tools]. Possible bug.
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

## The laws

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

- **Fixed seeds and random seeds:** 10 consecutive runs gave the same result, 205 units passing and the 10 units of the failing link law failing; a run at 20 times the histories gave the same [measured].
- **Determinism:** every law passed its determinism units: each history run twice gave the same trace [measured].
- **The file system matters to the guard law.** macOS folds letter case and Linux does not. The model reads that once, from the fixture folder, so the same law runs on both [measured on macOS only; Linux inferred].
- **Today's suite under load:** the replay ran the 8 files in parallel on two copies at once. Every baseline passed [measured]. Two mutants made the suite hang past 180 s and were counted as kills (`buy.ts` M177 and M180, in `until`). The 17 tests-only kills in code the laws reach were rerun alone and all failed again [measured].
- **A failing law blocks nothing here:** the gap check reported 0 mutants blocked by the failing link law, [measured]; `guard.paths` owns the same code and passes, which is the likely reason [inferred].

## Limits of this comparison

- **Kills are not weighted.** A mutant in a message's wording counts the same as one that lets a purchase through.
- **The laws own only part of each file.** 101 of the guard's mutants sit in hand-off, Glob and Grep branches no law covers, so "tests only" is high there by design [measured].
- **One model family wrote the laws, the models, the harness and this triage.** Laws reviewed only that way can share the production code's blind spots [inferred].
- **The replay harness is outside the repository.** Its first pass applied 21 property-removal mutants with a stray comma, a syntax error that counted as a test kill. Those 21 were rerun with the comma removed, and the table uses the rerun [measured].
- **Mutation testing cannot model a missing check.** Finding 1 came from the law, not from a mutant [inferred].

## Recommendation

1. **Keep every test. Retire nothing.** Today's suite kills 134 mutants the laws miss, most of them in code the laws do not own by design (the guard's hand-offs, Glob and Grep, the waiter's timing) [measured]. No file meets the retirement rule below.
2. **Treat finding 1 as a bug to decide.** If Rafa agrees, the fix is oracle first: the failing law is already red; the guard would resolve the path the way the file system does (follow links, refuse a dangling link), and the law turns green. This pilot changes no production code.
3. **Add the laws as a second layer, locally, now.** They cost under a second, add 62 kills the tests miss (the `maxFiles` and `maxLines` limits among them), and found one possible bug that the tests miss [measured].
4. **Hold CI until two things are true:** `@tanstack/oracles` is 14 days old (2026-12-17) with the exclude removed, and Rafa approves a CI change. Then one step can run `pnpm test:oracles` on fixed seeds; the gap check stays a manual or nightly run [inferred].
5. **Retire a test only when all five hold:**
   - no doc, rule or finding names the test;
   - a leave-one-file-out replay adds no surviving mutant;
   - its cases live on as fixed histories;
   - the law's model decides the behavior;
   - coverage holds.

   None qualifies today: no leave-one-file-out replay was run, and the tests kill 134 mutants that no law kills [measured].

## How to rerun

```
pnpm install
pnpm test                    # today's suite, unchanged
pnpm test:oracles            # the laws (Vitest, separate config)
pnpm typecheck:oracles       # the oracle files and src
pnpm exec oracle-gaps --package . --source src/guard.ts,src/gate.ts,src/buy.ts --seed 20261203 --config vitest.oracle.config.ts
```

A failing law prints its own replay line (`ORACLE_SEED=… ORACLE_PATH=… vitest run -t …`). The replay against `node --test` used a scratch harness outside the repository; it applied each mutant from the gap report's `results.json` to a private copy of `src/` and `test/`.
