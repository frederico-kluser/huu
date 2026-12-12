// Prove that the Bug Hunt report contract CAN reject the three failure modes
// that matter, mechanically and without an LLM:
//   - a report with unproven / malformed entries;
//   - a report whose counts do not match its entries;
//   - a pipeline that found a bug AND fixed it (diff outside .huu/, or a
//     modification to the very file a bug points at).
// The evaluator mirrors the clauses the judge CheckStep asks the LLM to run,
// so the condition is not just prose.

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  BUG_REPORT_FORMAT,
  BUG_REPORT_PATH,
  evaluateBugReportContract,
} from './bug-report-contract.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@test',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@test',
};

const GIT_ENV_KEYS = Object.keys(GIT_ENV);

function git(dir: string, command: string): string {
  // Hermetic repos: a host-level `core.hooksPath` (e.g. a global conventional-
  // commits hook) must not run inside a throwaway fixture, and signing must not
  // depend on the machine's gpg setup.
  return execSync(
    `git -c core.hooksPath=.git/hooks-disabled -c commit.gpgsign=false ${command}`,
    {
      cwd: dir,
      env: GIT_ENV,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
}

const BASE_FILES: Record<string, string> = {
  'src/logic.ts': [
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    '',
  ].join('\n'),
  '.huu/audits/.gitkeep': '',
};

function initRepo(): { dir: string; baseCommit: string } {
  const dir = mkdtempSync(join(tmpdir(), 'huu-bug-report-'));
  writeFiles(dir, BASE_FILES);
  git(dir, 'init -q');
  git(dir, 'add -A');
  git(dir, 'commit -q -m "base"');
  const baseCommit = git(dir, 'rev-parse HEAD');
  return { dir, baseCommit };
}

function commitAll(dir: string, message: string): void {
  git(dir, 'add -A');
  git(dir, `commit -q -m "${message}"`);
}

function validBug(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'BUG-001',
    file: 'src/logic.ts',
    line: 2,
    title: 'add() concatenates when one operand is a string',
    severity: 'high',
    status: 'proven',
    description:
      'add() is typed as number+number but silently concatenates when a caller passes a numeric string, returning a wrong total instead of a sum.',
    expected:
      'README documents map values as numbers; add() must sum numerically (contract: src/logic.ts signature).',
    actual: 'add(1, "2") returns "12" instead of 3.',
    impact: 'Any caller that parses a stat from storage as a string gets a wrong total.',
    proof: {
      kind: 'test',
      command:
        'npx jest --testMatch "**/.huu/**/*.test.ts" --runInBand .huu/audits/.tmp/bug-hunt/repros/add.test.ts',
      exitCode: 1,
      reproduced: true,
      observed: 'Expected: 3, Received: "12" — assertion failed at repro add.test.ts:8',
      repro: '.huu/audits/.tmp/bug-hunt/repros/add.test.ts',
    },
    foundBy: '3. Hunt and prove bugs in src/logic.ts',
    ...overrides,
  };
}

function validReport(bugs: Record<string, unknown>[]): Record<string, unknown> {
  const counts: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const bug of bugs) {
    const sev = String(bug.severity);
    counts[sev] = (counts[sev] ?? 0) + 1;
  }
  return {
    _format: BUG_REPORT_FORMAT,
    generatedAt: '2026-12-12T00:00:00.000Z',
    pipeline: 'huu Bug Hunt',
    project: { name: 'fixture', stack: 'TypeScript', testCommand: 'npx jest' },
    summary: {
      total: bugs.length,
      bySeverity: counts,
      targetsScanned: 1,
      candidatesEvaluated: Math.max(bugs.length, 1),
    },
    bugs,
  };
}

const REPO_KEYS = ['dir', 'baseCommit'] as const;
type Repo = { dir: string; baseCommit: string };

