import { describe, expect, open, test, type App } from "nsh/test";
import {
  LEGACY_BARE_MIXIN_KEYS,
  UNSUPPORTED_CHECKS,
  deepEqual,
  matchWithWildcards,
  type AccessibilityTestCase,
  type AdapterTestCase,
  type AssertionOutcome,
  type CapturedOutboundEnvelope,
  type ConformanceCaseReport,
  type ExpectedAccessibilityNode,
  type ExpectedViewNode,
  type UnsupportedCheckReport,
} from "./harness.ts";

interface SerializedViewNode {
  path: string;
  id: string;
  testID: string;
  type: string;
  state: string;
  props: Record<string, unknown>;
  hints: string[];
  children: SerializedViewNode[];
}

interface MountedNodeDiag {
  path: string;
  componentId: string;
  type: string;
  state: string;
  testID: string;
  viewId: number | null;
}

interface AppStateSnapshot {
  viewTree: SerializedViewNode | null;
  viewIdentities: Record<string, number>;
  mountedNodes: Record<string, MountedNodeDiag>;
  dataModel: unknown;
  actions: Array<Record<string, unknown>>;
  errors: Array<Record<string, unknown>>;
  outbound: Array<Record<string, unknown>>;
  activeSubscriptions: number;
  surfaceRemoved: boolean;
  surfaceIds: string[];
  themeAbsent: boolean;
  disposed: Record<string, boolean>;
}

const VIEWPORT = { platform: "macos" as const, width: 1000, height: 900 };

async function fetchState(app: App, disposedCheckIds: string[] = []): Promise<AppStateSnapshot> {
  const before = app.host.posts().length;
  await app.host.send("snapshot_state", { disposedCheckIds });
  await app.waitUntil(() => app.host.posts().length > before);
  return app.host.posts().at(-1)!.data as AppStateSnapshot;
}

function findSerializedNode(
  node: SerializedViewNode | null,
  targetId: string,
  parent?: SerializedViewNode,
): { node: SerializedViewNode; parent?: SerializedViewNode } | undefined {
  if (!node) return undefined;
  if (node.id === targetId) return { node, parent };
  for (const child of node.children) {
    const hit = findSerializedNode(child, targetId, node);
    if (hit) return hit;
  }
  return undefined;
}

function findDiagByComponentId(
  mountedNodes: Record<string, MountedNodeDiag>,
  compId: string,
): MountedNodeDiag | undefined {
  for (const info of Object.values(mountedNodes)) {
    if (info.componentId === compId) return info;
  }
  return undefined;
}

