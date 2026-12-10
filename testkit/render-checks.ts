// Render checks a domain catalog runs in its own `nsh test` app (docs/authoring.md). Each check reads
// what the app shows through `nsh/test` and returns findings; an empty list passes. Colours are the
// `#rrggbbaa` values the app's theme resolves to in the appearance under test.
import type { App } from "nsh/test";
import { valueAt } from "../catalogs/standard/pointer.ts";
import type { Finding } from "./catalog-checks.ts";

/** Whether any text on screen lies inside what `selector` names. */
function showsText(app: App, selector: string): boolean {
  return app.texts().some((text) => app.shows(`${selector} >> text:${text}`));
}

/**
 * A missing value draws blank and screen readers hear `noValue`. `value` names the view of the value,
 * the one that carries its accessibility value.
 */
export function checkMissingValue(app: App, value: string, noValue: string): Finding[] {
  const node = app.accessibility(value);
  if (node === null) return [{ check: "missing-value", pointer: value, message: "the value's view is not in the accessibility tree" }];
  const findings: Finding[] = [];
  if (node.value !== noValue) {
    findings.push({ check: "missing-value", pointer: value, message: `accessibility value is ${JSON.stringify(node.value)}, not ${JSON.stringify(noValue)}` });
  }
  if (showsText(app, value)) {
    findings.push({ check: "missing-value", pointer: value, message: "a missing value shows text; it must draw blank" });
  }
  return findings;
}

export interface DataAsOfCase {
  /** The parsed catalog that declares the component. */
  readonly catalog: { readonly components: Readonly<Record<string, unknown>> };
  readonly component: string;
  /** The snapshot the Host bound to the block on screen. */
  readonly snapshot: unknown;
  /** Names the block on screen. */
  readonly block: string;
  /** The app's "Data as of" text for a value. */
  readonly dataAsOf: (asOf: string) => string;
}

/** The block shows "Data as of" with the value its declared `asOf` pointer selects in the bound snapshot. */
export function checkDataAsOf(app: App, input: DataAsOfCase): Finding[] {
  const definition = input.catalog.components[input.component] as
    | { metadata?: { extensions?: { com_aimpact_genui?: { asOf?: unknown } } } }
    | undefined;
  const pointer = definition?.metadata?.extensions?.com_aimpact_genui?.asOf;
  const at = `/components/${input.component}/metadata/extensions/com_aimpact_genui/asOf`;
  if (typeof pointer !== "string") return [{ check: "data-as-of", pointer: at, message: "the component declares no asOf pointer" }];
  const value = valueAt(input.snapshot, pointer);
  if (typeof value !== "string") {
    return [{ check: "data-as-of", pointer: at, message: `the snapshot has no string at ${pointer}` }];
  }
  const expected = input.dataAsOf(value);
  return app.shows(`${input.block} >> text:${expected}`)
    ? []
    : [{ check: "data-as-of", pointer: input.block, message: `the block does not show ${JSON.stringify(expected)}` }];
}

interface BlockStateCase {
  /** Names the block's own content. */
  readonly content: string;
  /** Names the text that states the block's status. */
  readonly state: string;
  /** The theme's `muted-foreground` in the appearance under test. */
  readonly mutedForeground: string;
}

export type BlockAppearanceCase =
  | (BlockStateCase & {
      readonly status: "failed";
      /** Names the view that replaces the content (`block-failed-<componentId>` in the standard appearance). */
      readonly container: string;
      /** The theme's `muted` in the appearance under test. */
      readonly muted: string;
    })
  | (BlockStateCase & { readonly status: "degraded" });

/**
 * A failed block replaces its content with a muted status on `muted`; a degraded block keeps its content and
 * adds one. The status text draws in `muted-foreground`, never the destructive colour.
 */
export function checkBlockAppearance(app: App, input: BlockAppearanceCase): Finding[] {
  if (!app.shows(input.state)) {
    return [{ check: "block-appearance", pointer: input.state, message: `a ${input.status} block shows no status text` }];
  }
  const findings: Finding[] = [];
  const color = app.spanStyle(input.state).color;
  if (color !== input.mutedForeground) {
    findings.push({ check: "block-appearance", pointer: input.state, message: `status text is ${color}, not muted-foreground ${input.mutedForeground}` });
  }
  if (input.status === "failed") {
    const background = app.viewStyle(input.container)?.backgroundColor;
    if (background !== input.muted) {
      findings.push({ check: "block-appearance", pointer: input.container, message: `failed-state background is ${background ?? "none"}, not muted ${input.muted}` });
    }
  }
  const contentShown = app.shows(input.content);
  if (input.status === "failed" && contentShown) {
    findings.push({ check: "block-appearance", pointer: input.content, message: "a failed block still shows its content" });
  }
  if (input.status === "degraded" && !contentShown) {
    findings.push({ check: "block-appearance", pointer: input.content, message: "a degraded block hides its content" });
  }
  return findings;
}
