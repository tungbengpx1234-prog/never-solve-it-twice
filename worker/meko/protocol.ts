/**
 * Meko Streamable HTTP MCP Protocol Client (JSON-RPC 2.0)
 *
 * Implements the exact Meko Cloud MCP contract documented in:
 * - https://docs.mekodata.ai/reference/mcp-server/
 * - https://github.com/yugabyte/canned-agents (adlc_review_agent/meko_client.py)
 *
 * Key protocol rules:
 * 1. Single MCP endpoint: https://mcp.mekodata.ai/mcp (pass datapack_id per tool call).
 * 2. Headers: Authorization: Bearer mko_tkn_..., User-Agent, Accept: application/json, text/event-stream.
 * 3. Lifecycle: initialize (protocolVersion 2025-06-18) -> notifications/initialized -> tools/call.
 * 4. Track Mcp-Session-Id header returned by server.
 * 5. Parse either JSON or SSE (text/event-stream) responses, and unwrap double-encoded JSON text.
 * 6. Never send retired tool-level "scope" arguments.
 */

export class MekoMcpError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "MekoMcpError";
    this.code = code;
  }
}

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export function parseSsePayload(body: string, expectedId: number): JsonRpcResponse {
  let last: JsonRpcResponse | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice("data:".length).trim();
    if (!raw || raw === "[DONE]") continue;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse;
      if (("result" in parsed || "error" in parsed) && String(parsed.id) === String(expectedId)) {
        return parsed;
      }
      last = parsed;
    } catch {
      // Ignore non-JSON SSE comments or keepalives
    }
  }
  if (last) return last;
  throw new MekoMcpError("Meko MCP: no parseable JSON-RPC payload in SSE stream");
}

export function unwrapToolText(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text };
  }
  // Some Meko MCP tools double-encode their JSON string payload
  let depth = 0;
  while (typeof parsed === "string" && depth < 3) {
    depth += 1;
    try {
      parsed = JSON.parse(parsed);
    } catch {
      break;
    }
  }
  return parsed;
}

export class MekoMcpProtocolClient {
  private readonly serverUrl: string;
  private readonly apiKey: string;
  private readonly userAgent: string;
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(options: { serverUrl: string; apiKey: string; userAgent?: string }) {
    this.serverUrl = options.serverUrl;
    this.apiKey = options.apiKey;
    this.userAgent = options.userAgent ?? "never-solve-it-twice/1.0";
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.apiKey}`,
      "User-Agent": this.userAgent,
    };
    if (this.sessionId) {
      h["Mcp-Session-Id"] = this.sessionId;
    }
    return h;
  }

  private async rpcCall(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const requestId = this.nextId++;
    const res = await fetch(this.serverUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: requestId,
        method,
        params: params ?? {},
      }),
    });

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (!res.ok) {
      const snippet = (await res.text()).slice(0, 300);
      throw new MekoMcpError(`Meko MCP HTTP ${res.status}: ${snippet}`, res.status);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const payload: JsonRpcResponse = contentType.includes("text/event-stream")
      ? parseSsePayload(await res.text(), requestId)
      : ((await res.json()) as JsonRpcResponse);

    if (payload.error) {
      throw new MekoMcpError(
        `Meko MCP error (${payload.error.code ?? "unknown"}): ${payload.error.message ?? "Tool call failed"}`,
        payload.error.code
      );
    }

    return payload.result ?? {};
  }

  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return;
    await this.rpcCall("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "never-solve-it-twice", version: "1.0.0" },
    });
    // Send notifications/initialized without expecting a response body
    await fetch(this.serverUrl, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    this.initialized = true;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    await this.ensureInitialized();
    const result = await this.rpcCall("tools/call", {
      name,
      arguments: args,
    });

    const content = Array.isArray(result.content)
      ? (result.content as Array<{ type?: string; text?: string }>)
      : [];

    if (result.isError) {
      const errText = content
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      throw new MekoMcpError(errText || `Meko MCP tool ${name} returned isError`);
    }

    const firstText = content.find((c) => c.type === "text" && typeof c.text === "string")?.text;
    if (firstText === undefined) return result;
    return unwrapToolText(firstText);
  }
}
