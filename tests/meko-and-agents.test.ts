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

const migrationsDir = fileURLToPath(new URL("../migrations/", import.meta.url));
const fixturesDir = fileURLToPath(new URL("./fixtures/", import.meta.url));

function wrapSqlite(sqlite: DatabaseSync): D1Database {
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

/**
 * Minimal D1Database shim backed by Node 24's built-in node:sqlite (in-memory).
 * Executes our exact migrations/*.sql schema with zero external dependencies.
 */
function createInMemoryD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }
  return { db: wrapSqlite(sqlite), sqlite };
}

function displayJson(value: unknown): string {
  return JSON.stringify(value, (key, val) => (key === "legacy_unmeasured_raw" ? undefined : val));
}

function assertNoPresentedFakeClaims(label: string, value: unknown): void {
  const text = displayJson(value);
  for (const needle of [
    "Solved in 1 step",
    "Resolved in 1 step",
    "Saved 15220 tokens",
    "15220",
    "93%",
    "\"tokens_saved\":15220",
    "Escalation Drop",
    "0 repeat human work",
  ]) {
    assert.equal(text.includes(needle), false, `${label} still presents fake claim ${JSON.stringify(needle)}: ${text}`);
  }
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
  const { db } = createInMemoryD1();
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
      memory_hit_rate_numerator: number;
      memory_hit_rate_denominator: number;
      repeat_escalation_rate_drop_pct: number | null;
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
  assert.equal(metricsRes.data.metrics.memory_hit_rate_numerator, 2);
  assert.equal(metricsRes.data.metrics.memory_hit_rate_denominator, 3);
  assert.equal(metricsRes.data.metrics.repeat_escalation_rate_drop_pct, null);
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

test("Parent-schema upgrade sanitizes legacy hardcoded claims without dropping audit or real MCP latency", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(join(fixturesDir, "bede16ae_0001_init.sql"), "utf8"));

  const now = "2026-12-01T00:00:00.000Z";
  sqlite
    .prepare(
      `INSERT INTO tickets (
        id, external_ref, title, description, channel, customer_tier, incident_class,
        assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
        recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
        draft_root_cause, draft_resolution, draft_guardrails, final_response, steps_taken,
        baseline_tokens, meko_tokens, latency_ms, approved_by, promoted_memory_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, '[]', ?, ?, ?, ?, 1, 16400, 1180, 45, NULL, NULL, ?, ?)`
    )
    .run(
      "tkt_legacy_hit",
      "INC-1042",
      "Checkout API 504 gateway timeout on EU card SCA retries",
      "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks.",
      "slack-alert",
      "enterprise",
      "billing.3ds_timeout",
      "infra-agent",
      "resolved_from_memory",
      "conv_legacy_hit",
      "mem_legacy_v1",
      0.98,
      "billing-agent",
      "Recalled verified v1 fix from billing-agent.",
      "EU ACS challenge exceeded the gateway 8s timeout.",
      "Enable async 3DS2 polling on gateway-eu-west.",
      "Never retry 504 without checking payment_intent status.",
      "Solved in 1 step from Meko Collective Memory (mem_legacy_v1, v1) — 0 repeat human work.\n\nRoot Cause: EU ACS challenge exceeded the gateway 8s timeout.\n\nApplied Fix: Enable async 3DS2 polling on gateway-eu-west.\n\nGuardrail Checked: Never retry 504 without checking payment_intent status.",
      now,
      now
    );

  sqlite
    .prepare(
      `INSERT INTO decision_traces (
        id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
        payload_json, tokens_used, latency_ms, created_at
      ) VALUES (?, ?, 3, 'infra-agent', 'resolved_from_shared_memory', 'conversation_add_message', ?, ?, 430, 35, ?)`
    )
    .run(
      "tr_legacy_hit",
      "tkt_legacy_hit",
      "Resolved in 1 step without human escalation. Saved 15220 tokens (93%) vs context-stuffing baseline.",
      JSON.stringify({
        recalled_memory_id: "mem_legacy_v1",
        cross_agent_transfer: true,
        tokens_saved: 15220,
      }),
      now
    );

  sqlite
    .prepare(
      `INSERT INTO meko_mcp_logs (
        id, mode, rpc_method, tool_name, agent_id, conversation_id, datapack_id,
        request_json, response_json, is_error, latency_ms, created_at
      ) VALUES (?, 'local-d1', 'tools/call', ?, 'infra-agent', 'conv_legacy_hit', 'dp-test-collective', ?, ?, 0, ?, ?)`
    )
    .run(
      "mcp_legacy_search",
      "context_search",
      JSON.stringify({ query: "Checkout API 504", conversation_id: "conv_legacy_hit" }),
      JSON.stringify({ match_quality: "high" }),
      17,
      now
    );
  sqlite
    .prepare(
      `INSERT INTO meko_mcp_logs (
        id, mode, rpc_method, tool_name, agent_id, conversation_id, datapack_id,
        request_json, response_json, is_error, latency_ms, created_at
      ) VALUES (?, 'local-d1', 'tools/call', ?, 'infra-agent', 'conv_legacy_hit', 'dp-test-collective', ?, ?, 0, ?, ?)`
    )
    .run(
      "mcp_legacy_tokens",
      "track_token_usage",
      JSON.stringify({
        conversation_id: "conv_legacy_hit",
        input_tokens: 890,
        output_tokens: 290,
        model: "meko-context-guided",
      }),
      JSON.stringify({ tracked: true, total_tokens: 1180 }),
      9,
      now
    );

  sqlite.exec(readFileSync(join(migrationsDir, "0002_unmeasured_metrics.sql"), "utf8"));

  const ticketRow = sqlite.prepare("SELECT * FROM tickets WHERE id = ?").get("tkt_legacy_hit") as Record<
    string,
    unknown
  >;
  const traceRow = sqlite.prepare("SELECT * FROM decision_traces WHERE id = ?").get("tr_legacy_hit") as Record<
    string,
    unknown
  >;
  const tokenLog = sqlite.prepare("SELECT * FROM meko_mcp_logs WHERE id = ?").get("mcp_legacy_tokens") as Record<
    string,
    unknown
  >;
  const searchLog = sqlite.prepare("SELECT * FROM meko_mcp_logs WHERE id = ?").get("mcp_legacy_search") as Record<
    string,
    unknown
  >;

  assert.equal(ticketRow.id, "tkt_legacy_hit");
  assert.equal(ticketRow.title, "Checkout API 504 gateway timeout on EU card SCA retries");
  assert.equal(
    ticketRow.description,
    "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks."
  );
  assert.equal(ticketRow.draft_root_cause, "EU ACS challenge exceeded the gateway 8s timeout.");
  assert.equal(ticketRow.draft_resolution, "Enable async 3DS2 polling on gateway-eu-west.");
  assert.equal(ticketRow.draft_guardrails, "Never retry 504 without checking payment_intent status.");
  assert.equal(ticketRow.recalled_from_agent, "billing-agent");
  assert.equal(ticketRow.assigned_agent, "infra-agent");
  assert.equal(ticketRow.steps_taken, null);
  assert.equal(ticketRow.baseline_tokens, null);
  assert.equal(ticketRow.meko_tokens, null);
  assert.equal(ticketRow.latency_ms, null);
  assert.equal(String(ticketRow.final_response).includes("Solved in 1 step"), false);
  assert.equal(String(ticketRow.final_response).includes("0 repeat human work"), false);
  assert.match(String(ticketRow.legacy_unmeasured_raw), /Solved in 1 step/);

  assert.equal(traceRow.tokens_used, null);
  assert.equal(traceRow.latency_ms, null);
  assert.equal(String(traceRow.reasoning).includes("15220"), false);
  assert.equal(String(traceRow.reasoning).includes("93%"), false);
  assert.equal(String(traceRow.payload_json).includes("tokens_saved"), false);
  assert.equal(String(traceRow.payload_json).includes("15220"), false);
  assert.match(String(traceRow.payload_json), /mem_legacy_v1/);
  assert.match(String(traceRow.legacy_unmeasured_raw), /Saved 15220 tokens \(93%\)/);
  assert.match(String(traceRow.legacy_unmeasured_raw), /tokens_saved/);

  assert.equal(tokenLog.tool_name, "track_token_usage");
  assert.equal(tokenLog.measurement_status, "invalid_unmeasured");
  assert.equal(tokenLog.latency_ms, 9);
  assert.match(String(tokenLog.request_json), /"input_tokens":890/);
  assert.equal(searchLog.tool_name, "context_search");
  assert.equal(searchLog.measurement_status, "measured");
  assert.equal(searchLog.latency_ms, 17);

  const env = makeEnv(wrapSqlite(sqlite));
  const detail = await apiJson<{
    ticket: {
      id: string;
      title: string;
      description: string;
      draft_root_cause: string;
      draft_resolution: string;
      draft_guardrails: string;
      final_response: string;
      recalled_from_agent: string;
      assigned_agent: string;
      legacy_unmeasured_raw: string | null;
    };
    traces: Array<{
      reasoning: string;
      payload: Record<string, unknown>;
      legacy_unmeasured_raw: string | null;
    }>;
  }>(env, "/api/tickets/tkt_legacy_hit");
  assert.equal(detail.status, 200);
  assert.equal(detail.data.ticket.id, "tkt_legacy_hit");
  assert.equal(detail.data.ticket.title, "Checkout API 504 gateway timeout on EU card SCA retries");
  assert.equal(detail.data.ticket.draft_root_cause, "EU ACS challenge exceeded the gateway 8s timeout.");
  assert.equal(detail.data.ticket.draft_resolution, "Enable async 3DS2 polling on gateway-eu-west.");
  assert.equal(detail.data.ticket.draft_guardrails, "Never retry 504 without checking payment_intent status.");
  assert.equal(detail.data.ticket.recalled_from_agent, "billing-agent");
  assertNoPresentedFakeClaims("API ticket detail", {
    ticket: { ...detail.data.ticket, legacy_unmeasured_raw: undefined },
    traces: detail.data.traces.map((tr) => ({ ...tr, legacy_unmeasured_raw: undefined })),
  });
  assert.equal(detail.data.traces[0].payload.recalled_memory_id, "mem_legacy_v1");
  assert.equal(detail.data.traces[0].payload.tokens_saved, undefined);
  assert.match(String(detail.data.ticket.legacy_unmeasured_raw), /Solved in 1 step/);
  assert.match(String(detail.data.traces[0].legacy_unmeasured_raw), /93%/);

  const logsRes = await apiJson<{
    logs: Array<{
      id: string;
      tool_name: string;
      latency_ms: number;
      measurement_status: string;
      request: Record<string, unknown>;
    }>;
  }>(env, "/api/mcp-logs");
  const apiTokenLog = logsRes.data.logs.find((l) => l.id === "mcp_legacy_tokens");
  const apiSearchLog = logsRes.data.logs.find((l) => l.id === "mcp_legacy_search");
  assert.ok(apiTokenLog);
  assert.ok(apiSearchLog);
  assert.equal(apiTokenLog?.measurement_status, "invalid_unmeasured");
  assert.equal(apiTokenLog?.latency_ms, 9);
  assert.equal(apiTokenLog?.request.input_tokens, 890);
  assert.equal(apiSearchLog?.measurement_status, "measured");
  assert.equal(apiSearchLog?.latency_ms, 17);

  const uiFacing = {
    ticketBanner: detail.data.ticket.final_response,
    traceReasoning: detail.data.traces[0].reasoning,
    tracePayload: detail.data.traces[0].payload,
    mcpLabel:
      apiTokenLog?.measurement_status === "invalid_unmeasured"
        ? "invalid/unmeasured token usage (legacy; not a real measurement)"
        : apiTokenLog?.tool_name,
  };
  assertNoPresentedFakeClaims("UI-facing fields", uiFacing);
});