function withRepo(fn: (repo: Repo) => void): void {
  const repo = initRepo();
  try {
    fn(repo);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
}

/**
 * These fixtures spawn real `git` processes; on Windows and on a loaded CI
 * host a single case can exceed Vitest's 5s default timeout, so give each one
 * room without slowing the rest of the suite.
 */
function repoCase(name: string, fn: () => void): void {
  it(name, fn, 60_000);
}

function writeValidArtifacts(repo: Repo, report: Record<string, unknown>): void {
  writeFiles(repo.dir, {
    [BUG_REPORT_PATH]: JSON.stringify(report, null, 2),
    '.huu/audits/.tmp/bug-hunt/repros/add.test.ts':
      "import { describe, it, expect } from '@jest/globals';\ndescribe('repro', () => { it('fails', () => { expect(1).toBe(2); }); });\n",
  });
}

describe('bug-report contract — accepts a clean proof-only report', () => {
  repoCase('accepts a valid report whose only changes live under .huu/', () => {
    withRepo((repo) => {
      writeValidArtifacts(repo, validReport([validBug()]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.failures).toEqual([]);
      expect(result.passed).toBe(true);
    });
  });

  repoCase('accepts a zero-bug report that still records a real hunt', () => {
    withRepo((repo) => {
      writeValidArtifacts(repo, validReport([]));
      commitAll(repo.dir, 'clean report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.failures).toEqual([]);
      expect(result.passed).toBe(true);
    });
  });
});

describe('bug-report contract — rejects a pipeline that fixed the bug', () => {
  repoCase('rejects a diff outside .huu/ (source edited)', () => {
    withRepo((repo) => {
      writeValidArtifacts(repo, validReport([validBug()]));
      writeFiles(repo.dir, {
        'src/logic.ts': 'export function add(a: number, b: number): number {\n  return a + b;\n}\n// patched\n',
      });
      commitAll(repo.dir, 'report + sneaky fix');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('outside .huu/'))).toBe(true);
      expect(
        result.failures.some((f) => f.includes('was modified (a fix was applied)')),
      ).toBe(true);
    });
  });
});

describe('bug-report contract — rejects unproven or malformed entries', () => {
  repoCase('rejects a bug whose status is not "proven"', () => {
    withRepo((repo) => {
      writeValidArtifacts(repo, validReport([validBug({ status: 'probable' })]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('status must be "proven"'))).toBe(
        true,
      );
    });
  });

  repoCase('rejects a proven bug without observed evidence', () => {
    withRepo((repo) => {
      const bug = validBug();
      (bug.proof as Record<string, unknown>).observed = '';
      writeValidArtifacts(repo, validReport([bug]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('proof.observed'))).toBe(true);
    });
  });

  repoCase('rejects a failing-test proof with exit code 0', () => {
    withRepo((repo) => {
      const bug = validBug();
      (bug.proof as Record<string, unknown>).exitCode = 0;
      writeValidArtifacts(repo, validReport([bug]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('non-zero for a failing-test'))).toBe(
        true,
      );
    });
  });

  repoCase('rejects a missing repro file', () => {
    withRepo((repo) => {
      const bug = validBug();
      (bug.proof as Record<string, unknown>).repro =
        '.huu/audits/.tmp/bug-hunt/repros/missing.test.ts';
      writeValidArtifacts(repo, validReport([bug]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('proof.repro does not exist'))).toBe(
        true,
      );
    });
  });

  repoCase('rejects a bug pointing at a file that does not exist', () => {
    withRepo((repo) => {
      writeValidArtifacts(repo, validReport([validBug({ file: 'src/ghost.ts' })]));
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('file does not exist'))).toBe(true);
    });
  });

  repoCase('rejects summary counters that do not match the entries', () => {
    withRepo((repo) => {
      const report = validReport([validBug()]);
      (report.summary as Record<string, unknown>).total = 2;
      writeValidArtifacts(repo, report);
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('summary.total'))).toBe(true);
    });
  });

  repoCase('rejects a zero-bug report that never scanned anything', () => {
    withRepo((repo) => {
      const report = validReport([]);
      (report.summary as Record<string, unknown>).targetsScanned = 0;
      writeValidArtifacts(repo, report);
      commitAll(repo.dir, 'report');
      const result = evaluateBugReportContract(repo.dir, repo.baseCommit);
      expect(result.passed).toBe(false);
      expect(result.failures.some((f) => f.includes('targetsScanned'))).toBe(true);
    });
  });
});

// Keep the environment-key names referenced so a future refactor of git env
// setup is caught by the compiler instead of silently dropping identity.
void GIT_ENV_KEYS;
void REPO_KEYS;