function assertViewTreeOnNativeApp(
  app: App,
  actual: SerializedViewNode | null,
  expected: ExpectedViewNode,
  nodePath: string,
): void {
  if (!actual) throw new Error(`Missing mounted view node at ${nodePath}`);

  if (expected.id !== undefined && actual.id !== expected.id) {
    throw new Error(`${nodePath}.id: expected ${expected.id}, got ${actual.id}`);
  }
  if (expected.type !== undefined && actual.type !== expected.type) {
    throw new Error(`${nodePath}.type: expected ${expected.type}, got ${actual.type}`);
  }
  if (expected.state !== undefined && actual.state !== expected.state) {
    throw new Error(`${nodePath}.state: expected ${expected.state}, got ${actual.state}`);
  }

  const tid = `id:${actual.testID}`;
  if (expected.occupiesLayout !== undefined) {
    const layout = app.layout(tid);
    // Cyclic nodes share an ancestor's id (e.g. root -> cycle_card -> root), so only non-cyclic
    // unmounted states expect layout=null directly; cyclic nodes assert state !== "resolved".
    const occupies = actual.state === "resolved" && layout !== null;
    if (occupies !== expected.occupiesLayout) {
      throw new Error(
        `${nodePath}.occupiesLayout: expected ${expected.occupiesLayout}, got ${occupies} (state=${actual.state}, layout=${JSON.stringify(layout)})`,
      );
    }
    if (actual.state === "unknown-type" && expected.occupiesLayout === false && layout !== null) {
      throw new Error(`${nodePath}.occupiesLayout: unknown-type node "${actual.id}" unexpectedly mounted in NSH layout`);
    }
  } else if (actual.state === "resolved") {
    if (app.layout(tid) === null) {
      throw new Error(`${nodePath}: resolved component "${actual.id}" (${actual.type}) is not mounted in NSH layout`);
    }
  }

  if (expected.isValid !== undefined) {
    if (actual.props.isValid !== expected.isValid) {
      throw new Error(`${nodePath}.isValid: expected ${expected.isValid}, got ${String(actual.props.isValid)}`);
    }
  }
  if (expected.validationErrors !== undefined) {
    if (!deepEqual(actual.props.validationErrors, expected.validationErrors)) {
      throw new Error(
        `${nodePath}.validationErrors: expected ${JSON.stringify(expected.validationErrors)}, got ${JSON.stringify(actual.props.validationErrors)}`,
      );
    }
    const texts = app.texts();
    for (const errText of expected.validationErrors) {
      if (!texts.includes(errText)) {
        throw new Error(`${nodePath}.validationErrors: NSH screen texts missing "${errText}"`);
      }
    }
  }
  if (expected.validationResults !== undefined) {
    if (!deepEqual(actual.props.validationResults, expected.validationResults)) {
      throw new Error(
        `${nodePath}.validationResults: expected ${JSON.stringify(expected.validationResults)}, got ${JSON.stringify(actual.props.validationResults)}`,
      );
    }
  }
  if (expected.hints !== undefined) {
    if (!deepEqual(actual.hints, expected.hints)) {
      throw new Error(`${nodePath}.hints: expected ${JSON.stringify(expected.hints)}, got ${JSON.stringify(actual.hints)}`);
    }
    const texts = app.texts();
    for (const hint of expected.hints) {
      if (!texts.includes(hint)) {
        throw new Error(`${nodePath}.hints: NSH screen texts missing info hint "${hint}"`);
      }
    }
  }

  const reserved = new Set([
    "id",
    "type",
    "state",
    "occupiesLayout",
    "isValid",
    "validationErrors",
    "validationResults",
    "hints",
    "children",
  ]);
  for (const [k, expVal] of Object.entries(expected)) {
    if (reserved.has(k)) continue;
    const actualVal = actual.props[k];
    if (!deepEqual(actualVal, expVal)) {
      throw new Error(`${nodePath}.${k}: expected ${JSON.stringify(expVal)}, got ${JSON.stringify(actualVal)}`);
    }
    if (actual.type === "Text" && k === "text" && typeof expVal === "string") {
      if (!app.texts().includes(expVal)) {
        throw new Error(`${nodePath}.text: NSH screen texts missing rendered text "${expVal}"`);
      }
    }
    if ((actual.type === "TextField" || actual.type === "DateTimeInput") && k === "value" && typeof expVal === "string") {
      const nativeVal = app.value(tid);
      if (nativeVal !== expVal) {
        throw new Error(`${nodePath}.value: NSH Input value expected "${expVal}", got "${String(nativeVal)}"`);
      }
    }
    if (actual.type === "CheckBox" && k === "value" && typeof expVal === "boolean") {
      const nativeA11y = app.accessibility(tid);
      if ((nativeA11y?.checked === "true") !== expVal) {
        throw new Error(`${nodePath}.value: NSH Checkbox checked expected ${expVal}, got ${JSON.stringify(nativeA11y)}`);
      }
    }
  }

  if (expected.children !== undefined) {
    if (actual.children.length !== expected.children.length) {
      throw new Error(
        `${nodePath}.children length: expected ${expected.children.length}, got ${actual.children.length}`,
      );
    }
    expected.children.forEach((expChild, idx) => {
      assertViewTreeOnNativeApp(app, actual.children[idx] ?? null, expChild, `${nodePath}/children/${idx}`);
    });
  }
}

