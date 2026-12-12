// Report-contract evaluator used by the judge condition of huu's Bug Hunt
// pipeline. Its job is to reproduce — mechanically and without an LLM — the
// same checks the judge condition asks the LLM to run, so the test suite can
// prove the condition CAN reject a report that is not proof-only, that applied
// a fix, that lost a repro, or whose counts do not add up.
//
// IMPORTANT: keep this file pure (no side-effects at import time). It is
// imported by the test harness and must not mutate state.
//
// The contract has two halves, and BOTH matter:
//   1. the report at `.huu/audits/bugs.json` is a valid `huu-bug-report-v1`
//      document where every entry is a PROVEN bug carrying a re-runnable
//      command + observed failure;
//   2. the pipeline did NOT fix anything — the diff against the run's base
//      commit touches only `.huu/` (plus at most one `.gitignore` adjustment)
//      and not a single file named by a bug entry.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** Exact `_format` value of a bug report produced by this pipeline. */
export const BUG_REPORT_FORMAT = 'huu-bug-report-v1';

/** Repo-relative path of the bug report deliverable. */
export const BUG_REPORT_PATH = '.huu/audits/bugs.json';

/** Repo-relative path of the memory file that feeds the hunt fan-out. */
export const BUG_TARGETS_PATH = '.huu/audits/bug-targets.json';

/** Repo-relative directory holding working artifacts for one bug-hunt run. */
export const BUG_TEMP_DIR = '.huu/audits/.tmp/bug-hunt';

/** Repo-relative directory where per-bug repro files must live. */
export const BUG_REPRO_DIR = `${BUG_TEMP_DIR}/repros`;

/** Repo-relative directory where per-target finding shards live. */
export const BUG_FINDINGS_DIR = `${BUG_TEMP_DIR}/findings`;

/** Severities accepted in a bug report, most severe first. */
export const BUG_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export type BugSeverity = (typeof BUG_SEVERITIES)[number];

/** Proof kinds accepted in a bug report. */
export const BUG_PROOF_KINDS = ['test', 'script', 'command'] as const;

export type BugProofKind = (typeof BUG_PROOF_KINDS)[number];

export interface BugReportContractResult {
  /** `true` when ALL checks pass — the report is clean. */
  passed: boolean;
  /** Human-readable list of what failed (empty when passed). */
  failures: string[];
}

interface ReportBug {
  id?: unknown;
  file?: unknown;
  line?: unknown;
  title?: unknown;
  severity?: unknown;
  status?: unknown;
  description?: unknown;
  expected?: unknown;
  actual?: unknown;
  impact?: unknown;
  proof?: {
    kind?: unknown;
    command?: unknown;
    exitCode?: unknown;
    reproduced?: unknown;
    observed?: unknown;
    repro?: unknown;
  };
}

