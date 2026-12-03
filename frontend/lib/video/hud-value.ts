import type { HudOcrValue } from "./hudReader";

const MAX_SPEED = 400;

export function parseOcrValue(
  rawText: string,
  confidence: number,
  type: "gear" | "speed",
  minimumConfidence: number
): HudOcrValue {
  const cleaned = rawText.trim();

  const validFormat =
    type === "gear"
      ? /^[0-8]$/.test(cleaned)
      : /^\d{1,3}$/.test(cleaned);

  const number = validFormat
    ? Number(cleaned)
    : NaN;

  const validRange =
    type === "gear"
      ? number >= 0 && number <= 8
      : number >= 0 &&
        number <= MAX_SPEED;

  const safeConfidence =
    Number.isFinite(confidence)
      ? Math.max(
          0,
          Math.min(100, confidence)
        )
      : 0;

  // A velocidade participa da votacao
  // mesmo se a confianca individual for
  // baixa. A aceitacao ocorre depois.
  const confidenceAccepted =
    type === "speed" ||
    safeConfidence >= minimumConfidence;

  const valid =
    Number.isInteger(number) &&
    validRange &&
    confidenceAccepted;

  return {
    value: valid ? number : null,
    confidence: safeConfidence,
    rawText,
  };
}
