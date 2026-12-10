/**
 * Reader state (filters, tabs, drafts) kept outside A2UI surfaces, keyed by `(botId, itemKey, componentId)`
 * (ADR-068 D2). It outlives a `surfaceId`, is never sent to the Host and is never shared across items.
 */
export class ReaderStateStore {
  readonly #items = new Map<string, Map<string, unknown>>();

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
