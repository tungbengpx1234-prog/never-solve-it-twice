// Hardcoded token figures from the old unmeasured demo (baseline 16400, hit 1180,
// cold 3420, and the 15220 = 16400 - 1180 "saved" figure). Only these identify a
// bare "Saved N tokens" phrase as a legacy fake claim.
const LEGACY_DEMO_TOKEN_COUNT = String.raw`(?:15,?220|16,?400|1,?180|3,?420)`;

const LEGACY_CLAIM_RE = new RegExp(
  String.raw`solved in 1 step|resolved in 1 step|saved\s+${LEGACY_DEMO_TOKEN_COUNT}\s+tokens|\b93%|\b15220\b|\b16,?400\b|\b1,?180\b|\b3,?420\b|0 repeat human work`,
  "i"
);

export function containsLegacyUnmeasuredClaim(text: string): boolean {
  return LEGACY_CLAIM_RE.test(text);
}

export function sanitizeDisplayText(text: string): string {
  return text
    .replace(/Solved in 1 step from/gi, "Solved from")
    .replace(/Resolved in 1 step without human escalation\.\s*/gi, "Resolved from shared memory without human escalation. ")
    .replace(/Resolved in 1 step/gi, "Resolved")
    // Legacy demo template: "Saved 15220 tokens (93%) vs context-stuffing baseline."
    // The "vs context-stuffing baseline" clause identifies the old unmeasured template.
    .replace(/\s*Saved\s+[\d,]+\s+tokens\s+\(\d+%\)\s+vs context-stuffing baseline\.?/gi, " Token savings are not measured yet.")
    // A bare "Saved N tokens" is only stripped when N is a known legacy demo figure.
    // Operator-approved diagnostic text such as "Saved 275 tokens" is preserved.
    .replace(new RegExp(String.raw`\s*Saved\s+${LEGACY_DEMO_TOKEN_COUNT}\s+tokens\b\.?\s*`, "gi"), " ")
    .replace(/\s*[—-]\s*0 repeat human work\.?/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

const UNMEASURED_PAYLOAD_KEYS = new Set([
  "tokens_saved",
  "baseline_tokens",
  "meko_tokens",
  "token_savings_pct",
  "input_tokens",
  "output_tokens",
  "total_tokens",
]);

export function sanitizeTracePayload(payload: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (UNMEASURED_PAYLOAD_KEYS.has(key)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}

export function isLegacyUnmeasuredTokenLog(toolName: string): boolean {
  return toolName === "track_token_usage";
}
