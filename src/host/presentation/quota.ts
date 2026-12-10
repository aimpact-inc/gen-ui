import type {
  Presentation,
  PresentationError,
  PresentationPolicy,
  PresentationTurnUsage,
} from "./types.ts";

interface MutableTurnBucket {
  itemsCreated: number;
  editsCommitted: number;
  newBindingsResolved: number;
}

/**
 * Per-Turn quota tracker with strictly separate buckets for `card` and `report`
 * presentations (ADR-068 D2, ADR-053 D6, ADR-056 D6, ADR-062 D5).
 *
 * Quotas are checked before commit and charged ONLY when a create or edit commits.
 * Single-block retries are Host actions that open no Turn and never touch this tracker.
 */
export class TurnQuotaTracker {
  readonly #turnId: string;
  readonly #buckets: Record<Presentation, MutableTurnBucket> = {
    card: { itemsCreated: 0, editsCommitted: 0, newBindingsResolved: 0 },
    report: { itemsCreated: 0, editsCommitted: 0, newBindingsResolved: 0 },
  };

  constructor(turnId = "turn") {
    this.#turnId = turnId;
  }

  get turnId(): string {
    return this.#turnId;
  }

  usage(presentation: Presentation): PresentationTurnUsage {
    const bucket = this.#buckets[presentation];
    return {
      itemsCreated: bucket.itemsCreated,
      editsCommitted: bucket.editsCommitted,
      newBindingsResolved: bucket.newBindingsResolved,
    };
  }

  /** Checks create quota without mutating any counters. */
  checkCreate(policy: PresentationPolicy, newBindingCount: number): PresentationError | null {
    const bucket = this.#buckets[policy.presentation];
    const { maxItemsPerTurn, maxNewBindingsPerTurn } = policy.limits;

    if (maxItemsPerTurn !== undefined && bucket.itemsCreated + 1 > maxItemsPerTurn) {
      return {
        code: "quota_exceeded",
        pointer: "",
        message: `Turn ${policy.presentation} creation quota (${maxItemsPerTurn}) exhausted`,
      };
    }

    if (
      maxNewBindingsPerTurn !== undefined &&
      bucket.newBindingsResolved + newBindingCount > maxNewBindingsPerTurn
    ) {
      return {
        code: "quota_exceeded",
        pointer: "/bindings",
        message: `Turn new-binding quota (${maxNewBindingsPerTurn}) for "${policy.presentation}" exceeded (used ${bucket.newBindingsResolved}, requested ${newBindingCount})`,
      };
    }

    return null;
  }

  /** Checks edit quota without mutating any counters. */
  checkEdit(policy: PresentationPolicy, newBindingCount: number): PresentationError | null {
    const bucket = this.#buckets[policy.presentation];
    const { maxEditsPerTurn, maxNewBindingsPerTurn } = policy.limits;

    if (maxEditsPerTurn !== undefined && bucket.editsCommitted + 1 > maxEditsPerTurn) {
      return {
        code: "quota_exceeded",
        pointer: "",
        message: `Turn ${policy.presentation} edit quota (${maxEditsPerTurn}) exhausted`,
      };
    }

    if (
      maxNewBindingsPerTurn !== undefined &&
      bucket.newBindingsResolved + newBindingCount > maxNewBindingsPerTurn
    ) {
      return {
        code: "quota_exceeded",
        pointer: "/bindings",
        message: `Turn new-binding quota (${maxNewBindingsPerTurn}) for "${policy.presentation}" exceeded (used ${bucket.newBindingsResolved}, requested ${newBindingCount})`,
      };
    }

    return null;
  }

  /** Charges quota after a create commits. */
  recordCreate(presentation: Presentation, newBindingCount: number): void {
    const bucket = this.#buckets[presentation];
    bucket.itemsCreated += 1;
    bucket.newBindingsResolved += newBindingCount;
  }

  /** Charges quota after an edit commits. */
  recordEdit(presentation: Presentation, newBindingCount: number): void {
    const bucket = this.#buckets[presentation];
    bucket.editsCommitted += 1;
    bucket.newBindingsResolved += newBindingCount;
  }
}
