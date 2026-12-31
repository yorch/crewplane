# CLI output format re-assessment at `e86189e` (0.13.1)

**Reviewer:** Claude Opus 5.5 (`claude-opus-5-5`), Claude Code 2.1.319, delegated in
read-only `review` mode: no edits, no test runs, no binary execution. 36 turns,
358.6 s, $2.9645, session `2ce5fefa-a99a-4552-b727-09c21623d964`.

**Evidence:** fresh captured output in `docs/reviews/cli-output-corpus-e86189e.md`
(compiled binary built from `e86189e`), plus source, tests and docs read at `e86189e`.
The prior review at `4488b84` (`docs/reviews/cli-output-opus-5-5-4488b84.md`) is
dispositioned in section 2.

**Post-review note:** the corpus `setup --non-interactive` capture was empty when the
reviewer read it; it was filled in afterward, so the reviewer's caveat about the setup
shape being unverified no longer applies, and the report's §7 setup non-finding can
now cite it. The reviewer's other corpus caveat (the synthetic `state.json` in §3)
stands: it is a hand-written state file used to exercise the instance-hold projection.

# CLI output format re-assessment at `e86189e` (0.13.1)

This review is read-only. Nothing was run or edited. Line numbers refer to HEAD `e86189e`, and "§" refers to sections of `.cli-output-corpus.md`.

**Corpus caveats.**

- The `setup --non-interactive` capture is empty and falls outside the code fence (corpus lines 815-818). The setup report shape therefore rests on source alone.
- The §3 "instance-hold" `state.json` is synthetic: `pid: 1`, microsecond timestamps, no `generation`. That synthetic file is what exposed findings N3 and N4.

## 1. Verdict

The CLI now has a written contract. Its rules are mostly true for the happy paths and plainly wrong in a few places that matter.

**Biggest improvements:**

- The two P0s are fixed. `agent list` now shows instance holds (§3: `instanceHeld: true`, lanes `held: true`, `LANE_HELD`). Help forms now parse.
- `doctor` gives a real pass/fail (`ok`, `problems`, exit 2).
- Errors now name the flag or value that was wrong.

**What still makes it unsafe to rely on blindly:**

- The contract's general rules (streams, closed enums, "0 is measured", key presence) are broken by commands the contract itself describes elsewhere.
- Liveness still has two answers.

**Single most damaging gap (N1).** Run with `--wait` and no supervisor, `stop`, `cancel`, `retry`, `nudge`, `resolve` and `rollout` print a document byte-identical to `pause`'s: `{id, outcome:"queued", activation:false}`. But these exit `3` (will never apply), while `pause` exits `124` (may still apply). The only signal is the exit code, and the document says the opposite of it.

## 2. Prior findings disposition

