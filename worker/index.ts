import type { AgentId, MekoMcpLogRecord, TicketChannel } from "../shared/types.ts";
import { isLegacyUnmeasuredTokenLog } from "../shared/honesty.ts";
import type { Env } from "./env.ts";
import {
  approveAndPromoteTicket,
  getDeskMetrics,
  intakeTicket,
  resetDemoData,
  rowToTicket,
  rowToTrace,
  supersedeMemory,
} from "./agents/engine.ts";
import { DEMO_SCENARIOS } from "./agents/scenarios.ts";
import { createMekoService, safeParseJson } from "./meko/index.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function badRequest(message: string, status = 400): Response {
  return json({ error: message }, status);
}

export async function handleApiRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    const meko = createMekoService(env);

    if (method === "GET" && path === "/api/health") {
      return json({
        ok: true,
        service: "never-solve-it-twice",
        meko_mode: meko.mode,
        datapack_id: meko.datapackId,
        meko_endpoint: meko.endpoint,
      });
    }

    if (method === "GET" && path === "/api/scenarios") {
      return json({ scenarios: DEMO_SCENARIOS });
    }

    if (method === "GET" && path === "/api/metrics") {
      const [metrics, selfLearning] = await Promise.all([
        getDeskMetrics(env.DB, meko),
        meko.selflearningStatus({}),
      ]);
      return json({ metrics, self_learning: selfLearning });
    }

    if (method === "GET" && path === "/api/tickets") {
      const rows = await env.DB.prepare("SELECT * FROM tickets ORDER BY created_at DESC LIMIT 50").all<
        Record<string, unknown>
      >();
      return json({ tickets: rows.results.map(rowToTicket) });
    }

    const ticketDetailMatch = path.match(/^\/api\/tickets\/([^/]+)$/);
    if (method === "GET" && ticketDetailMatch) {
      const ticketId = ticketDetailMatch[1];
      const [tRow, trRows] = await Promise.all([
        env.DB.prepare("SELECT * FROM tickets WHERE id = ?").bind(ticketId).first<Record<string, unknown>>(),
        env.DB.prepare("SELECT * FROM decision_traces WHERE ticket_id = ? ORDER BY step_index ASC")
          .bind(ticketId)
          .all<Record<string, unknown>>(),
      ]);
      if (!tRow) return badRequest("Ticket not found", 404);
      return json({
        ticket: rowToTicket(tRow),
        traces: trRows.results.map(rowToTrace),
      });
    }

    if (method === "POST" && path === "/api/tickets") {
      const body = (await request.json()) as {
        title?: string;
        description?: string;
        channel?: TicketChannel;
        customer_tier?: string;
        force_agent?: AgentId;
      };
      if (!body.title?.trim() || !body.description?.trim()) {
        return badRequest("title and description are required");
      }
      const res = await intakeTicket(env.DB, meko, {
        title: body.title.trim(),
        description: body.description.trim(),
        channel: body.channel ?? "web-chat",
        customer_tier: body.customer_tier,
        force_agent: body.force_agent,
      });
      return json(res, 201);
    }

    const approveMatch = path.match(/^\/api\/tickets\/([^/]+)\/approve$/);
    if (method === "POST" && approveMatch) {
      const ticketId = approveMatch[1];
      const body = (await request.json()) as {
        root_cause?: string;
        verified_resolution?: string;
        guardrails?: string;
        approved_by?: string;
        tags?: string[];
      };
      if (!body.root_cause?.trim() || !body.verified_resolution?.trim()) {
        return badRequest("root_cause and verified_resolution are required");
      }
      const res = await approveAndPromoteTicket(env.DB, meko, ticketId, {
        root_cause: body.root_cause,
        verified_resolution: body.verified_resolution,
        guardrails: body.guardrails ?? "Verify rollback and idempotency before applying.",
        approved_by: body.approved_by,
        tags: body.tags,
      });
      return json(res);
    }

    if (method === "GET" && path === "/api/memories") {
      const res = await meko.memoryGetAll({});
      return json(res);
    }

    const supersedeMatch = path.match(/^\/api\/memories\/([^/]+)\/supersede$/);
    if (method === "POST" && supersedeMatch) {
      const memoryId = supersedeMatch[1];
      const body = (await request.json()) as {
        new_root_cause?: string;
        new_resolution?: string;
        new_guardrails?: string;
        reason?: string;
        approved_by?: string;
      };
      if (!body.new_resolution?.trim() || !body.reason?.trim()) {
        return badRequest("new_resolution and reason are required");
      }
      const res = await supersedeMemory(env.DB, meko, memoryId, {
        new_root_cause: body.new_root_cause,
        new_resolution: body.new_resolution,
        new_guardrails: body.new_guardrails,
        reason: body.reason,
        approved_by: body.approved_by,
      });
      return json(res);
    }

    if (method === "GET" && path === "/api/mcp-logs") {
      const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? 40)));
      const rows = await env.DB.prepare(
        "SELECT * FROM meko_mcp_logs ORDER BY created_at DESC LIMIT ?"
      )
        .bind(limit)
        .all<Record<string, unknown>>();
      const logs: MekoMcpLogRecord[] = rows.results.map((r) => ({
        id: String(r.id),
        mode: String(r.mode) as MekoMcpLogRecord["mode"],
        rpc_method: String(r.rpc_method),
        tool_name: String(r.tool_name),
        agent_id: String(r.agent_id),
        conversation_id: r.conversation_id ? String(r.conversation_id) : null,
        datapack_id: r.datapack_id ? String(r.datapack_id) : null,
        request: safeParseJson(String(r.request_json || "{}")),
        response: safeParseJson(String(r.response_json || "{}")),
        is_error: Number(r.is_error ?? 0) === 1,
        latency_ms: Number(r.latency_ms ?? 0),
        created_at: String(r.created_at),
        measurement_status:
          String(r.measurement_status ?? "") === "invalid_unmeasured" ||
          isLegacyUnmeasuredTokenLog(String(r.tool_name))
            ? "invalid_unmeasured"
            : "measured",
      }));
      return json({ logs });
    }

    if (method === "POST" && path === "/api/artifacts/audit-report") {
      const metrics = await getDeskMetrics(env.DB, meko);
      const { memories } = await meko.memoryGetAll({});
      const conv = await meko.conversationCreate({
        agent_id: "triage-agent",
        session_id: `audit-report-${Date.now()}`,
        title: "Collective Memory Audit Report",
      });
      const md = [
        "# Never Solve It Twice — Meko Collective Memory Audit Report",
        `Generated: ${new Date().toISOString()}`,
        `Meko Mode: ${metrics.mode} | Datapack: ${metrics.datapack_id}`,
        "",
        "## Metrics",
        `- Total tickets: ${metrics.total_tickets} (Hits: ${metrics.memory_hits}, Cold misses: ${metrics.cold_misses})`,
        `- Cross-agent memory reuses: ${metrics.cross_agent_reuses}`,
        `- Memory hit rate: ${metrics.memory_hit_rate_numerator} / ${metrics.memory_hit_rate_denominator}`,
        `- Escalation reduction: not measured yet`,
        `- Token savings: not measured yet`,
        `- Avg steps: not measured yet`,
        "",
        "## Collective Memories",
        ...memories.map(
          (m) =>
            `- [${m.status.toUpperCase()} v${m.version}] ${m.memory_id} (${m.incident_class}) — learned by ${m.learned_by_agent}, approved by ${m.approved_by}, reuses: ${m.reuse_count}`
        ),
      ].join("\n");

      const artifact = await meko.artifactPut({
        conversation_id: conv.conversation_id,
        agent_id: "triage-agent",
        filename: "collective-memory-audit.md",
        content_type: "text/markdown",
        content_text: md,
      });
      return json({ artifact, markdown: md });
    }

    if (method === "POST" && path === "/api/demo/reset") {
      await resetDemoData(env.DB);
      return json({ ok: true });
    }

    return badRequest("Not found", 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Internal error";
    console.error(JSON.stringify({ level: "error", path, method, message }));
    return json({ error: message }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApiRequest(request, env);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
