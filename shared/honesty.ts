const LEGACY_CLAIM_RE =
  /solved in 1 step|resolved in 1 step|saved\s+[\d,]+\s+tokens|\b93%|\b15220\b|\b16,?400\b|\b1,?180\b|\b3,?420\b|0 repeat human work/i;

export function containsLegacyUnmeasuredClaim(text: string): boolean {
  return LEGACY_CLAIM_RE.test(text);
}

export function sanitizeDisplayText(text: string): string {
  return text
    .replace(/Solved in 1 step from/gi, "Solved from")
    .replace(/Resolved in 1 step without human escalation\.\s*/gi, "Resolved from shared memory without human escalation. ")
    .replace(/Resolved in 1 step/gi, "Resolved")
    .replace(/\s*Saved\s+[\d,]+\s+tokens\s+\(\d+%\)\s+vs context-stuffing baseline\.?/gi, " Token savings are not measured yet.")
    .replace(/\s*Saved\s+[\d,]+\s+tokens\.?/gi, "")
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