| #   | Severity then | Status now            | Evidence at HEAD                                                                                                                                                                                                                                                                    |
| --- | ------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | P0            | **Resolved**          | `headless.ts:177`; §3 `agent list` shows `instanceHeld:true`, lanes held, `pauseKind:"operator"`; CONTRACTS:171-173                                                                                                                                                                 |
| 2   | P0            | **Resolved**          | `help.ts:28-47` uses explicit `true`; `help.test.ts:89-105` bans bare forms; §1 `pause --all` gives "--all requires a value". The test design is still weak: see N12                                                                                                                |
| 3   | P1            | **Partial**           | A contract exists (CONTRACTS:23-189), but version markers are still mixed and deferred (:180-182). §1: `init`/`doctor`/`migrate`/`recover` have `version`; `status`, `agent list`, `task list`, controls and `monitor` have none. No golden tests                                   |
| 4   | P1            | **Open**              | Now documented as an exception (CONTRACTS:175), but `status.ts:171` still prints raw `state`, and `status` is allowed to headless lanes (`cli.ts:150-159`). Worse than before: see N2                                                                                               |
| 5   | P1            | **Open**              | `status.ts:65,115-119`: PID probe, fixed 60 s, `dead`. `headless.ts:104-117`: no PID probe, `interval×2+5`, `stopped`/`draining`. Two vocabularies remain; see N4                                                                                                                   |
| 6   | P1            | **Partial**           | 2/3/124 are documented (help.ts:78-80, CONTRACTS:50-65) and tested (`cli-usability.test.ts:182,191`). Still: exit 1 is overloaded (deferred :185); `{queued: verb}` (`control.ts:504`) vs `{outcome:"queued"}` (`:482,500`); the id is printed only after the wait (`:485-501`); N1 |
| 7   | P1            | **Partial**           | Banner moved to stderr (`watch.ts:388`). Event keys `at`/`messages` (`:289-294`) vs `--status` keys `checkedAt`/`messageCount`/`health` (`:369-380`), deferred. Poll error still unprefixed (`:308`)                                                                                |
| 8   | P1            | **Resolved**          | No conflict markers in `docs/*.md`. No regression test (`tests/docs.test.ts` has no marker check)                                                                                                                                                                                   |
| 9   | P1            | **Open**              | §2: `configState:"unknown (runtime provenance unavailable)"`, `harness:"codex (configured); no session recorded"`, `configuredModel:"CLI default (unspecified)"`. Deferred only in part (:188-189); see N9                                                                          |
| 10  | P2            | **Open**              | §1: `status` is `{desired:null,state:null,view:null}`, `agent list` is `state:"not-started"`, `watchdog status` is `null`, `inbox` is `[]`. Deferred                                                                                                                                |
| 11  | P2            | **Resolved (mostly)** | `shared.ts:104,111,113`, `cli.ts:249-258`, `control.ts:82-122` name the offender (§1). The generic fallback remains at `control.ts:123`                                                                                                                                             |
| 12  | P2            | **Open**              | The "queuing … despite the release mismatch" advisory (`cli.ts:393-396`) is still printed before the control is decoded and validated (`control.ts:408-430`). An invalid verb under a mismatch still prints "queuing" and then an error                                             |
| 13  | P2            | **Partial**           | Failure now writes stderr + JSON + exit 1 (`update.ts:22-33`). `unsupported`/disabled still exits 0, so `update && …` still proceeds                                                                                                                                                |
| 14  | P2            | **Open**              | `init.ts:28` `running:false`; `doctor.ts:140` `servicesStarted:false`; `control.ts:482,498,504` `activation:false`. Deferred (:186-188)                                                                                                                                             |
| 15  | P2            | **Resolved**          | `doctor.ts:115-119`; §1 exit 2 with `CONFIG_MISSING`; failures become entries rather than throws                                                                                                                                                                                    |
| 16  | P2            | **Resolved**          | `control.ts:65-71`; §1 `--cancel-active yes` gives "takes an explicit true (got yes)"                                                                                                                                                                                               |
| 17  | P2            | **Partial**           | `--controls` is in help (`help.ts:49-51`), and `dashboard` is not headless (`cli.ts:168-176`). The session and controls tokens still go to stdout (`dashboard.ts:33-39`)                                                                                                            |
| 18  | P2            | **Partial**           | `inbox --limit/--since` and brief truncation added (`board/views.ts:66`). `agents board` and `task list` still return the whole message history (`commands/board.ts:19-25`)                                                                                                         |
| 19  | P2            | **Open**              | `start` still prints `{lane,event,…}` NDJSON on stdout with no `at`, `runId` or version (`launch.ts:226-233`, `settle.ts:208-216`). The contract mentions only a stderr banner (:73); see N11                                                                                       |
| 20  | P3            | **Partial**           | `watchdog start` now has a banner (`runner.ts:623`). `status` is still compact `JSON.stringify` with no indent, printing `null` (`runner.ts:591-594`)                                                                                                                               |
| 21  | P3            | **Resolved (mostly)** | Per-command help exists (`help.ts:107-123`, `cli.ts:542-549`); `resolve` is listed once; monitor flags are listed. Still missing: `update --auto` (`update.ts:7`), `nudge --task` and `retry --confirm-cleanup --task` (`control.ts:47-49,108-110`)                                 |
| 22  | P3            | **Partial**           | The no-change branch still omits `next` (`pin.ts:151-157`), deferred. The hints drift: `pin` says `configure --file PATH` (`pin.ts:171`), while `init` and `doctor` steer to `setup` (§1)                                                                                           |

## 3. New findings

