import type {
  AgentId,
  ContextSearchHit,
  ContextSearchResult,
  SharedMemoryRecord,
} from "../../shared/types.ts";
import { LocalD1MekoEngine, formatStructuredMemoryText, type MekoEngine } from "./local-d1.ts";
import { MekoMcpProtocolClient } from "./protocol.ts";

/**
 * Live Meko Cloud MCP Provider.
 *
 * Calls the real Meko Cloud Streamable HTTP MCP endpoint (https://mcp.mekodata.ai/mcp)
 * with Bearer PAT auth (MEKO_API_KEY) and threads conversation_id + datapack_id
 * through every datapack-scoped tool call.
 *
 * Mirrors structured provenance metadata into D1 so UI inspection, supersede links,
 * and reuse counters stay consistent across requests.
 */
export class MekoCloudEngine implements MekoEngine {
  readonly mode = "cloud" as const;
  readonly datapackId: string;
  readonly endpoint: string;
  private readonly mcp: MekoMcpProtocolClient;
  private readonly mirror: LocalD1MekoEngine;

  constructor(options: {
    db: D1Database;
    apiKey: string;
    endpoint: string;
    datapackId: string;
  }) {
    this.endpoint = options.endpoint;
    this.datapackId = options.datapackId;
    this.mcp = new MekoMcpProtocolClient({
      serverUrl: options.endpoint,
      apiKey: options.apiKey,
    });
    this.mirror = new LocalD1MekoEngine(options.db, options.datapackId);
  }

