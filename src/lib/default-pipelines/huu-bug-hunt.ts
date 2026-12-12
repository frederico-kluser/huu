// Proof-only bug-hunt pipeline. It hunts real defects, PROVES each one with a
// re-runnable repro, and emits a machine-readable report at
// `.huu/audits/bugs.json` (`huu-bug-report-v1`). REPORT-ONLY: it never fixes
// the bugs it finds — the judge rejects the report if the diff against the
// run's base commit touches anything outside `.huu/` or if any buggy file was
// modified.
//
// Method (deterministic assembly line):
//   1. bootstrap — detect the stack/test recipe, scaffold the report, write the
//      protocol every later agent reads (schema, proof rules, severity rubric);
//   2. recon — pick the files most likely to hide PROVABLE defects (memory file,
//      not a manual per-file list);
//   3. hunt per file — form hypotheses, build a minimal repro, and keep only
//      the candidates whose repro actually fails;
//   4. re-run every proof in the integration tree — a claim that no longer
//      reproduces is demoted, never shipped;
//   5. consolidate — dedupe, assign IDs, write the report with exact counts;
//   6. judge — a CheckStep validates schema + counts + proof shape + the
//      no-fix diff, and loops back to consolidation on failure;
//   7. finalize — stamp validation, leave the tree clean outside `.huu/`.
//
// Design note: the hunt targets files, not whole subsystems, because a proof
// is only credible when it is small. A file with no provable defect produces
// zero tasks' worth of report entries — that is a valid, honest outcome.
//
// IMPORTANT: keep this module pure (no fs / no env). It is imported on the hot
// path of `App` mount via the default-pipelines registry.

import type { Pipeline } from '../types.js';
import { persistenceCheck, targetsRecon } from './knowledge-protocol.js';
import {
  BUG_FINDINGS_DIR,
  BUG_REPORT_FORMAT,
  BUG_REPORT_PATH,
  BUG_REPRO_DIR,
  BUG_TARGETS_PATH,
  BUG_TEMP_DIR,
} from './bug-report-contract.js';

const TARGETS_MAX_FILES = 24;

export const DEFAULT_PIPELINE_FILENAME = 'huu-bug-hunt.pipeline.json';
export const DEFAULT_PIPELINE_NAME = 'huu Bug Hunt';

/**
 * Canonical report schema, interpolated into the bootstrap, hunt,
 * consolidation and judge prompts so all four describe the SAME document.
 */
const REPORT_SCHEMA = `{
  "_format": "${BUG_REPORT_FORMAT}",
  "generatedAt": "<ISO-8601 UTC>",
  "pipeline": "huu Bug Hunt",
  "project": {
    "name": "<package/repo name>",
    "stack": "<detected language(s) + framework + test runner>",
    "testCommand": "<the exact single-repro command recipe written by step 1>"
  },
  "summary": {
    "total": <int>,
    "bySeverity": { "critical": <int>, "high": <int>, "medium": <int>, "low": <int> },
    "targetsScanned": <int>,
    "candidatesEvaluated": <int>
  },
  "bugs": [
    {
      "id": "BUG-001",
      "file": "<repo-relative path>",
      "line": <int>,
      "title": "<one line>",
      "severity": "critical|high|medium|low",
      "status": "proven",
      "description": "<what is wrong — expected vs actual in prose; >= 40 chars>",
      "expected": "<intended behavior + WHERE the contract comes from>",
      "actual": "<observed behavior>",
      "impact": "<concrete consequence>",
      "proof": {
        "kind": "test|script|command",
        "command": "<exact command run from the repo root>",
        "exitCode": <int>,
        "reproduced": true,
        "observed": "<verbatim key output, >= 20 chars>",
        "repro": "<repo-relative path under .huu/, required for test proofs>",
        "verifiedAt": "<ISO-8601 UTC — stamped by the verification step>"
      },
      "foundBy": "<step name>"
    }
  ]
}`;