function assertAccessibilityTreeOnNativeApp(
  app: App,
  state: AppStateSnapshot,
  expectedTree: Record<string, ExpectedAccessibilityNode>,
  where: string,
  stepIdx: number,
  unsupportedChecks: UnsupportedCheckReport[],
): string[] {
  const checkedAttrs: string[] = [];
  for (const [compId, expected] of Object.entries(expectedTree)) {
    const tid = `id:a2ui-conf-${compId}`;
    const nativeA11y = app.accessibility(tid);
    const diag = findDiagByComponentId(state.mountedNodes, compId);
    if (!diag) {
      throw new Error(`${where}: component "${compId}" was never mounted by NSH adapter`);
    }

    if (expected.hidden === true) {
      if (nativeA11y !== null) {
        throw new Error(
          `${where}.${compId}.hidden: expected node hidden from NSH accessibility tree (null), got ${JSON.stringify(nativeA11y)}`,
        );
      }
      const serialized = findSerializedNode(state.viewTree, compId)?.node;
      for (const child of serialized?.children ?? []) {
        const childA11y = app.accessibility(`id:a2ui-conf-${child.id}`);
        if (childA11y !== null) {
          throw new Error(
            `${where}.${compId}.hidden: child "${child.id}" leaked into NSH accessibility tree: ${JSON.stringify(childA11y)}`,
          );
        }
      }
      checkedAttrs.push(`${compId}.hidden=true`);
    } else if (expected.hidden === false) {
      if (nativeA11y === null) {
        throw new Error(`${where}.${compId}.hidden: expected visible in NSH accessibility tree, got null`);
      }
      checkedAttrs.push(`${compId}.hidden=false`);
    }

    if (expected.label !== undefined) {
      if (expected.hidden === true) {
        const def = UNSUPPORTED_CHECKS["accessibilityTree.hiddenLabel"];
        unsupportedChecks.push({
          step: stepIdx,
          key: def.key,
          kind: def.kind,
          rules: [`${compId}.label=${expected.label}`],
          reason: def.reason,
        });
      } else {
        if (!nativeA11y) {
          throw new Error(`${where}.${compId}.label: NSH accessibility node is null`);
        }
        const actualLabel = nativeA11y.label ?? nativeA11y.name;
        if (actualLabel !== expected.label) {
          throw new Error(
            `${where}.${compId}.label: expected "${expected.label}", got "${actualLabel}" (node=${JSON.stringify(nativeA11y)})`,
          );
        }
        checkedAttrs.push(`${compId}.label`);
      }
    }

    if (expected.description !== undefined) {
      if (!nativeA11y) {
        throw new Error(`${where}.${compId}.description: NSH accessibility node is null`);
      }
      if (nativeA11y.description !== expected.description) {
        throw new Error(
          `${where}.${compId}.description: expected "${expected.description}", got "${String(nativeA11y.description)}"`,
        );
      }
      checkedAttrs.push(`${compId}.description`);
    }

    if (expected.role !== undefined) {
      if (!nativeA11y) {
        throw new Error(`${where}.${compId}.role: NSH accessibility node is null`);
      }
      if (nativeA11y.role !== expected.role) {
        throw new Error(`${where}.${compId}.role: expected "${expected.role}", got "${String(nativeA11y.role)}"`);
      }
      checkedAttrs.push(`${compId}.role`);
    }

    if (expected.checked !== undefined) {
      if (!nativeA11y) {
        throw new Error(`${where}.${compId}.checked: NSH accessibility node is null`);
      }
      const actualChecked = nativeA11y.checked === "true";
      if (actualChecked !== expected.checked) {
        throw new Error(
          `${where}.${compId}.checked: expected ${expected.checked}, got ${String(nativeA11y.checked)}`,
        );
      }
      checkedAttrs.push(`${compId}.checked`);
    }

    if (expected.live !== undefined) {
      const def = UNSUPPORTED_CHECKS["accessibilityTree.live"];
      unsupportedChecks.push({
        step: stepIdx,
        key: def.key,
        kind: def.kind,
        rules: [`${compId}.live=${expected.live}`],
        reason: def.reason,
      });
    }
  }
  return checkedAttrs;
}

