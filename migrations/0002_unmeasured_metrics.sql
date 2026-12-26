-- Token counts, savings, agent step counts, and agent latencies are not measured yet.
-- Drop NOT NULL on those columns, clear placeholder numbers, and stop serving
-- legacy hardcoded claim text as if it were a real measurement.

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
  updated_at TEXT NOT NULL,
  legacy_unmeasured_raw TEXT
);

INSERT INTO tickets_unmeasured (
  id, external_ref, title, description, channel, customer_tier, incident_class,
  assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
  recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
  draft_root_cause, draft_resolution, draft_guardrails, final_response, steps_taken,
  baseline_tokens, meko_tokens, latency_ms, approved_by, promoted_memory_id,
  created_at, updated_at, legacy_unmeasured_raw
)
SELECT
  id, external_ref, title, description, channel, customer_tier, incident_class,
  assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
  recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
  draft_root_cause, draft_resolution, draft_guardrails, final_response, NULL,
  NULL, NULL, NULL, approved_by, promoted_memory_id,
  created_at, updated_at,
  json_object(
    'final_response', final_response,
    'steps_taken', steps_taken,
    'baseline_tokens', baseline_tokens,
    'meko_tokens', meko_tokens,
    'latency_ms', latency_ms
  )
FROM tickets;

UPDATE tickets_unmeasured
SET final_response = REPLACE(REPLACE(REPLACE(final_response,
  'Solved in 1 step from', 'Solved from'),
  ' — 0 repeat human work.', '.'),
  ' — 0 repeat human work', '');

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
  created_at TEXT NOT NULL,
  legacy_unmeasured_raw TEXT
);

INSERT INTO decision_traces_unmeasured (
  id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
  payload_json, tokens_used, latency_ms, created_at, legacy_unmeasured_raw
)
SELECT
  id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
  payload_json, NULL, NULL, created_at,
  json_object(
    'reasoning', reasoning,
    'payload_json', payload_json,
    'tokens_used', tokens_used,
    'latency_ms', latency_ms
  )
FROM decision_traces;

UPDATE decision_traces_unmeasured
SET reasoning = 'Resolved from shared memory without human escalation. Token savings are not measured yet.'
WHERE reasoning LIKE '%Saved % tokens (%';

UPDATE decision_traces_unmeasured
SET reasoning = REPLACE(reasoning, 'Resolved in 1 step', 'Resolved')
WHERE reasoning LIKE '%Resolved in 1 step%';

UPDATE decision_traces_unmeasured
SET payload_json = json_remove(payload_json, '$.tokens_saved')
WHERE json_extract(payload_json, '$.tokens_saved') IS NOT NULL;

DROP TABLE decision_traces;
ALTER TABLE decision_traces_unmeasured RENAME TO decision_traces;
CREATE INDEX IF NOT EXISTS idx_traces_ticket ON decision_traces(ticket_id, step_index);

ALTER TABLE meko_mcp_logs ADD COLUMN measurement_status TEXT NOT NULL DEFAULT 'measured';
UPDATE meko_mcp_logs
SET measurement_status = 'invalid_unmeasured'
WHERE tool_name = 'track_token_usage';