/** Per-target shard schema written by each parallel hunt agent. */
const SHARD_SCHEMA = `{
  "_format": "huu-bug-shard-v1",
  "target": "<repo-relative path of the hunted file>",
  "candidates": [
    {
      "file": "<repo-relative path>",
      "line": <int>,
      "title": "<one line>",
      "severity": "critical|high|medium|low",
      "description": "<what is wrong; >= 40 chars>",
      "expected": "<intended behavior + contract source>",
      "actual": "<observed behavior>",
      "impact": "<concrete consequence>",
      "status": "proven|rejected",
      "proof": {
        "kind": "test|script|command",
        "command": "<exact command run from the repo root>",
        "exitCode": <int>,
        "observed": "<verbatim key output, >= 20 chars>",
        "repro": "<repo-relative repro path under .huu/, for test proofs>"
      },
      "rejectedReason": null
    }
  ]
}`;

const STEP1_PROMPT = `You are the bootstrap agent of huu's Bug Hunt pipeline. Goal: detect how this project is built and tested, determine the exact recipe for running a single repro, scaffold \`${BUG_REPORT_PATH}\`, and write the protocol file every later agent will read.

=== STEP 0 — REPORT-ONLY HARD RULE ===
You may NOT modify any file in the repo OTHER than the audit artifacts under \`.huu/audits/\`. NEVER touch production source, tests that already exist, \`package.json\`, \`requirements.txt\`, \`pyproject.toml\`, \`Cargo.toml\`, \`go.mod\`, lockfiles, or CI config. This pipeline NEVER fixes a bug it finds — the deliverable is evidence, not a patch. If the test toolchain needs installing, use the project's own reproducible install command; never edit manifests to add tools.
Create the working directories first: \`mkdir -p ${BUG_TEMP_DIR}/repros ${BUG_FINDINGS_DIR}\`.

${persistenceCheck('audits')}

=== STEP 1 — Detect the stack and the test recipe ===
Walk the repo (skip \`node_modules\`, \`dist\`, \`build\`, \`out\`, \`vendor\`, \`target\`, \`__pycache__\`, \`.git\`, \`coverage\`, \`*.min.*\`, lockfiles) and determine:
- primary language(s) and framework(s);
- package manager and how dependencies are installed reproducibly (e.g. \`npm ci\`, \`pnpm install --frozen-lockfile\`, \`yarn install --immutable\`, \`pip install -e .\`, \`cargo fetch\`, \`go mod download\`);
- the test runner and the EXACT command that runs ONE test file from an arbitrary path;
- whether dependencies are currently installed in this worktree, and if not, the exact install command to run once.

Write \`${BUG_TEMP_DIR}/test-recipe.md\` with:
1. Stack summary (language/framework/runner versions from manifests).
2. The single-file repro command for this project, with the known-good pattern. Examples:
   - Jest: \`npx jest --testMatch "**/.huu/**/*.test.ts" --runInBand <path>\` (the \`--testMatch\` override is what lets a repro live outside the project's normal test globs; add \`--config\` only if the project needs it).
   - Vitest: \`npx vitest run <path>\`.
   - pytest: \`python -m pytest <path> -q\`.
   - Go: \`go test ./<pkg> -run <TestName> -count=1\`.
   - Cargo: \`cargo test --test <name> -- --exact\`.
   - Maven/Gradle/JUnit: the single-class command.
3. Any required setup (env vars to fake, jsdom vs node, module aliases — e.g. TS \`paths\` alias \`@/\` — and how a repro imports project code).
4. Dependency state + the exact install command if a repro cannot run yet.
5. Known constraints: no network in proofs, no real API keys, no snapshot updates.
Be honest: if a runner cannot execute a file from \`.huu/\`, document the closest workable pattern (e.g. copy the repro under an existing test dir temporarily and delete it after — deletion is mandatory, the tree must stay clean outside \`.huu/\`).

=== STEP 2 — Write the protocol file ===
Write \`${BUG_TEMP_DIR}/bug-hunt-protocol.md\` containing, verbatim, the report schema below, the shard schema, the severity rubric, and the proof rules:

REPORT SCHEMA (\`${BUG_REPORT_PATH}\`):
\`\`\`json
${REPORT_SCHEMA}
\`\`\`

SHARD SCHEMA (one per hunted file, path \`${BUG_FINDINGS_DIR}/<slug>.json\`):
\`\`\`json
${SHARD_SCHEMA}
\`\`\`

SEVERITY RUBRIC: critical = data loss/corruption, security exploit, or the primary flow broken for every user; high = wrong user-visible result or crash on a common path; medium = wrong result or crash on a reachable edge path; low = minor incorrectness with small impact. NEVER inflate: if you hesitate between two levels, pick the lower one and justify it in \`impact\`.

PROOF RULES (non-negotiable):
- A bug is PROVEN only when an executable repro was RUN and its output demonstrates the defect. A passing test proves nothing; a reading of the code proves nothing.
- For \`kind: "test"\`, the repro asserts the CORRECT behavior and therefore FAILS because of the bug; \`exitCode\` MUST be non-zero and \`observed\` MUST contain the actual failure output.
- For \`kind: "script"\` or \`"command"\`, the command's output must show the wrong value/crash and \`observed\` must contain it.
- Repro files live under \`${BUG_REPRO_DIR}/\` (a subdirectory per target is fine). Proofs must be deterministic: no network, no real API keys, no sleeps/races, no snapshot updates, no reliance on the current clock.
- \`command\` is the exact command run from the repo root. It must be re-runnable by a judge.
- Every \`file\` must exist in the tree and \`line\` must point at the defective line.

=== STEP 3 — Scaffold ${BUG_REPORT_PATH} ===
Write the report with the EXACT schema above, but empty: \`"total": 0\`, all \`bySeverity\` counters 0, \`"targetsScanned": 0\`, \`"candidatesEvaluated": 0\`, \`"bugs": []\`. Fill \`project.name\` and \`project.stack\` from step 1; \`testCommand\` is the one-line single-repro command. \`generatedAt\` is the current UTC time.
If the file already exists and parses as \`${BUG_REPORT_FORMAT}\`, leave its entries alone and only refresh \`project\`/\`generatedAt\` — this run may be a re-run.

=== HARD RULES ===
- DO NOT fix, refactor, or "improve" any source file. DO NOT add tests outside \`.huu/\`.
- DO NOT run the full test suite, long builds, or benchmark jobs.
- The only outputs are the files under \`.huu/audits/\`.`;