interface BugReport {
  _format?: unknown;
  bugs?: unknown;
  summary?: {
    total?: unknown;
    bySeverity?: Record<string, unknown>;
    targetsScanned?: unknown;
    candidatesEvaluated?: unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, minLength: number): value is string {
  return typeof value === 'string' && value.trim().length >= minLength;
}

/**
 * Evaluate the bug-report contract for a directory inside a git repo.
 *
 * Checks:
 * 1. `git diff --name-only <baseCommit>..HEAD` shows only files under `.huu/`
 *    (plus at most one `.gitignore` adjustment) — the report-only half.
 * 2. The report at `reportPath` exists, parses, and carries
 *    `_format: "huu-bug-report-v1"` with a `bugs` array.
 * 3. The summary counts match the actual entries.
 * 4. Every entry is a PROVEN bug with a locatable file/line and a re-runnable
 *    proof: command, exit code, observed output, and (for `test` proofs) a
 *    repro file under `.huu/` whose command actually failed.
 * 5. Not a single file named by a bug entry was modified against the base
 *    commit — the "no fixes" half.
 *
 * The function is designed to be called from tests (NOT from production code —
 * the production judge is the LLM itself, briefed by the same clauses).
 */
export function evaluateBugReportContract(
  dir: string,
  baseCommit: string,
  reportPath: string = BUG_REPORT_PATH,
): BugReportContractResult {
  const failures: string[] = [];

  // --- 1. Report-only diff check ---
  let modified: string[] = [];
  try {
    const diffOut = execSync(`git diff --name-only ${baseCommit}..HEAD`, {
      cwd: dir,
      encoding: 'utf-8',
    }).trim();
    modified = diffOut ? diffOut.split('\n') : [];
    const outsideHuu = modified.filter(
      (f) => !f.startsWith('.huu/') && f !== '.gitignore',
    );
    if (outsideHuu.length > 0) {
      failures.push(
        `git diff shows ${outsideHuu.length} file(s) outside .huu/: ${outsideHuu.join(', ')}`,
      );
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`git diff failed: ${msg}`);
  }

  const reportAbs = resolve(dir, reportPath);
  if (!existsSync(reportAbs)) {
    failures.push(`report file missing: ${reportPath}`);
    return { passed: false, failures };
  }

  let report: BugReport;
  try {
    report = JSON.parse(readFileSync(reportAbs, 'utf-8')) as BugReport;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`report parse error: ${msg}`);
    return { passed: false, failures };
  }

  if (!isRecord(report)) {
    failures.push('report is not a JSON object');
    return { passed: false, failures };
  }
  if (report._format !== BUG_REPORT_FORMAT) {
    failures.push(`report _format is not "${BUG_REPORT_FORMAT}"`);
  }
  if (!Array.isArray(report.bugs)) {
    failures.push('report "bugs" is not a JSON array');
    return { passed: false, failures };
  }
  const bugs = report.bugs as ReportBug[];

  // --- 2. Summary counts ---
  if (!isRecord(report.summary)) {
    failures.push('report "summary" is missing or not an object');
  } else {
    const summary = report.summary;
    if (summary.total !== bugs.length) {
      failures.push(
        `summary.total=${String(summary.total)} does not match bugs.length=${bugs.length}`,
      );
    }
    if (!isRecord(summary.bySeverity)) {
      failures.push('summary.bySeverity is missing or not an object');
    } else {
      const actualCounts: Record<string, number> = {};
      for (const bug of bugs) {
        const sev = String(bug.severity ?? 'unknown');
        actualCounts[sev] = (actualCounts[sev] ?? 0) + 1;
      }
      for (const sev of BUG_SEVERITIES) {
        const cited = summary.bySeverity[sev] ?? 0;
        if (cited !== (actualCounts[sev] ?? 0)) {
          failures.push(
            `severity count mismatch: report says ${sev}=${String(cited)}, entries have ${actualCounts[sev] ?? 0}`,
          );
        }
      }
    }
    if (bugs.length === 0) {
      if (typeof summary.targetsScanned !== 'number' || summary.targetsScanned < 1) {
        failures.push('a zero-bug report must record summary.targetsScanned >= 1');
      }
      if (
        typeof summary.candidatesEvaluated !== 'number' ||
        summary.candidatesEvaluated < 1
      ) {
        failures.push(
          'a zero-bug report must record summary.candidatesEvaluated >= 1 (a clean hunt evaluated candidates)',
        );
      }
    }
  }

