// Pure ESM WASM workload & P0 conformance vector runner (ZERO Node/DOM deps — runs identically
// in Node, Bun, and real Cloudflare Workers `workerd` with no `nodejs_compat`).

const ERROR_CODE_TO_KIND = {
  schema_invalid: "schema_invalid",
  legacy_binding_syntax: "schema_invalid",
  expression_error: "schema_invalid",
  unknown_component: "unknown_component",
  catalog_not_installed: "unknown_catalog",
  duplicate_component_id: "duplicate_component_id",
  missing_root: "missing_root",
  dangling_reference: "dangling_reference",
  self_reference: "cycle_detected",
  circular_reference: "cycle_detected",
  orphan_component: "orphan_component",
  max_depth_exceeded: "recursion_limit",
  policy_max_depth_exceeded: "policy_max_depth",
  surface_already_exists: "surface_lifecycle",
  surface_not_found: "surface_lifecycle",
  unallowed_parent: "composition_violation",
  unallowed_child: "composition_violation",
  invalid_pointer: "invalid_pointer",
  forbidden_path_segment: "invalid_pointer",
  data_model_error: "data_model_error",
  shared_child_forbidden: "policy_shared_child",
  duplicate_child_in_parent: "policy_shared_child",
  max_components_exceeded: "policy_max_components",
  max_messages_exceeded: "policy_max_components",
  max_text_bytes_exceeded: "policy_max_text_bytes",
  component_not_allowed: "policy_disallowed_component",
  media_or_url_forbidden: "policy_media_or_url_disallowed",
  prefill_forbidden: "policy_prefill_disallowed",
  write_path_forbidden: "policy_write_path_disallowed",
  input_outside_form: "policy_form_constraint",
  nested_form_forbidden: "policy_form_constraint",
  duplicate_input_path: "policy_form_constraint",
  submit_locked: "policy_one_shot_locked",
  stale_revision: "policy_stale_revision",
};

function mapErrorKind(err) {
  return ERROR_CODE_TO_KIND[err.code] ?? err.code;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function resolvePolicyJson(profiles, policySpec) {
  if (!policySpec) return undefined;
  const base = profiles[policySpec.profile];
  if (!base) {
    throw new Error(`Unknown policy profile '${policySpec.profile}'`);
  }
  if (!policySpec.overrides) {
    return JSON.stringify(base);
  }
  // Pass { profile, overrides } so Rust's fail-closed override validation runs inside WASM.
  return JSON.stringify(policySpec);
}

function assertOutcome(vectorId, stepIdx, expect, res, parityLog) {
  if (expect.ok) {
    if (!res.ok) {
      throw new Error(
        `vector ${vectorId} step ${stepIdx}: expected ok=true, got errors=${JSON.stringify(res.errors)}`,
      );
    }
    if (expect.rev !== undefined && res.rev !== expect.rev) {
      throw new Error(
        `vector ${vectorId} step ${stepIdx}: expected rev=${expect.rev}, got rev=${res.rev}`,
      );
    }
    parityLog.push(`${vectorId}[${stepIdx}]=ok:${res.rev ?? "-"}`);
  } else {
    if (res.ok) {
      throw new Error(
        `vector ${vectorId} step ${stepIdx}: expected error_kind='${expect.error_kind}', got ok=true`,
      );
    }
    const kinds = (res.errors ?? []).map(mapErrorKind);
    if (!kinds.includes(expect.error_kind)) {
      throw new Error(
        `vector ${vectorId} step ${stepIdx}: expected error_kind='${expect.error_kind}', got kinds=${JSON.stringify(kinds)} errors=${JSON.stringify(res.errors)}`,
      );
    }
    parityLog.push(`${vectorId}[${stepIdx}]=err:${expect.error_kind}`);
  }
}

/** Builds a realistic 200-component standard-catalog surface (nested layout, cards, narrative, form, inputs, badges). */
export function buildLarge200ComponentSurface() {
  const components = [];
  const sectionIds = [];
  // 1 root Column + 1 FilterBar + 1 Form (with 2 inputs = 3) + 195 section/card/leaf nodes = 200 total.
  const totalSections = 39; // 39 * 5 = 195 nodes: Card -> Column -> [Narrative, Badge, MetricTile]
  for (let i = 0; i < totalSections; i += 1) {
    const cardId = `sec_card_${i}`;
    const colId = `sec_col_${i}`;
    const narId = `sec_nar_${i}`;
    const badgeId = `sec_badge_${i}`;
    const metricId = `sec_metric_${i}`;
    sectionIds.push(cardId);
    components.push(
      {
        id: cardId,
        component: "Card",
        title: `Section ${i + 1}`,
        child: colId,
        visibleWhen: { filter: "scope", in: i % 2 === 0 ? ["all", "core"] : ["all", "detail"] },
      },
      {
        id: colId,
        component: "Column",
        children: [narId, badgeId, metricId],
      },
      {
        id: narId,
        component: "Narrative",
        title: `Analysis ${i + 1}`,
        text: `Observed **metric ${i + 1}** across validated snapshot window with consistent trend.`,
      },
      {
        id: badgeId,
        component: "Badge",
        label: i % 2 === 0 ? "Verified" : "Reviewed",
        tone: i % 2 === 0 ? "positive" : "neutral",
      },
      {
        id: metricId,
        component: "MetricTile",
        label: `KPI ${i + 1}`,
        valueText: `${100 + i}.5`,
        tone: "neutral",
      },
    );
  }

  components.push(
    {
      id: "filter_scope",
      component: "FilterBar",
      filterId: "scope",
      label: "Scope",
      defaultValue: "all",
      options: [
        { label: "All", value: "all" },
        { label: "Core", value: "core" },
        { label: "Detail", value: "detail" },
      ],
    },
    {
      id: "review_form",
      component: "Form",
      title: "Analyst Sign-off",
      children: ["note_input", "decision_picker"],
      submitLabel: "Submit Review",
      action: { event: { name: "submit_review" } },
    },
    {
      id: "note_input",
      component: "TextField",
      label: "Notes",
      value: { "@path": "/ui/review/notes" },
      placeholder: "Enter review note",
    },
    {
      id: "decision_picker",
      component: "ChoicePicker",
      label: "Decision",
      options: [
        { label: "Approve", value: "approve" },
        { label: "Request Changes", value: "changes" },
      ],
      value: { "@path": "/ui/review/decision" },
    },
    {
      id: "root",
      component: "Column",
      children: ["filter_scope", "review_form", ...sectionIds],
    },
  );

  if (components.length !== 200) {
    throw new Error(`Expected 200 components in benchmark fixture, got ${components.length}`);
  }

  return [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "bench_200",
        catalogId: "aimpact-inc/gen-ui/standard/v1",
        components,
      },
    },
  ];
}

