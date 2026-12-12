/**
 * Reader state kept outside A2UI surfaces (ADR-068 D2): component values (filters, tabs) keyed by
 * `(botId, itemKey, componentId)`, and the reader's `/ui` draft keyed by `(botId, itemKey, rev)`. It outlives a
 * `surfaceId`, is never sent to the Host and is never shared across items.
 */
export class ReaderStateStore {
  readonly #items = new Map<string, Map<string, unknown>>();
  /** One `/ui` draft per item: revisions only advance, so only the latest one is kept. */
  readonly #uiDrafts = new Map<string, { readonly rev: number; readonly ui: unknown }>();

  get(botId: string, itemKey: string, componentId: string): unknown {
    return this.#items.get(itemId(botId, itemKey))?.get(componentId);
  }

  set(botId: string, itemKey: string, componentId: string, value: unknown): void {
    const id = itemId(botId, itemKey);
    let item = this.#items.get(id);
    if (!item) {
      item = new Map();
      this.#items.set(id, item);
    }
    item.set(componentId, value);
  }

  /**
   * The reader's `/ui` of revision `rev` of an item, or `undefined`. A draft of another revision is dropped: a new
   * revision starts from the Host's `/ui`.
   */
  uiDraft(botId: string, itemKey: string, rev: number): unknown {
    const id = itemId(botId, itemKey);
    const draft = this.#uiDrafts.get(id);
    if (draft?.rev === rev) return draft.ui;
    this.#uiDrafts.delete(id);
    return undefined;
  }

  /** Keeps the reader's `/ui` of revision `rev` of an item, in place of any earlier draft of the item. */
  setUiDraft(botId: string, itemKey: string, rev: number, ui: unknown): void {
    this.#uiDrafts.set(itemId(botId, itemKey), { rev, ui });
  }

  /**
   * Revalidates an item's state against a newly mounted revision: a value is kept when its component still
   * exists and `revalidate` returns a value for it; otherwise it is reset.
   */
  revalidate(
    botId: string,
    itemKey: string,
    revalidate: (componentId: string, value: unknown) => unknown,
  ): void {
    const item = this.#items.get(itemId(botId, itemKey));
    if (!item) return;
    for (const [componentId, value] of item) {
      const next = revalidate(componentId, value);
      if (next === undefined) item.delete(componentId);
      else item.set(componentId, next);
    }
  }
}

function itemId(botId: string, itemKey: string): string {
  return JSON.stringify([botId, itemKey]);
}
