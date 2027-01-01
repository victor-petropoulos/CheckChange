import type { EvidenceOutput } from '../../src/evidence.js';

/**
 * Canonical semantic projection for WP2.4 cache parity tests (Q1 ruling).
 *
 * Includes every semantic field that must be identical across cache OFF/ON/cold/warm:
 * schemaVersion, analysis.base/target, capabilities, changedFunctions[] (all fields),
 * policy.crapThreshold, ruleResults[] (all fields), analysisStatus, gate, completeness,
 * coverageErrorReason?, gateReason?, coverageHint?, evaluatedRatio?,
 * diagnostics.{lineage, quality, fingerprints?, functionCoverage?, excludedGeneratedFiles?, parseFailures?}
 *
 * Non-semantic exclusion: cacheWarnings only (not part of EvidenceOutput; lives in cache.ts).
 * Optional fields are included only when present to keep projections stable.
 */
export function projectSemanticParity(out: EvidenceOutput): Record<string, unknown> {
  const diagnostics = out.diagnostics;
  const projectedDiagnostics = diagnostics
    ? {
        lineage: diagnostics.lineage,
        quality: diagnostics.quality,
        ...(diagnostics.fingerprints !== undefined ? { fingerprints: diagnostics.fingerprints } : {}),
        ...(diagnostics.functionCoverage !== undefined
          ? { functionCoverage: diagnostics.functionCoverage }
          : {}),
        ...(diagnostics.excludedGeneratedFiles !== undefined
          ? { excludedGeneratedFiles: diagnostics.excludedGeneratedFiles }
          : {}),
        ...(diagnostics.parseFailures !== undefined ? { parseFailures: diagnostics.parseFailures } : {}),
      }
    : undefined;

  return {
    schemaVersion: out.schemaVersion,
    analysis: {
      base: out.analysis.base,
      target: out.analysis.target,
    },
    capabilities: { ...out.capabilities },
    changedFunctions: out.changedFunctions.map((f) => ({ ...f })),
    policy: {
      crapThreshold: out.policy.crapThreshold,
    },
    ruleResults: out.ruleResults.map((r) => ({ ...r })),
    analysisStatus: out.analysisStatus,
    gate: out.gate,
    completeness: out.completeness,
    ...(out.coverageErrorReason !== undefined ? { coverageErrorReason: out.coverageErrorReason } : {}),
    ...(out.gateReason !== undefined ? { gateReason: out.gateReason } : {}),
    ...(out.coverageHint !== undefined ? { coverageHint: out.coverageHint } : {}),
    ...(out.evaluatedRatio !== undefined ? { evaluatedRatio: out.evaluatedRatio } : {}),
    ...(projectedDiagnostics !== undefined ? { diagnostics: projectedDiagnostics } : {}),
  };
}

/** Convenience: the documented non-semantic exclusions (Q1). */
export const NON_SEMANTIC_EXCLUSIONS = ['cacheWarnings'] as const;