  // --- 3. Per-bug checks ---
  const seenIds = new Set<string>();
  for (const [index, bug] of bugs.entries()) {
    const label = `bugs[${index}]`;
    if (!isRecord(bug)) {
      failures.push(`${label} is not an object`);
      continue;
    }

    // Identity + location.
    if (!nonEmptyString(bug.id, 4)) {
      failures.push(`${label}.id is missing`);
    } else {
      if (!/^BUG-\d{3,}$/.test(bug.id)) {
        failures.push(`${label}.id "${bug.id}" does not match BUG-<number>`);
      }
      if (seenIds.has(bug.id)) {
        failures.push(`${label}.id "${bug.id}" is duplicated`);
      }
      seenIds.add(bug.id);
    }

    if (!nonEmptyString(bug.file, 1)) {
      failures.push(`${label}.file is missing`);
    } else {
      const fileAbs = resolve(dir, bug.file);
      if (!existsSync(fileAbs)) {
        failures.push(`${label}.file does not exist: ${bug.file}`);
      } else {
        if (!Number.isInteger(bug.line) || (bug.line as number) < 1) {
          failures.push(`${label}.line must be a positive integer`);
        } else {
          const lineCount = readFileSync(fileAbs, 'utf-8').split('\n').length;
          if ((bug.line as number) > lineCount) {
            failures.push(
              `${label}.line=${String(bug.line)} is past the end of ${bug.file} (${lineCount} lines)`,
            );
          }
        }
        // --- 5. No-fix check: the file a bug points at must be untouched. ---
        try {
          const fileDiff = execSync(
            `git diff --name-only ${baseCommit}..HEAD -- "${bug.file}"`,
            { cwd: dir, encoding: 'utf-8' },
          ).trim();
          if (fileDiff.length > 0) {
            failures.push(
              `${label}: the buggy file was modified (a fix was applied): ${bug.file}`,
            );
          }
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          failures.push(`${label}: git diff for ${bug.file} failed: ${msg}`);
        }
      }
    }

    // Shape of a proven finding.
    if (!nonEmptyString(bug.title, 8)) {
      failures.push(`${label}.title is missing or too short`);
    }
    if (!BUG_SEVERITIES.includes(bug.severity as BugSeverity)) {
      failures.push(
        `${label}.severity must be one of ${BUG_SEVERITIES.join('|')} (got ${String(bug.severity)})`,
      );
    }
    if (bug.status !== 'proven') {
      failures.push(`${label}.status must be "proven" (got ${String(bug.status)})`);
    }
    if (!nonEmptyString(bug.description, 40)) {
      failures.push(`${label}.description is missing or shorter than 40 chars`);
    }
    if (!nonEmptyString(bug.expected, 10)) {
      failures.push(`${label}.expected is missing or too short`);
    }
    if (!nonEmptyString(bug.actual, 10)) {
      failures.push(`${label}.actual is missing or too short`);
    }

    // The proof must be re-runnable evidence, not a claim.
    const proof = bug.proof;
    if (!isRecord(proof)) {
      failures.push(`${label}.proof is missing or not an object`);
      continue;
    }
    if (!BUG_PROOF_KINDS.includes(proof.kind as BugProofKind)) {
      failures.push(
        `${label}.proof.kind must be one of ${BUG_PROOF_KINDS.join('|')} (got ${String(proof.kind)})`,
      );
    }
    if (!nonEmptyString(proof.command, 5)) {
      failures.push(`${label}.proof.command is missing`);
    }
    if (!Number.isInteger(proof.exitCode)) {
      failures.push(`${label}.proof.exitCode must be an integer`);
    }
    if (proof.reproduced !== true) {
      failures.push(`${label}.proof.reproduced must be true`);
    }
    if (!nonEmptyString(proof.observed, 20)) {
      failures.push(`${label}.proof.observed is missing or too short`);
    }
    if (proof.kind === 'test') {
      if (proof.exitCode === 0) {
        failures.push(
          `${label}.proof.exitCode must be non-zero for a failing-test proof`,
        );
      }
      if (!nonEmptyString(proof.repro, 1)) {
        failures.push(`${label}.proof.repro is missing for a test proof`);
      } else if (!proof.repro.startsWith('.huu/')) {
        failures.push(
          `${label}.proof.repro must live under .huu/ (report-only contract): ${proof.repro}`,
        );
      } else if (!existsSync(resolve(dir, proof.repro))) {
        failures.push(`${label}.proof.repro does not exist: ${proof.repro}`);
      }
    }
  }

  // Keep the diff variable referenced for readers of the trace; the concrete
  // no-fix assertion is per-bug above (a report-only diff is check 1).
  void modified;

  return { passed: failures.length === 0, failures };
}
