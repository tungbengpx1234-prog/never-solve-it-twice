import type {
  AgentId,
  ContextSearchHit,
  ContextSearchResult,
  SharedMemoryRecord,
} from "../../shared/types.ts";
import { LocalD1MekoEngine, formatStructuredMemoryText, type MekoEngine } from "./local-d1.ts";
import { MekoMcpProtocolClient } from "./protocol.ts";

export function extractAddedMemoryId(res: Record<string, unknown>): string | null {
  if (typeof res.memory_id === "string") return res.memory_id;
  if (typeof res.id === "string") return res.id;
  const results = res.results;
  if (Array.isArray(results) && results.length > 0) {
    const first = results[0] as Record<string, unknown>;
    if (first && typeof first.id === "string") return first.id;
  }
  return null;
}

/**
 * Some Meko Cloud tools report failures as HTTP 200 with isError=false and a
 * JSON body like {"error": "not_found", ...}. Surface those as real errors so
 * the MCP Call Log never records a failed cloud call as a success.
 */
export function assertNoToolError(tool: string, res: unknown): void {
  if (res && typeof res === "object" && !Array.isArray(res)) {
    const err = (res as Record<string, unknown>).error;
    if (typeof err === "string" && err.length > 0) {
      const detail = (res as Record<string, unknown>).detail;
      throw new Error(`Meko Cloud ${tool} failed: ${err}${typeof detail === "string" ? ` (${detail})` : ""}`);
    }
  }
}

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
      // Live Meko Cloud validates `metadata` as a JSON *string*, not an object.
      metadata: JSON.stringify(args.metadata ?? {}),
    })) as Record<string, unknown>;
    assertNoToolError("conversation_create", res);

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
    assertNoToolError("memory_search", cloudRes);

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
    assertNoToolError("context_search", cloudRes);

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
      metadata: JSON.stringify({
        incident_class: args.incident_class,
        title: args.title,
        tags: args.tags,
        approved_by: args.approved_by,
        source_ticket_id: args.source_ticket_id,
        version,
        supersedes_memory_id: args.supersedes_memory_id ?? null,
      }),
    })) as Record<string, unknown>;
    assertNoToolError("memory_add", cloudRes);

    // Live memory_add returns { results: [{ id, memory, event: "ADD" }] }.
    const cloudId = extractAddedMemoryId(cloudRes);
    // Mirror under the real Meko Cloud memory UUID so later memory_promote /
    // memory_update calls address the actual cloud memory.
    const mirrored = await this.mirror.memoryAdd({ ...args, memory_id: cloudId ?? undefined });
    return mirrored;
  }

  async memoryPromote(args: {
    conversation_id: string;
    agent_id: AgentId;
    memory_ids: string[];
  }): Promise<{ promoted_ids: string[]; destination: "collective_memory" }> {
    const cloudResult = await this.mcp.callTool("memory_promote", {
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
      memory_ids: args.memory_ids,
    });
    assertNoToolError("memory_promote", cloudResult);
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
    const cloudRes = (await this.mcp.callTool("memory_update", {
      memory_id: args.memory_id,
      text: args.text ?? `[STATUS: ${args.status.toUpperCase()}] Superseded by ${args.superseded_by_memory_id ?? "newer_version"}: ${args.supersede_reason ?? "updated fix"}`,
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: args.agent_id,
    })) as Record<string, unknown>;
    // Meko Cloud (as of MCP server 3.2.4) refuses to mutate memories that were
    // promoted to collective memory ("memory_is_promoted", MEKO-220). The D1
    // mirror remains the source of truth for superseded status.
    if (cloudRes && typeof cloudRes === "object" && cloudRes.error === "memory_is_promoted") {
      return { ...updated, cloud_update: "skipped_promoted_immutable" } as typeof updated;
    }
    assertNoToolError("memory_update", cloudRes);
    return updated;
  }

  async memoryGetAll(args: {
    conversation_id?: string;
    agent_id?: AgentId;
    promoted_only?: boolean;
  }): Promise<{ memories: SharedMemoryRecord[]; total: number }> {
    if (args.conversation_id) {
      const cloudResult = await this.mcp.callTool("memory_get_all", {
        conversation_id: args.conversation_id,
        datapack_id: this.datapackId,
        agent_id: args.agent_id ?? "triage-agent",
        promoted: args.promoted_only ?? false,
        page: 1,
        page_size: 50,
      });
      assertNoToolError("memory_get_all", cloudResult);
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
    const buildArgs = (agentId: string, actingAgent?: string): Record<string, unknown> => ({
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      agent_id: agentId,
      input: args.input,
      output: args.output,
      reasoning: args.reasoning,
      plan: args.plan,
      metadata: JSON.stringify({
        ...(args.metadata ?? {}),
        ...(actingAgent ? { acting_agent_id: actingAgent } : {}),
      }),
    });
    // Live Meko Cloud reports agent_id_mismatch as HTTP 200 with an {error} body.
    let res = (await this.mcp.callTool(
      "conversation_add_message",
      buildArgs(args.agent_id)
    )) as Record<string, unknown>;
    if (res && typeof res === "object" && res.error === "agent_id_mismatch") {
      // Only the agent that opened a conversation may append to it. Tickets are
      // opened by triage-agent, so re-send as the conversation owner and record the
      // specialist that actually produced the turn in metadata.
      const detail = typeof res.detail === "string" ? res.detail : "";
      const owner = detail.match(/belongs to agent '([^']+)'/)?.[1];
      if (owner) {
        res = (await this.mcp.callTool(
          "conversation_add_message",
          buildArgs(owner, args.agent_id)
        )) as Record<string, unknown>;
      }
    }
    assertNoToolError("conversation_add_message", res);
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
    const cloudResult = await this.mcp.callTool("track_token_usage", {
      conversation_id: args.conversation_id,
      datapack_id: this.datapackId,
      name: args.name,
      input_tokens: args.input_tokens,
      output_tokens: args.output_tokens,
      total_tokens: total,
      model: args.model,
    });
    assertNoToolError("track_token_usage", cloudResult);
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
    assertNoToolError("artifact_put", res);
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
      const cloudResult = await this.mcp.callTool("selflearning_status", {
        datapack_id: this.datapackId,
        conversation_id: args.conversation_id,
        last: "14d",
      });
      assertNoToolError("selflearning_status", cloudResult);
    }
    return this.mirror.selflearningStatus();
  }

  async recordMemoryReuse(args: { memory_id: string; reused_by_agent: AgentId }): Promise<void> {
    await this.mirror.recordMemoryReuse(args);
  }
}
