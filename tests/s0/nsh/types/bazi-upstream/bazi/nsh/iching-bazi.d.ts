/**
 * Type-only shim for upstream `astrozi-ai/bazi/packages/bazi/nsh/iching-bazi`, referenced only via
 * `import type` by `node_modules/.gen-ui-upstream/bazi/packages/bazi-ui/src/PaipanGrid.tsx`.
 * Mapped through `rootDirs` in `tests/s0/nsh/tsconfig.json` so `nsh check` type-checks cleanly
 * without modifying the pinned upstream checkout.
 */
export namespace view {
  export type FiveElement = "木" | "火" | "土" | "金" | "水";

  export interface BaziPaipanHiddenStem {
    stem: string;
    element?: FiveElement | null;
    tenGod: string;
  }

  export interface BaziPaipanPillarColumn {
    mainStar: string;
    stem: string;
    stemElement?: FiveElement | null;
    branch: string;
    branchElement?: FiveElement | null;
    hiddenStems: BaziPaipanHiddenStem[];
    lifeStage: string;
    strength: string;
    naYin: string;
  }

  export type PillarKey = "liunian" | "dayun" | "year" | "month" | "day" | "hour";

  export interface BaziPaipanSelection {
    columns: Record<PillarKey, BaziPaipanPillarColumn>;
    shenSha: Record<PillarKey, string[]>;
    qiyun: {
      ageText: string;
      changeText: string;
    };
  }
}
