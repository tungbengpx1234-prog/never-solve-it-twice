-- Token counts, savings, agent step counts, and agent latencies are not measured yet.
-- Drop NOT NULL on those columns and clear previously hardcoded placeholder values.

CREATE TABLE tickets_unmeasured (
  id TEXT PRIMARY KEY,
  external_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  channel TEXT NOT NULL,
  customer_tier TEXT NOT NULL DEFAULT 'pro',
  incident_class TEXT NOT NULL,
  assigned_agent TEXT NOT NULL,
  status TEXT NOT NULL,
  meko_conversation_id TEXT NOT NULL,
  memory_hit INTEGER NOT NULL DEFAULT 0,
  recalled_memory_id TEXT,
  recalled_memory_score REAL,
  recalled_from_agent TEXT,
  match_reasoning TEXT,
  skipped_superseded_json TEXT NOT NULL DEFAULT '[]',
  draft_root_cause TEXT NOT NULL,
  draft_resolution TEXT NOT NULL,
  draft_guardrails TEXT NOT NULL,
  final_response TEXT NOT NULL,
  steps_taken INTEGER,
  baseline_tokens INTEGER,
  meko_tokens INTEGER,
  latency_ms INTEGER,
  approved_by TEXT,
  promoted_memory_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO tickets_unmeasured (
  id, external_ref, title, description, channel, customer_tier, incident_class,
  assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
  recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
  draft_root_cause, draft_resolution, draft_guardrails, final_response, steps_taken,
  baseline_tokens, meko_tokens, latency_ms, approved_by, promoted_memory_id,
  created_at, updated_at
)
SELECT
  id, external_ref, title, description, channel, customer_tier, incident_class,
  assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
  recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
  draft_root_cause, draft_resolution, draft_guardrails, final_response, NULL,
  NULL, NULL, NULL, approved_by, promoted_memory_id,
  created_at, updated_at
FROM tickets;

DROP TABLE tickets;
ALTER TABLE tickets_unmeasured RENAME TO tickets;

CREATE TABLE decision_traces_unmeasured (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  action TEXT NOT NULL,
  meko_tool TEXT,
  reasoning TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  tokens_used INTEGER,
  latency_ms INTEGER,
  created_at TEXT NOT NULL
);

INSERT INTO decision_traces_unmeasured (
  id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
  payload_json, tokens_used, latency_ms, created_at
)
SELECT
  id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
  payload_json, NULL, NULL, created_at
FROM decision_traces;

DROP TABLE decision_traces;
ALTER TABLE decision_traces_unmeasured RENAME TO decision_traces;
CREATE INDEX IF NOT EXISTS idx_traces_ticket ON decision_traces(ticket_id, step_index);
