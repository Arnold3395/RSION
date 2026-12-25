import type { EnvironmentSuiteSpec } from "../types.js";
import { env1MonorepoBuildSuite } from "./env1-monorepo-build.js";
import { env2NoisyIncidentSuite } from "./env2-noisy-incident.js";
import { env3CrossAgentTacitSuite } from "./env3-cross-agent-tacit.js";
import { env4DriftPlasticitySuite } from "./env4-drift-plasticity.js";
import { env5CleanNegativeTransferSuite } from "./env5-clean-negative-transfer.js";
import { env6SqliteMigrationApiSuite } from "./env6-sqlite-migration-api.js";
import { env7PythonDataPipelineSuite } from "./env7-python-data-pipeline.js";
import { env8TsStrictOpenApiSuite } from "./env8-ts-strict-openapi.js";
import { env9SecDeployGuardSuite } from "./env9-sec-deploy-guard.js";

export const ALL_EVAL_SUITES: readonly EnvironmentSuiteSpec[] = [
  env1MonorepoBuildSuite,
  env2NoisyIncidentSuite,
  env3CrossAgentTacitSuite,
  env4DriftPlasticitySuite,
  env5CleanNegativeTransferSuite,
  env6SqliteMigrationApiSuite,
  env7PythonDataPipelineSuite,
  env8TsStrictOpenApiSuite,
  env9SecDeployGuardSuite
];

export function getEvalSuiteById(id: string): EnvironmentSuiteSpec {
  const match = ALL_EVAL_SUITES.find((s) => s.id === id);
  if (!match) {
    throw new Error(
      `Unknown eval-ab suite '${id}'. Available suites: ${ALL_EVAL_SUITES.map((s) => s.id).join(", ")}`
    );
  }
  return match;
}

export {
  env1MonorepoBuildSuite,
  env2NoisyIncidentSuite,
  env3CrossAgentTacitSuite,
  env4DriftPlasticitySuite,
  env5CleanNegativeTransferSuite,
  env6SqliteMigrationApiSuite,
  env7PythonDataPipelineSuite,
  env8TsStrictOpenApiSuite,
  env9SecDeployGuardSuite
};
