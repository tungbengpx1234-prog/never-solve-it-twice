import type { MatchQuality } from "../../shared/types.ts";

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "were",
  "are", "been", "being", "into", "when", "where", "what", "which", "who", "how",
  "why", "after", "before", "about", "over", "under", "between", "through", "during",
  "our", "your", "their", "they", "them", "she", "his", "her", "its", "not", "but",
  "can", "will", "just", "should", "could", "would", "also", "more", "some", "any",
  "all", "each", "only", "same", "than", "then", "now", "here", "there", "issue",
  "ticket", "customer", "user", "users", "getting", "seeing", "happening", "help",
  "please", "need", "error", "errors", "problem", "failed", "failing", "fail",
]);

// Domain synonym groups so cross-channel tickets (e.g. billing chat vs infra webhook alert)
// semantically match even when vocabulary differs.
const SYNONYM_GROUPS: string[][] = [
  ["3ds", "3ds2", "sca", "psd2", "challenge", "issuer", "visa", "mastercard", "checkout", "card", "eu"],
  ["timeout", "504", "gateway", "latency", "timed", "hanging", "hang"],
  ["webhook", "stripe", "invoice", "duplicate", "idempotency", "idempotent", "retry", "retries", "double", "credits", "billing"],
  ["saml", "sso", "okta", "clock", "skew", "ntp", "assertion", "notbefore", "idp", "login", "auth"],
  ["vat", "tax", "proration", "prorate", "reverse", "charge", "b2b", "upgrade", "eu", "invoice"],
  ["429", "ratelimit", "rate", "limit", "burst", "throttle", "throttling", "quota", "export", "bulk"],
];

const SYNONYM_MAP = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    const existing = SYNONYM_MAP.get(term) ?? [];
    SYNONYM_MAP.set(term, Array.from(new Set([...existing, ...group])));
  }
}

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, " ")
    .split(/\s+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ""))
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

export function expandSemanticTerms(tokens: string[]): Set<string> {
  const expanded = new Set<string>(tokens);
  for (const tok of tokens) {
    const syns = SYNONYM_MAP.get(tok);
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return expanded;
}

export interface ScoreDetail {
  score: number;
  raw_similarity_score: number;
  matched_terms: string[];
}

export function computeHybridScore(params: {
  query: string;
  queryIncidentClass?: string;
  docText: string;
  docIncidentClass: string;
  docTags: string[];
}): ScoreDetail {
  const qTokens = tokenize(params.query);
  const dTokens = tokenize(`${params.docText} ${params.docTags.join(" ")}`);

  if (qTokens.length === 0 || dTokens.length === 0) {
    return { score: 0, raw_similarity_score: 0, matched_terms: [] };
  }

  const qSet = new Set(qTokens);
  const dSet = new Set(dTokens);
  const qExpanded = expandSemanticTerms(qTokens);
  const dExpanded = expandSemanticTerms(dTokens);

  const exactMatches: string[] = [];
  for (const tok of qSet) {
    if (dSet.has(tok)) exactMatches.push(tok);
  }

  let semanticMatches = 0;
  for (const tok of qExpanded) {
    if (dExpanded.has(tok)) semanticMatches += 1;
  }

  // Keyword overlap (Jaccard-like recall weighted toward query coverage)
  const keywordScore = exactMatches.length / Math.max(1, Math.min(qSet.size, 8));
  // Semantic concept overlap
  const semanticScore = semanticMatches / Math.max(1, Math.min(qExpanded.size, 14));
  // Raw cosine-like proxy
  const rawSim = Math.min(0.99, Number((0.45 * keywordScore + 0.55 * semanticScore).toFixed(3)));

  // Entity/incident-class alignment boost (mirrors Meko's entity-aware hybrid reranking)
  const classesKnown = Boolean(params.queryIncidentClass && params.docIncidentClass);
  const sameClass = classesKnown && params.queryIncidentClass === params.docIncidentClass;
  const classBoost = sameClass ? 0.22 : 0;
  // Different incident classes must not cross-hit on generic overlap (e.g. "timeout"):
  // a webhook-duplicate ticket previously matched the 3DS memory at 0.73.
  const classMismatchPenalty = classesKnown && !sameClass ? 0.3 : 0;

  const combined = Math.min(0.98, Number(Math.max(0, rawSim * 0.85 + classBoost - classMismatchPenalty).toFixed(3)));

  return {
    score: combined,
    raw_similarity_score: rawSim,
    matched_terms: exactMatches.slice(0, 8),
  };
}

export function scoreToMatchQuality(topScore: number): MatchQuality {
  if (topScore >= 0.72) return "high";
  if (topScore >= 0.45) return "mid";
  return "low";
}