| #   | Sev | Finding                                                                                                            | Evidence                                                                                                        |
| --- | --- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| N1  | P1  | Exit 3 and exit 124 print identical `--wait` documents; `outcome:"queued"` contradicts "stale"                     | §2 pause→124 vs stop/cancel/resolve/retry/nudge/rollout→3; `control.ts:479-483,500`; CONTRACTS:62-64            |
| N2  | P1  | `status` gives headless lanes raw state: other lanes' operator nudges, run summaries, delivered notes, session ids | `cli.ts:150-159`; `status.ts:170-172`; `contracts.ts:34,83,170`; `supervisor/verbs.ts:344`; CONTRACTS:7,175,251 |
| N3  | P1  | `status` prints a `state.json` that the safety reader rejects, exits 0, and calls it `running`                     | §3 stdout vs stderr; `shared.ts:52-59`; `status.ts:135-149`; `run-ownership.ts:383-386,407-415`; CONTRACTS:9,94 |
| N4  | P2  | Unknown liveness (EPERM) is reported as `running`; `agent list` never probes the PID                               | `liveness.ts:112-113`; `status.ts:65,115`; `headless.ts:104-117`; §3 `pid:1`→`running`; CONTRACTS:9             |
| N5  | P2  | The Streams rule ("a failing command writes nothing to stdout") has four undocumented exceptions                   | CONTRACTS:31-33 vs `doctor.ts:115`, `configure.ts:93-94`, `status.ts:142`, `control.ts:268-271,443`             |
| N6  | P2  | `status.unsupervisedRuns` is omitted when empty; `agent list` always has it                                        | `status.ts:174`; §1-§3; CONTRACTS:84-87,247                                                                     |
| N7  | P2  | `doctor.update` is undocumented and shows another release's stale cached error as current                          | §1/§2 `v0.5.0 … 404`, `2026-11-09`; `doctor.ts:79-126`; CONTRACTS:112-155                                       |
| N8  | P2  | Headless-allowed `doctor`/`status` print the control directory path that children are "never" given                | `doctor.ts:130,125`; `run-ownership.ts:413`; §1, §3 stderr; CONTRACTS:7                                         |
| N9  | P2  | Prose in enum-like fields beyond the deferred list                                                                 | `doctor.ts:94,131-133,137-138`; §2 `configuredModel`; CONTRACTS:45-47,188-189                                   |
| N10 | P2  | `monitor --status` reports `0` counts for never-observed state                                                     | `watch.ts:375-376`; §1 `health:"not-started"`, `messageCount:0`; CONTRACTS:45                                   |
| N11 | P2  | `start` stdout NDJSON is outside the contract                                                                      | `launch.ts:226-233`; `settle.ts:208-216`; CONTRACTS:35-38,73                                                    |
| N12 | P2  | The help-parity test bypasses the CLI parser; help omits accepted flags                                            | `help.test.ts:11-86`; `control.ts:41-80`; `help.ts:32-36`; CONTRACTS:27-28                                      |
| N13 | P3  | The `migrate` report (17 keys) is undocumented, unlike `recover`                                                   | §1; `commands/migrate.ts:56-83`; CONTRACTS:107-110 (recover only)                                               |

## 4. Detail

### N1 (P1): `--wait` without a supervisor gives one document for two meanings

**What the consumer sees.** `pause --lane A --wait 1` exits 124. `stop --wait 1` exits 3. Both print `{"id":…, "outcome":"queued", "activation":false}`.

**Why it is wrong.**

- For `stop` and `cancel`, exit 3 means the command will be recorded `stale` at the next start (`supervisor/commands.ts:116-128,174`). Nothing will ever stop.
- The document still says `queued`. It has no `code`, and nothing says no supervisor is running.
- `cmd --wait 5 | jq .outcome` without `pipefail` reports "queued" for a halt that is dead on arrival. Only stderr prose ("nothing to stop") says otherwise.

**Minimal fix (additive).** Add `code: "NO_SUPERVISOR"` and `supervisor: "absent"`. Better, print `outcome: "stale"` on the exit-3 path at `control.ts:482`, since the outcome is already decided. Also print the id to stderr before waiting.