/** Builds a realistic interactive form + FilterBar + Confirm payload for cold-start / warm checks. */
export function buildRealisticInteractiveSurface() {
  return [
    {
      version: "1.0",
      createSurface: {
        surfaceId: "interactive_form",
        catalogId: "aimpact-inc/gen-ui/standard/v1",
        components: [
          {
            id: "root",
            component: "Column",
            children: ["bar", "card_form", "confirm_apply"],
          },
          {
            id: "bar",
            component: "FilterBar",
            filterId: "region",
            label: "Region",
            defaultValue: "us",
            options: [
              { label: "US", value: "us" },
              { label: "APAC", value: "apac" },
            ],
          },
          {
            id: "card_form",
            component: "Card",
            title: "Scenario Inputs",
            child: "form1",
            visibleWhen: { filter: "region", in: ["us", "apac"] },
          },
          {
            id: "form1",
            component: "Form",
            title: "Update Forecast",
            children: ["rate_in", "tier_in"],
            submitLabel: "Apply",
            action: { event: { name: "apply_forecast" } },
          },
          {
            id: "rate_in",
            component: "TextField",
            label: "Discount Rate",
            value: { "@path": "/ui/discountRate" },
          },
          {
            id: "tier_in",
            component: "ChoicePicker",
            label: "Scenario",
            options: [
              { label: "Base", value: "base" },
              { label: "Upside", value: "upside" },
            ],
            value: { "@path": "/ui/scenario" },
          },
          {
            id: "confirm_apply",
            component: "Confirm",
            title: "Confirm Broadcast",
            message: "Publish revised forecast?",
            confirmLabel: "Publish",
            cancelLabel: "Cancel",
            action: { event: { name: "publish_forecast" } },
          },
        ],
      },
    },
  ];
}

