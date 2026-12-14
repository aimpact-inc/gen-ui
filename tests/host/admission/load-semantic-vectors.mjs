import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const VECTOR_SUITE_FILES = [
  "two-stage-validation.json",
  "topology-children.json",
  "data-model-binding.json",
  "visible-when-select.json",
  "reader-state.json",
  "admission-policy.json",
];

const NON_SUITE_JSON_FILES = new Set(["schema.json", "policies.json", "ts-divergences.json"]);

/**
 * Loads all P0 semantic vector suites and schemas from `conformance/vectors/` into a
 * serializable `SemanticVectorFixtures` bundle for Node, Bun, and workerd runners.
 */
export function loadSemanticVectorFixtures(repoRoot, catalogs) {
  const vectorsDir = resolve(repoRoot, "conformance/vectors");
  const diskJsonFiles = readdirSync(vectorsDir)
    .filter((name) => name.endsWith(".json") && !NON_SUITE_JSON_FILES.has(name))
    .sort();
  const expectedSorted = [...VECTOR_SUITE_FILES].sort();
  if (JSON.stringify(diskJsonFiles) !== JSON.stringify(expectedSorted)) {
    throw new Error(
      `conformance/vectors/ JSON suite list mismatch: on disk ${JSON.stringify(diskJsonFiles)}, expected ${JSON.stringify(expectedSorted)}`,
    );
  }

  const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));
  return {
    vectorSchema: loadJson(resolve(vectorsDir, "schema.json")),
    visibleWhenSchema: loadJson(resolve(repoRoot, "schemas/visible-when.json")),
    policies: loadJson(resolve(vectorsDir, "policies.json")),
    tsDivergences: loadJson(resolve(vectorsDir, "ts-divergences.json")),
    suiteJsonTexts: VECTOR_SUITE_FILES.map((name) =>
      readFileSync(resolve(vectorsDir, name), "utf8"),
    ),
    catalogs,
  };
}
