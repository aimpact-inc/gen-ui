# Catalog authoring rules

These rules apply to every catalog that gen-ui renders: the standard catalog
(`catalogs/standard/catalog.json`) and each domain catalog (`fin-ui`, `mingli-ui`,
`nsh-dev-ui`, and external ones). A domain catalog runs the gen-ui test kit (`testkit/`)
in its own CI. The source is ADR-068 D3.1, D4, D5 and D6, ADR-0001 D4–D5, and the
platform-neutral visual invariants of ADR-056 D8.

## Catalog format

- A catalog is one A2UI v1.0 `catalog_definition` file. It is the only source for Host
  admission, rendering and the Host-binding declaration.
- gen-ui's own fields live only under `metadata.extensions.com_aimpact_genui` of a
  component definition. The declaration schema is `schemas/com_aimpact_genui.json`.
- A catalog names no data source, MCP server, finance or mingli concept outside its own
  components.

## One prop name, one meaning

Within the set of catalogs that an app installs together, which always includes the
standard catalog, a component prop name has one meaning and one type. A
component-specific meaning gets its own name.

- Example: a required `report | dashboard` enum on a report root and a nullable child
  prop must not both be called `layout`. Models conflate such pairs.
- "Same type" means the prop schemas are equal after removing `description`, `title`,
  `examples` and `$comment`. `default`, `const`, `enum`, `minLength` and nullability count.
  `default`, `const` and `enum` compare as literal JSON with nothing stripped or resolved
  inside them. A catalog-local `$ref` at an allowed schema position resolves against a
  schema position in its declaring catalog's root (a pointer into literal data such as
  `default`, `const`, `enum` or `examples` is a finding); a malformed RFC 3986 `$ref` in a
  schema position throws.
- Component definitions may carry only `COMPONENT_ROOT_KEYWORDS` (`type`, `description`,
  `properties`, `required`, `additionalProperties`, `metadata`) at the root, and prop
  schemas must stay within the closed A2UI basic keyword subset (`PROP_SCHEMA_KEYWORDS` in
  `testkit/catalog-checks.ts`). Any keyword outside those sets is a finding (fail closed;
  never traversed by guess and never skipped).
- The text format counts too. A `text` prop declared `markdown-subset` and a plain
  `text` prop are two meanings.
- Reuse the standard catalog's schema for a shared name. For example, `title`, `label`
  and `message` are `{ "type": "string", "minLength": 1 }`; `tone` is
  `neutral | positive | warning | negative`; `value` is an input's `DataBinding`.
- Check: `checkPropNames([standardDefinition, ...yourCatalogs])`.

## Filtering: `visibleWhen`

A catalog cannot `$ref` another catalog, so a catalog whose components can be filtered
copies the published schema.

- Copy `schemas/visible-when.json` byte for byte into `$defs.VisibleWhen`. The copy has
  the same keys in the same order with the same values.
- Declare the prop on each filterable component as exactly
  `"visibleWhen": { "$ref": "#/$defs/VisibleWhen" }`. The Host recognises it by that
  name, and accepts only literal filter keys, never a binding or function call.
- A component shows when its parent shows and its `FilterBar` has one of the values in
  `in`. A rule whose filter has no selected value hides the component. Rendering, the
  Host's `filter_empty_container` check, and print/PDF export all decide through one
  single-authority implementation in `gen-ui-core::visibility`—exposed in NSH TSX via
  `nsh-gen-ui/select` (`filterSelection`, `selectVisibleIds`, `visibleIds`, `isVisible`,
  `selectionOf`, `collectFilters`, `filterValueOf`, `enumerateSelections`), in pure Rust
  via `gen_ui_core::visibility` and `gen_ui_nsh::GenUiSelect`, and in JS/WASM Hosts via
  `@aimpact-inc/gen-ui-host`. The built-in Rust standard catalog in `gen-ui-nsh` evaluates
  `visibleWhen` across every installed catalog's components.
- `FilterBar` itself has no `visibleWhen`, so the reader can change the selection.
  Keeping a `FilterBar` out of filterable containers is a Host placement rule.
- Check: `checkVisibleWhenCopy(catalog, publishedSchema)`.

## Text props

- A text prop is plain text by default.
- Only body text may be `markdown-subset`. Declare it per prop:
  `com_aimpact_genui: { "textFormat": { "<prop>": "markdown-subset" } }`. Plain props
  are not listed. Titles, labels, headings and accessibility text stay plain.
