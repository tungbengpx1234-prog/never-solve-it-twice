import type { AgentId, MekoMode } from "../../shared/types.ts";
import type { Env } from "../env.ts";
import { MekoCloudEngine } from "./cloud.ts";
import { LocalD1MekoEngine, type MekoEngine } from "./local-d1.ts";

/** Keep logged JSON valid: oversized responses are stored as a preview wrapper instead of a cut string. */
export function truncateJsonForLog(value: unknown, max = 4000): string {
  const text = JSON.stringify(value ?? {});
  if (text.length <= max) return text;
  return JSON.stringify({ truncated: true, original_length: text.length, preview: text.slice(0, max - 120) });
}

export function safeParseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text || "{}") as Record<string, unknown>;
  } catch {
    return { unparsable: true, preview: text.slice(0, 4000) };
  }
}

/**
 * LoggedMekoService wraps any MekoEngine (MekoCloudEngine or LocalD1MekoEngine)
 * and persists every MCP tool call to meko_mcp_logs so judges can inspect
 * live Meko JSON-RPC calls, arguments, responses, and latency in real time.
 */
export class LoggedMekoService implements MekoEngine {
  readonly mode: MekoMode;
  readonly datapackId: string;
  readonly endpoint: string;
  private readonly inner: MekoEngine;
  private readonly db: D1Database;

  constructor(db: D1Database, inner: MekoEngine) {
    this.db = db;
    this.inner = inner;
    this.mode = inner.mode;
    this.datapackId = inner.datapackId;
    this.endpoint = inner.endpoint;
  }

  private async traced<T>(
    toolName: string,
    agentId: string,
    conversationId: string | null,
    requestArgs: Record<string, unknown>,
    fn: () => Promise<T>
  ): Promise<T> {
    const start = Date.now();
    try {
      const result = await fn();
      const latency = Math.max(1, Date.now() - start);
      await this.db
        .prepare(
          `INSERT INTO meko_mcp_logs (
            id, mode, rpc_method, tool_name, agent_id, conversation_id, datapack_id,
            request_json, response_json, is_error, latency_ms, created_at
          ) VALUES (?, ?, 'tools/call', ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .bind(
          `mcp_${crypto.randomUUID().slice(0, 12)}`,
          this.mode,
          toolName,
          agentId,
          conversationId,
          this.datapackId,
          JSON.stringify(requestArgs),
          truncateJsonForLog(result),
          latency,
          new Date().toISOString()
        )
        .run();
      return result;
    } catch (err) {
      const latency = Math.max(1, Date.now() - start);
      const message = err instanceof Error ? err.message : String(err);
      await this.db
        .prepare(
          `INSERT INTO meko_mcp_logs (
            id, mode, rpc_method, tool_name, agent_id, conversation_id, datapack_id,
            request_json, response_json, is_error, latency_ms, created_at
          ) VALUES (?, ?, 'tools/call', ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .bind(
          `mcp_${crypto.randomUUID().slice(0, 12)}`,
          this.mode,
          toolName,
          agentId,
          conversationId,
          this.datapackId,
          JSON.stringify(requestArgs),
          JSON.stringify({ error: message }),
          latency,
          new Date().toISOString()
        )
        .run();
      throw err;
    }
  }

  conversationCreate(args: Parameters<MekoEngine["conversationCreate"]>[0]) {
    return this.traced("conversation_create", args.agent_id, null, args, () =>
      this.inner.conversationCreate(args)
    );
  }

  contextSearch(args: Parameters<MekoEngine["contextSearch"]>[0]) {
    return this.traced("context_search", args.agent_id, args.conversation_id, args, () =>
      this.inner.contextSearch(args)
    );
  }

  memorySearch(args: Parameters<MekoEngine["memorySearch"]>[0]) {
    return this.traced("memory_search", args.agent_id, args.conversation_id, args, () =>
      this.inner.memorySearch(args)
    );
  }

  memoryAdd(args: Parameters<MekoEngine["memoryAdd"]>[0]) {
    return this.traced("memory_add", args.agent_id, args.conversation_id, args, () =>
      this.inner.memoryAdd(args)
    );
  }

  memoryPromote(args: Parameters<MekoEngine["memoryPromote"]>[0]) {
    return this.traced("memory_promote", args.agent_id, args.conversation_id, args, () =>
      this.inner.memoryPromote(args)
    );
  }

  memoryUpdate(args: Parameters<MekoEngine["memoryUpdate"]>[0]) {
    return this.traced("memory_update", args.agent_id, args.conversation_id, args, () =>
      this.inner.memoryUpdate(args)
    );
  }

  memoryGetAll(args: Parameters<MekoEngine["memoryGetAll"]>[0]) {
    return this.inner.memoryGetAll(args);
  }

  conversationAddMessage(args: Parameters<MekoEngine["conversationAddMessage"]>[0]) {
    return this.traced("conversation_add_message", args.agent_id, args.conversation_id, {
      conversation_id: args.conversation_id,
      agent_id: args.agent_id,
      plan: args.plan,
      reasoning: args.reasoning.slice(0, 240),
    }, () => this.inner.conversationAddMessage(args));
  }

  trackTokenUsage(args: Parameters<MekoEngine["trackTokenUsage"]>[0]) {
    return this.traced("track_token_usage", args.agent_id, args.conversation_id, args, () =>
      this.inner.trackTokenUsage(args)
    );
  }

  artifactPut(args: Parameters<MekoEngine["artifactPut"]>[0]) {
    return this.traced("artifact_put", args.agent_id, args.conversation_id, {
      filename: args.filename,
      content_type: args.content_type,
      bytes: args.content_text.length,
    }, () => this.inner.artifactPut(args));
  }

  selflearningStatus(args: Parameters<MekoEngine["selflearningStatus"]>[0]) {
    return this.inner.selflearningStatus(args);
  }

  recordMemoryReuse(args: { memory_id: string; reused_by_agent: AgentId }) {
    return this.inner.recordMemoryReuse(args);
  }
}

export function createMekoService(env: Env): LoggedMekoService {
  const hasCloudCreds =
    Boolean(env.MEKO_API_KEY && env.MEKO_API_KEY.trim().length > 0) &&
    Boolean(env.MEKO_DATAPACK_ID && env.MEKO_DATAPACK_ID.trim().length > 0);
  const forceLocal = env.MEKO_MODE === "local-d1";

  const inner: MekoEngine =
    hasCloudCreds && !forceLocal
      ? new MekoCloudEngine({
          db: env.DB,
          apiKey: env.MEKO_API_KEY!.trim(),
          endpoint: env.MEKO_MCP_URL?.trim() || "https://mcp.mekodata.ai/mcp",
          datapackId: env.MEKO_DATAPACK_ID!.trim(),
        })
      : new LocalD1MekoEngine(
          env.DB,
          env.MEKO_DATAPACK_ID?.trim() || "dp-support-collective"
        );

  return new LoggedMekoService(env.DB, inner);
}
