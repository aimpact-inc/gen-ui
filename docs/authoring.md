# Catalog authoring rules

These rules apply to every catalog that gen-ui renders: the standard catalog
(`catalogs/standard/catalog.json`) and each domain catalog (fin-ui, mingli-ui and
external ones). A domain catalog runs the gen-ui test kit (`testkit/`) in its own CI.
The source is ADR-068 D3.1, D4, D5 and D6, and the platform-neutral visual invariants
of ADR-056 D8.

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
- Check: `checkPropNames([standard, ...yourCatalogs])`.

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
  Host's `filter_empty_container` check and print all decide with `src/core/select/`
  (`visibleIds` for a tree, `isVisible` for one rule, `selectionOf` for the reader's
  current selection). The standard catalog registers this rule as its `visibility`, so
  it applies to every installed catalog's components.
- `FilterBar` itself has no `visibleWhen`, so the reader can change the selection.
  Keeping a FilterBar out of filterable containers is a Host placement rule.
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
- gen-ui core parses model text once. The Host checks the parsed plain text, and the
  renderer draws the same parse result. A component never parses model text itself.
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
  title is model text and draws as model text. Its units, labels and screen-reader text
  come from the snapshot or from the component implementation.

## Rules for Host-bound domain components

A Host-bound component draws its own data, so the standard catalog cannot draw these
invariants for it. Each rule below names what the test kit observes in `nsh test` with
the `en` locale.

### Missing values

A missing value draws blank: no dash, `N/A` or `0`. Screen readers hear "no value".

- Draw it with `ValueText` from `catalogs/standard/nsh`.
- Observed: the value's view shows no text, and its accessibility `value` is
  `no value` (the app's i18n supplies other locales).

### Data as of

A Host-bound block with a declared `asOf` pointer shows "Data as of" with the value the
pointer selects in the bound snapshot. A report shows it at report level too. Stale
data still shows, with its date.

- Draw it with `DataAsOf`, giving it the declared pointer.
- Observed: the block shows `Data as of <value at asOf>`; a different snapshot value
  changes the text.

### Failed and degraded blocks

Failure draws muted, never with the destructive colour. A symbol and text carry the
state, so colour is never the only signal.

- `failed` (and a render failure): the block's content is replaced by text drawn in
  `muted-foreground` on `muted`, with a symbol and a reason.
- `degraded`: the content draws, and a status line in `muted-foreground` with a symbol
  says that part of the data is missing.
- The app gets this from `standardBlockAppearance(strings)` as `GenUiItem`'s
  `appearance`. An app's own appearance reads `status()` with `untracked` when it decides
  whether to wrap a node: the renderer calls it inside a tracked scope, and a tracked
  read renders the node again on every change, which drops typed keystrokes.
- Observed: the status text's colour equals the resolved `muted-foreground` token, and a
  failed block's replacement view (`block-failed-<componentId>`) has the `muted`
  background, in light and dark appearance.

## What the app injects

gen-ui reads these from the app and has no default of its own. The app passes them to
`standardCatalog({ strings, openLink })` from `catalogs/standard/nsh`:

- i18n strings (`StandardStrings`), including "no value", "Data as of" and
  "AI interpretation";
- brand tokens, through `nsh.json` `"theme"`, in light and dark: `ai-narrative`,
  `ai-narrative-foreground`, `ai-narrative-rule`, `muted`, `muted-foreground`,
  `foreground`, `background`, `border`, `primary` and `primary-foreground`;
- the opener for external links (`openLink`). `Link` passes the pressed URL to it
  synchronously inside the press and opens nothing itself. The app checks its allow-list and
  calls NSH `openUrl` from its own link module, which keeps the user activation, and grants
  `openUrl` in `nsh.json` `capabilities`. A URL it refuses does not open;
- export hooks for CSV and print. Print follows the reader's current filter selection
  (`selectionOf` and `visibleIds` from `src/core/select/`); CSV covers every block.

## Optional standard components

`Image`, `Video`, `AudioPlayer` and `TextField` come from the A2UI basic catalog's media
and free-text inputs. An app's catalog policy decides whether to install them; the
byok-sdk desktop app installs none of them.

## Test kit

| Check | Function | Broken fixture that must fail |
|---|---|---|
| `visibleWhen` copy | `checkVisibleWhenCopy` | `testkit/fixtures/broken/visible-when-*.catalog.json` |
| One prop name, one meaning | `checkPropNames` | `testkit/fixtures/broken/prop-name-*.catalog.json` |
| Missing value | `checkMissingValue` | `exampleBlockDashForMissing` |
| Data as of | `checkDataAsOf` | `exampleBlockFixedDate` |
| Failed and degraded appearance | `checkBlockAppearance` | `destructiveBlockAppearance`, `destructiveBackgroundAppearance` |

In an NSH test, import the standard document directly to check a domain catalog
against the installed version. This entry reads the renderer's JSON without
requiring UI strings or a link handler.

```ts
import { checkPropNames } from "nsh-gen-ui/testkit";
import { standardDefinition } from "nsh-gen-ui/testkit/standard";

expect(checkPropNames([standardDefinition, domainDefinition])).toEqual([]);
```

The catalog checks (`testkit/catalog-checks.ts`) take parsed JSON and run under node.
The render checks (`testkit/render-checks.ts`) take the `App` of an `nsh test` run and
names of what is on screen; run them in light and dark appearance. Each check returns
findings `{ check, pointer, message }`, and an empty list passes.
`testkit/fixtures/valid.catalog.json` passes every catalog check, and its `ExampleBlock`
implementation `exampleBlock` (`testkit/fixtures/render/example-block.tsx`) passes every
render check. `tests/catalogs/standard/nsh/` shows a complete app that runs them.
