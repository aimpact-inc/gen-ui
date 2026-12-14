import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const RESERVED_FILES = new Set(["schema.json", "ts_gaps.schema.json", "ts_gaps.json"]);

/**
 * Loads all language-agnostic vector suite JSON files, schemas, and the explicit TS gap registry
 * from `conformance/vectors/` together with the pinned catalogs used by the vectors.
 */
export function loadSemanticVectorFixtures(repoRoot, a2uiRoot) {
  const vectorsDir = resolve(repoRoot, "conformance/vectors");
  const loadJson = (p) => JSON.parse(readFileSync(p, "utf8"));

  const vectorSchema = loadJson(resolve(vectorsDir, "schema.json"));
  const tsGapsSchema = loadJson(resolve(vectorsDir, "ts_gaps.schema.json"));
  const tsGaps = loadJson(resolve(vectorsDir, "ts_gaps.json"));

  const suiteFiles = readdirSync(vectorsDir)
    .filter((name) => name.endsWith(".json") && !RESERVED_FILES.has(name))
    .sort();
  if (suiteFiles.length === 0) {
    throw new Error(`No vector suite JSON files found in ${vectorsDir}`);
  }
  const suites = suiteFiles.map((name) => loadJson(resolve(vectorsDir, name)));

  const catalogs = {
    basic: loadJson(resolve(a2uiRoot, "catalogs/basic/v1/catalog.json")),
    standard: loadJson(resolve(repoRoot, "catalogs/standard/catalog.json")),
    fin_ui: loadJson(resolve(repoRoot, "fixtures/catalogs/fin-ui/catalog.json")),
  };

  return {
    vectorSchema,
    tsGapsSchema,
    suites,
    tsGaps,
    catalogs,
    suiteFiles,
  };
}
