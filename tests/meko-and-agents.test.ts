import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { Env } from "../worker/env.ts";
import { handleApiRequest } from "../worker/index.ts";
import { parseSsePayload, unwrapToolText } from "../worker/meko/protocol.ts";
import { computeHybridScore } from "../worker/meko/scoring.ts";

/**
 * Minimal D1Database shim backed by Node 24's built-in node:sqlite (in-memory).
 * Executes our exact migrations/0001_init.sql schema with zero external dependencies.
 */
function createInMemoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const migrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }

  const makeStmt = (sql: string, params: unknown[] = []) => {
    const stmt = {
      bind(...args: unknown[]) {
        return makeStmt(sql, args);
      },
      async first<T = Record<string, unknown>>() {
        const s = sqlite.prepare(sql);
        const row = s.get(...(params as never[])) as T | undefined;
        return row ?? null;
      },
      async all<T = Record<string, unknown>>() {
        const s = sqlite.prepare(sql);
        const rows = s.all(...(params as never[])) as T[];
        return { results: rows, success: true, meta: {} };
      },
      async run() {
        const s = sqlite.prepare(sql);
        s.run(...(params as never[]));
        return { success: true, meta: {} };
      },
    };
    return stmt;
  };

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    },
  } as unknown as D1Database;
}

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    ASSETS: {
      fetch: async () => new Response("assets", { status: 200 }),
    } as unknown as Fetcher,
    MEKO_MODE: "local-d1",
    MEKO_DATAPACK_ID: "dp-test-collective",
  };
}