  async conversationCreate(args: {
    agent_id: AgentId;
    session_id: string;
    title: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ conversation_id: string; datapack_id: string; deduplicated: boolean }> {
    const res = (await this.mcp.callTool("conversation_create", {
      agent_id: args.agent_id,
      session_id: args.session_id,
      datapack_id: this.datapackId,
      title: args.title,
      metadata: args.metadata ?? {},
    })) as Record<string, unknown>;

    const convId = String(res.conversation_id ?? res.id ?? `conv_${crypto.randomUUID().slice(0, 12)}`);
    return {
      conversation_id: convId,
      datapack_id: this.datapackId,
      deduplicated: Boolean(res.deduplicated),
    };
  }

  async memorySearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
  }): Promise<{ results: ContextSearchHit[] }> {
    const cloudRes = (await this.mcp.callTool("memory_search", {
      query: args.query,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      limit: args.limit ?? 8,
    })) as Record<string, unknown>;

    // Merge cloud similarity scores with structured D1 mirror metadata when available
    const localRes = await this.mirror.memorySearch(args);
    const rawCloudList = Array.isArray(cloudRes.results) ? cloudRes.results : [];
    if (rawCloudList.length === 0) return localRes;

    const byId = new Map(localRes.results.map((m) => [m.memory_id, m]));
    const merged: ContextSearchHit[] = [];
    for (const item of rawCloudList as Array<Record<string, unknown>>) {
      const id = String(item.id ?? item.memory_id ?? "");
      const mirrored = byId.get(id);
      if (mirrored) {
        merged.push({
          ...mirrored,
          score: Number(item.score ?? mirrored.score),
          raw_similarity_score: Number(item.raw_similarity_score ?? item.score ?? mirrored.raw_similarity_score),
        });
      }
    }
    return { results: merged.length > 0 ? merged : localRes.results };
  }

  async contextSearch(args: {
    query: string;
    conversation_id: string;
    agent_id: AgentId;
    incident_class?: string;
    limit?: number;
    include_superseded?: boolean;
  }): Promise<ContextSearchResult> {
    const cloudRes = (await this.mcp.callTool("context_search", {
      query: args.query,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      limit: args.limit ?? 8,
    })) as Record<string, unknown>;

    const localRes = await this.mirror.contextSearch(args);
    const matchQuality = (cloudRes.match_quality as ContextSearchResult["match_quality"]) ?? localRes.match_quality;
    const agentHint = typeof cloudRes.agent_hint === "string" ? cloudRes.agent_hint : localRes.agent_hint;

    return {
      ...localRes,
      match_quality: matchQuality,
      agent_hint: agentHint,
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
  }): Promise<{ memory_id: string; memory: SharedMemoryRecord }> {
    const version = args.version ?? 1;
    const text = formatStructuredMemoryText({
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

    const cloudRes = (await this.mcp.callTool("memory_add", {
      text,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      metadata: {
        incident_class: args.incident_class,
        title: args.title,
        tags: args.tags,
        approved_by: args.approved_by,
        source_ticket_id: args.source_ticket_id,
        version,
        supersedes_memory_id: args.supersedes_memory_id ?? null,
      },
    })) as Record<string, unknown>;

    const mirrored = await this.mirror.memoryAdd(args);
    const cloudId = String(cloudRes.memory_id ?? cloudRes.id ?? mirrored.memory_id);
    return { memory_id: cloudId, memory: { ...mirrored.memory, memory_id: cloudId } };
  }

  async memoryPromote(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_ids: string[];
  }): Promise<{ promoted_ids: string[]; destination: "collective_memory" }> {
    await this.mcp.callTool("memory_promote", {
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      memory_ids: args.memory_ids,
    });
    return this.mirror.memoryPromote(args);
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
    const updated = await this.mirror.memoryUpdate(args);
    await this.mcp.callTool("memory_update", {
      memory_id: args.memory_id,
      text: args.text ?? `[STATUS: ${args.status.toUpperCase()}] Superseded by ${args.superseded_by_memory_id ?? "newer_version"}: ${args.supersede_reason ?? "updated fix"}`,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
    });
    return updated;
  }

  async memoryGetAll(args: {
    conversation_id?: string;
    agent_id?: AgentId;
    promoted_only?: boolean;
  }): Promise<{ memories: SharedMemoryRecord[]; total: number }> {
    if (args.conversation_id) {
      await this.mcp.callTool("memory_get_all", {
        conversation_id: args.conversation_id,
        datapack_id: this.datapackId,
        agent_id: args.agent_id ?? "triage-agent",
        promoted: args.promoted_only ?? false,
        page: 1,
        page_size: 50,
      });
    }
    return this.mirror.memoryGetAll(args);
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
    const res = (await this.mcp.callTool("conversation_add_message", {
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      input: args.input,
      output: args.output,
      reasoning: args.reasoning,
      plan: args.plan,
      metadata: args.metadata ?? {},
    })) as Record<string, unknown>;
    return {
      message_id: String(res.message_id ?? res.id ?? `msg_${crypto.randomUUID().slice(0, 10)}`),
      conversation_id: args.conversation_id,
    };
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
    await this.mcp.callTool("track_token_usage", {
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      name: args.name,
      input_tokens: args.input_tokens,
      output_tokens: args.output_tokens,
      total_tokens: total,
      model: args.model,
    });
    return { tracked: true, total_tokens: total };
  }

  async artifactPut(args: {
    conversation_id: string;
    agent_id: AgentId;
    filename: string;
    content_type: string;
    content_text: string;
  }): Promise<{ content_hash: string; filename: string }> {
    const b64 = btoa(unescape(encodeURIComponent(args.content_text)));
    const res = (await this.mcp.callTool("artifact_put", {
      filename: args.filename,
      content_base64: b64,
      content_type: args.content_type,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
    })) as Record<string, unknown>;
    const local = await this.mirror.artifactPut(args);
    return {
      content_hash: String(res.content_hash ?? local.content_hash),
      filename: args.filename,
    };
  }

  async selflearningStatus(args: {
    conversation_id?: string;
    agent_id?: AgentId;
  }): Promise<{
    datapack_id: string;
    high_band_pct: number;
    low_band_queries: Array<{ query: string; incident_class: string; top_score: number }>;
    todos: Array<{ id: string; kind: string; summary: string }>;
  }> {
    if (args.conversation_id) {
      await this.mcp.callTool("selflearning_status", {
        datapack_id: this.datapackId,
        conversation_id: args.conversation_id,
        last: "14d",
      });
    }
    return this.mirror.selflearningStatus();
  }

  async recordMemoryReuse(args: { memory_id: string; reused_by_agent: AgentId }): Promise<void> {
    await this.mirror.recordMemoryReuse(args);
  }
}
