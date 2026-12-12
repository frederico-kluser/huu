import { describe, it, expect } from 'vitest';
import { DEFAULT_PIPELINES } from './registry.js';
import { parsePipelineFromJson } from '../pipeline-io.js';
import { isWorkStep } from '../types.js';
import type { CheckStep, Pipeline } from '../types.js';

const AUDIT_NAMES = [
  'huu Docs Audit',
  'huu Quality Audit',
  'huu Performance Audit',
  'huu Refactor Plan',
  'huu Security Audit',
  'huu Bug Hunt',
];

function checkSteps(p: Pipeline): CheckStep[] {
  return p.steps.filter((s): s is CheckStep => s.type === 'check');
}

describe('default-pipelines registry', () => {
  it('registers 8 defaults with unique names and filenames', () => {
    expect(DEFAULT_PIPELINES).toHaveLength(8);
    const names = new Set(DEFAULT_PIPELINES.map((m) => m.DEFAULT_PIPELINE_NAME));
    const files = new Set(DEFAULT_PIPELINES.map((m) => m.DEFAULT_PIPELINE_FILENAME));
    expect(names.size).toBe(8);
    expect(files.size).toBe(8);
  });

  it('every default round-trips through the pipeline-io schema (incl. topology)', () => {
    for (const mod of DEFAULT_PIPELINES) {
      // parsePipelineFromJson runs the zod schema + validateTopology, so a
      // judge step pointing at a renamed/missing step fails right here.
      const parsed = parsePipelineFromJson(mod.getDefaultPipelineFileContent());
      expect(parsed.name).toBe(mod.DEFAULT_PIPELINE_NAME);
      expect(parsed.steps.length).toBeGreaterThan(0);
    }
  });

  it('only the Test Suite carries _default: true', () => {
    for (const mod of DEFAULT_PIPELINES) {
      const p = mod.getDefaultPipeline();
      if (mod.DEFAULT_PIPELINE_NAME === 'huu Test Suite') {
        expect(p._default).toBe(true);
      } else {
        expect(p._default).not.toBe(true);
      }
    }
  });

  it('each report-only audit gates its report behind exactly one judge check step', () => {
    for (const mod of DEFAULT_PIPELINES) {
      if (!AUDIT_NAMES.includes(mod.DEFAULT_PIPELINE_NAME)) continue;
      const p = mod.getDefaultPipeline();
      const checks = checkSteps(p);
      expect(checks, mod.DEFAULT_PIPELINE_NAME).toHaveLength(1);
      const judge = checks[0]!;
      // The default outcome MUST be the forward path ("approved") — the stub
      // backend and judge failures pick the default, so a backward default
      // would loop every smoke run until maxRuns.
      const def = judge.outcomes.find((o) => o.default);
      expect(def?.label, mod.DEFAULT_PIPELINE_NAME).toBe('approved');
      const rework = judge.outcomes.find((o) => o.label === 'rework');
      expect(rework, mod.DEFAULT_PIPELINE_NAME).toBeDefined();
      expect(judge.maxRuns ?? 99, mod.DEFAULT_PIPELINE_NAME).toBeLessThanOrEqual(3);
    }
  });

  it('audit bootstrap prompts carry the REPORT-ONLY hard rule', () => {
    for (const mod of DEFAULT_PIPELINES) {
      if (!AUDIT_NAMES.includes(mod.DEFAULT_PIPELINE_NAME)) continue;
      const p = mod.getDefaultPipeline();
      const first = p.steps[0]!;
      expect(first.type === 'check' ? '' : first.prompt, mod.DEFAULT_PIPELINE_NAME).toContain(
        'REPORT-ONLY',
      );
    }
  });

  it('Knowledge System check defaults advance the graph (stub-safe termination)', () => {
    const mod = DEFAULT_PIPELINES.find((m) => m.DEFAULT_PIPELINE_NAME === 'huu Knowledge System');
    expect(mod).toBeDefined();
    const p = mod!.getDefaultPipeline();
    const indexByName = new Map(p.steps.map((s, i) => [s.name, i]));
    const checks = checkSteps(p);
    expect(checks.length).toBeGreaterThanOrEqual(2);
    for (const check of checks) {
      const def = check.outcomes.find((o) => o.default);
      expect(def, check.name).toBeDefined();
      // A backward-pointing default would loop every stub/smoke run until
      // maxRuns — the default outcome must always move the cursor FORWARD.
      expect(indexByName.get(def!.nextStepName), check.name).toBeGreaterThan(
        indexByName.get(check.name)!,
      );
    }
  });

  it('every pipeline keeps the safety caps (maxRetries ≤ 3, maxNodeExecutions ≤ 50)', () => {
    for (const mod of DEFAULT_PIPELINES) {
      const p = mod.getDefaultPipeline();
      expect(p.maxRetries ?? 1, mod.DEFAULT_PIPELINE_NAME).toBeLessThanOrEqual(3);
      expect(p.maxNodeExecutions ?? 50, mod.DEFAULT_PIPELINE_NAME).toBeLessThanOrEqual(50);
    }
  });

  it('no default uses manual per-file selection — file sets come from memory recon (autonomy invariant)', () => {
    for (const mod of DEFAULT_PIPELINES) {
      const p = mod.getDefaultPipeline();
      const workSteps = p.steps.filter(isWorkStep);
      // The whole point of the v2 modernization: the pipeline (a recon step),
      // not the user, picks the files. `per-file` is the manual picker scope.
      for (const s of workSteps) {
        expect(s.scope, `${mod.DEFAULT_PIPELINE_NAME} / ${s.name}`).not.toBe('per-file');
      }
      // Every memory fan-out must be fed by an earlier `produces` step (also
      // enforced by validateTopology; kept here as a living spec of the design).
      for (const m of workSteps.filter((s) => s.scope === 'memory')) {
        const producer = workSteps.find((w) => w.produces === m.filesFrom);
        expect(
          producer,
          `${mod.DEFAULT_PIPELINE_NAME}: producer for ${m.filesFrom}`,
        ).toBeDefined();
      }
    }
  });
});
