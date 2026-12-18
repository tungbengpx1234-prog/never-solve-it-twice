-- Never Solve It Twice: D1 schema for Support Desk state + faithful Local D1 Meko Context Engine

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  external_ref TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  channel TEXT NOT NULL,
  customer_tier TEXT NOT NULL DEFAULT 'pro',
  incident_class TEXT NOT NULL,
  assigned_agent TEXT NOT NULL,
  status TEXT NOT NULL, -- 'awaiting_approval' | 'resolved_from_memory' | 'resolved_human_approved'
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
  steps_taken INTEGER NOT NULL,
  baseline_tokens INTEGER NOT NULL,
  meko_tokens INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  approved_by TEXT,
  promoted_memory_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS decision_traces (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  agent_id TEXT NOT NULL,
  action TEXT NOT NULL,
  meko_tool TEXT,
  reasoning TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  tokens_used INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traces_ticket ON decision_traces(ticket_id, step_index);

CREATE TABLE IF NOT EXISTS meko_conversations (
  conversation_id TEXT PRIMARY KEY,
  datapack_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  messages_json TEXT NOT NULL DEFAULT '[]',
  token_usage_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meko_memories (
  memory_id TEXT PRIMARY KEY,
  datapack_id TEXT NOT NULL,
  incident_class TEXT NOT NULL,
  title TEXT NOT NULL,
  root_cause TEXT NOT NULL,
  verified_resolution TEXT NOT NULL,
  guardrails TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'superseded'
  version INTEGER NOT NULL DEFAULT 1,
  promoted INTEGER NOT NULL DEFAULT 0, -- 0 = private, 1 = collective shared memory
  learned_by_agent TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  source_ticket_id TEXT NOT NULL,
  supersedes_memory_id TEXT,
  superseded_by_memory_id TEXT,
  supersede_reason TEXT,
  confidence REAL NOT NULL DEFAULT 0.95,
  reuse_count INTEGER NOT NULL DEFAULT 0,
  cross_agent_reuse_count INTEGER NOT NULL DEFAULT 0,
  last_reused_by_agent TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_class ON meko_memories(incident_class, status);

CREATE TABLE IF NOT EXISTS meko_mcp_logs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL, -- 'cloud' | 'local-d1'
  rpc_method TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  conversation_id TEXT,
  datapack_id TEXT,
  request_json TEXT NOT NULL,
  response_json TEXT NOT NULL,
  is_error INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_logs_created ON meko_mcp_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS meko_artifacts (
  content_hash TEXT PRIMARY KEY,
  datapack_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  content_text TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