**Breaking?** Changing `outcome` breaks scripts that match `"queued"`. Adding fields does not.

### N2 (P1): `status` hands raw state to headless lanes

**What the consumer sees.**

- `status` is on the headless allowlist (`cli.ts:155`).
- `state` is the raw file (`status.ts:171`). It includes `notices[lane]`, which holds operator nudge texts (`verbs.ts:344`). It also includes each record's `summary`, `deliveredNotes`, `lastSessionReset.note`, `sessionId`, `cwd` and `failureLog` (`contracts.ts:25-83,170`).

**Why it is wrong.**

- Lane B can read imperative operator text written for lane A. That text could be mistaken for an instruction addressed to B.
- The dashboard contract says the decision summary is "the only run summary the dashboard forwards" (CONTRACTS:251).
- The privacy exception (:175) is justified as operator recovery evidence. It never mentions that agents can read it.

**Minimal fix.** Under `CREWPLANE_HEADLESS_LANE`, omit `state` (and `desired`) and print `view` only. Alternatively, drop `status` from the headless list, since `agent list` covers it.

**Breaking?** Only for lanes; operators are unaffected.

### N3 (P1): two readers disagree about whether `state.json` is usable

**What the consumer sees (§3).** stdout shows a full `state` with `view.supervisor.observed:"running"`, exit 0. stderr says "`…/state.json` cannot be read, so an agent that an older release started would not be listed".

**Why it is wrong.**

- `status` reads through `optional()` (`shared.ts:52-59`). That is a plain `readFile`: it follows symlinks and does no owner, mode or shape check.
- The liveness and safety path uses `readPrivateJson` + `validState` (`run-ownership.ts:383-386`).
- CONTRACTS:9 says private state files are read through the shared helpers. CONTRACTS:94 says a damaged `state.json` means exit 1.
- Control verbs also read the generation and revisions through `optional` (`control.ts:411-416`), so widening pins can be taken from a file the supervisor would reject.

**Minimal fix.** Read with `readPrivateJson` + `validState`. On rejection print `state: null` with the reason, and exit 1.

**Breaking?** No, for valid private files.

### N4 (P2): unknown liveness is reported as `running`

**What the consumer sees.**

- `isProcessAlive` returns true for EPERM (`liveness.ts:112-113`), so `status` reports a PID it cannot signal (§3 `pid:1`) as `observed:"running"`.
- `agent list` never probes the PID at all (`headless.ts:109-117`).

**Why it is wrong.** CONTRACTS:9 says unknown is "never alive" and should be shown as stale.

**Minimal fix.** Use one `supervisorPhase()` with the values `not-started | running | draining | stale | unknown | dead | stopped`, shared by both commands.

**Breaking?** It adds enum values.

### N5 (P2): the Streams rule overclaims

CONTRACTS:31-33 allows stdout on failure only for `update` and `--wait`. Four other cases also write stdout on failure:

- `doctor` exit 2 (`doctor.ts:115`)
- `setup` exit 2 (`configure.ts:93-94`)
- `status` exit 1 with a report (`status.ts:142`; CONTRACTS:94)
- `cancel` / `stop --cancel-active` exit 2 without `--wait` (`control.ts:268-271,443`)

A consumer following the rule throws away `doctor`'s problem list.

**Fix (docs only).** Replace the rule with an explicit table of "exit codes that carry a report".

### N6 (P2): `unsupervisedRuns` presence differs by command

**What the consumer sees.** `status` drops the key when the list is empty (`status.ts:174`; absent in every §1-§3 capture). `agent list` always has `[]`.

**Why it is wrong.** CONTRACTS:84 ("always empty while…") and :247 ("the same list") imply the key is present. `jq '.unsupervisedRuns[]'` errors on `status`.

**Fix (additive).** Always emit `[]`. The "present only when" rule for `unconfirmedCleanups` (:98) is fine but should be called out as the exception.

### N7 (P2): the `doctor.update` block is undocumented and stale

**What the consumer sees.** A 0.13.1 non-release build shows `error: "…v0.5.0…sha256 (HTTP 404)"` from `2026-11-09` (§1, §2).

**Why it is wrong.**

