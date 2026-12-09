import type { EvidenceNumber } from "./types.ts";

export interface ExtractedNumberToken {
  readonly raw: string;
  readonly value: number;
  readonly decimals: number;
  readonly signed: boolean;
  readonly unit: "none" | "percent" | "multiple" | "scaled";
  readonly scale: number;
}

const SCALE_MAP: Readonly<Record<string, number>> = {
  K: 1e3,
  k: 1e3,
  M: 1e6,
  B: 1e9,
  T: 1e12,
  千: 1e3,
  万: 1e4,
  亿: 1e8,
  兆: 1e12,
};

const DATE_PATTERN = /\b\d{4}-\d{2}-\d{2}\b|\bQ[1-4]\s*20\d{2}\b|\bFY\s*20\d{2}\b/g;
const NUMBER_PATTERN = /([+-])?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(%|倍|[xX]|[KkMBT千亿万兆])?/g;

function normalizeCodeDigits(code: string): string {
  const match = code.match(/\d+/);
  return match ? match[0].replace(/^0+/, "") : "";
}

/** Extracts numeric tokens from narrative/title text, exempting ISO dates and snapshot subject codes. */
export function extractNumbersFromText(
  text: string,
  subjectCodes: readonly string[] = [],
): ExtractedNumberToken[] {
  let scrubbed = text.replace(DATE_PATTERN, " ");
  for (const code of subjectCodes) {
    if (!code) continue;
    scrubbed = scrubbed.split(code).join(" ");
  }
  const exemptDigits = new Set(subjectCodes.map(normalizeCodeDigits).filter((d) => d.length > 0));

  const tokens: ExtractedNumberToken[] = [];
  NUMBER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NUMBER_PATTERN.exec(scrubbed)) !== null) {
    const sign = match[1];
    const intPart = match[2]!.replaceAll(",", "");
    const fracPart = match[3] ?? "";
    const unitRaw = match[4];
    const numericStr = fracPart ? `${intPart}.${fracPart}` : intPart;
    const rawValue = Number(numericStr);
    if (!Number.isFinite(rawValue)) continue;

    if (!sign && !fracPart && !unitRaw && exemptDigits.has(intPart.replace(/^0+/, ""))) {
      continue;
    }

    const signedValue = sign === "-" ? -rawValue : rawValue;
    let unit: ExtractedNumberToken["unit"] = "none";
    let scale = 1;
    if (unitRaw === "%") {
      unit = "percent";
    } else if (unitRaw === "倍" || unitRaw === "x" || unitRaw === "X") {
      unit = "multiple";
    } else if (unitRaw && SCALE_MAP[unitRaw] !== undefined) {
      unit = "scaled";
      scale = SCALE_MAP[unitRaw]!;
    }

    tokens.push({
      raw: match[0],
      value: signedValue,
      decimals: fracPart.length,
      signed: sign === "+" || sign === "-",
      unit,
      scale,
    });
  }
  return tokens;
}

function evidenceMatchesToken(token: ExtractedNumberToken, evidence: EvidenceNumber): boolean {
  const candidates: number[] = [];
  switch (token.unit) {
    case "percent":
      if (evidence.unit === "percent") candidates.push(evidence.value);
      else if (evidence.unit === "ratio") candidates.push(evidence.value * 100);
      break;
    case "multiple":
      if (evidence.unit === "plain") candidates.push(evidence.value);
      break;
    case "scaled":
      if (evidence.unit === "plain") {
        candidates.push(evidence.value / token.scale);
        // Also allow comparing directly when evidence is already stored in the scaled unit.
        candidates.push(evidence.value);
      }
      break;
    case "none":
      if (evidence.unit === "plain" || evidence.unit === "percent") candidates.push(evidence.value);
      break;
  }
  const tolerance = 0.5 * 10 ** -token.decimals;
  return candidates.some((candidate) => {
    const compared = token.signed ? candidate : Math.abs(candidate);
    const target = token.signed ? token.value : Math.abs(token.value);
    return Math.abs(compared - target) <= tolerance + 1e-9 * Math.max(1, Math.abs(target));
  });
}

/** Returns the first numeric token in `text` not backed by `evidence`, or null if all are supported. */
export function findUnsupportedNumber(
  text: string,
  evidence: readonly EvidenceNumber[],
  subjectCodes: readonly string[] = [],
): ExtractedNumberToken | null {
  for (const token of extractNumbersFromText(text, subjectCodes)) {
    if (!evidence.some((ev) => evidenceMatchesToken(token, ev))) {
      return token;
    }
  }
  return null;
}