function runOneVector(wasm, fixtures, vec, parityLog) {
  const { id, kind } = vec;
  const profiles = fixtures.policies?.profiles ?? {};
  const catalogs = fixtures.catalogs ?? {};

  if (kind === "validation_batch") {
    const extraCatalogs = [];
    let includeStandard = false;
    for (const key of vec.catalogs) {
      if (key === "standard") includeStandard = true;
      else if (catalogs[key]) extraCatalogs.push(catalogs[key]);
      else throw new Error(`Missing catalog fixture '${key}' for vector ${id}`);
    }
    const policyJson = resolvePolicyJson(profiles, vec.policy);
    let validator;
    try {
      validator = new wasm.WasmSurfaceValidator(
        extraCatalogs.length > 0 ? JSON.stringify(extraCatalogs) : undefined,
        includeStandard,
        policyJson,
      );
    } catch (err) {
      const parsed = JSON.parse(String(err));
      assertOutcome(id, 0, vec.steps[0].expect, parsed, parityLog);
      return;
    }
    try {
      for (let i = 0; i < vec.steps.length; i += 1) {
        const step = vec.steps[i];
        const res = JSON.parse(
          validator.process_batch(
            JSON.stringify(step.messages),
            vec.mode,
            step.integrity_boundary,
          ),
        );
        assertOutcome(id, i, step.expect, res, parityLog);
      }
    } finally {
      validator.free();
    }
    return;
  }

  if (kind === "data_model_binding") {
    const policyJson = resolvePolicyJson(profiles, vec.policy);
    const dm = new wasm.WasmDataModel(JSON.stringify(vec.initial_data_model), policyJson);
    try {
      for (let i = 0; i < vec.steps.length; i += 1) {
        const step = vec.steps[i];
        if (step.op === "update_data_model") {
          const res = JSON.parse(dm.update_data_model(step.path, JSON.stringify(step.value)));
          assertOutcome(id, i, step.expect, res, parityLog);
        } else if (step.op === "input_write") {
          const res = JSON.parse(dm.input_write(step.path, JSON.stringify(step.value)));
          assertOutcome(id, i, step.expect, res, parityLog);
        } else if (step.op === "read_path") {
          const res = JSON.parse(dm.read_path(step.path, step.context_path));
          if (step.expect_error) {
            if (res.ok) {
              throw new Error(`vector ${id} step ${i}: expected read_path error`);
            }
            const kinds = (res.errors ?? []).map(mapErrorKind);
            if (!kinds.includes(step.expect_error.error_kind)) {
              throw new Error(
                `vector ${id} step ${i}: expected '${step.expect_error.error_kind}', got ${JSON.stringify(kinds)}`,
              );
            }
            parityLog.push(`${id}[${i}]=read_err:${step.expect_error.error_kind}`);
          } else if (step.expect_absent) {
            if (!res.ok || res.present) {
              throw new Error(`vector ${id} step ${i}: expected absent, got ${JSON.stringify(res)}`);
            }
            parityLog.push(`${id}[${i}]=read:absent`);
          } else {
            if (!res.ok || !res.present || !deepEqual(res.value, step.expect_value)) {
              throw new Error(
                `vector ${id} step ${i}: read mismatch got=${JSON.stringify(res)} expected=${JSON.stringify(step.expect_value)}`,
              );
            }
            parityLog.push(`${id}[${i}]=read:ok`);
          }
        } else if (step.op === "expect_data_model") {
          const snap = JSON.parse(dm.snapshot());
          if (!deepEqual(snap, step.expected)) {
            throw new Error(
              `vector ${id} step ${i}: data model mismatch got=${JSON.stringify(snap)} expected=${JSON.stringify(step.expected)}`,
            );
          }
          parityLog.push(`${id}[${i}]=snap:ok`);
        }
      }
    } finally {
      dm.free();
    }
    return;
  }

  if (kind === "visible_when_select") {
    const res = JSON.parse(wasm.eval_visible_when(JSON.stringify(vec)));
    if (vec.operation === "is_visible") {
      if (!res.ok || res.result !== vec.expect_bool) {
        throw new Error(`vector ${id}: is_visible mismatch got=${JSON.stringify(res)}`);
      }
      parityLog.push(`${id}=bool:${res.result}`);
    } else if (vec.operation === "visible_ids") {
      const actual = [...res.ids].sort();
      const expected = [...vec.expect_ids].sort();
      if (!res.ok || !deepEqual(actual, expected)) {
        throw new Error(`vector ${id}: visible_ids mismatch got=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
      }
      parityLog.push(`${id}=ids:${actual.join(",")}`);
    } else if (vec.operation === "collect_filters") {
      if (!res.ok || !deepEqual(res.filters, vec.expect_filters)) {
        throw new Error(`vector ${id}: collect_filters mismatch got=${JSON.stringify(res.filters)}`);
      }
      parityLog.push(`${id}=filters:${res.filters.length}`);
    } else if (vec.operation === "selection_of") {
      if (!res.ok || !deepEqual(res.selection, vec.expect_selection)) {
        throw new Error(`vector ${id}: selection_of mismatch got=${JSON.stringify(res.selection)}`);
      }
      parityLog.push(`${id}=sel:ok`);
    } else if (vec.operation === "enumerate_selections") {
      if (!res.ok || !deepEqual(res.selections, vec.expect_selections)) {
        throw new Error(`vector ${id}: enumerate_selections mismatch got=${JSON.stringify(res.selections)}`);
      }
      parityLog.push(`${id}=enum:${res.selections.length}`);
    } else if (vec.operation === "validate_schema") {
      assertOutcome(id, 0, vec.expect, res, parityLog);
    }
    return;
  }

  if (kind === "reader_state") {
    const store = new wasm.WasmReaderStateStore();
    try {
      for (let i = 0; i < vec.steps.length; i += 1) {
        const step = vec.steps[i];
        if (step.op === "set_component") {
          store.set(step.bot_id, step.item_key, step.component_id, JSON.stringify(step.value));
        } else if (step.op === "get_component") {
          const res = JSON.parse(store.get(step.bot_id, step.item_key, step.component_id));
          if (step.expect_absent) {
            if (res.present) throw new Error(`vector ${id} step ${i}: expected absent`);
          } else if (!res.present || !deepEqual(res.value, step.expect_value)) {
            throw new Error(`vector ${id} step ${i}: get_component mismatch got=${JSON.stringify(res)}`);
          }
          parityLog.push(`${id}[${i}]=get:${res.present}`);
        } else if (step.op === "revalidate_rev") {
          store.revalidate_components(step.bot_id, step.item_key, JSON.stringify(step.components));
        } else if (step.op === "set_ui_draft") {
          store.set_ui_draft(step.bot_id, step.item_key, step.rev, JSON.stringify(step.ui));
        } else if (step.op === "get_ui_draft") {
          const res = JSON.parse(store.get_ui_draft(step.bot_id, step.item_key, step.rev));
          if (step.expect_absent) {
            if (res.present) throw new Error(`vector ${id} step ${i}: expected absent ui draft`);
          } else if (!res.present || !deepEqual(res.value, step.expect_value)) {
            throw new Error(`vector ${id} step ${i}: get_ui_draft mismatch got=${JSON.stringify(res)}`);
          }
          parityLog.push(`${id}[${i}]=draft:${res.present}`);
        }
      }
    } finally {
      store.free();
    }
    return;
  }

  if (kind === "policy_submit_session") {
    const extraCatalogs = [];
    let includeStandard = false;
    for (const key of vec.catalogs) {
      if (key === "standard") includeStandard = true;
      else if (catalogs[key]) extraCatalogs.push(catalogs[key]);
      else throw new Error(`Missing catalog fixture '${key}' for vector ${id}`);
    }
    const policyJson = resolvePolicyJson(profiles, vec.policy);
    const validator = new wasm.WasmSurfaceValidator(
      extraCatalogs.length > 0 ? JSON.stringify(extraCatalogs) : undefined,
      includeStandard,
      policyJson,
    );
    try {
      for (let i = 0; i < vec.steps.length; i += 1) {
        const step = vec.steps[i];
        let res;
        if (step.op === "present") {
          res = JSON.parse(
            validator.process_batch(JSON.stringify(step.messages), "two_stage", true),
          );
        } else if (step.op === "submit") {
          res = JSON.parse(
            validator.submit(
              step.surface_id,
              step.rev,
              step.component_id,
              JSON.stringify(step.values),
            ),
          );
        } else if (step.op === "dismiss") {
          res = JSON.parse(validator.dismiss(step.surface_id, step.rev, step.component_id));
        }
        assertOutcome(id, i, step.expect, res, parityLog);
      }
    } finally {
      validator.free();
    }
  }
}

function fnv1a64Hex(str) {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= BigInt(str.charCodeAt(i));
    hash = (hash * prime) & mask;
  }
  return `fnv1a64:${hash.toString(16).padStart(16, "0")}`;
}

/**
 * Runs the complete real P1 WASM workload + all P0 conformance vectors + latency benchmarks.
 * Caller initializes WASM (`initSync({ module })`) immediately before calling and passes `initMs`.
 */
export function runP1WasmGateWorkload(runtime, wasm, fixtures, initStartMs) {
  const now = () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  // 1. Cold-start + first real validation (parses & caches bundled catalogs/standard/catalog.json).
  const interactivePayload = JSON.stringify(buildRealisticInteractiveSurface());
  const firstRes = JSON.parse(
    wasm.validate_standard_messages(interactivePayload, "two_stage", true, undefined),
  );
  const coldStartPlusFirstValidationMs = now() - initStartMs;
  if (!firstRes.ok) {
    throw new Error(`First real standard-catalog validation failed: ${JSON.stringify(firstRes)}`);
  }

  const catalogId = wasm.standard_catalog_id();
  const componentCount = wasm.standard_catalog_component_count();
  if (catalogId !== "aimpact-inc/gen-ui/standard/v1" || componentCount !== 24) {
    throw new Error(`Unexpected bundled catalog metadata: id=${catalogId}, count=${componentCount}`);
  }

  // 2. Real interactive Form + visibleWhen + formatString + ReaderState smoke check.
  const fmtRes = JSON.parse(
    wasm.eval_format_string_template(
      "Scenario ${/ui/scenario} @ ${formatNumber(value: /ui/rate, decimals: 2)}%",
      JSON.stringify({ ui: { scenario: "upside", rate: 8.5 } }),
      "/",
      undefined,
    ),
  );
  if (!fmtRes.ok || fmtRes.value !== "Scenario upside @ 8.50%") {
    throw new Error(`formatString check failed: ${JSON.stringify(fmtRes)}`);
  }

  // Negative fail-closed check: malformed non-null visible_when / selection / stored must reject.
  for (const badReq of [
    { operation: "is_visible", visible_when: { filter: 123 }, selection: {} },
    { operation: "is_visible", visible_when: { filter: "f", in: [] }, selection: {} },
    { operation: "is_visible", selection: { f: 42 } },
    { operation: "selection_of", components: [], stored: "not-an-object" },
  ]) {
    const badRes = JSON.parse(wasm.eval_visible_when(JSON.stringify(badReq)));
    if (badRes.ok || badRes.errors?.[0]?.code !== "schema_invalid") {
      throw new Error(
        `eval_visible_when must fail closed on malformed input ${JSON.stringify(badReq)}, got ${JSON.stringify(badRes)}`,
      );
    }
  }

  // 3. Execute 100% of P0 conformance vectors through compiled WASM.
  const parityLog = [];
  let vectorsExecuted = 0;
  for (const suite of fixtures.suites ?? []) {
    for (const vec of suite.vectors) {
      runOneVector(wasm, fixtures, vec, parityLog);
      vectorsExecuted += 1;
    }
  }

  // 4. Warm small-surface & large-surface (200-component) latency measurements.
  const warmIters = 25;
  const warmSamples = [];
  for (let i = 0; i < warmIters; i += 1) {
    const t0 = now();
    const r = JSON.parse(
      wasm.validate_standard_messages(interactivePayload, "two_stage", true, undefined),
    );
    const dt = now() - t0;
    if (!r.ok) throw new Error(`Warm validation failed: ${JSON.stringify(r)}`);
    warmSamples.push(dt);
  }

  const large200Payload = JSON.stringify(buildLarge200ComponentSurface());
  const largeIters = 15;
  const largeDefaultSamples = [];
  const strictPolicyJson = JSON.stringify({
    profile: "excelrs_strict",
    overrides: {
      allowed_components: null,
      disallow_media_and_urls: true,
    },
  });
  const largeStrictSamples = [];
  for (let i = 0; i < largeIters; i += 1) {
    const t0 = now();
    const r = JSON.parse(
      wasm.validate_standard_messages(large200Payload, "two_stage", true, undefined),
    );
    const dt = now() - t0;
    if (!r.ok) throw new Error(`Large 200-component default validation failed: ${JSON.stringify(r)}`);
    largeDefaultSamples.push(dt);

    const t1 = now();
    const rStrict = JSON.parse(
      wasm.validate_standard_messages(large200Payload, "two_stage", true, strictPolicyJson),
    );
    const dtStrict = now() - t1;
    if (!rStrict.ok) {
      throw new Error(`Large 200-component strict validation failed: ${JSON.stringify(rStrict)}`);
    }
    largeStrictSamples.push(dtStrict);
  }

  const median = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  };
  const p95 = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  };

  return {
    runtime,
    protocolVersion: wasm.protocol_version(),
    standardCatalogId: catalogId,
    standardCatalogComponents: componentCount,
    vectorsExecuted,
    parityFingerprint: fnv1a64Hex(parityLog.join("|")),
    metrics: {
      coldStartPlusFirstValidationMs: Number(coldStartPlusFirstValidationMs.toFixed(3)),
      warmInteractiveMedianMs: Number(median(warmSamples).toFixed(3)),
      warmInteractiveP95Ms: Number(p95(warmSamples).toFixed(3)),
      large200DefaultMedianMs: Number(median(largeDefaultSamples).toFixed(3)),
      large200DefaultP95Ms: Number(p95(largeDefaultSamples).toFixed(3)),
      large200StrictMedianMs: Number(median(largeStrictSamples).toFixed(3)),
      large200StrictP95Ms: Number(p95(largeStrictSamples).toFixed(3)),
    },
  };
}