const STEP_RECON_PROMPT = `${targetsRecon({
  role: "huu's bug-hunt target selector",
  purpose: 'hunting and proving real defects in',
  prefer: [
    'modules that encode rules, state transitions, persistence, or protocol/JSON parsing — places where a defect is objectively provable with a small local test',
    'code paths whose failure is user-visible, corrupts saved state, or silently drops data',
    'hot, churny files and areas the existing test suite covers thinly (check `__tests__/`, test directories and coverage config before choosing)',
    'the core over leaf utilities, styling, pure presentational components, generated or vendored code',
  ],
  hintGuide:
    'the concrete invariant/boundary most likely to be broken here (e.g. "round cap vs rising pressure", "decay applied twice", "migration drops a field") and the contract source to check first (README section, types file, existing test)',
  maxFiles: TARGETS_MAX_FILES,
})}

=== BEFORE YOU START ===
Read \`${BUG_TEMP_DIR}/bug-hunt-protocol.md\` and \`${BUG_TEMP_DIR}/test-recipe.md\` (written by step 1) and \`${BUG_REPORT_PATH}\` (the scaffold).
Only list files that exist in this tree AND that a small local test can exercise deterministically (mock network/storage; no real API keys).
Do not list whole directories, lockfiles, generated output, or files whose only defects would be style/performance opinions.
This step writes ONLY the target list — it does not hunt.`;