- The block is read verbatim from the user-wide cache (`doctor.ts:83,121-126`), with no record of which release wrote it.
- It never affects `ok`.
- It appears nowhere in the doctor section of the contract (:112-155).

**Fix.** Either drop `error` when the cache predates the running version, or add `recordedBy`/`stale`, and document the block.

**Breaking?** Not for consumers.

### N8 (P2): the control path reaches children

**What the consumer sees.** Headless `doctor` prints `controlDirectory` and `retainedReleases` (`doctor.ts:125,130`). `status` stderr prints the full `state.json` path (`run-ownership.ts:413`; §3).

**Why it is wrong.** CONTRACTS:7 says children "never" receive the control path. The path can be derived anyway, so this is defense in depth rather than a boundary. Still, handing it to a lane makes accidental, prompt-injected writes easier.

**Fix.** Redact these paths under `CREWPLANE_HEADLESS_LANE`.

### N9 (P2): prose in fields the contract calls closed enums

CONTRACTS:45-47 says enum-like fields use closed values. These do not, and they are not on the deferred list:

- `doctor.legacyLayout` is `"present: run \`crewplane migrate\` …"` (`doctor.ts:131-133`).
- `doctor.globalInstructions` repeats the warning's prose (`:137-138`; §1).
- `update.retainedReleases` becomes `"(unavailable: …)"` (`:94`).
- `agent list` `configuredModel` is `"CLI default (unspecified)"` (§2).

**Fix.** Add them to the deferred list now. Later, split each into a closed value plus a `*Detail` field.

### N10 (P2): `monitor --status` counts are not measured

**What the consumer sees.** With no observation, `messageCount` and `unansweredCount` default to `0` (`watch.ts:375-376`). §1 shows this alongside `health:"not-started"`.

**Why it is wrong.** It violates "`0` is a measured value" (CONTRACTS:45).

**Fix.** Use `null`. This is a type change but cheap to make now.

### N11 (P2): `start`'s stdout stream is uncontracted

**What the consumer sees.** stdout lines such as `{lane,event:"started",task,pid}` and `{lane,event:"finished",code,status}`, with no `at`, `runId` or `schemaVersion`.

**Why it is wrong.** The contract says every other command writes a pretty-printed JSON object, and mentions only `start`'s stderr banner.

**Fix.** Document it as NDJSON and add `at` and `runId`, or move it to stderr.

### N12 (P2): the help test proves less than the contract claims

**The gap.** `help.test.ts` passes hand-transcribed objects to `control()`. It never runs the printed argv through `controlOptionsFor` or `decodeControl`, so the exact bug class behind F2 (parser vs help) can come back undetected.

**Flags missing from help.** The CLI accepts `nudge --task` and `retry --confirm-cleanup … --task` (`control.ts:47-49,108-110`), but help omits both. `--task` also matters for the auto-derived `expectRun` pin (`:191-194`).

**Fix.** Tokenize each printed form and parse it through the CLI functions.

### N13 (P3): the `migrate` report is undocumented

**What the consumer sees.** A fresh project prints 17 keys, mostly `null` or empty, with `to` set to the control path (§1).

**Why it matters.** There is no shape or `status` enum in CONTRACTS, while `recover` has one (:107).

**Fix.** Document it in the same form as `recover`.

## 5. Contract accuracy review

- **:31-33 Streams.** Wrong (N5).
- **:35-40 Human-only output.** Omits `start` stdout (N11). It also does not warn that the `dashboard` banner contains live tokens (F17).
- **:45-47 Fields.** "Closed enums" and "0 is measured" are both violated (N9, N10).
- **:50-65 Exit codes.**
  - Exit 2 is described as "`--wait` or doctor". It omits `setup` exit 2 (documented only at :157) and the unsupervised `cancel`/`stop` exit 2 that happens without `--wait` (:93).
  - Exit 1 sometimes carries a report (`status`).
  - The exit-3 sentence calls the printed `queued` intended behaviour; that is the N1 defect.