async function performNativeUserInput(
  app: App,
  state: AppStateSnapshot,
  targetNodeId: string,
  inputValue: unknown,
): Promise<void> {
  const hit = findSerializedNode(state.viewTree, targetNodeId);
  if (!hit) throw new Error(`user_input targetNode "${targetNodeId}" not mounted in NSH view tree`);
  const node = hit.node;
  const tid = `id:a2ui-conf-${targetNodeId}`;

  await app.host.send("clear_step_buffers");

  switch (node.type) {
    case "Tabs": {
      if (typeof inputValue !== "number") throw new Error("Tabs user_input expects numeric tab index");
      await app.press(`id:tab-conf-${targetNodeId}-${inputValue}`);
      return;
    }
    case "TextField":
    case "DateTimeInput": {
      await app.clear(tid);
      await app.type(tid, String(inputValue));
      return;
    }
    case "CheckBox": {
      const current = app.accessibility(tid)?.checked === "true";
      if (current !== Boolean(inputValue)) {
        await app.press(tid);
      }
      return;
    }
    case "ChoicePicker": {
      const val = Array.isArray(inputValue) ? String(inputValue[0]) : String(inputValue);
      await app.press(`id:choice-conf-${targetNodeId}-${val}`);
      return;
    }
    case "Slider": {
      const min = Number(node.props.min ?? 0);
      const max = Number(node.props.max ?? 100);
      const current = Number(node.props.value ?? min);
      const target = Number(inputValue);
      const layout = app.layout(tid);
      if (!layout || layout.width <= 0) {
        throw new Error(`Slider "${targetNodeId}" has no NSH layout`);
      }
      const label = typeof node.props.label === "string" && node.props.label.length > 0 ? node.props.label : targetNodeId;
      const dx = ((target - current) / (max - min)) * layout.width;
      await app.drag(`label:${label}`, { x: dx, y: 0 });
      return;
    }
    default:
      throw new Error(`Unsupported native user_input target component type: ${node.type}`);
  }
}

interface LegacyRejectionCase {
  suite: ConformanceCaseReport["suite"];
  name: string;
  protocolVersion: string;
  action: string;
  catalogs: NonNullable<AdapterTestCase["catalogs"]>;
  strictMode?: boolean;
  steps: Array<{
    op: string;
    messages: Array<Record<string, unknown>>;
    expectViewTree?: ExpectedViewNode;
    expectAccessibilityTree?: Record<string, ExpectedAccessibilityNode>;
  }>;
}

function componentsOf(msg: Record<string, unknown>): { op: string; components: Array<Record<string, unknown>> } | null {
  for (const op of ["createSurface", "updateComponents"]) {
    const body = msg[op] as { components?: unknown } | undefined;
    if (body && Array.isArray(body.components)) {
      return { op, components: body.components as Array<Record<string, unknown>> };
    }
  }
  return null;
}

function legacyMixinPointers(messages: Array<Record<string, unknown>>): string[] {
  const pointers: string[] = [];
  messages.forEach((msg, idx) => {
    const found = componentsOf(msg);
    found?.components.forEach((comp, compIdx) => {
      for (const key of LEGACY_BARE_MIXIN_KEYS) {
        if (Object.hasOwn(comp, key)) pointers.push(`/${idx}/${found.op}/components/${compIdx}/${key}`);
      }
    });
  });
  return pointers;
}

/** Test oracle only: rewrites bare component mixins to their canonical v1.0 `@<key>` form. */
function canonicalMixinTwin(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return messages.map((msg) => {
    const found = componentsOf(msg);
    if (!found) return msg;
    const components = found.components.map((comp) => {
      const twin: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(comp)) {
        twin[(LEGACY_BARE_MIXIN_KEYS as readonly string[]).includes(key) ? `@${key}` : key] = value;
      }
      return twin;
    });
    return { ...msg, [found.op]: { ...(msg[found.op] as Record<string, unknown>), components } };
  });
}

function emitCaseReport(report: ConformanceCaseReport): void {
  console.log(`CONFORMANCE_CASE_JSON:${JSON.stringify(report)}`);
}

export interface ConformanceCasesBundle {
  readonly basicCatalogDoc: Record<string, unknown>;
  readonly adapterCases: readonly AdapterTestCase[];
  readonly accessibilityCases: readonly AccessibilityTestCase[];
  readonly legacyRejectionCases: readonly LegacyRejectionCase[];
}