const STEP3_PROMPT = `You are a bug-hunt agent for ONE file: \`$file\`. You are one of many agents running in parallel in isolated worktrees; your whole job is this single file and its immediate callers/helpers. Goal: find real defects and PROVE each one with a re-runnable repro. You do NOT fix anything.

The recon step chose this file deliberately and left you a lead — start there: $hint

=== STEP 0 — READ FIRST (mandatory) ===
- \`${BUG_TEMP_DIR}/bug-hunt-protocol.md\` — report schema, shard schema, severity rubric, proof rules.
- \`${BUG_TEMP_DIR}/test-recipe.md\` — stack, single-repro command, dependency state, constraints.
- \`${BUG_REPORT_PATH}\` — the scaffold (do not edit it; this step writes shards only).
- \`$file\` plus the callers/helpers/interfaces it depends on, the existing tests around it, and the documented contract (README section, \`types.ts\`/types file, doc comments, existing test names).

=== STEP 1 — Form candidate hypotheses (max 6) ===
For each candidate, name the CONTRACT first (quote the source: README line, type invariant, test expectation, doc comment) and then the suspected breach. Good candidates look like:
- a computation that disagrees with its documented formula/unit (off-by-one, wrong rounding, missing clamp);
- a state transition that can leave saved state inconsistent (double apply, lost field on merge/save/load, stale cache);
- a boundary value that crashes or silently returns the wrong value (0, 1, negative, >1, empty array, missing key);
- an error path that swallows the failure and continues with bad data;
- a parser that mis-handles a valid shape (code fence, extra text, null vs undefined, number-as-string).
Do NOT report: style, naming, performance opinions, "could be cleaner", missing features, or behavior the docs explicitly declare intentional.

=== STEP 2 — Prove it (the only thing that counts) ===
For each candidate, in order of severity:
1. Write a MINIMAL deterministic repro under \`${BUG_REPRO_DIR}/<slug>.test.ts\` (or the language-appropriate single-test file; a subdirectory per target is fine). Import the project directly (respect the module aliases documented in the recipe). Mock network/storage; never use a real API key. Assert the CORRECT behavior, so the bug makes the test fail.
2. Run it with the recipe command for THIS single file. Capture the exact command, the exit code, and the verbatim key failure output.
3. A candidate is PROVEN only if the command exits non-zero AND the failure output shows the defect (expected vs actual). A passing test proves nothing. If the test passes, your hypothesis is wrong or the behavior is intentional — refine or reject it. If it fails for a setup/import reason, fix the test first.
4. If the project's runner cannot execute a file from \`.huu/\`, use the documented fallback (a temporary file inside the project's test dir) — and DELETE it before you finish: the tree must be clean outside \`.huu/\`.
5. Never invent output, never mark a candidate proven without a real failing run.

=== STEP 3 — Write your shard (one file, unique to this target) ===
Path: \`${BUG_FINDINGS_DIR}/<slug>.json\` where \`<slug>\` is derived from the target path (replace \`/\` and \`.\` with \`-\`). This file is YOURS alone — never append to a shared file.
Use the SHARD SCHEMA from the protocol, with one candidate object per hypothesis:
- proven entries: \`"status": "proven"\`, full \`proof\` (kind, command, exitCode, observed, repro), \`"rejectedReason": null\`;
- rejected entries: \`"status": "rejected"\`, no proof required, \`"rejectedReason"\` says WHY (test passed / behavior intentional / cannot run deterministically).
Also include a top-level \`"huntedFile": "$file"\` and \`"huntedAt": "<ISO UTC>"\`.

=== HARD RULES ===
- DO NOT modify \`$file\` or any other production file. NO FIX. The judge rejects the run if the diff touches anything outside \`.huu/\`.
- DO NOT modify \`.huu/audits/bugs.json\` (consolidation owns it) or another target's shard.
- DO NOT run the full test suite, install packages, or edit manifests.
- Determinism: no network, no real credentials, no sleeps/races, no snapshot updates.
- Be strict and honest: zero proven bugs is a valid result. A shaky proof is worse than no proof.`;