- **:84 Unsupervised runs.** Contradicted by the code (N6).
- **:94 Damaged state.** Not enforced, because `status` uses a lenient reader (N3).
- **:112-155 Doctor.** Silent on `update`, `root`, `git`, `controlDirectory`, `legacyLayout` (prose), `globalInstructions`, `providerCredentials` and `servicesStarted`.
- **:165-167 Controls.** "It never applies the control itself" contradicts :88-92, where unsupervised `cancel` and `stop --cancel-active` are "carried out at once" by the CLI and print an outcome document, not `{queued,id,activation}`.
- **:175 Privacy.** Must state who can read `status`, or exclude headless lanes (N2).
- **:7 "never the control path".** Contradicted by `doctor` and `status` (N8).
- **Deferred list (:180-189).** Should add: the N9 fields; the `{queued: verb}` vs `outcome:"queued"` duality; `view.supervisor.observed` (a string) vs `view.lanes[].observed` (an array); `brief`'s `truncated` vs the dashboard's `textTruncated`.
- **Missing sections.** Shapes for `migrate`, `configure`, `init`, the `agents *` verbs and `evidence *`.

## 6. Proposed changes (smallest set)

1. **Code:**
   - Exit-3 `--wait` path: add `code: "NO_SUPERVISOR"` and `supervisor: "absent"`, or print `outcome: "stale"` (`control.ts:482`).
   - Print the id to stderr before waiting.
2. **Code:** in headless mode, `status` prints only `view`; redact `controlDirectory` and paths in `doctor` and stderr (N2, N8).
3. **Code:** `status` and control verbs read `state.json` via `readPrivateJson` + `validState` (N3).
4. **Code:** one `supervisorPhase()` used by `status.ts` and `headless.ts`, with an `unknown` value (N4, F5).
5. **Code:** `status` always emits `unsupervisedRuns: []`; `monitor --status` uses `null` for unobserved counts (N6, N10).
6. **Docs (CONTRACTS):**
   - Rewrite Streams as a per-command "non-zero exits that carry a report" table.
   - Fix the Controls overclaim.
   - Document `doctor.update`, the `migrate` shape and `start` NDJSON.
   - Extend the deferred list (N5, N7, N9, N11, N13).
7. **Tests:**
   - Parse every printed help form through `controlOptionsFor` + `decodeControl` (N12).
   - Golden key-set and exit-code tests against the compiled binary, one per corpus case.
   - Assert that the exit-3 and exit-124 documents differ.
   - Assert that headless `status` contains no `notices` text.
   - Add a conflict-marker check in `docs.test.ts`.
8. **Help:** add `[--task ID]` to `nudge` and to `retry --confirm-cleanup`.

## 7. Explicit non-findings

- **Stale controls at the next start are safe.** A `stop` or `cancel` queued with no supervisor is recorded stale and cannot halt a later supervisor (`supervisor/commands.ts:116-128`). `pause` is deliberately exempt (`:117`), so its exit 124 is honest.
- **Error format.** Errors have a uniform `crewplane:` prefix and name the offending flag or value (§1).
- **Pin mismatch.** The message is one line plus indented context with no executable install command (§3; CONTRACTS:19).
- **Per-command help.** It exits 0 before any project gate runs (`cli.ts:542-549`) and is cut from the single help text, so it cannot drift (`help.ts:107-123`). Bare `help` and `-h` both work.
- **`--json` is still unnecessary.** Non-help output is already JSON.
- **JSON output escaping.** Bidirectional, C1 and line-separator characters are escaped (`shared.ts:46-51`, `watch.ts:271-272`).
- **Setup.** Notes are duplicated on stdout and stderr, but this is documented (CONTRACTS:157) and the stderr `crewplane: note:` lines are clearly labelled. The shape is unverified by the corpus.
- **`recover` shape** matches CONTRACTS:107 (§1).
- **Doctor `warnings`** never affect `ok`, as documented (§2: `TASK_CARDS_MISSING` with exit 0).
- **Absolute paths, PIDs and session ids for the operator** are acceptable for a local single-user tool. The issue is only what lanes see (N2, N8).
- **Board text** is JSON-encoded, and `agents prompt` labels messages as data (§1).

I saved an outline of this report with the top actions as the plan file `/Users/yorch/.claude/plans/you-are-being-delegated-golden-wirth-of-2ce5fefa-a99a-4552-b727-09c21623d964.md`.