- The subset is paragraphs, headings of level 2 to 4, bullet and numbered lists nested
  at most two deep, strong, emphasis and inline code. Outside the subset a markup
  character stays literal text; a construct that cannot stay literal, such as raw HTML,
  is rejected with `text_markup`.
- `gen-ui-core::text` parses model text once (`parse_model_text`, `project_plain_text`,
  `text_format_of`). The Host (`gen-ui-host` / `@aimpact-inc/gen-ui-host`) checks the
  parsed plain text, and `gen-ui-nsh` renders the same AST. A component never parses
  model text itself.
- The standard catalog marks the `text` prop of `Text`, `Narrative` and `Callout`.

## Model text and verified data

- Model-written prose in a report (`Narrative`, `Callout`) draws with the
  `ai-narrative`, `ai-narrative-foreground` and `ai-narrative-rule` tokens and an
  "AI interpretation" label, set apart from verified data blocks.
- A model-written number never draws with verified-data styling. Every model-written
  text a standard display component shows (body text, titles, labels, captions, table
  cells and values) draws in `ai-narrative-foreground`, never `foreground`. The standard
  model-filled components (`Table`, `KeyValue`, `MetricTile`) take their values as text;
  `Progress` draws its model-written fraction as a bar. They belong in the `card`
  presentation only and are never evidence.
- A missing model-filled value is an absent `valueText`. A2UI v1.0 catalogs have no
  `null` type: `@a2ui/web_core` reads `{ "type": "null" }` as "any value".
- Only a Host-bound domain component draws verified data, from its bound snapshot. Its
  title is model text and draws as model text (`MODEL_TEXT` in TSX, `ai-narrative-foreground`
  in Rust). Its units, labels and screen-reader text come from the snapshot or from the
  component implementation.

## Rules for Host-bound domain components

A Host-bound component draws its own data, so the standard catalog cannot draw these
invariants for it. Each rule below names what the test kit observes in `nsh test` with
the `en` locale.

### Missing values

A missing value draws blank: no dash, `N/A` or `0`. Screen readers hear `"no value"`.

