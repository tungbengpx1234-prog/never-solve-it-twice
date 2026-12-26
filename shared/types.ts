export type AgentId = "triage-agent" | "billing-agent" | "infra-agent";

export type TicketChannel = "web-chat" | "slack-alert" | "api-webhook" | "email";

export type TicketStatus =
  | "awaiting_approval"
  | "resolved_from_memory"
  | "resolved_human_approved";

export type MemoryStatus = "active" | "superseded";

export type MekoMode = "cloud" | "local-d1";

export type MatchQuality = "high" | "mid" | "low";

export interface SkippedSupersededRef {
  memory_id: string;
  title: string;
  version: number;
  superseded_by_memory_id: string | null;
  supersede_reason: string | null;
  raw_score: number;
}

export interface TicketRecord {
  id: string;
  external_ref: string;
  title: string;
  description: string;
  channel: TicketChannel;
  customer_tier: string;
  incident_class: string;
  assigned_agent: AgentId;
  status: TicketStatus;
  meko_conversation_id: string;
  memory_hit: boolean;
  recalled_memory_id: string | null;
  recalled_memory_score: number | null;
  recalled_from_agent: AgentId | null;
  match_reasoning: string | null;
  skipped_superseded: SkippedSupersededRef[];
  draft_root_cause: string;
  draft_resolution: string;
  draft_guardrails: string;
  final_response: string;
  legacy_unmeasured_raw?: string | null;
  steps_taken: number | null;
  baseline_tokens: number | null;
  meko_tokens: number | null;
  latency_ms: number | null;
  approved_by: string | null;
  promoted_memory_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface DecisionTraceStep {
  id: string;
  ticket_id: string;
  step_index: number;
  agent_id: AgentId | "human-operator";
  action: string;
  meko_tool: string | null;
  reasoning: string;
  payload: Record<string, unknown>;
  tokens_used: number | null;
  latency_ms: number | null;
  created_at: string;
  legacy_unmeasured_raw?: string | null;
}

export interface SharedMemoryRecord {
  memory_id: string;
  datapack_id: string;
  incident_class: string;
  title: string;
  root_cause: string;
  verified_resolution: string;
  guardrails: string;
  raw_text: string;
  tags: string[];
  status: MemoryStatus;
  version: number;
  promoted: boolean;
  learned_by_agent: AgentId;
  approved_by: string;
  source_ticket_id: string;
  supersedes_memory_id: string | null;
  superseded_by_memory_id: string | null;
  supersede_reason: string | null;
  confidence: number;
  reuse_count: number;
  cross_agent_reuse_count: number;
  last_reused_by_agent: AgentId | null;
  created_at: string;
  updated_at: string;
}

export interface MekoMcpLogRecord {
  id: string;
  mode: MekoMode;
  rpc_method: string;
  tool_name: string;
  agent_id: string;
  conversation_id: string | null;
  datapack_id: string | null;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  is_error: boolean;
  latency_ms: number;
  created_at: string;
  measurement_status: "measured" | "invalid_unmeasured";
}

export interface ContextSearchHit {
  memory_id: string;
  score: number;
  raw_similarity_score: number;
  title: string;
  incident_class: string;
  root_cause: string;
  verified_resolution: string;
  guardrails: string;
  status: MemoryStatus;
  version: number;
  promoted: boolean;
  learned_by_agent: AgentId;
  approved_by: string;
  source_ticket_id: string;
  superseded_by_memory_id: string | null;
  supersede_reason: string | null;
  confidence: number;
  reuse_count: number;
  matched_terms: string[];
}

export interface ContextSearchResult {
  query: string;
  datapack_id: string;
  conversation_id: string;
  match_quality: MatchQuality;
  agent_hint: string;
  memory: ContextSearchHit[];
  knowledge_base: Array<{
    doc_id: string;
    title: string;
    excerpt: string;
    score: number;
    incident_class: string;
  }>;
  conversation: Array<{
    conversation_id: string;
    title: string;
    agent_id: string;
    score: number;
  }>;
}

export interface DeskMetrics {
  mode: MekoMode;
  datapack_id: string;
  meko_endpoint: string;
  total_tickets: number;
  cold_misses: number;
  memory_hits: number;
  awaiting_approval: number;
  active_memories: number;
  promoted_memories: number;
  superseded_memories: number;
  total_memory_reuses: number;
  cross_agent_reuses: number;
  memory_hit_rate_pct: number | null;
  memory_hit_rate_numerator: number;
  memory_hit_rate_denominator: number;
  repeat_escalation_rate_drop_pct: number | null;
  avg_steps_cold: number | null;
  avg_steps_hit: number | null;
  total_baseline_tokens: number | null;
  total_meko_tokens: number | null;
  tokens_saved: number | null;
  token_savings_pct: number | null;
  total_mcp_calls: number;
}

export interface DemoScenario {
  id: string;
  group: string;
  step_label: string;
  title: string;
  description: string;
  channel: TicketChannel;
  customer_tier: string;
  suggested_agent?: AgentId;
  hint: string;
}
