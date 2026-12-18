import type {
  AgentId,
  ContextSearchHit,
  ContextSearchResult,
  SharedMemoryRecord,
} from "../../shared/types.ts";
import { SYNTHETIC_KB_DOCS } from "../agents/scenarios.ts";
import { computeHybridScore, scoreToMatchQuality } from "./scoring.ts";

export interface MekoEngine {
  readonly mode: "cloud" | "local-d1";
  readonly datapackId: string;
  readonly endpoint: string;

  conversationCreate(args: {
    agent_id: AgentId;
    session_id: string;
    title: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ conversation_id: string; datapack_id: string; deduplicated: boolean }>;

  contextSearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
    include_superseded?: boolean;
  }): Promise<ContextSearchResult>;

  memorySearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
  }): Promise<{ results: ContextSearchHit[] }>;

  memoryAdd(args: {
    conversation_id: string;
    agent_id: AgentId;
    incident_class: string;
    title: string;
    root_cause: string;
    verified_resolution: string;
    guardrails: string;
    tags: string[];
    approved_by: string;
    source_ticket_id: string;
    version?: number;
    supersedes_memory_id?: string | null;
  }): Promise<{ memory_id: string; memory: SharedMemoryRecord }>;

  memoryPromote(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_ids: string[];
  }): Promise<{ promoted_ids: string[]; destination: "collective_memory" }>;

  memoryUpdate(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_id: string;
    status: "active" | "superseded";
    superseded_by_memory_id?: string;
    supersede_reason?: string;
    text?: string;
  }): Promise<{ memory_id: string; status: string }>;

  memoryGetAll(args: {
    conversation_id?: string;
    agent_id?: AgentId;
    promoted_only?: boolean;
  }): Promise<{ memories: SharedMemoryRecord[]; total: number }>;

  conversationAddMessage(args: {
    conversation_id: string;
    agent_id: AgentId;
    input: string;
    output: string;
    reasoning: string;
    plan: string[];
    metadata?: Record<string, unknown>;
  }): Promise<{ message_id: string; conversation_id: string }>;

  trackTokenUsage(args: {
    conversation_id: string;
    agent_id: AgentId;
    name: string;
    input_tokens: number;
    output_tokens: number;
    model: string;
  }): Promise<{ tracked: boolean; total_tokens: number }>;

  artifactPut(args: {
    conversation_id: string;
    agent_id: AgentId;
    filename: string;
    content_type: string;
    content_text: string;
  }): Promise<{ content_hash: string; filename: string }>;

  selflearningStatus(args: {
    conversation_id?: string;
    agent_id?: AgentId;
  }): Promise<{
    datapack_id: string;
    high_band_pct: number;
    low_band_queries: Array<{ query: string; incident_class: string; top_score: number }>;
    todos: Array<{ id: string; kind: string; summary: string }>;
  }>;

  recordMemoryReuse(args: {
    memory_id: string;
    reused_by_agent: AgentId;
  }): Promise<void>;
}