export function registerConformanceSuite(casesBundle: ConformanceCasesBundle): void {
  describe("A2UI v1.0 Native NSH Conformance Harness", () => {
    const basicCatalogDoc = casesBundle.basicCatalogDoc;
    const adapterCases = casesBundle.adapterCases;
    const accessibilityCases = casesBundle.accessibilityCases;
    const legacyRejectionCases = casesBundle.legacyRejectionCases;

  for (const tc of adapterCases) {
    test(`core/adapter_conformance.yaml#${tc.name}`, async () => {
      const assertions: AssertionOutcome[] = [];
      const unsupportedChecks: UnsupportedCheckReport[] = [];
      const outboundEnvelopes: CapturedOutboundEnvelope[] = [];
      try {
        const app = await open("./App.tsx", {
          ...VIEWPORT,
          host: {
            params: {
              basicCatalogDoc,
              extraCatalogs: tc.catalogs ?? [],
              strictMode: tc.strictMode,
            },
            handlers: {
              state: () => null,
            },
          },
        });

        let prevIdentities: Record<string, number> = {};

        for (let stepIdx = 0; stepIdx < tc.steps.length; stepIdx += 1) {
          const step = tc.steps[stepIdx]!;
          const op = step.op ?? "process_messages";

          if (op === "process_messages") {
            await app.host.send("process_messages", step.messages ?? []);
          } else if (op === "user_input") {
            const preState = await fetchState(app);
            await performNativeUserInput(app, preState, step.targetNode!, step.inputValue);
          } else if (op === "user_gesture") {
            const preState = await fetchState(app);
            const hit = findSerializedNode(preState.viewTree, step.targetNode!);
            if (!hit) throw new Error(`Step ${stepIdx}: user_gesture target "${step.targetNode}" not mounted`);
            await app.host.send("clear_step_buffers");
            await app.press(`id:a2ui-conf-${step.targetNode}`);
          } else if (op === "programmatic_invoke") {
            await app.host.send("programmatic_invoke", {
              targetNode: step.targetNode,
              userActivation: step.userActivation ?? false,
            });
          } else if (op === "unmount_surface") {
            await app.host.send("unmount_surface");
          }

          await app.wait(0);
          const state = await fetchState(app, step.expectDisposedNodes ?? []);

          state.outbound.forEach((envelope, idx) => {
            outboundEnvelopes.push({ step: stepIdx, index: idx, envelope });
          });

          if (tc.name === "user_activation_gated_function_gesture_vs_programmatic") {
            if (op === "user_gesture") {
              const opened = app.openedUrls();
              if (!deepEqual(opened, ["https://example.com"])) {
                throw new Error(
                  `Step ${stepIdx}: positive openUrl gesture did not open expected URL; app.openedUrls()=${JSON.stringify(opened)}`,
                );
              }
              assertions.push({
                kind: `step[${stepIdx}].gestureEffect.openUrl`,
                status: "passed",
                detail: `openedUrls=${JSON.stringify(opened)}`,
              });
            } else if (op === "programmatic_invoke") {
              const opened = app.openedUrls();
              if (!deepEqual(opened, ["https://example.com"])) {
                throw new Error(
                  `Step ${stepIdx}: blocked programmatic openUrl mutated app.openedUrls()=${JSON.stringify(opened)}`,
                );
              }
              assertions.push({
                kind: `step[${stepIdx}].gestureEffect.openUrlBlocked`,
                status: "passed",
                detail: `openedUrls remained ${JSON.stringify(opened)}`,
              });
            }
          }

          if (step.expectSameViewIdentity) {
            for (const key of step.expectSameViewIdentity) {
              const before = prevIdentities[key];
              const after = state.viewIdentities[key];
              if (before === undefined || before !== after) {
                throw new Error(
                  `Step ${stepIdx}: expectSameViewIdentity "${key}" changed native ViewRef (${before} -> ${after})`,
                );
              }
            }
            assertions.push({
              kind: `step[${stepIdx}].sameViewIdentity`,
              status: "passed",
              detail: step.expectSameViewIdentity.join(","),
            });
          }

          if (step.expectNewViewIdentity) {
            for (const key of step.expectNewViewIdentity) {
              const before = prevIdentities[key];
              const after = state.viewIdentities[key];
              if (before === undefined || after === undefined || before === after) {
                throw new Error(
                  `Step ${stepIdx}: expectNewViewIdentity "${key}" did not change native ViewRef (${before} -> ${after})`,
                );
              }
            }
            assertions.push({
              kind: `step[${stepIdx}].newViewIdentity`,
              status: "passed",
              detail: step.expectNewViewIdentity.join(","),
            });
          }

          if (step.expectDisposedNodes) {
            for (const id of step.expectDisposedNodes) {
              if (!state.disposed[id]) {
                throw new Error(`Step ${stepIdx}: expected node "${id}" to be disposed`);
              }
              if (app.layout(`id:a2ui-conf-${id}`) !== null) {
                throw new Error(`Step ${stepIdx}: disposed node "${id}" still present in NSH layout`);
              }
            }
            assertions.push({
              kind: `step[${stepIdx}].disposedNodes`,
              status: "passed",
              detail: step.expectDisposedNodes.join(","),
            });
          }

          if (step.expectSurfaceRemoved) {
            if (!state.surfaceRemoved) {
              throw new Error(`Step ${stepIdx}: expected surface to be removed`);
            }
            if (app.layout("id:a2ui-conf-root") !== null) {
              throw new Error(`Step ${stepIdx}: deleted surface root still mounted in NSH layout`);
            }
            assertions.push({ kind: `step[${stepIdx}].surfaceRemoved`, status: "passed" });
          }

          if (step.expectThemeAbsent) {
            if (!state.themeAbsent) {
              throw new Error(`Step ${stepIdx}: expected theme absent`);
            }
            assertions.push({ kind: `step[${stepIdx}].themeAbsent`, status: "passed" });
          }

          if (step.expectActiveSubscriptions !== undefined) {
            if (state.activeSubscriptions !== step.expectActiveSubscriptions) {
              throw new Error(
                `Step ${stepIdx}: expectActiveSubscriptions=${step.expectActiveSubscriptions}, got ${state.activeSubscriptions}`,
              );
            }
            if (step.expectActiveSubscriptions === 0 && op === "unmount_surface") {
              if (app.layout("id:a2ui-conf-root") !== null) {
                throw new Error(`Step ${stepIdx}: unmounted surface root still present in NSH layout`);
              }
            }
            assertions.push({
              kind: `step[${stepIdx}].activeSubscriptions`,
              status: "passed",
              detail: String(state.activeSubscriptions),
            });
          }

          if (step.expectViewTree) {
            assertViewTreeOnNativeApp(app, state.viewTree, step.expectViewTree, "root");
            assertions.push({ kind: `step[${stepIdx}].viewTree`, status: "passed" });
          }

          if (step.expectAccessibilityTree) {
            const checkedAttrs = assertAccessibilityTreeOnNativeApp(
              app,
              state,
              step.expectAccessibilityTree,
              `step[${stepIdx}]`,
              stepIdx,
              unsupportedChecks,
            );
            assertions.push({
              kind: `step[${stepIdx}].accessibilityTree`,
              status: "passed",
              detail: checkedAttrs.join(","),
            });
          }

          if (step.expectDataModel) {
            if (!deepEqual(state.dataModel, step.expectDataModel)) {
              throw new Error(
                `Step ${stepIdx}: expectDataModel mismatch\nexpected: ${JSON.stringify(step.expectDataModel)}\nactual:   ${JSON.stringify(state.dataModel)}`,
              );
            }
            assertions.push({ kind: `step[${stepIdx}].dataModel`, status: "passed" });
          }

          if (step.expectActions !== undefined) {
            if (state.actions.length !== step.expectActions.length) {
              throw new Error(
                `Step ${stepIdx}: expectActions length ${step.expectActions.length}, got ${state.actions.length}`,
              );
            }
            step.expectActions.forEach((exp, idx) => {
              if (!matchWithWildcards(state.actions[idx], exp)) {
                throw new Error(`Step ${stepIdx}: expectActions[${idx}] mismatch: ${JSON.stringify(state.actions[idx])}`);
              }
            });
            assertions.push({
              kind: `step[${stepIdx}].actions`,
              status: "passed",
              detail: `count=${state.actions.length}`,
            });
          }

          if (step.expectErrors !== undefined) {
            if (state.errors.length !== step.expectErrors.length) {
              throw new Error(
                `Step ${stepIdx}: expectErrors length ${step.expectErrors.length}, got ${state.errors.length}: ${JSON.stringify(state.errors)}`,
              );
            }
            step.expectErrors.forEach((exp, idx) => {
              const act = state.errors[idx]!;
              if (exp.code !== undefined && act.code !== exp.code) {
                throw new Error(`Step ${stepIdx}: expectErrors[${idx}].code expected ${exp.code}, got ${String(act.code)}`);
              }
              if (exp.surfaceId !== undefined && act.surfaceId !== exp.surfaceId) {
                throw new Error(
                  `Step ${stepIdx}: expectErrors[${idx}].surfaceId expected ${exp.surfaceId}, got ${String(act.surfaceId)}`,
                );
              }
              if (typeof exp.message === "string" && !String(act.message ?? "").includes(exp.message)) {
                throw new Error(
                  `Step ${stepIdx}: expectErrors[${idx}].message expected "${exp.message}" in "${String(act.message)}"`,
                );
              }
            });
            assertions.push({
              kind: `step[${stepIdx}].errors`,
              status: "passed",
              detail: `count=${state.errors.length}`,
            });
          }

          if (step.expectOutbound !== undefined) {
            if (state.outbound.length !== step.expectOutbound.length) {
              throw new Error(
                `Step ${stepIdx}: expectOutbound length ${step.expectOutbound.length}, got ${state.outbound.length}: ${JSON.stringify(state.outbound)}`,
              );
            }
            step.expectOutbound.forEach((exp, idx) => {
              if (!matchWithWildcards(state.outbound[idx], exp)) {
                throw new Error(
                  `Step ${stepIdx}: expectOutbound[${idx}] mismatch\nexpected: ${JSON.stringify(exp)}\nactual:   ${JSON.stringify(state.outbound[idx])}`,
                );
              }
            });
            assertions.push({
              kind: `step[${stepIdx}].outbound`,
              status: "passed",
              detail: `count=${state.outbound.length}`,
            });
          }

          prevIdentities = state.viewIdentities;
        }

        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: "core/adapter_conformance.yaml",
          case: tc.name,
          protocolVersion: String(tc.protocolVersion),
          action: tc.action,
          executionMode: "direct",
          status: "passed",
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        assertions.push({ kind: "failure", status: "failed", detail: msg });
        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: "core/adapter_conformance.yaml",
          case: tc.name,
          protocolVersion: String(tc.protocolVersion),
          action: tc.action,
          executionMode: "direct",
          status: "failed",
          error: msg,
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
        throw err;
      }
    });
  }

  for (const tc of accessibilityCases) {
    test(`core/accessibility.yaml#${tc.name}`, async () => {
      const assertions: AssertionOutcome[] = [];
      const unsupportedChecks: UnsupportedCheckReport[] = [];
      const outboundEnvelopes: CapturedOutboundEnvelope[] = [];
      try {
        const app = await open("./App.tsx", {
          ...VIEWPORT,
          host: {
            params: {
              basicCatalogDoc,
              extraCatalogs: [],
            },
            handlers: {
              state: () => null,
            },
          },
        });

        const steps = tc.steps ?? [{ messages: tc.messages ?? [], assertions: tc.assertions ?? {} }];
        for (let idx = 0; idx < steps.length; idx += 1) {
          const step = steps[idx]!;
          await app.host.send("process_messages", step.messages);
          await app.wait(0);
          const state = await fetchState(app);

          state.outbound.forEach((envelope, outIdx) => {
            outboundEnvelopes.push({ step: idx, index: outIdx, envelope });
          });

          if (step.assertions.axeCore && step.assertions.axeCore.length > 0) {
            const def = UNSUPPORTED_CHECKS["accessibility_check.assertions.axeCore"];
            unsupportedChecks.push({
              step: idx,
              key: def.key,
              kind: def.kind,
              rules: [...step.assertions.axeCore],
              reason: def.reason,
            });
          }
          if (step.assertions.accessibilityTree) {
            const checkedAttrs = assertAccessibilityTreeOnNativeApp(
              app,
              state,
              step.assertions.accessibilityTree,
              `${tc.name}.step[${idx}]`,
              idx,
              unsupportedChecks,
            );
            assertions.push({
              kind: `step[${idx}].accessibilityTree`,
              status: "passed",
              detail: checkedAttrs.join(","),
            });
          }
        }

        expect(assertions.length).toBeGreaterThan(0);
        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: "core/accessibility.yaml",
          case: tc.name,
          protocolVersion: String(tc.protocolVersion),
          action: tc.action,
          executionMode: "direct",
          status: "passed",
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        assertions.push({ kind: "failure", status: "failed", detail: msg });
        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: "core/accessibility.yaml",
          case: tc.name,
          protocolVersion: String(tc.protocolVersion),
          action: tc.action,
          executionMode: "direct",
          status: "failed",
          error: msg,
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
        throw err;
      }
    });
  }

  for (const tc of legacyRejectionCases) {
    test(`${tc.suite}#${tc.name} (legacy bare mixin rejected)`, async () => {
      const assertions: AssertionOutcome[] = [];
      const unsupportedChecks: UnsupportedCheckReport[] = [];
      const outboundEnvelopes: CapturedOutboundEnvelope[] = [];
      try {
        const app = await open("./App.tsx", {
          ...VIEWPORT,
          host: {
            params: { basicCatalogDoc, extraCatalogs: tc.catalogs, strictMode: tc.strictMode },
            handlers: { state: () => null },
          },
        });

        for (let idx = 0; idx < tc.steps.length; idx += 1) {
          const step = tc.steps[idx]!;
          const where = `${tc.name}.step[${idx}]`;
          if (step.op !== "process_messages") throw new Error(`${where}: unsupported op ${step.op}`);
          const pointers = legacyMixinPointers(step.messages);
          if (pointers.length === 0) {
            throw new Error(`${where}: fixture carries no legacy bare mixin key`);
          }
          const fixtureComponentIds = step.messages.flatMap((msg) =>
            (componentsOf(msg)?.components ?? []).map((comp) => String(comp.id)),
          );

          const forms: Array<[string, unknown]> = [
            ["flat", step.messages],
            ["wrapped", { messages: step.messages }],
            ["nested", [step.messages]],
          ];
          for (const [form, batch] of forms) {
            await app.host.send("process_messages", batch);
            await app.wait(0);
            const state = await fetchState(app);
            if (state.errors.length === 0 || state.errors.some((e) => e.code !== "VALIDATION_FAILED")) {
              throw new Error(`${where}.${form}: expected VALIDATION_FAILED rejection, got ${JSON.stringify(state.errors)}`);
            }
            if (form === "flat") {
              const paths = state.errors.map((e) => e.path);
              if (!deepEqual(paths, pointers)) {
                throw new Error(`${where}.flat: rejection paths ${JSON.stringify(paths)}, expected ${JSON.stringify(pointers)}`);
              }
            }
            if (state.surfaceIds.length > 0 || state.viewTree !== null || Object.keys(state.mountedNodes).length > 0) {
              throw new Error(
                `${where}.${form}: rejected batch reached the processor (surfaces=${JSON.stringify(state.surfaceIds)}, mounted=${Object.keys(state.mountedNodes).length})`,
              );
            }
            for (const compId of fixtureComponentIds) {
              if (app.layout(`id:a2ui-conf-${compId}`) !== null) {
                throw new Error(`${where}.${form}: "${compId}" mounted in NSH layout from a rejected batch`);
              }
            }
            assertions.push({
              kind: `step[${idx}].legacyRejected.${form}`,
              status: "passed",
              detail: form === "flat" ? pointers.join(",") : `errors=${state.errors.length}`,
            });
          }

          await app.host.send("process_messages", canonicalMixinTwin(step.messages));
          await app.wait(0);
          const state = await fetchState(app);
          if (state.errors.length > 0 || state.surfaceIds.length === 0) {
            throw new Error(`${where}.canonical: expected a mounted surface with no errors, got ${JSON.stringify(state.errors)}`);
          }
          state.outbound.forEach((envelope, outIdx) => {
            outboundEnvelopes.push({ step: idx, index: outIdx, envelope });
          });
          if (!step.expectViewTree && !step.expectAccessibilityTree) {
            throw new Error(`${where}: fixture has no view or accessibility tree to check the canonical twin against`);
          }
          if (step.expectViewTree) {
            assertViewTreeOnNativeApp(app, state.viewTree, step.expectViewTree, "root");
            assertions.push({ kind: `step[${idx}].canonicalTwin.viewTree`, status: "passed" });
          }
          if (step.expectAccessibilityTree) {
            const checkedAttrs = assertAccessibilityTreeOnNativeApp(
              app,
              state,
              step.expectAccessibilityTree,
              `${where}.canonical`,
              idx,
              unsupportedChecks,
            );
            assertions.push({
              kind: `step[${idx}].canonicalTwin.accessibilityTree`,
              status: "passed",
              detail: checkedAttrs.join(","),
            });
          }
        }

        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: tc.suite,
          case: tc.name,
          protocolVersion: tc.protocolVersion,
          action: tc.action,
          executionMode: "strict-v1-legacy-rejected-canonical-twin",
          status: "passed",
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        assertions.push({ kind: "failure", status: "failed", detail: msg });
        emitCaseReport({
          harness: "gen-ui-nsh",
          suite: tc.suite,
          case: tc.name,
          protocolVersion: tc.protocolVersion,
          action: tc.action,
          executionMode: "strict-v1-legacy-rejected-canonical-twin",
          status: "failed",
          error: msg,
          assertions,
          unsupportedChecks,
          outboundEnvelopes,
        });
        throw err;
      }
    });
  }
  });
}
