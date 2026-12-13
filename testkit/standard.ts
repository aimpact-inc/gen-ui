import definition from "../catalogs/standard/catalog.json" with { type: "json" };
import type { CatalogDocument } from "./catalog-checks.ts";

/** The standard renderer's document for domain catalog checks. */
export const standardDefinition: CatalogDocument = definition;