export function rowToMemory(row: Record<string, unknown>): SharedMemoryRecord {
  return {
    memory_id: String(row.memory_id),
    datapack_id: String(row.datapack_id),
    incident_class: String(row.incident_class),
    title: String(row.title),
    root_cause: String(row.root_cause),
    verified_resolution: String(row.verified_resolution),
    guardrails: String(row.guardrails),
    raw_text: String(row.raw_text),
    tags: JSON.parse(String(row.tags_json || "[]")) as string[],
    status: (row.status === "superseded" ? "superseded" : "active"),
    version: Number(row.version ?? 1),
    promoted: Number(row.promoted ?? 0) === 1,
    learned_by_agent: String(row.learned_by_agent) as AgentId,
    approved_by: String(row.approved_by),
    source_ticket_id: String(row.source_ticket_id),
    supersedes_memory_id: row.supersedes_memory_id ? String(row.supersedes_memory_id) : null,
    superseded_by_memory_id: row.superseded_by_memory_id ? String(row.superseded_by_memory_id) : null,
    supersede_reason: row.supersede_reason ? String(row.supersede_reason) : null,
    confidence: Number(row.confidence ?? 0.95),
    reuse_count: Number(row.reuse_count ?? 0),
    cross_agent_reuse_count: Number(row.cross_agent_reuse_count ?? 0),
    last_reused_by_agent: row.last_reused_by_agent ? (String(row.last_reused_by_agent) as AgentId) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function formatStructuredMemoryText(input: {
  incident_class: string;
  title: string;
  root_cause: string;
  verified_resolution: string;
  guardrails: string;
  learned_by_agent: string;
  approved_by: string;
  source_ticket_id: string;
  version: number;
  status: string;
  superseded_by_memory_id?: string | null;
  supersede_reason?: string | null;
}): string {
  const lines = [
    `[INCIDENT_CLASS: ${input.incident_class}] [STATUS: ${input.status.toUpperCase()}] [VERSION: v${input.version}]`,
    `Title: ${input.title}`,
    `Root Cause: ${input.root_cause}`,
    `Verified Resolution: ${input.verified_resolution}`,
    `Guardrails: ${input.guardrails}`,
    `Provenance: learned_by=${input.learned_by_agent} | approved_by=${input.approved_by} | ticket=${input.source_ticket_id}`,
  ];
  if (input.status === "superseded") {
    lines.push(
      `SUPERSEDED: replaced_by=${input.superseded_by_memory_id ?? "newer_version"} | reason=${input.supersede_reason ?? "updated fix"}`
    );
  }
  return lines.join("\n");
}

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export class LocalD1MekoEngine implements MekoEngine {
  readonly mode = "local-d1" as const;
  readonly datapackId: string;
  readonly endpoint = "local://d1-meko-context-engine";
  private readonly db: D1Database;

  constructor(db: D1Database, datapackId = "dp-support-collective") {
    this.db = db;
    this.datapackId = datapackId;
  }

  async conversationCreate(args: {
    agent_id: AgentId;
    session_id: string;
    title: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ conversation_id: string; datapack_id: string; deduplicated: boolean }> {
    const existing = await this.db
      .prepare("SELECT conversation_id FROM meko_conversations WHERE session_id = ? AND datapack_id = ? LIMIT 1")
      .bind(args.session_id, this.datapackId)
      .first<{ conversation_id: string }>();

    if (existing) {
      return {
        conversation_id: existing.conversation_id,
        datapack_id: this.datapackId,
        deduplicated: true,
      };
    }

    const convId = `conv_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    await this.db
      .prepare(
        "INSERT INTO meko_conversations (conversation_id, datapack_id, agent_id, session_id, title, messages_json, token_usage_json, created_at) VALUES (?, ?, ?, ?, ?, '[]', '[]', ?)"
      )
      .bind(convId, this.datapackId, args.agent_id, args.session_id, args.title, now)
      .run();

    return { conversation_id: convId, datapack_id: this.datapackId, deduplicated: false };
  }

  async memorySearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
  }): Promise<{ results: ContextSearchHit[] }> {
    const rows = await this.db
      .prepare("SELECT * FROM meko_memories WHERE datapack_id = ? ORDER BY updated_at DESC")
      .bind(this.datapackId)
      .all<Record<string, unknown>>();

    const limit = args.limit ?? 8;
    const scored: ContextSearchHit[] = [];

    for (const raw of rows.results) {
      const m = rowToMemory(raw);
      const detail = computeHybridScore({
        query: args.query,
        queryIncidentClass: args.incident_class,
        docText: `${m.title} ${m.root_cause} ${m.verified_resolution} ${m.guardrails}`,
        docIncidentClass: m.incident_class,
        docTags: m.tags,
      });

      if (detail.score >= 0.28) {
        scored.push({
          memory_id: m.memory_id,
          score: detail.score,
          raw_similarity_score: detail.raw_similarity_score,
          title: m.title,
          incident_class: m.incident_class,
          root_cause: m.root_cause,
          verified_resolution: m.verified_resolution,
          guardrails: m.guardrails,
          status: m.status,
          version: m.version,
          promoted: m.promoted,
          learned_by_agent: m.learned_by_agent,
          approved_by: m.approved_by,
          source_ticket_id: m.source_ticket_id,
          superseded_by_memory_id: m.superseded_by_memory_id,
          supersede_reason: m.supersede_reason,
          confidence: m.confidence,
          reuse_count: m.reuse_count,
          matched_terms: detail.matched_terms,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return { results: scored.slice(0, limit) };
  }

  async contextSearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
    include_superseded?: boolean;
  }): Promise<ContextSearchResult> {
    const { results: memHits } = await this.memorySearch(args);

    const kbHits = SYNTHETIC_KB_DOCS.map((doc) => {
      const detail = computeHybridScore({
        query: args.query,
        queryIncidentClass: args.incident_class,
        docText: `${doc.title} ${doc.excerpt}`,
        docIncidentClass: doc.incident_class,
        docTags: doc.tags,
      });
      return {
        doc_id: doc.doc_id,
        title: doc.title,
        excerpt: doc.excerpt,
        score: detail.score,
        incident_class: doc.incident_class,
      };
    })
      .filter((d) => d.score >= 0.3)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const convRows = await this.db
      .prepare("SELECT conversation_id, title, agent_id FROM meko_conversations WHERE datapack_id = ? AND conversation_id != ? ORDER BY created_at DESC LIMIT 15")
      .bind(this.datapackId, args.conversation_id)
      .all<{ conversation_id: string; title: string; agent_id: string }>();

    const convHits = convRows.results
      .map((c) => {
        const detail = computeHybridScore({
          query: args.query,
          docText: c.title,
          docIncidentClass: "",
          docTags: [],
        });
        return {
          conversation_id: c.conversation_id,
          title: c.title,
          agent_id: c.agent_id,
          score: detail.score,
        };
      })
      .filter((c) => c.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const activeTop = memHits.find((h) => h.status === "active" && h.promoted);
    const topScore = Math.max(activeTop?.score ?? 0, kbHits[0]?.score ?? 0);
    const matchQuality = scoreToMatchQuality(topScore);

    let agentHint = "No verified shared fix found in collective memory; diagnose and escalate for human approval.";
    if (activeTop && activeTop.score >= 0.62) {
      agentHint = `High-confidence collective memory hit (${activeTop.memory_id}, v${activeTop.version}, score ${activeTop.score.toFixed(2)}) learned by ${activeTop.learned_by_agent}. Apply verified fix directly.`;
    } else if (memHits.some((h) => h.status === "superseded")) {
      agentHint = "Only superseded workaround(s) matched; do not reuse stale fixes.";
    }

    return {
      query: args.query,
      datapack_id: this.datapackId,
      conversation_id: args.conversation_id,
      match_quality: matchQuality,
      agent_hint: agentHint,
      memory: memHits,
      knowledge_base: kbHits,
      conversation: convHits,
    };
  }

  async memoryAdd(args: {
    conversation_id: string;
    agent_id: AgentId;
    incident_class: string;
    title: string;
    root_cause: string;
    verified_resolution: string;
    guardrails: string;
    tags: string[];
    approved_by: string;
    source_ticket_id: string;
    version?: number;
    supersedes_memory_id?: string | null;
    /** Optional explicit id (used by the cloud engine to mirror the Meko Cloud memory UUID). */
    memory_id?: string;
  }): Promise<{ memory_id: string; memory: SharedMemoryRecord }> {
    const memoryId = args.memory_id ?? `mem_${crypto.randomUUID().slice(0, 12)}`;
    const version = args.version ?? 1;
    const now = new Date().toISOString();
    const rawText = formatStructuredMemoryText({
      incident_class: args.incident_class,
      title: args.title,
      root_cause: args.root_cause,
      verified_resolution: args.verified_resolution,
      guardrails: args.guardrails,
      learned_by_agent: args.agent_id,
      approved_by: args.approved_by,
      source_ticket_id: args.source_ticket_id,
      version,
      status: "active",
    });

    await this.db
      .prepare(
        `INSERT INTO meko_memories (
          memory_id, datapack_id, incident_class, title, root_cause, verified_resolution,
          guardrails, raw_text, tags_json, status, version, promoted, learned_by_agent,
          approved_by, source_ticket_id, supersedes_memory_id, superseded_by_memory_id,
          supersede_reason, confidence, reuse_count, cross_agent_reuse_count, last_reused_by_agent,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?, NULL, NULL, 0.96, 0, 0, NULL, ?, ?)`
      )
      .bind(
        memoryId,
        this.datapackId,
        args.incident_class,
        args.title,
        args.root_cause,
        args.verified_resolution,
        args.guardrails,
        rawText,
        JSON.stringify(args.tags),
        version,
        args.agent_id,
        args.approved_by,
        args.source_ticket_id,
        args.supersedes_memory_id ?? null,
        now,
        now
      )
      .run();

    const row = await this.db
      .prepare("SELECT * FROM meko_memories WHERE memory_id = ?")
      .bind(memoryId)
      .first<Record<string, unknown>>();

    return { memory_id: memoryId, memory: rowToMemory(row!) };
  }

  async memoryPromote(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_ids: string[];
  }): Promise<{ promoted_ids: string[]; destination: "collective_memory" }> {
    const now = new Date().toISOString();
    for (const id of args.memory_ids) {
      await this.db
        .prepare("UPDATE meko_memories SET promoted = 1, updated_at = ? WHERE memory_id = ? AND datapack_id = ?")
        .bind(now, id, this.datapackId)
        .run();
    }
    return { promoted_ids: args.memory_ids, destination: "collective_memory" };
  }

  async memoryUpdate(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_id: string;
    status: "active" | "superseded";
    superseded_by_memory_id?: string;
    supersede_reason?: string;
    text?: string;
  }): Promise<{ memory_id: string; status: string }> {
    const now = new Date().toISOString();
    const existing = await this.db
      .prepare("SELECT * FROM meko_memories WHERE memory_id = ?")
      .bind(args.memory_id)
      .first<Record<string, unknown>>();

    if (!existing) {
      throw new Error(`Memory ${args.memory_id} not found`);
    }
    const m = rowToMemory(existing);
    const updatedRaw =
      args.text ??
      formatStructuredMemoryText({
        incident_class: m.incident_class,
        title: m.title,
        root_cause: m.root_cause,
        verified_resolution: m.verified_resolution,
        guardrails: m.guardrails,
        learned_by_agent: m.learned_by_agent,
        approved_by: m.approved_by,
        source_ticket_id: m.source_ticket_id,
        version: m.version,
        status: args.status,
        superseded_by_memory_id: args.superseded_by_memory_id ?? m.superseded_by_memory_id,
        supersede_reason: args.supersede_reason ?? m.supersede_reason,
      });

    await this.db
      .prepare(
        "UPDATE meko_memories SET status = ?, superseded_by_memory_id = ?, supersede_reason = ?, raw_text = ?, updated_at = ? WHERE memory_id = ?"
      )
      .bind(
        args.status,
        args.superseded_by_memory_id ?? null,
        args.supersede_reason ?? null,
        updatedRaw,
        now,
        args.memory_id
      )
      .run();

    return { memory_id: args.memory_id, status: args.status };
  }

  async memoryGetAll(args: {
    conversation_id?: string;
    agent_id?: AgentId;
    promoted_only?: boolean;
  }): Promise<{ memories: SharedMemoryRecord[]; total: number }> {
    const sql = args.promoted_only
      ? "SELECT * FROM meko_memories WHERE datapack_id = ? AND promoted = 1 ORDER BY updated_at DESC"
      : "SELECT * FROM meko_memories WHERE datapack_id = ? ORDER BY updated_at DESC";
    const rows = await this.db.prepare(sql).bind(this.datapackId).all<Record<string, unknown>>();
    const memories = rows.results.map(rowToMemory);
    return { memories, total: memories.length };
  }

  async conversationAddMessage(args: {
    conversation_id: string;
    agent_id: AgentId;
    input: string;
    output: string;
    reasoning: string;
    plan: string[];
    metadata?: Record<string, unknown>;
  }): Promise<{ message_id: string; conversation_id: string }> {
    const msgId = `msg_${crypto.randomUUID().slice(0, 10)}`;
    const row = await this.db
      .prepare("SELECT messages_json FROM meko_conversations WHERE conversation_id = ?")
      .bind(args.conversation_id)
      .first<{ messages_json: string }>();
    const messages = row ? (JSON.parse(row.messages_json) as unknown[]) : [];
    messages.push({
      message_id: msgId,
      agent_id: args.agent_id,
      input: args.input,
      output: args.output,
      reasoning: args.reasoning,
      plan: args.plan,
      metadata: args.metadata ?? {},
      at: new Date().toISOString(),
    });
    await this.db
      .prepare("UPDATE meko_conversations SET messages_json = ? WHERE conversation_id = ?")
      .bind(JSON.stringify(messages), args.conversation_id)
      .run();
    return { message_id: msgId, conversation_id: args.conversation_id };
  }

  async trackTokenUsage(args: {
    conversation_id: string;
    agent_id: AgentId;
    name: string;
    input_tokens: number;
    output_tokens: number;
    model: string;
  }): Promise<{ tracked: boolean; total_tokens: number }> {
    const total = args.input_tokens + args.output_tokens;
    const row = await this.db
      .prepare("SELECT token_usage_json FROM meko_conversations WHERE conversation_id = ?")
      .bind(args.conversation_id)
      .first<{ token_usage_json: string }>();
    const list = row ? (JSON.parse(row.token_usage_json) as unknown[]) : [];
    list.push({
      agent_id: args.agent_id,
      name: args.name,
      input_tokens: args.input_tokens,
      output_tokens: args.output_tokens,
      total_tokens: total,
      model: args.model,
      at: new Date().toISOString(),
    });
    await this.db
      .prepare("UPDATE meko_conversations SET token_usage_json = ? WHERE conversation_id = ?")
      .bind(JSON.stringify(list), args.conversation_id)
      .run();
    return { tracked: true, total_tokens: total };
  }

  async artifactPut(args: {
    conversation_id: string;
    agent_id: AgentId;
    filename: string;
    content_type: string;
    content_text: string;
  }): Promise<{ content_hash: string; filename: string }> {
    const hash = await sha256Hex(args.content_text);
    const now = new Date().toISOString();
    await this.db
      .prepare(
        "INSERT OR REPLACE INTO meko_artifacts (content_hash, datapack_id, filename, content_type, content_text, agent_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(hash, this.datapackId, args.filename, args.content_type, args.content_text, args.agent_id, now)
      .run();
    return { content_hash: hash, filename: args.filename };
  }

  async selflearningStatus(): Promise<{
    datapack_id: string;
    high_band_pct: number;
    low_band_queries: Array<{ query: string; incident_class: string; top_score: number }>;
    todos: Array<{ id: string; kind: string; summary: string }>;
  }> {
    const tickets = await this.db
      .prepare("SELECT title, incident_class, memory_hit, recalled_memory_score FROM tickets ORDER BY created_at DESC LIMIT 30")
      .all<{ title: string; incident_class: string; memory_hit: number; recalled_memory_score: number | null }>();

    const total = tickets.results.length;
    const hits = tickets.results.filter((t) => t.memory_hit === 1).length;
    const lowQueries = tickets.results
      .filter((t) => t.memory_hit === 0)
      .slice(0, 4)
      .map((t) => ({
        query: t.title,
        incident_class: t.incident_class,
        top_score: Number((t.recalled_memory_score ?? 0.18).toFixed(2)),
      }));

    const todos = lowQueries.map((q, idx) => ({
      id: `todo_${idx + 1}`,
      kind: "add_context",
      summary: `Approve & promote verified fix for "${q.query}" (${q.incident_class})`,
    }));

    return {
      datapack_id: this.datapackId,
      high_band_pct: total > 0 ? Math.round((hits / total) * 100) : 0,
      low_band_queries: lowQueries,
      todos,
    };
  }

  async recordMemoryReuse(args: { memory_id: string; reused_by_agent: AgentId }): Promise<void> {
    const existing = await this.db
      .prepare("SELECT learned_by_agent, reuse_count, cross_agent_reuse_count FROM meko_memories WHERE memory_id = ?")
      .bind(args.memory_id)
      .first<{ learned_by_agent: string; reuse_count: number; cross_agent_reuse_count: number }>();
    if (!existing) return;
    const isCrossAgent = existing.learned_by_agent !== args.reused_by_agent;
    const now = new Date().toISOString();
    await this.db
      .prepare(
        "UPDATE meko_memories SET reuse_count = ?, cross_agent_reuse_count = ?, last_reused_by_agent = ?, updated_at = ? WHERE memory_id = ?"
      )
      .bind(
        existing.reuse_count + 1,
        existing.cross_agent_reuse_count + (isCrossAgent ? 1 : 0),
        args.reused_by_agent,
        now,
        args.memory_id
      )
      .run();
  }
}