test("Memory hit rate reports numerator/denominator and is never labeled escalation drop", async () => {
  const { db } = createInMemoryD1();
  const env = makeEnv(db);

  const coldA = await apiJson<{ ticket: { id: string; status: string; memory_hit: boolean } }>(
    env,
    "/api/tickets",
    "POST",
    {
      title: "EU Visa/Mastercard checkout failing with 3DS timeout",
      description: "Customers in Germany get HTTP 504 during PSD2 3DS2 issuer verification.",
      channel: "web-chat",
      force_agent: "billing-agent",
    }
  );
  assert.equal(coldA.data.ticket.memory_hit, false);

  await apiJson(env, `/api/tickets/${coldA.data.ticket.id}/approve`, "POST", {
    root_cause: "EU ACS challenge exceeded 8s synchronous gateway timeout.",
    verified_resolution: "Enable async 3DS2 polling (25s window) on gateway-eu-west v2.14.",
    guardrails: "Never retry 504 authorization without checking payment_intent status.",
    approved_by: "tung-oncall@acme.dev",
  });

  const hitA = await apiJson<{ ticket: { memory_hit: boolean } }>(env, "/api/tickets", "POST", {
    title: "Checkout API 504 gateway timeout on EU card SCA retries",
    description: "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks.",
    channel: "slack-alert",
    force_agent: "infra-agent",
  });
  assert.equal(hitA.data.ticket.memory_hit, true);

  const oneOfTwo = await apiJson<{
    metrics: {
      memory_hits: number;
      total_tickets: number;
      awaiting_approval: number;
      memory_hit_rate_pct: number | null;
      memory_hit_rate_numerator: number;
      memory_hit_rate_denominator: number;
      repeat_escalation_rate_drop_pct: number | null;
    };
  }>(env, "/api/metrics");
  assert.equal(oneOfTwo.data.metrics.memory_hits, 1);
  assert.equal(oneOfTwo.data.metrics.total_tickets, 2);
  assert.equal(oneOfTwo.data.metrics.memory_hit_rate_numerator, 1);
  assert.equal(oneOfTwo.data.metrics.memory_hit_rate_denominator, 2);
  assert.equal(oneOfTwo.data.metrics.memory_hit_rate_pct, 50);
  assert.equal(oneOfTwo.data.metrics.repeat_escalation_rate_drop_pct, null);
  assertNoPresentedFakeClaims("1/2 metrics payload", oneOfTwo.data.metrics);
  assert.equal(JSON.stringify(oneOfTwo.data.metrics).includes("escalation drop"), false);

  const coldB = await apiJson<{ ticket: { id: string; memory_hit: boolean; status: string } }>(
    env,
    "/api/tickets",
    "POST",
    {
      title: "Stripe invoice.paid webhook firing 3x causing duplicate credits",
      description: "API webhook monitor flagged 3 identical invoice.paid deliveries after 6s timeout.",
      channel: "api-webhook",
      force_agent: "infra-agent",
    }
  );
  const coldC = await apiJson<{ ticket: { id: string; memory_hit: boolean; status: string } }>(
    env,
    "/api/tickets",
    "POST",
    {
      title: "Okta SAML SSO login rejected with NotBefore assertion error",
      description: "NordBank cannot sign in via Okta SAML SSO. AssertionNotYetValid.",
      channel: "email",
      force_agent: "infra-agent",
    }
  );
  assert.equal(coldB.data.ticket.memory_hit, false);
  assert.equal(coldC.data.ticket.memory_hit, false);

  const awaitingTwo = await apiJson<{ metrics: { awaiting_approval: number; total_tickets: number } }>(
    env,
    "/api/metrics"
  );
  assert.equal(awaitingTwo.data.metrics.total_tickets, 4);
  assert.equal(awaitingTwo.data.metrics.awaiting_approval, 2);

  await apiJson(env, `/api/tickets/${coldB.data.ticket.id}/approve`, "POST", {
    root_cause: "Webhook retries credited the workspace because event.id was not deduplicated.",
    verified_resolution: "Pause replay and reconcile duplicate ledger rows by invoice_id.",
    guardrails: "Never delete raw webhook audit logs.",
    approved_by: "tung-oncall@acme.dev",
  });
  await apiJson(env, `/api/tickets/${coldC.data.ticket.id}/approve`, "POST", {
    root_cause: "IdP clock drifted ahead of the auth gateway.",
    verified_resolution: "Set SAML clockSkewToleranceSeconds to 120s.",
    guardrails: "Never raise clockSkewToleranceSeconds above 300s.",
    approved_by: "tung-oncall@acme.dev",
  });

  const afterResolve = await apiJson<{
    metrics: {
      memory_hits: number;
      total_tickets: number;
      awaiting_approval: number;
      memory_hit_rate_pct: number | null;
      memory_hit_rate_numerator: number;
      memory_hit_rate_denominator: number;
      repeat_escalation_rate_drop_pct: number | null;
    };
  }>(env, "/api/metrics");
  assert.equal(afterResolve.data.metrics.awaiting_approval, 0);
  assert.equal(afterResolve.data.metrics.memory_hits, 1);
  assert.equal(afterResolve.data.metrics.total_tickets, 4);
  assert.equal(afterResolve.data.metrics.memory_hit_rate_numerator, 1);
  assert.equal(afterResolve.data.metrics.memory_hit_rate_denominator, 4);
  assert.equal(afterResolve.data.metrics.repeat_escalation_rate_drop_pct, null);

  const hitB = await apiJson<{ ticket: { memory_hit: boolean } }>(env, "/api/tickets", "POST", {
    title: "EU Mastercard checkout 504 during 3DS challenge",
    description: "French buyers hitting 504 timeout on PSD2 3DS2 bank challenge.",
    channel: "api-webhook",
    force_agent: "infra-agent",
  });
  assert.equal(hitB.data.ticket.memory_hit, true);

  // After the extra hit the desk is 2 hits / 5 tickets. Build a clean 2/4 fixture by
  // resetting and creating two cold tickets, promoting one class, then recalling it twice
  // after the second cold class is also resolved.
  await apiJson(env, "/api/demo/reset", "POST");

  const cold3ds = await apiJson<{ ticket: { id: string } }>(env, "/api/tickets", "POST", {
    title: "EU Visa/Mastercard checkout failing with 3DS timeout",
    description: "Customers in Germany get HTTP 504 during PSD2 3DS2 issuer verification.",
    channel: "web-chat",
    force_agent: "billing-agent",
  });
  const coldWebhook = await apiJson<{ ticket: { id: string } }>(env, "/api/tickets", "POST", {
    title: "Stripe invoice.paid webhook firing 3x causing duplicate credits",
    description: "API webhook monitor flagged 3 identical invoice.paid deliveries after 6s timeout.",
    channel: "api-webhook",
    force_agent: "infra-agent",
  });
  const awaitingAgain = await apiJson<{ metrics: { awaiting_approval: number; total_tickets: number } }>(
    env,
    "/api/metrics"
  );
  assert.equal(awaitingAgain.data.metrics.total_tickets, 2);
  assert.equal(awaitingAgain.data.metrics.awaiting_approval, 2);

  await apiJson(env, `/api/tickets/${cold3ds.data.ticket.id}/approve`, "POST", {
    root_cause: "EU ACS challenge exceeded 8s synchronous gateway timeout.",
    verified_resolution: "Enable async 3DS2 polling (25s window) on gateway-eu-west v2.14.",
    guardrails: "Never retry 504 authorization without checking payment_intent status.",
    approved_by: "tung-oncall@acme.dev",
  });
  await apiJson(env, `/api/tickets/${coldWebhook.data.ticket.id}/approve`, "POST", {
    root_cause: "Webhook retries credited the workspace because event.id was not deduplicated.",
    verified_resolution: "Pause replay and reconcile duplicate ledger rows by invoice_id.",
    guardrails: "Never delete raw webhook audit logs.",
    approved_by: "tung-oncall@acme.dev",
  });

  const hit3ds = await apiJson<{ ticket: { memory_hit: boolean } }>(env, "/api/tickets", "POST", {
    title: "Checkout API 504 gateway timeout on EU card SCA retries",
    description: "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks.",
    channel: "slack-alert",
    force_agent: "infra-agent",
  });
  const hitWebhook = await apiJson<{ ticket: { memory_hit: boolean } }>(env, "/api/tickets", "POST", {
    title: "Duplicate invoice.paid webhook retry credited the ledger twice",
    description: "invoice.paid webhook retried after timeout and created duplicate credits.",
    channel: "api-webhook",
    force_agent: "billing-agent",
  });
  assert.equal(hit3ds.data.ticket.memory_hit, true);
  assert.equal(hitWebhook.data.ticket.memory_hit, true);

  const twoOfFour = await apiJson<{
    metrics: {
      memory_hits: number;
      total_tickets: number;
      awaiting_approval: number;
      memory_hit_rate_pct: number | null;
      memory_hit_rate_numerator: number;
      memory_hit_rate_denominator: number;
      repeat_escalation_rate_drop_pct: number | null;
    };
  }>(env, "/api/metrics");
  assert.equal(twoOfFour.data.metrics.awaiting_approval, 0);
  assert.equal(twoOfFour.data.metrics.memory_hits, 2);
  assert.equal(twoOfFour.data.metrics.total_tickets, 4);
  assert.equal(twoOfFour.data.metrics.memory_hit_rate_numerator, 2);
  assert.equal(twoOfFour.data.metrics.memory_hit_rate_denominator, 4);
  assert.equal(twoOfFour.data.metrics.memory_hit_rate_pct, 50);
  assert.equal(twoOfFour.data.metrics.repeat_escalation_rate_drop_pct, null);
  assertNoPresentedFakeClaims("2/4 metrics payload", twoOfFour.data.metrics);

  const auditRes = await apiJson<{ markdown: string }>(env, "/api/artifacts/audit-report", "POST");
  assert.match(auditRes.data.markdown, /Memory hit rate: 2 \/ 4/);
  assert.match(auditRes.data.markdown, /Escalation reduction: not measured yet/);
  assert.equal(auditRes.data.markdown.includes("Escalation Drop"), false);
  assert.equal(auditRes.data.markdown.includes("50%"), false);
});