const STEP4_PROMPT = `You are at the verification step of huu's Bug Hunt pipeline. Goal: independently re-run EVERY proof recorded by the hunt step and demote anything that no longer reproduces. Only verified evidence survives to the report.

=== STEP 1 — Read everything ===
- \`${BUG_TEMP_DIR}/bug-hunt-protocol.md\` and \`${BUG_TEMP_DIR}/test-recipe.md\`.
- Every shard under \`${BUG_FINDINGS_DIR}/\`.
- \`${BUG_REPORT_PATH}\` (scaffold; do not treat its empty array as truth).

=== STEP 2 — Re-run each proven proof, from the integration worktree ===
For each candidate with \`"status": "proven"\`:
1. Check the claim is locatable: the \`file\` exists, \`line\` is within the file, and the defect described matches what the file actually does.
2. Check the repro exists at \`proof.repro\` (for test proofs) and is deterministic/offline per the protocol.
3. Run \`proof.command\` EXACTLY as recorded, from the repo root. If dependencies are missing, run the install command from the test recipe ONCE (never edit manifests); if the toolchain still cannot run, mark the entry rejected with reason "not re-runnable in the integration worktree".
4. For \`kind: "test"\`: the command MUST exit non-zero and the output MUST still demonstrate the same defect (same assertion/behavior). For \`script\`/\`command\`: the output MUST still show the recorded wrong behavior.
5. Update the shard entry in place:
   - reproduced: keep \`"status": "proven"\` and add \`"proof": {..., "verifiedAt": "<ISO UTC>", "recheckExitCode": <int>}\`;
   - not reproduced or not locatable: set \`"status": "rejected"\` and \`"rejectedReason": "verification: <precise reason>"\`. Never delete the entry.
6. Do NOT "repair" a repro to force a failure — if it needs changes, it was not a valid proof; reject it.

=== STEP 3 — Write the verification summary ===
Write \`${BUG_TEMP_DIR}/verification.json\`:
\`\`\`json
{ "_format": "huu-bug-verification-v1", "verifiedAt": "<ISO UTC>", "targetsScanned": <int>, "candidatesEvaluated": <int>, "kept": <int>, "rejected": <int>, "results": [ { "file": "<bug file>", "title": "<title>", "status": "kept|rejected", "reason": "<only when rejected>" } ] }
\`\`\`
Counters MUST equal the shard data (the judge recounts them).

=== STEP 4 — Hygiene ===
Remove any temporary files created outside \`.huu/\` (e.g. a copied test file). Confirm \`git diff --name-only $baseCommit..HEAD\` lists ONLY \`.huu/\` files (plus at most one permitted \`.gitignore\` rewrite). Do not modify production source, do not fix bugs.

=== HARD RULES ===
- Verification only: you may edit shards and the verification summary — nothing else.
- If a proof is flaky, unreachable, or depends on machine state, reject it: a false "proven" contaminates the report.`;