- **Pure-Rust domain catalog (`gen-ui-nsh`):** draw it with `value_text_view(test_id, value, label, no_value, headline)` (or the `ValueText` NSH component).
- **Hybrid TSX leaf domain catalog (`nsh-gen-ui/standard`):** draw it with `<ValueText>` from `nsh-gen-ui/standard`.
- **Observed:** the value's view shows no text (zero text child when missing), and its
  accessibility `value` is `no value` (the app's i18n supplies other locales).

### Data as of

A Host-bound block with a declared `asOf` pointer shows `"Data as of"` with the value the
pointer selects in the bound snapshot. A report shows it at report level too. Stale
data still shows, with its date.

- **Pure-Rust domain catalog (`gen-ui-nsh`):** resolve the pointer with `resolve_data_as_of(snapshot, as_of_pointer)` and format with `ctx.strings.format_data_as_of(&date)` (or mount `<DataAsOf>`).
- **Hybrid TSX leaf domain catalog (`nsh-gen-ui/standard`):** draw it with `<DataAsOf snapshot={...} asOf={...} strings={...} />` (or read snapshot values directly with `valueAt`).
- **Observed:** the block shows `Data as of <value at asOf>`; a different snapshot value
  changes the text.

### Failed and degraded blocks

Failure draws muted, never with the destructive colour. A symbol and text carry the
state, so colour is never the only signal.

- `failed` (and a render failure): the block's content is replaced by a muted box
  (`block-failed-<componentId>`) drawn in `muted-foreground` on `muted`, with a `⚠`
  symbol, reason text, and a retry button that emits `onRetry`.
- `degraded`: the content draws, and a status line in `muted-foreground` with a `◑`
  symbol says that part of the data is missing.
- `<GenUiSurface>` renders this muted Host-bound block chrome automatically using the
  surface's `strings` (`StandardStringsInput` in TSX / `StandardStrings` in Rust). Apps
  that need custom block chrome pass `renderBlockStatus` (TSX) or `render_block_status`
  (Rust) and can reuse `<StatusLine>` and `MUTED_TEXT` from `nsh-gen-ui/standard`.
- For missing catalogs or unsupported components, `<GenUiSurface>` renders the built-in
  muted upgrade notice (`upgrade_notice_view` in Rust, `<UpgradeNotice>` from
  `nsh-gen-ui/standard` in TSX, or custom `renderUpgradeRequired`).
- **Observed:** the status text's colour equals the resolved `muted-foreground` token, and
  a failed block's replacement view (`block-failed-<componentId>`) has the `muted`
  background, in light and dark appearance.

## Authoring domain catalogs in `0.10.0`

`gen-ui` supports two authoring paths over the same A2UI v1.0 `catalog.json` definition
and `gen-ui-core` engine:

### 1. Pure-Rust domain catalogs (`gen-ui-nsh`, Zero QuickJS)

Pure-Rust catalogs register directly on `RustCatalogRegistry` via
`register_native_catalog` and render NSH `AnyElement` trees with zero JS overhead. Native
Rust components may be either leaves or containers (`ctx.render_child`,
`ctx.render_child_list`).

Key helpers exported by `gen_ui_nsh`:

- `RustCatalogRegistry::register_native_catalog(&definition_json, renderers)` — validates
  the catalog definition with `gen-ui-core` and checks exact component-set parity.
- `NativeComponentRenderer` (`Arc<dyn Fn(&NativeRenderContext<'_>) -> Result<AnyElement, String> + Send + Sync>`) —
  receives pre-evaluated `ctx.props`, pre-resolved `ctx.accessibility`, `ctx.strings`,
  `ctx.test_id`, two-way binding writes (`ctx.write_binding_prop`), action dispatch
  (`ctx.dispatch_action`), link activation (`ctx.open_link`), and diagnostics
  (`ctx.emit_diagnostic`). The last three are `Rc`s: clone one into a press handler, as in
  `let open = Rc::clone(&ctx.open_link); button().on_press(move || open(&url))`, so the
  press reaches the surface's `on_open_link`. Return `Err(message)` when the component cannot
  render, for example when its snapshot does not decode: the surface draws its component
  fallback (`render_fallback`) in place of this component only and emits a `COMPONENT_ERROR`
  diagnostic, the same as a TSX leaf's `ctx.reportError`. Do not panic for this: the web build
  aborts on panic.
- `value_text_view(test_id, value, label, no_value, headline)` and `value_text()` (`ValueText`) —
  missing-value primitives (pass `class` on `value_text()` such as `"text-lg font-semibold text-foreground"`
  when rendering verified Host-bound values; `value_text_view` defaults to `ai-narrative-foreground`).
- `resolve_data_as_of(snapshot, as_of_pointer)` — resolves a declared RFC 6901 `asOf`
  pointer from a bound snapshot.
- `upgrade_notice_view(strings, detail, test_id)` — standard muted `UpgradeRequired` box.
- `resolve_accessibility(raw, model, context_path, index)` and
  `apply_accessibility(el, a11y, fallback_label)` — evaluate and attach canonical A2UI
  v1.0 `@accessibility` attributes (`label`, `description`, `live`, `hidden`) onto any
  `nsh_core::prelude::Accessible` element (`<GenUiSurface>` pre-resolves `ctx.accessibility`
  for every registered component).

```rust
use std::collections::BTreeMap;
use std::sync::Arc;

use gen_ui_nsh::{
    NativeComponentRenderer, NativeRenderContext, RustCatalogRegistry, apply_accessibility,
    resolve_data_as_of, value_text,
};
use nsh_base::theme;
use nsh_core::prelude::*;
use serde_json::Value;

fn render_example_block(ctx: &NativeRenderContext<'_>) -> Result<AnyElement, String> {
    let snapshot = ctx
        .props
        .get("snapshot")
        .ok_or_else(|| "snapshot is missing".to_owned())?;
    let label = snapshot.get("label").and_then(Value::as_str).unwrap_or("");
    let value = snapshot.get("value").and_then(Value::as_str);
    let value_tid = format!("{}-value", ctx.test_id);

    let mut root = apply_accessibility(
        view().test_id(ctx.test_id).flex_col().gap(px(4.0)),
        ctx.accessibility,
        ctx.props.get("title").and_then(Value::as_str),
    );
    if let Some(title) = ctx.props.get("title").and_then(Value::as_str) {
        root = root.child(
            text(SharedString::from(title.to_owned()))
                .text_sm()
                .text_color(|| {
                    let t = theme();
                    t.color("ai-narrative-foreground").unwrap_or(t.foreground)
                }),
        );
    }
    root = root.child(
        value_text()
            .test_id(Some(SharedString::from(value_tid)))
            .value(value.map(|v| SharedString::from(v.to_owned())))
            .label(SharedString::from(label.to_owned()))
            .no_value(ctx.strings.no_value.clone())
            .class(Some(SharedString::new_static(
                "text-lg font-semibold text-foreground",
            ))),
    );
    if let Some(date) = resolve_data_as_of(snapshot, "/asOf") {
        root = root.child(
            text(SharedString::from(ctx.strings.format_data_as_of(&date)))
                .text_xs()
                .text_color(|| theme().muted_foreground),
        );
    }
    Ok(root.into_element())
}

let mut registry = RustCatalogRegistry::with_standard();
let mut renderers: BTreeMap<String, NativeComponentRenderer> = BTreeMap::new();
renderers.insert("ExampleBlock".to_owned(), Arc::new(render_example_block));
registry
    .register_native_catalog(&catalog_json, renderers)
    .expect("valid domain catalog");
```

### 2. Hybrid TSX leaf domain catalogs (`nsh-gen-ui` + `nsh-gen-ui/standard`)

TSX NSH apps register domain leaf components on `HybridCatalogRegistry` and build their
views using primitives from `nsh-gen-ui/standard` (`DataAsOf`, `ValueText`, `StatusLine`,
`UpgradeNotice`, `MODEL_TEXT`, `MUTED_TEXT`, `valueAt`, `StandardStringsInput`):

```tsx
import { Text, View } from "nsh";
import {
  HybridCatalogRegistry,
  type CatalogDefinition,
  type TsxLeafRenderer,
} from "nsh-gen-ui";
import {
  DataAsOf,
  MODEL_TEXT,
  ValueText,
  type StandardStringsInput,
} from "nsh-gen-ui/standard";
import domainCatalog from "./catalog.json";

const AS_OF = "/asOf";

function exampleBlock(strings: StandardStringsInput): TsxLeafRenderer {
  return (ctx) => {
    const snap = (ctx.props.snapshot ?? {}) as {
      readonly asOf?: string;
      readonly label?: string;
      readonly value?: string;
    };
    return (
      <View testID={ctx.testID} class="gap-1 rounded border border-border p-2">
        <If when={typeof ctx.props.title === "string"}>
          <Text class={`text-sm ${MODEL_TEXT}`}>{String(ctx.props.title ?? "")}</Text>
        </If>
        <ValueText
          testID={`${ctx.testID}-value`}
          value={snap.value}
          label={snap.label ?? ""}
          noValue={strings.noValue}
          class="text-lg font-semibold text-foreground"
        />
        <DataAsOf snapshot={snap} asOf={AS_OF} strings={strings} />
      </View>
    );
  };
}

const registry = new HybridCatalogRegistry();
registry.registerLeafCatalog({
  definition: domainCatalog as unknown as CatalogDefinition,
  components: { ExampleBlock: exampleBlock(strings) },
});
```

#### v1 hybrid TSX leaf boundary (fail-closed)

The Rust/TSX FFI boundary in `0.10.0` is intentionally strict (ADR-0001 D5):

- **Leaf components only (no container child slots):** any TSX component whose catalog
  schema declares child-reference slots (`Child`, `ChildList`, or nested child refs,
  including via `$defs`) is rejected fail-closed at `registerLeafCatalog` time. Containers
  and template repeaters stay in Rust (`gen-ui-nsh` standard containers or pure-Rust
  domain catalogs) so recursive `Rust -> TSX -> Rust` trees never cross FFI.
- **No JS catalog functions across FFI:** any TSX catalog that declares `functions` in
  its catalog definition is rejected at registration time. Expression evaluation and
  `@path` / `@call` resolution stay in Rust `gen-ui-core`.
- **Pure data-in / events-out:** `ctx.props` and `ctx.accessibility` arrive pre-evaluated
  by Rust; interactions call `ctx.write(path, value)` (which enforces `profile`),
  `ctx.dispatch(name, context)`, or `ctx.reportError(message)`. Localized strings passed
  through `StandardStringsInput` are normalized via `normalizeStandardStrings` before
  crossing FFI.

## What the app injects

gen-ui reads these from the app and has no product-specific defaults of its own. Pass them
as props to `<GenUiSurface>` (`nsh-gen-ui` / `gen-ui-nsh`):

- i18n strings (`strings: StandardStringsInput` in TSX, `StandardStrings` in Rust),
  including `"no value"`, `"Data as of {asOf}"`, and `"AI interpretation"`;
- brand tokens, through `nsh.json` `"theme"`, in light and dark: `ai-narrative`,
  `ai-narrative-foreground`, `ai-narrative-rule`, `muted`, `muted-foreground`,
  `foreground`, `background`, `border`, `primary` and `primary-foreground`;
- optional host-owned styling hooks (`cardClass`, `cardStyle`, `designRecipe`) when
  aligning with `nsh-design`;
- the opener for external links (`onOpenLink`). `Link` emits `{ surfaceId, componentId, url }`
  synchronously inside the press and opens nothing itself. The app checks its allow-list
  and calls NSH `openUrl` from its own link module, which keeps the user activation, and
  grants `openUrl` in `nsh.json` `capabilities`. A URL it refuses does not open;
- the send gate (`actionsEnabled`, default `true`). While it is `false`, for example during an
  agent turn, every action is refused and the `Form` submit and `Confirm` confirm buttons are
  disabled. Inputs and `Confirm` cancel stay enabled, and the drafts survive the toggle;
- the cancel handler (`onDismiss`). `Confirm` cancel hides the `Confirm`, sends no action, and
  emits `{ botId, itemKey, rev, surfaceId, sourceComponentId }` once;
- export hooks for CSV and print. Print follows the reader's current filter selection
  (`filterSelection` and `selectVisibleIds`, or `selectionOf` and `visibleIds`, from
  `nsh-gen-ui/select` in NSH apps or `@aimpact-inc/gen-ui-host` / `gen-ui-core::visibility`
  on the Host); CSV covers every block.

## Optional standard components

`Image`, `Video`, `AudioPlayer` and `TextField` come from the A2UI basic catalog's media
and free-text inputs. An app's catalog policy decides whether to install them; the
byok-sdk desktop app installs none of them.

## Test kit

| Check | Function | Broken fixture that must fail |
| :--- | :--- | :--- |
| `visibleWhen` copy | `checkVisibleWhenCopy` | `testkit/fixtures/broken/visible-when-*.catalog.json` |
| One prop name, one meaning | `checkPropNames` | `testkit/fixtures/broken/prop-name-*.catalog.json` |
| Missing value | `checkMissingValue` | `exampleBlockDashForMissing` |
| Data as of | `checkDataAsOf` | `exampleBlockFixedDate` |
| Failed and degraded appearance | `checkBlockAppearance` | `destructiveBlockAppearance`, `destructiveBackgroundAppearance` |

In an NSH or Node test, import the standard document directly to check a domain catalog
against the installed version. This entry reads the catalog JSON without requiring UI
strings, a link handler, or a mounted renderer:

```ts
import { checkPropNames, checkVisibleWhenCopy } from "nsh-gen-ui/testkit";
import { standardDefinition } from "nsh-gen-ui/testkit/standard";

expect(checkPropNames([standardDefinition, domainDefinition])).toEqual([]);
expect(checkVisibleWhenCopy(domainDefinition, visibleWhenSchema)).toEqual([]);
```

In an `nsh test` app, verify rendered Host-bound domain blocks in both light and dark
appearance with `nsh-gen-ui/testkit/render`:

```ts
import {
  checkBlockAppearance,
  checkDataAsOf,
  checkMissingValue,
} from "nsh-gen-ui/testkit/render";
```

The catalog checks (`testkit/catalog-checks.ts`) take parsed JSON and run under Node or
`nsh test` with zero Node/NSH/DOM dependencies. The render checks
(`testkit/render-checks.ts`) take the `App` of an `nsh test` run and selectors for what is
on screen; run them in light and dark appearance. Each check returns findings
`{ check, pointer, message }`, and an empty list passes.
`testkit/fixtures/valid.catalog.json` passes every catalog check, and its `ExampleBlock`
implementation `exampleBlock` (`testkit/fixtures/render/example-block.tsx`) passes every
render check. `tests/catalogs/standard/nsh/` shows a complete NSH app that runs all of
them against `<GenUiSurface>` and `HybridCatalogRegistry`.