test("Approved diagnostic text 'Saved 275 tokens' survives approve -> cross-agent recall -> GET detail, while legacy demo templates are still sanitized", async () => {
  const { db, sqlite } = createInMemoryD1();
  const env = makeEnv(db);
  const diagnostic = "Saved 275 tokens";
  const verifiedResolution = `Enable async 3DS2 polling (25s window) on gateway-eu-west v2.14. Customer log line: ${diagnostic} per checkout after the change.`;

  // 1. Cold incident -> billing-agent MISS
  const cold = await apiJson<{ ticket: { id: string; memory_hit: boolean; status: string } }>(env, "/api/tickets", "POST", {
    title: "EU Visa/Mastercard checkout failing with 3DS timeout",
    description: "Customers in Germany get HTTP 504 during PSD2 3DS2 issuer verification.",
    channel: "web-chat",
    force_agent: "billing-agent",
  });
  assert.equal(cold.status, 201);
  assert.equal(cold.data.ticket.memory_hit, false);

  // 2. Operator approves with a verified resolution that legitimately contains "Saved 275 tokens"
  const approved = await apiJson<{ ticket: { id: string; status: string; final_response: string }; memory_id: string }>(
    env,
    `/api/tickets/${cold.data.ticket.id}/approve`,
    "POST",
    {
      root_cause: "EU ACS challenge exceeded 8s synchronous gateway timeout.",
      verified_resolution: verifiedResolution,
      guardrails: "Never retry 504 authorization without checking payment_intent status.",
      approved_by: "tung-oncall@acme.dev",
    }
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.data.ticket.status, "resolved_human_approved");
  assert.ok(approved.data.ticket.final_response.includes(diagnostic), "approve response must keep operator diagnostic text");

  const approvedDetail = await apiJson<{ ticket: { final_response: string; draft_resolution: string } }>(
    env,
    `/api/tickets/${cold.data.ticket.id}`
  );
  assert.equal(approvedDetail.status, 200);
  assert.ok(
    approvedDetail.data.ticket.final_response.includes(diagnostic),
    `GET approved ticket detail stripped operator diagnostic text: ${approvedDetail.data.ticket.final_response}`
  );

  // 3. Repeat incident on a different agent -> memory HIT reusing the approved fix
  const repeat = await apiJson<{ ticket: { id: string; memory_hit: boolean; assigned_agent: string; recalled_from_agent: string | null; recalled_memory_id: string | null } }>(
    env,
    "/api/tickets",
    "POST",
    {
      title: "Checkout API 504 gateway timeout on EU card SCA retries",
      description: "Slack alert on EU payment gateway: 504 timeouts during Visa/Mastercard SCA callbacks.",
      channel: "slack-alert",
      force_agent: "infra-agent",
    }
  );
  assert.equal(repeat.status, 201);
  assert.equal(repeat.data.ticket.memory_hit, true);
  assert.equal(repeat.data.ticket.assigned_agent, "infra-agent");
  assert.equal(repeat.data.ticket.recalled_from_agent, "billing-agent");
  assert.equal(repeat.data.ticket.recalled_memory_id, approved.data.memory_id);

  // 4. GET detail of the recalled ticket must preserve the approved diagnostic text
  const repeatDetail = await apiJson<{
    ticket: { memory_hit: boolean; final_response: string; draft_resolution: string; legacy_unmeasured_raw: string | null };
    traces: Array<{ reasoning: string }>;
  }>(env, `/api/tickets/${repeat.data.ticket.id}`);
  assert.equal(repeatDetail.status, 200);
  assert.equal(repeatDetail.data.ticket.memory_hit, true);
  assert.equal(repeatDetail.data.ticket.legacy_unmeasured_raw, null);
  assert.ok(
    repeatDetail.data.ticket.final_response.includes(diagnostic),
    `GET recalled ticket detail stripped operator diagnostic text: ${repeatDetail.data.ticket.final_response}`
  );
  assert.ok(repeatDetail.data.ticket.final_response.includes(`Applied Fix: ${verifiedResolution}`));
  assert.equal(repeatDetail.data.ticket.draft_resolution, verifiedResolution);

  const list = await apiJson<{ tickets: Array<{ id: string; final_response: string }> }>(env, "/api/tickets");
  const listedRepeat = list.data.tickets.find((t) => t.id === repeat.data.ticket.id);
  assert.ok(listedRepeat && listedRepeat.final_response.includes(diagnostic), "GET /api/tickets must keep operator diagnostic text");

  // 5. Legacy demo seed text stored in the DB is still sanitized on GET detail
  const legacyFinal =
    "Solved in 1 step from Meko Collective Memory (mem_legacy_v1, v1) — 0 repeat human work.\n\nRoot Cause: EU ACS challenge exceeded the gateway 8s timeout.\n\nApplied Fix: Enable async 3DS2 polling on gateway-eu-west. Saved 15220 tokens.\n\nGuardrail Checked: Never retry 504 without checking payment_intent status.";
  sqlite.prepare("UPDATE tickets SET final_response = ? WHERE id = ?").run(legacyFinal, repeat.data.ticket.id);
  sqlite
    .prepare("UPDATE decision_traces SET reasoning = ? WHERE ticket_id = ? AND step_index = 3")
    .run(
      "Resolved in 1 step without human escalation. Saved 15220 tokens (93%) vs context-stuffing baseline.",
      repeat.data.ticket.id
    );
  const storedFinal = sqlite.prepare("SELECT final_response FROM tickets WHERE id = ?").get(repeat.data.ticket.id) as {
    final_response: string;
  };
  assert.equal(storedFinal.final_response, legacyFinal, "legacy text must be present in DB so GET sanitization is what is tested");

  const legacyDetail = await apiJson<{
    ticket: { final_response: string };
    traces: Array<{ step_index: number; reasoning: string }>;
  }>(env, `/api/tickets/${repeat.data.ticket.id}`);
  assert.equal(legacyDetail.status, 200);
  assertNoPresentedFakeClaims("legacy demo ticket detail", legacyDetail.data);
  assert.equal(legacyDetail.data.ticket.final_response.includes("Saved 15220 tokens"), false);
  const legacyTrace = legacyDetail.data.traces.find((tr) => tr.step_index === 3);
  assert.ok(legacyTrace);
  assert.equal(legacyTrace!.reasoning.includes("15220"), false);
  assert.equal(legacyTrace!.reasoning.includes("93%"), false);
  assert.match(legacyTrace!.reasoning, /Resolved from shared memory without human escalation/);
  assert.match(legacyDetail.data.ticket.final_response, /Applied Fix: Enable async 3DS2 polling on gateway-eu-west\./);
});
