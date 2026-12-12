import { describe, it, expect } from 'vitest';
import {
  DEFAULT_PIPELINE_FILENAME,
  DEFAULT_PIPELINE_NAME,
  getDefaultPipeline,
  getDefaultPipelineFileContent,
} from './huu-bug-hunt.js';
import { parsePipelineFromJson } from '../pipeline-io.js';
import { isCheckStep, isWorkStep } from '../types.js';
import type { CheckStep, WorkStep } from '../types.js';
import {
  BUG_FINDINGS_DIR,
  BUG_REPORT_FORMAT,
  BUG_REPORT_PATH,
  BUG_REPRO_DIR,
  BUG_TARGETS_PATH,
  BUG_TEMP_DIR,
} from './bug-report-contract.js';

// Living spec for the PROOF-ONLY contract of the Bug Hunt pipeline. These
// assertions exist so a future prompt edit cannot silently turn the pipeline
// into an audit that ships unproven claims, or into a "fix it while you're
// there" pipeline: the deliverable is evidence, never a patch.

const pipeline = getDefaultPipeline();
const workSteps = pipeline.steps.filter(isWorkStep) as WorkStep[];
const checkSteps = pipeline.steps.filter(isCheckStep) as CheckStep[];
const allWorkPrompts = workSteps.map((s) => s.prompt);
const allJudgeText = checkSteps.map((s) => s.condition);

function step(name: string): WorkStep {
  const found = workSteps.find((s) => s.name === name);
  if (!found) throw new Error(`missing work step: ${name}`);
  return found;
}

describe('huu Bug Hunt — module contract', () => {
  it('exports a unique filename and name', () => {
    expect(DEFAULT_PIPELINE_FILENAME).toBe('huu-bug-hunt.pipeline.json');
    expect(DEFAULT_PIPELINE_NAME).toBe('huu Bug Hunt');
  });

  it('round-trips through the pipeline-io schema (incl. topology)', () => {
    const parsed = parsePipelineFromJson(getDefaultPipelineFileContent());
    expect(parsed.name).toBe(DEFAULT_PIPELINE_NAME);
    expect(parsed.steps.length).toBe(pipeline.steps.length);
    expect(parsed.steps.length).toBeGreaterThan(0);
  });

  it('keeps the safety caps', () => {
    expect(pipeline.maxRetries ?? 1).toBeLessThanOrEqual(3);
    expect(pipeline.maxNodeExecutions ?? 50).toBeLessThanOrEqual(50);
  });
});

describe('huu Bug Hunt — report-only, never fixes', () => {
  it('opens with the REPORT-ONLY hard rule', () => {
    const bootstrap = workSteps[0]!;
    expect(bootstrap.prompt).toContain('REPORT-ONLY');
    expect(bootstrap.prompt).toContain(BUG_REPORT_PATH);
    expect(bootstrap.prompt).toContain('NEVER fix');
  });

  it('no step prompt grants a source-edit escape hatch', () => {
    const banned = [
      'fix the bug',
      'apply the fix',
      'patch the bug',
      'correct the source',
      'then fix',
    ];
    for (const text of [...allWorkPrompts, ...allJudgeText]) {
      for (const phrase of banned) {
        expect(text, phrase).not.toContain(phrase);
      }
    }
    // The final step restates the invariant too.
    const final = workSteps[workSteps.length - 1]!;
    expect(final.prompt).toContain('No fixes');
  });

  it('the judge enforces the no-fix diff against the run base', () => {
    const judge = checkSteps[0]!;
    expect(judge.condition).toContain('$baseCommit..HEAD');
    expect(judge.condition).toContain('did not fix it');
    // ...and a bug's own file must be untouched, not merely outside the
    // report-only allow-list.
    expect(judge.condition).toContain('<that file>');
  });
});