async function apiJson<T>(env: Env, path: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> {
  const req = new Request(`http://localhost${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await handleApiRequest(req, env);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

test("Meko MCP protocol: parses SSE payload and unwraps double-encoded JSON", () => {
  const doubleEncoded = JSON.stringify(JSON.stringify({ ok: true, memory_id: "mem_123" }));
  const rpcObj = {
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: doubleEncoded }] },
  };
  const sse = ["event: message", "data: " + JSON.stringify(rpcObj), ""].join("\n");
  const parsed = parseSsePayload(sse, 1);
  assert.equal(parsed.id, 1);
  const content = (parsed.result as { content: Array<{ text: string }> }).content;
  const unwrapped = unwrapToolText(content[0].text) as { ok: boolean; memory_id: string };
  assert.equal(unwrapped.ok, true);
  assert.equal(unwrapped.memory_id, "mem_123");
});

test("Hybrid scoring matches cross-channel EU 3DS / SCA terminology", () => {
  const score = computeHybridScore({
    query: "Checkout API 504 gateway timeout on EU card SCA retries Visa Mastercard",
    queryIncidentClass: "billing.3ds_timeout",
    docText: "EU Visa/Mastercard checkout failing with 3DS timeout on PSD2 issuers",
    docIncidentClass: "billing.3ds_timeout",
    docTags: ["3ds", "psd2", "eu", "checkout", "timeout", "sca"],
  });
  assert.ok(score.score >= 0.65, `Expected score >= 0.65, got ${score.score}`);
  assert.ok(score.matched_terms.includes("eu"));
});

test("End-to-end flow: Cold MISS -> Human Approve & Promote -> Cross-Agent HIT -> Supersede Invalidation", async () => {
  const db = createInMemoryD1();
  const env = makeEnv(db);

  // 1. Cold incident hits billing-agent -> MISS
  const cold = await apiJson<{
    ticket: {
      id: string;
      status: string;
      memory_hit: boolean;
      assigned_agent: string;
      steps_taken: number | null;
      baseline_tokens: number | null;
      meko_tokens: number | null;
      latency_ms: number | null;
    };
    traces: Array<{ meko_tool: string | null; tokens_used: number | null; latency_ms: number | null }>;
  }>(env, "/api/tickets", "POST", {
    title: "EU Visa/Mastercard checkout failing with 3DS timeout",
    description: "Customers in Germany get HTTP 504 during PSD2 3DS2 issuer verification.",
    channel: "web-chat",
    force_agent: "billing-agent",
  });
  assert.equal(cold.status, 201);
  assert.equal(cold.data.ticket.memory_hit, false);
  assert.equal(cold.data.ticket.status, "awaiting_approval");
  assert.equal(cold.data.ticket.assigned_agent, "billing-agent");
  assert.equal(cold.data.ticket.steps_taken, null);
  assert.equal(cold.data.ticket.baseline_tokens, null);
  assert.equal(cold.data.ticket.meko_tokens, null);
  assert.equal(cold.data.ticket.latency_ms, null);
  assert.ok(cold.data.traces.every((tr) => tr.tokens_used === null && tr.latency_ms === null));

  // 2. Human operator approves & promotes verified fix to Meko Collective Memory
  const approved = await apiJson<{
    ticket: { status: string; promoted_memory_id: string };
    memory_id: string;
  }>(env, `/api/tickets/${cold.data.ticket.id}/approve`, "POST", {
    root_cause: "EU ACS challenge exceeded 8s synchronous gateway timeout.",
    verified_resolution: "Enable async 3DS2 polling (25s window) on gateway-eu-west v2.14.",
    guardrails: "Never retry 504 authorization without checking payment_intent status.",
    approved_by: "tung-oncall@acme.dev",
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.ticket.status, "resolved_human_approved");
  const v1MemoryId = approved.data.memory_id;
  assert.ok(v1MemoryId.startsWith("mem_"));

  // 3. Second related incident arrives on a DIFFERENT agent (infra-agent) via Slack -> CROSS-AGENT HIT!
  const repeat = await apiJson<{
    ticket: {
      status: string;
      memory_hit: boolean;
      assigned_agent: string;
      recalled_memory_id: string;
      recalled_from_agent: string;
      steps_taken: number | null;
      meko_tokens: number | null;
    };
  }>(env, "/api/tickets", "POST", {
    title: "Checkout API 504 gateway timeout on EU card SCA retries",
    description: "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks.",
    channel: "slack-alert",
    force_agent: "infra-agent",
  });
  assert.equal(repeat.status, 201);
  assert.equal(repeat.data.ticket.memory_hit, true);
  assert.equal(repeat.data.ticket.status, "resolved_from_memory");
  assert.equal(repeat.data.ticket.assigned_agent, "infra-agent");
  assert.equal(repeat.data.ticket.recalled_from_agent, "billing-agent");
  assert.equal(repeat.data.ticket.recalled_memory_id, v1MemoryId);
  assert.equal(repeat.data.ticket.steps_taken, null);
  assert.equal(repeat.data.ticket.meko_tokens, null);

  // 4. Operator supersedes v1 fix with v2 permanent fix
  const sup = await apiJson<{
    old_memory_id: string;
    new_memory_id: string;
    new_version: number;
  }>(env, `/api/memories/${v1MemoryId}/supersede`, "POST", {
    new_resolution: "Upgrade EU gateway to v2.16 with native 3DS2 webhook callback + 30s issuer budget.",
    reason: "v2.14 polling workaround caused high worker CPU; v2.16 webhook callback is permanent.",
    approved_by: "tung-oncall@acme.dev",
  });
  assert.equal(sup.status, 200);
  assert.equal(sup.data.old_memory_id, v1MemoryId);
  assert.equal(sup.data.new_version, 2);
  const v2MemoryId = sup.data.new_memory_id;

  // 5. Third related incident arrives -> MUST recall v2 and explicitly skip superseded v1!
  const third = await apiJson<{
    ticket: {
      memory_hit: boolean;
      recalled_memory_id: string;
      skipped_superseded: Array<{ memory_id: string; version: number }>;
    };
  }>(env, "/api/tickets", "POST", {
    title: "EU Mastercard checkout 504 during 3DS challenge",
    description: "French buyers hitting 504 timeout on PSD2 3DS2 bank challenge.",
    channel: "api-webhook",
    force_agent: "infra-agent",
  });
  assert.equal(third.status, 201);
  assert.equal(third.data.ticket.memory_hit, true);
  assert.equal(third.data.ticket.recalled_memory_id, v2MemoryId);
  assert.ok(
    third.data.ticket.skipped_superseded.some((s) => s.memory_id === v1MemoryId && s.version === 1),
    "Expected superseded v1 memory to be explicitly recorded in skipped_superseded"
  );

  // 6. Verify metrics, MCP call log, and audit artifact export
  const metricsRes = await apiJson<{
    metrics: {
      total_tickets: number;
      memory_hits: number;
      cross_agent_reuses: number;
      superseded_memories: number;
      token_savings_pct: number | null;
      tokens_saved: number | null;
      avg_steps_cold: number | null;
      avg_steps_hit: number | null;
      total_mcp_calls: number;
    };
  }>(env, "/api/metrics");
  assert.equal(metricsRes.data.metrics.total_tickets, 3);
  assert.equal(metricsRes.data.metrics.memory_hits, 2);
  assert.equal(metricsRes.data.metrics.cross_agent_reuses, 2);
  assert.equal(metricsRes.data.metrics.superseded_memories, 1);
  assert.equal(metricsRes.data.metrics.token_savings_pct, null);
  assert.equal(metricsRes.data.metrics.tokens_saved, null);
  assert.equal(metricsRes.data.metrics.avg_steps_cold, null);
  assert.equal(metricsRes.data.metrics.avg_steps_hit, null);
  assert.ok(metricsRes.data.metrics.total_mcp_calls >= 12);

  const logsRes = await apiJson<{ logs: Array<{ tool_name: string }> }>(env, "/api/mcp-logs");
  const toolsCalled = new Set(logsRes.data.logs.map((l) => l.tool_name));
  for (const requiredTool of [
    "conversation_create",
    "context_search",
    "memory_add",
    "memory_promote",
    "memory_update",
    "conversation_add_message",
  ]) {
    assert.ok(toolsCalled.has(requiredTool), `Expected Meko MCP tool ${requiredTool} in call log`);
  }
  assert.equal(
    toolsCalled.has("track_token_usage"),
    false,
    "track_token_usage must not be called with unmeasured token counts"
  );

  const auditRes = await apiJson<{ artifact: { content_hash: string; filename: string } }>(
    env,
    "/api/artifacts/audit-report",
    "POST"
  );
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.data.artifact.filename, "collective-memory-audit.md");
  assert.equal(auditRes.data.artifact.content_hash.length, 64);
});
