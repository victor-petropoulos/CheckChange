import { ChangedFunction } from './evidence.js';

// Provenance for the rules lineage stage. Self tool version tracks package.json.
export const rulesProvenance = { tool: 'checkchange', version: '0.5.14' } as const;

export interface RuleResult {
  ruleId: string;
  result: "PASS" | "WARN" | "NOT_EVALUATED";
  file: string;
  method: string;
  crap: number | null;
  threshold: number;
  cc: number;
  coverage: number | null;
  cov0ByDesign?: boolean;
  expectedNotEvaluated?: boolean;
}

export interface Rule {
  ruleId: string;
  evaluate(changed: ChangedFunction[], threshold: number): RuleResult[];
}

/**
 * Evaluate changed functions against the high-CRAP rule.
 * @param changed Array of changed functions
 * @param threshold CRAP threshold (default 30)
 * @returns Array of rule results
 */
export function evaluateHighCrap(changed: ChangedFunction[], threshold: number): RuleResult[] {
  return changed.map((cf) => {
    if (cf.cov0ByDesign === true && cf.coverage === 0) {
      return {
        ruleId: "changed-function-high-crap",
        result: "PASS",
        file: cf.file,
        method: cf.method,
        crap: cf.crap,
        threshold,
        cc: cf.cc,
        coverage: cf.coverage,
        cov0ByDesign: true,
      };
    }
    if (cf.crap === null) {
      const notEvaluated: RuleResult = {
        ruleId: "changed-function-high-crap",
        result: "NOT_EVALUATED",
        file: cf.file,
        method: cf.method,
        crap: cf.crap,
        threshold,
        cc: cf.cc,
        coverage: cf.coverage,
      };
      // Internal completeness marker: defined non-enumerably so JSON evidence
      // output keeps its existing ruleResults schema (plan task 3 open question:
      // serializing expectedNotEvaluated is deferred; p6 test 5 pins that the
      // non-exempt JSON carries no marker). Read directly by
      // computeGateAndCompleteness (src/evidence.ts:549).
      if (cf.expectedNotEvaluated === true) {
        Object.defineProperty(notEvaluated, 'expectedNotEvaluated', { value: true, enumerable: false });
      }
      return notEvaluated;
    } else if (cf.crap <= threshold) {
      return {
        ruleId: "changed-function-high-crap",
        result: "PASS",
        file: cf.file,
        method: cf.method,
        crap: cf.crap,
        threshold,
        cc: cf.cc,
        coverage: cf.coverage,
      };
    } else {
      return {
        ruleId: "changed-function-high-crap",
        result: "WARN",
        file: cf.file,
        method: cf.method,
        crap: cf.crap,
        threshold,
        cc: cf.cc,
        coverage: cf.coverage,
      };
    }
  });
}

export function loadRuleRegistry(externalRules: Rule[] = []): Rule[] {
  return [
    { ruleId: "changed-function-high-crap", evaluate: evaluateHighCrap },
    ...externalRules,
  ];
}