describe('huu Bug Hunt — autonomy (recon → memory fan-out)', () => {
  it('uses exactly one memory fan-out fed by an earlier produces step', () => {
    const memorySteps = workSteps.filter((s) => s.scope === 'memory');
    expect(memorySteps).toHaveLength(1);
    const hunt = memorySteps[0]!;
    expect(hunt.filesFrom).toBe(BUG_TARGETS_PATH);
    expect(hunt.maxFiles).toBeGreaterThanOrEqual(1);
    expect(hunt.maxFiles).toBeLessThanOrEqual(40);
    // The producer must be an earlier step (validateTopology enforces it, this
    // keeps it explicit for the reader).
    const producer = workSteps.find((s) => s.produces === BUG_TARGETS_PATH);
    expect(producer).toBeDefined();
    expect(producer!.name).toContain('Select bug-hunt targets');
    // ...and it must be the recon step's brain: one cognitive op, no hunting.
    expect(producer!.prompt).toContain('Only list files that exist in this tree');
  });

  it('never uses the manual per-file picker', () => {
    for (const s of workSteps) {
      expect(s.scope, s.name).not.toBe('per-file');
    }
  });
});

describe('huu Bug Hunt — proof, not prose', () => {
  it('the hunt step proves by running a repro that actually fails', () => {
    const hunt = step('3. Hunt and prove bugs in $file');
    expect(hunt.prompt).toContain(BUG_REPRO_DIR);
    expect(hunt.prompt).toContain('PROVEN');
    expect(hunt.prompt).toContain('exits non-zero');
    expect(hunt.prompt).toContain('exitCode');
    expect(hunt.prompt).toContain('A passing test proves nothing');
    expect(hunt.prompt).toContain(BUG_FINDINGS_DIR);
    // $file / $hint are the per-target substitution tokens.
    expect(hunt.prompt).toContain('$file');
    expect(hunt.prompt).toContain('$hint');
  });

  it('the verification step re-runs every recorded proof before it counts', () => {
    const verify = step('4. Re-run every proof and keep only what reproduces');
    expect(verify.prompt).toContain(BUG_FINDINGS_DIR);
    expect(verify.prompt).toContain(`${BUG_TEMP_DIR}/verification.json`);
    expect(verify.prompt).toContain('EXACTLY as recorded');
    expect(verify.prompt).toContain('"status": "rejected"');
  });

  it('the judge requires re-verified evidence, not a prose claim', () => {
    const judge = checkSteps[0]!;
    expect(judge.condition).toContain('verification.json');
    expect(judge.condition).toContain('reproduced: true');
    expect(judge.condition).toContain('observed');
    expect(judge.condition).toContain('NOT proof');
  });

  it('the consolidation step copies proof evidence verbatim and counts exactly', () => {
    const consolidate = step('5. Consolidate proven bugs into bugs.json');
    expect(consolidate.prompt).toContain(BUG_REPORT_PATH);
    expect(consolidate.prompt).toContain(BUG_REPORT_FORMAT);
    expect(consolidate.prompt).toContain(BUG_FINDINGS_DIR);
    expect(consolidate.prompt).toContain('verbatim');
    expect(consolidate.prompt).toContain('summary.total');
  });
});

describe('huu Bug Hunt — judge topology (stub-safe)', () => {
  it('has exactly one check step with a forward default and a rework loop', () => {
    expect(checkSteps).toHaveLength(1);
    const judge = checkSteps[0]!;
    const names = pipeline.steps.map((s) => s.name);
    const def = judge.outcomes.find((o) => o.default);
    expect(def).toBeDefined();
    expect(def!.label).toBe('approved');
    expect(def!.nextStepName).toContain('Finalize');
    const rework = judge.outcomes.find((o) => o.label === 'rework');
    expect(rework).toBeDefined();
    expect(rework!.nextStepName).toBe('5. Consolidate proven bugs into bugs.json');
    expect(judge.maxRuns ?? 99).toBeLessThanOrEqual(3);
    // Every named target exists.
    for (const outcome of judge.outcomes) {
      expect(names).toContain(outcome.nextStepName);
    }
  });

  it('the judge is fail-closed (a broken diff command must not approve)', () => {
    const judge = checkSteps[0]!;
    expect(judge.condition).toMatch(/If the diff command fails or produces no output/);
    expect(judge.condition).toMatch(/answer "rework"/);
  });
});
