import {
  createNumberComparator,
  DEFAULT_NUMBER_COMPARATOR,
  type EvidenceNumber,
  type NumberComparatorConfig,
  type NumberUnitExtension,
} from "../../../packages/host/src/index.ts";

export interface GoldenNumberCase {
  readonly text: string;
  readonly evidence: readonly EvidenceNumber[];
  /** Whether the text cites blocks (`Narrative`, `Callout`) or cites none (titles, headings, labels). */
  readonly cited: boolean;
  /** First unsupported token text, or null when every number is supported or exempt. */
  readonly unsupported: string | null;
}

export const GOLDEN_SUBJECT_CODES = ["00700"] as const;

/**
 * Golden cases ported verbatim from `aimpact-inc/byok-sdk` `main`
 * (`packages/protocol/src/report-layout-testing.ts`, `NUMBER_CASES`).
 */
export const PORTED_BYOK_NUMBER_CASES: readonly GoldenNumberCase[] = [
  { text: "增长 12.3%", evidence: [{ value: 12.34, unit: "percent" }], cited: true, unsupported: null },
  { text: "增长 12%", evidence: [{ value: 12.34, unit: "percent" }], cited: true, unsupported: null },
  { text: "增长 12.35%", evidence: [{ value: 12.34, unit: "percent" }], cited: true, unsupported: "12.35%" },
  { text: "毛利率 45.7%", evidence: [{ value: 0.4567, unit: "ratio" }], cited: true, unsupported: null },
  { text: "下降 5.2%", evidence: [{ value: -5.21, unit: "percent" }], cited: true, unsupported: null },
  { text: "变动 -5.2%", evidence: [{ value: 5.21, unit: "percent" }], cited: true, unsupported: "-5.2%" },
  { text: "营业额 6,602.6亿", evidence: [{ value: 660_257_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "营业额 660.3bn", evidence: [{ value: 660_257_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "市盈率 18.2倍", evidence: [{ value: 18.24, unit: "plain" }], cited: true, unsupported: null },
  { text: "市盈率 18.2x", evidence: [{ value: 18.24, unit: "plain" }], cited: true, unsupported: null },
  { text: "FY25 与 1H25、Q3、H1 对比", evidence: [], cited: true, unsupported: null },
  { text: "2025-06-30 与 2025年6月 与 2024年", evidence: [], cited: true, unsupported: null },
  { text: "腾讯控股（00700，0700.HK）", evidence: [], cited: true, unsupported: null },
  { text: "第3名，前10大股东", evidence: [], cited: true, unsupported: null },
  { text: "1. 营业额\n2. 毛利", evidence: [], cited: true, unsupported: null },
  { text: "占比 <0.01%", evidence: [], cited: true, unsupported: null },
  { text: "1 只标的", evidence: [], cited: true, unsupported: null },
  { text: "共 5 只标的", evidence: [], cited: true, unsupported: "5" },
  { text: "增长率之差 3.1%", evidence: [{ value: 12.3, unit: "percent" }, { value: 9.2, unit: "percent" }], cited: true, unsupported: "3.1%" },
  { text: "Shares fell 4.4%", evidence: [{ value: 100, unit: "plain" }, { value: 95.6, unit: "plain" }], cited: true, unsupported: "4.4%" },
  { text: "约为上年的 2.4 倍", evidence: [{ value: 12, unit: "plain" }, { value: 5, unit: "plain" }], cited: true, unsupported: "2.4 倍" },
  { text: "Revenue grew at roughly 5.9% CAGR", evidence: [{ value: 100, unit: "plain" }, { value: 125.8, unit: "plain" }], cited: true, unsupported: "5.9%" },
  // English prose: a number followed by a word still needs evidence.
  { text: "There were 999 customers", evidence: [], cited: true, unsupported: "999" },
  { text: "Revenue grew for 5 months", evidence: [], cited: true, unsupported: "5" },
  { text: "Revenue grew for 5 months", evidence: [{ value: 5, unit: "plain" }], cited: true, unsupported: null },
  { text: "Margins held at 45.7 percent", evidence: [], cited: true, unsupported: "45.7" },
  { text: "Sales of 3.2 m units", evidence: [{ value: 3_200_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "The 5months and FY25 labels", evidence: [], cited: true, unsupported: null },
  // Chinese months and dates with spaces (month 1-12, day 1-31).
  { text: "11 月走高，10月回落", evidence: [], cited: true, unsupported: null },
  { text: "13 月", evidence: [], cited: true, unsupported: "13" },
  { text: "12 个月", evidence: [], cited: true, unsupported: "12" },
  { text: "10 月 12 日触及区间低点", evidence: [], cited: true, unsupported: null },
  { text: "2025 年 10 月 12 日与 2025 年 6 月", evidence: [], cited: true, unsupported: null },
  { text: "11 月 18–19 日、11月18-19日、11 月 18 至 19 日、11月18日至19日", evidence: [], cited: true, unsupported: null },
  { text: "10 月中旬、10月上旬、2025 年 10月下旬", evidence: [], cited: true, unsupported: null },
  { text: "收盘价在 11 月初触及高点，11月底回落，10 月末与 2025 年 12 月末持平", evidence: [], cited: true, unsupported: null },
  { text: "13 月 12 日", evidence: [], cited: true, unsupported: "13" },
  { text: "10 月 32 日", evidence: [], cited: true, unsupported: "10" },
  { text: "13 月中旬", evidence: [], cited: true, unsupported: "13" },
  { text: "13 月初", evidence: [], cited: true, unsupported: "13" },
  { text: "5.10 月中旬", evidence: [{ value: 5, unit: "plain" }], cited: true, unsupported: "5.10" },
  // 百万 and English scale words.
  { text: "FY2021 的 13,900 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Revenue of HKD 13,900 million", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Revenue of HKD 13.9 billion", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Volume of 2,150 thousand shares", evidence: [{ value: 2_150_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "FY2021 的 13,901 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: "13,901 百万" },
  { text: "Revenue of HKD 13,900 million", evidence: [{ value: 13_900, unit: "plain" }], cited: true, unsupported: "13,900 million" },
  // A unit word is whole: `millions` is a word after a bare number.
  { text: "Used by 5 millions of users", evidence: [{ value: 5, unit: "plain" }], cited: true, unsupported: null },
  { text: "Used by 5 millions of users", evidence: [{ value: 5_000_000, unit: "plain" }], cited: true, unsupported: "5" },
  // English month-name dates and day ranges.
  { text: "Shares fell on Oct 12 and Nov 18–19, then on 3 December and 18-19 Sept.", evidence: [], cited: true, unsupported: null },
  { text: "Results on October 30, 2025 and Mar. 5 to 6", evidence: [], cited: true, unsupported: null },
  { text: "Oct 32 is not a date", evidence: [], cited: true, unsupported: "32" },
  { text: "May 2025 guidance of 12", evidence: [], cited: true, unsupported: "12" },
  { text: "Shares rose in early October, peaked in mid-October and fell in late October", evidence: [], cited: true, unsupported: null },
  // `mn` is a scale word like `m`.
  { text: "Revenue of HKD 13,900mn", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Revenue of HKD 13,901 mn", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: "13,901 mn" },
  { text: "The 5 mnemonic rules", evidence: [], cited: true, unsupported: "5" },
  // A scale word written once after a list or chain applies to every bare number in it.
  { text: "FY2021 至 FY2025 分别为 13,900、14,870、17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 14_870_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Revenue rose from 13.90 → 14.87 → 17.48bn", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 14_870_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "Revenue of 13.9 to 17.48bn", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "分别为 13,901、17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: "13,901" },
  { text: "Revenue 13,900 and 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  { text: "单位：百万港元；营收 13,900", evidence: [{ value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  { text: "Margin 37.93% → 39.29 and 13,900 百万", evidence: [{ value: 37.93, unit: "percent" }, { value: 39.29, unit: "percent" }, { value: 13_900_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "营收由 980 增至 1,520 百万港元，利润由 120 降至 95 百万港元", evidence: [{ value: 980_000_000, unit: "plain" }, { value: 1_520_000_000, unit: "plain" }, { value: 120_000_000, unit: "plain" }, { value: 95_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "营收由 981 增至 1,520 百万港元", evidence: [{ value: 980_000_000, unit: "plain" }, { value: 1_520_000_000, unit: "plain" }], cited: true, unsupported: "981" },
  // One trend adverb from a closed list may stand before the direction verb; any other text ends the chain.
  { text: "收入自 13,900 逐年增至 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "收入从 13,900 一路抬到 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "收入从 13,901 一路抬到 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: "13,901" },
  { text: "毛利由 33.66 逐步升至 36.91 亿，利润由 120 大幅降至 95 百万", evidence: [{ value: 3_366_000_000, unit: "plain" }, { value: 3_691_000_000, unit: "plain" }, { value: 120_000_000, unit: "plain" }, { value: 95_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "利润由 120 进一步降至 95 百万", evidence: [{ value: 120_000_000, unit: "plain" }, { value: 95_000_000, unit: "plain" }], cited: true, unsupported: null },
  { text: "收入自 13,901 逐年增至 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: "13,901" },
  { text: "收入为 13,900 而利润增至 1,520 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 1_520_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  { text: "收入为 13,900 而净利润增至 1,520 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 1_520_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  { text: "收入为 13,900，净利增至 1,520 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 1_520_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  { text: "收入自 13,900 逐年至 17,480 百万港元", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }], cited: true, unsupported: "13,900" },
  // Markdown emphasis is not part of a number.
  { text: "营收自 **13,900** 至 **17,480** 百万港元，毛利率 *39.29%*", evidence: [{ value: 13_900_000_000, unit: "plain" }, { value: 17_480_000_000, unit: "plain" }, { value: 39.29, unit: "percent" }], cited: true, unsupported: null },
  { text: "Revenue of **13,901**", evidence: [{ value: 13_901_000_000, unit: "plain" }], cited: true, unsupported: "13,901" },
  // Month/day written with a slash, month 1-12 and day 1-31.
  { text: "9/7 的收盘价 14.70，12/31 为 15.10", evidence: [{ value: 14.7, unit: "plain" }, { value: 15.1, unit: "plain" }], cited: true, unsupported: null },
  { text: "13/7 的收盘价", evidence: [], cited: true, unsupported: "13" },
  // A count of periods is exempt only in text that cites no block; integers only.
  { text: "60 trading sessions of share-price performance", evidence: [], cited: false, unsupported: null },
  { text: "60-session share-price performance", evidence: [], cited: false, unsupported: null },
  { text: "近 60 个交易日，30 days, 12 个月, 4 quarters, 5 years, 2 周", evidence: [], cited: false, unsupported: null },
  { text: "近 60 个交易日", evidence: [], cited: true, unsupported: "60" },
  { text: "Over 60 sessions", evidence: [], cited: true, unsupported: "60" },
  { text: "Over 2.5 years", evidence: [], cited: false, unsupported: "2.5" },
  { text: "Down -3 days", evidence: [], cited: false, unsupported: "-3" },
  { text: "There were 60 customers", evidence: [], cited: false, unsupported: "60" },
];

/**
 * Test-only finance unit & exemption hook simulating what `fin-ui` supplies (ADR-068 O3 (b)).
 * Kept strictly in tests so `gen-ui` carries zero finance units or exemptions.
 */
export const TEST_FIN_UI_UNITS: readonly NumberUnitExtension[] = [
  { token: "bn", kind: "scaled", scale: 1e9, letterBoundary: true },
  { token: "mn", kind: "scaled", scale: 1e6, letterBoundary: true },
  { token: "倍", kind: "multiple" },
  { token: "x", kind: "multiple", letterBoundary: true },
  { token: "X", kind: "multiple", letterBoundary: true },
];

const FIN_SUBJECT_COUNT_AFTER = /^\s*(?:只|家)/;
const FIN_TRADING_PERIOD_AFTER =
  /^(?:\s*|-)(?:(?:sessions?|trading[\s-](?:days?|sessions?))(?![A-Za-z])|个交易日|交易日)/;

export function normalizeSecurityCodeDigits(code: string): string {
  const digits = code.match(/\d+/)?.[0] ?? "";
  return digits.replace(/^0+/, "");
}

export function createTestFinUiComparatorConfig(
  subjectCodes: readonly string[],
  subjectCount = new Set(subjectCodes.map(normalizeSecurityCodeDigits).filter((d) => d.length > 0)).size,
): NumberComparatorConfig {
  const codeSet = new Set(
    subjectCodes.map(normalizeSecurityCodeDigits).filter((d) => d.length > 0),
  );
  return {
    extraUnits: TEST_FIN_UI_UNITS,
    isExempt: (input) => {
      if (!input.integer) return false;
      // Security codes derived from pinned snapshots (e.g. 00700, HK.0700).
      if (!input.signed && codeSet.has(normalizeSecurityCodeDigits(input.digits))) return true;
      // Subject count (`1 只标的`, `2 家公司`).
      if (FIN_SUBJECT_COUNT_AFTER.test(input.after) && input.value <= subjectCount) return true;
      // Trading session/day period counts in uncited titles/headings.
      if (!input.signed && !input.cited && FIN_TRADING_PERIOD_AFTER.test(input.after)) return true;
      return false;
    },
  };
}

export interface NumberSuiteCaseResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
}

export interface NumberSuiteReport {
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly NumberSuiteCaseResult[];
  readonly parityFingerprint: string;
}

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(`${message}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function runNumberComparatorGoldenSuite(): NumberSuiteReport {
  const results: NumberSuiteCaseResult[] = [];
  const parity: string[] = [];

  function runCase(name: string, fn: () => void): void {
    try {
      fn();
      results.push({ name, passed: true });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 1. All ported byok-sdk golden cases pass when configured with the fin-ui hook.
  const finComparator = createNumberComparator(
    createTestFinUiComparatorConfig(GOLDEN_SUBJECT_CODES, 1),
  );
  for (let i = 0; i < PORTED_BYOK_NUMBER_CASES.length; i += 1) {
    const tc = PORTED_BYOK_NUMBER_CASES[i]!;
    const label = `golden.number[${i}]: ${tc.text.replace(/\n/g, " / ")} (${tc.cited ? "cited" : "uncited"})`;
    runCase(label, () => {
      const token = finComparator.findUnsupportedNumber(tc.text, {
        evidence: tc.evidence,
        cited: tc.cited,
      });
      const actual = token?.text ?? null;
      assertEqual(actual, tc.unsupported, label);
      parity.push(`g${i}=${actual ?? "OK"}`);
    });
  }

  // 2. Verify finance units & exemptions are NOT baked into the bare generic comparator.
  runCase("generic.comparator.excludes_finance_units_and_exemptions", () => {
    const checks: readonly {
      readonly label: string;
      readonly text: string;
      readonly evidence: readonly EvidenceNumber[];
      readonly cited: boolean;
      readonly expectedUnsupported: string;
    }[] = [
      {
        label: "security_code_not_exempt_by_default",
        text: "腾讯控股（00700）",
        evidence: [],
        cited: true,
        expectedUnsupported: "00700",
      },
      {
        label: "subject_count_not_exempt_by_default",
        text: "1 只标的",
        evidence: [],
        cited: true,
        expectedUnsupported: "1",
      },
      {
        label: "trading_sessions_not_exempt_by_default",
        text: "60 trading sessions of price action",
        evidence: [],
        cited: false,
        expectedUnsupported: "60",
      },
      {
        label: "zh_trading_days_not_exempt_by_default",
        text: "近 60 个交易日",
        evidence: [],
        cited: false,
        expectedUnsupported: "60",
      },
      {
        label: "finance_bn_unit_not_built_in",
        text: "营业额 660.3bn",
        evidence: [{ value: 660_257_000_000, unit: "plain" }],
        cited: true,
        expectedUnsupported: "660.3",
      },
      {
        label: "finance_mn_unit_not_built_in",
        text: "Revenue of HKD 13,900mn",
        evidence: [{ value: 13_900_000_000, unit: "plain" }],
        cited: true,
        expectedUnsupported: "13,900",
      },
      {
        label: "finance_multiple_zh_not_built_in",
        text: "市盈率 18.2倍",
        evidence: [{ value: 18.24, unit: "plain" }],
        cited: true,
        // Without `倍` as a unit, `18.2` is still a bare number that matches plain 18.24,
        // so test an unsupported multiple token to confirm `倍` is NOT swallowed into the token text.
        expectedUnsupported: "19.5",
      },
    ];

    for (const c of checks) {
      const text = c.label === "finance_multiple_zh_not_built_in" ? "市盈率 19.5倍" : c.text;
      const bad = DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber(text, {
        evidence: c.evidence,
        cited: c.cited,
      });
      assertEqual(bad?.text ?? null, c.expectedUnsupported, c.label);
      parity.push(`${c.label}=${bad?.text ?? "OK"}`);
    }
  });

  // 3. Verify generic calendar periods & uppercase SI magnitude scales work out of the box.
  runCase("generic.comparator.calendar_periods_and_magnitude_scales", () => {
    assertEqual(
      DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber(
        "30 days, 12 个月, 4 quarters, 5 years, 2 周",
        { evidence: [], cited: false },
      ),
      null,
      "generic calendar periods exempt when uncited",
    );
    assertEqual(
      DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber("Over 30 days", {
        evidence: [],
        cited: true,
      })?.text ?? null,
      "30",
      "generic calendar period NOT exempt when cited",
    );
    assertEqual(
      DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber("Revenue reached 125.5M and 0.1255B.", {
        evidence: [{ value: 125_500_000, unit: "plain" }],
        cited: true,
      }),
      null,
      "uppercase M and B scales match plain evidence",
    );
    assertEqual(
      DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber("Revenue reached 125.5B.", {
        evidence: [{ value: 125_500_000, unit: "plain" }],
        cited: true,
      })?.text ?? null,
      "125.5B",
      "mismatched uppercase B scale rejected",
    );
    parity.push("generic_scales=OK");
  });

  // 4. Full-width/Unicode decimal digits (\p{Nd}); exponent notation is never interpreted and fails closed.
  runCase("generic.comparator.unicode_decimal_digits_and_exponent_notation", () => {
    const notationCases: readonly {
      readonly label: string;
      readonly text: string;
      readonly evidence: readonly EvidenceNumber[];
      readonly cited: boolean;
      readonly expected: string | null;
    }[] = [
      // Full-width digits & scientific notation without evidence.
      {
        label: "fullwidth_unsupported",
        text: "Revenue was ９９９ units.",
        evidence: [],
        cited: true,
        expected: "９９９",
      },
      {
        label: "exponent_1e6_unsupported",
        text: "Revenue was 1e6 units.",
        evidence: [],
        cited: true,
        expected: "1e6",
      },
      // Full-width decimals, signs, percent, and full-width scientific notation.
      {
        label: "fullwidth_percent_supported",
        text: "增长 １２．３％",
        evidence: [{ value: 12.34, unit: "percent" }],
        cited: true,
        expected: null,
      },
      {
        label: "fullwidth_percent_unsupported",
        text: "增长 １２．３５％",
        evidence: [{ value: 12.34, unit: "percent" }],
        cited: true,
        expected: "１２．３５％",
      },
      {
        label: "fullwidth_signed_mismatch",
        text: "变动 －５．２％",
        evidence: [{ value: 5.21, unit: "percent" }],
        cited: true,
        expected: "－５．２％",
      },
      {
        label: "fullwidth_exponent_unsupported",
        text: "Revenue was １ｅ６ units.",
        evidence: [],
        cited: true,
        expected: "１ｅ６",
      },
      {
        label: "fullwidth_exponent_matching_evidence_unsupported",
        text: "Revenue was １ｅ６ units.",
        evidence: [{ value: 1_000_000, unit: "plain" }],
        cited: true,
        expected: "１ｅ６",
      },
      // Other Unicode decimal digit scripts (\p{Nd}), including surrogate-pair math digits.
      {
        label: "arabic_indic_unsupported",
        text: "Revenue was ٩٩٩ units.",
        evidence: [],
        cited: true,
        expected: "٩٩٩",
      },
      {
        label: "arabic_indic_supported",
        text: "Revenue was ١٢٥٫٥M units.",
        evidence: [{ value: 125_500_000, unit: "plain" }],
        cited: true,
        expected: null,
      },
      {
        label: "devanagari_unsupported",
        text: "Revenue was ९९९ units.",
        evidence: [],
        cited: true,
        expected: "९९९",
      },
      {
        label: "thai_unsupported",
        text: "Revenue was ๙๙๙ units.",
        evidence: [],
        cited: true,
        expected: "๙๙๙",
      },
      {
        label: "math_bold_surrogate_unsupported",
        text: "Revenue was 𝟗𝟗𝟗 units.",
        evidence: [],
        cited: true,
        expected: "𝟗𝟗𝟗",
      },
      // Exponent notation is unsupported even when its value equals the evidence.
      {
        label: "exponent_1e6_matching_evidence_unsupported",
        text: "Revenue was 1e6 units.",
        evidence: [{ value: 1_000_000, unit: "plain" }],
        cited: true,
        expected: "1e6",
      },
      {
        label: "exponent_1E6_wrong_evidence",
        text: "Revenue was 1E6 units.",
        evidence: [{ value: 2_000_000, unit: "plain" }],
        cited: true,
        expected: "1E6",
      },
      {
        label: "exponent_decimal_matching_evidence_unsupported",
        text: "Revenue was 1.255e8 units.",
        evidence: [{ value: 125_500_000, unit: "plain" }],
        cited: true,
        expected: "1.255e8",
      },
      {
        label: "exponent_decimal_precision_mismatch",
        text: "Revenue was 1.255e8 units.",
        evidence: [{ value: 125_600_000, unit: "plain" }],
        cited: true,
        expected: "1.255e8",
      },
      {
        label: "exponent_negative_matching_evidence_unsupported",
        text: "Ratio was 1.5e-3 units.",
        evidence: [{ value: 0.00154, unit: "plain" }],
        cited: true,
        expected: "1.5e-3",
      },
      {
        label: "exponent_negative_unsupported",
        text: "Ratio was 1.5e-3 units.",
        evidence: [{ value: 0.002, unit: "plain" }],
        cited: true,
        expected: "1.5e-3",
      },
      {
        label: "exponent_signed_negative_matching_evidence_unsupported",
        text: "Delta was -2.5E+4 units.",
        evidence: [{ value: -25_000, unit: "plain" }],
        cited: true,
        expected: "-2.5E+4",
      },
      {
        // The scan has no leading-dot branch, so the flagged token omits the dot.
        label: "exponent_leading_decimal_matching_evidence_unsupported",
        text: "The yield was .5e-3 units.",
        evidence: [{ value: 0.005, unit: "plain" }],
        cited: true,
        expected: "5e-3",
      },
      {
        label: "exponent_signed_negative_sign_mismatch",
        text: "Delta was -2.5E+4 units.",
        evidence: [{ value: 25_000, unit: "plain" }],
        cited: true,
        expected: "-2.5E+4",
      },
      // Fail-closed extreme & malformed notations: never prose, never falsely matched.
      {
        label: "exponent_overflow_fails_closed",
        text: "Revenue was 1e999 units.",
        evidence: [{ value: 1_000_000, unit: "plain" }],
        cited: true,
        expected: "1e999",
      },
      {
        label: "exponent_underflow_fails_closed_against_zero",
        text: "Delta was 1e-500 units.",
        evidence: [{ value: 0, unit: "plain" }],
        cited: true,
        expected: "1e-500",
      },
      {
        label: "exponent_tiny_does_not_match_zero",
        text: "Delta was 1e-10 units.",
        evidence: [{ value: 0, unit: "plain" }],
        cited: true,
        expected: "1e-10",
      },
      {
        label: "exponent_zero_huge_fails_closed",
        text: "Delta was 0e1000 units.",
        evidence: [{ value: 125.5, unit: "plain" }],
        cited: true,
        expected: "0e1000",
      },
      {
        label: "exponent_year_like_not_exempt",
        text: "Figure 2025e0 units.",
        evidence: [],
        cited: true,
        expected: "2025e0",
      },
      {
        label: "exponent_comma_mantissa_fails_closed",
        text: "Revenue was 1,000e3 units.",
        evidence: [{ value: 1_000_000, unit: "plain" }],
        cited: true,
        expected: "1,000e3",
      },
      {
        label: "exponent_attached_to_word_not_identifier",
        text: "Revenue was 1e6units.",
        evidence: [],
        cited: true,
        expected: "1e6",
      },
      {
        label: "fullwidth_attached_to_word_not_identifier",
        text: "Revenue was ９９９units.",
        evidence: [],
        cited: true,
        expected: "９９９",
      },
    ];

    for (const tc of notationCases) {
      const bad = DEFAULT_NUMBER_COMPARATOR.findUnsupportedNumber(tc.text, {
        evidence: tc.evidence,
        cited: tc.cited,
      });
      assertEqual(bad?.text ?? null, tc.expected, tc.label);
      parity.push(`${tc.label}=${bad?.text ?? "OK"}`);
    }
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  return {
    passed,
    failed,
    results,
    parityFingerprint: parity.join("|"),
  };
}