const STEP5_PROMPT = `You are at the consolidation step of huu's Bug Hunt pipeline. Goal: turn the VERIFIED shards into the single deliverable \`${BUG_REPORT_PATH}\` (\`${BUG_REPORT_FORMAT}\`). Report-only — the deliverable is evidence, not a patch.

=== STEP 1 — Read inputs ===
- \`${BUG_TEMP_DIR}/bug-hunt-protocol.md\` (report schema + rubric).
- \`${BUG_TEMP_DIR}/verification.json\` (what survived re-verification).
- Every shard under \`${BUG_FINDINGS_DIR}/\`.
Only candidates that are BOTH \`"status": "proven"\` in their shard AND recorded as kept in the verification summary may enter the report. Drop everything else (leave it in the shards — do not rewrite history).

=== STEP 2 — Deduplicate and rank ===
- Merge entries that share the SAME root cause (same defective expression/state transition); keep the clearest title and the strongest repro, and note the other affected files in \`impact\` or \`description\`.
- Order: severity critical → high → medium → low; then by file path alphabetically.
- Assign sequential ids \`BUG-001\`, \`BUG-002\`, … in that order (unique, exactly three digits or more).

=== STEP 3 — Write the report ===
Write \`${BUG_REPORT_PATH}\` with EXACTLY the schema below. Every entry is a proven bug:
- \`status\` is \`"proven"\`; \`proof.reproduced\` is \`true\`;
- copy \`proof.command\`, \`proof.exitCode\`, \`proof.observed\`, \`proof.repro\` verbatim from the verified shard (never invent or paraphrase output);
- \`proof.verifiedAt\` is the timestamp from verification;
- \`expected\` names the contract source; \`actual\` is the observed behavior; \`description\` >= 40 chars; \`title\` is one line;
- \`foundBy\` is the hunt step name.
Summary counters MUST be exact: \`summary.total\` equals the number of entries; \`summary.bySeverity\` counts match the entries; \`targetsScanned\` = number of hunted targets (shards); \`candidatesEvaluated\` = total candidates across shards (proven + rejected).
\`\`\`json
${REPORT_SCHEMA}
\`\`\`
Also set \`"generatedAt"\` to the current UTC time.

=== STEP 4 — Prove the no-fix invariant ===
Run \`git diff --name-only $baseCommit..HEAD\` and verify it lists ONLY files under \`.huu/\` (plus at most one permitted \`.gitignore\` rewrite). For EVERY file named by a bug entry, verify \`git diff --name-only $baseCommit..HEAD -- <file>\` is EMPTY — no bug was fixed. If either check fails, revert the offending change in the audit workspace (it must not have happened) and state it in the log; never "fix" the bug.

=== HARD RULES ===
- DO NOT modify production source, tests, manifests, or lockfiles.
- DO NOT modify shards or the verification summary.
- Numbers in the report and the underlying shards must agree exactly — the judge recounts them.`;

const STEP7_PROMPT = `You are the final agent of huu's Bug Hunt pipeline. The judge approved the report. Goal: stamp the validation metadata and leave the working tree clean outside \`.huu/\`.

=== STEP 1 — Stamp the report ===
Re-read \`${BUG_REPORT_PATH}\`. Keep every bug entry and every counter byte-for-byte as the judge approved them, but add/refresh a top-level validation block:
\`\`\`json
"validation": {
  "judge": "approved",
  "finalizedAt": "<ISO-8601 UTC>",
  "method": "every proof re-run in the integration worktree by the verification step",
  "reportOnly": true
}
\`\`\`
If the report already has a validation block (rework loop), overwrite it with fresh values. Do NOT renumber, reorder, add, or remove bugs; do not touch \`summary\`.

=== STEP 2 — Exit hygiene ===
- Delete leftovers created outside \`.huu/\` (if any). Keep the evidence under \`${BUG_TEMP_DIR}/\` (repros + shards + verification summary) — it is the audit trail.
- Confirm \`git diff --name-only $baseCommit..HEAD\` shows only \`.huu/\` files (plus at most one permitted \`.gitignore\` adjustment).
- Do not commit, push, or run tests.

=== HARD RULES ===
- No fixes. No changes outside \`.huu/\`. The deliverable is the report, not a patch.`;

export function getDefaultPipeline(): Pipeline {
  return {
    name: DEFAULT_PIPELINE_NAME,
    description:
      'Proof-only bug hunt: recon picks the files most likely to hide real defects, parallel agents prove each candidate with a re-runnable repro, every proof is re-run before it counts, and the deliverable is a huu-bug-report-v1 JSON. Report-only — never fixes anything.',
    maxRetries: 1,
    maxNodeExecutions: 50,
    steps: [
      {
        type: 'work',
        name: '1. Bootstrap bug hunt + scaffold bug report',
        prompt: STEP1_PROMPT,
        files: [],
        scope: 'project',
      },
      {
        type: 'work',
        name: '2. Select bug-hunt targets',
        prompt: STEP_RECON_PROMPT,
        files: [],
        scope: 'project',
        // huu appends the huu-memory-v1 MEMORY CONTRACT (path + format + cap).
        produces: BUG_TARGETS_PATH,
      },
      {
        type: 'work',
        name: '3. Hunt and prove bugs in $file',
        prompt: STEP3_PROMPT,
        files: [],
        // Autonomous file set from the recon step — no per-file picker.
        scope: 'memory',
        filesFrom: BUG_TARGETS_PATH,
        maxFiles: TARGETS_MAX_FILES,
      },
      {
        type: 'work',
        name: '4. Re-run every proof and keep only what reproduces',
        prompt: STEP4_PROMPT,
        files: [],
        scope: 'project',
      },
      {
        type: 'work',
        name: '5. Consolidate proven bugs into bugs.json',
        prompt: STEP5_PROMPT,
        files: [],
        scope: 'project',
      },
      {
        type: 'check',
        name: '6. Validate bug report',
        condition:
          `The proof-only bug report at \`${BUG_REPORT_PATH}\` is complete, internally consistent, and contains ONLY proven bugs. Verify ALL of: ` +
          `1) the file exists and parses as JSON with \`_format\` exactly \`${BUG_REPORT_FORMAT}\` and a \`bugs\` array. ` +
          `2) \`summary.total\` equals the number of entries, and \`summary.bySeverity\` counts (critical/high/medium/low) match the entries exactly; \`summary.targetsScanned\` and \`summary.candidatesEvaluated\` are consistent with the per-target shards under \`${BUG_FINDINGS_DIR}/\`. ` +
          `3) every entry has a unique \`id\` (BUG-<digits>), \`file\` that exists in the tree, an in-range integer \`line\`, \`severity\` in critical|high|medium|low, \`status\` exactly "proven", non-empty \`title\`/\`description\`/\`expected\`/\`actual\`/\`impact\`, and a \`proof\` with a non-empty \`command\`, an integer \`exitCode\`, \`reproduced: true\`, and \`observed\` output with at least 20 characters. For \`proof.kind: "test"\`, \`exitCode\` MUST be non-zero and the referenced \`repro\` file MUST exist under \`.huu/\`. ` +
          `4) every entry was independently re-verified: \`${BUG_TEMP_DIR}/verification.json\` exists and records every reported bug as kept, with a re-run of its proof in this integration worktree — a claim that only lives in prose is NOT proof. ` +
          `5) the no-fix contract holds: \`git diff --name-only $baseCommit..HEAD\` lists ONLY files under \`.huu/\` (plus at most one permitted \`.gitignore\` rewrite), AND for every file named by a bug entry, \`git diff --name-only $baseCommit..HEAD -- <that file>\` is EMPTY — the pipeline found the bug, it did not fix it. ` +
          `6) if there are zero bugs, the report must still record \`targetsScanned\` >= 1 and \`candidatesEvaluated\` >= 1 — an empty report is only valid if a real hunt ran and rejected candidates. ` +
          `This is run $runs of this validation. If every clause holds, answer "approved"; if any fails, answer "rework" and say precisely which clause failed and why in the reason. If the diff command fails or produces no output (empty range), answer "rework" and state the failure reason.`,
        maxRuns: 2,
        outcomes: [
          { label: 'approved', nextStepName: '7. Finalize bug report', default: true },
          {
            label: 'rework',
            nextStepName: '5. Consolidate proven bugs into bugs.json',
          },
        ],
      },
      {
        type: 'work',
        name: '7. Finalize bug report',
        prompt: STEP7_PROMPT,
        files: [],
        scope: 'project',
      },
    ],
  } as Pipeline;
}

export function getDefaultPipelineFileContent(): string {
  return (
    JSON.stringify(
      {
        _format: 'huu-pipeline-v2',
        exportedAt: new Date().toISOString(),
        pipeline: getDefaultPipeline(),
      },
      null,
      2,
    ) + '\n'
  );
}
