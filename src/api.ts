import type {
  AgentId,
  DecisionTraceStep,
  DemoScenario,
  DeskMetrics,
  MekoMcpLogRecord,
  SharedMemoryRecord,
  TicketChannel,
  TicketRecord,
} from "../shared/types";

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getScenarios: () => req<{ scenarios: DemoScenario[] }>("/api/scenarios"),
  getMetrics: () =>
    req<{
      metrics: DeskMetrics;
      self_learning: {
        datapack_id: string;
        high_band_pct: number;
        low_band_queries: Array<{ query: string; incident_class: string; top_score: number }>;
        todos: Array<{ id: string; kind: string; summary: string }>;
      };
    }>("/api/metrics"),
  getTickets: () => req<{ tickets: TicketRecord[] }>("/api/tickets"),
  getTicketDetail: (id: string) =>
    req<{ ticket: TicketRecord; traces: DecisionTraceStep[] }>(`/api/tickets/${id}`),
  createTicket: (body: {
    title: string;
    description: string;
    channel: TicketChannel;
    customer_tier?: string;
    force_agent?: AgentId;
  }) =>
    req<{ ticket: TicketRecord; traces: DecisionTraceStep[] }>("/api/tickets", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  approveTicket: (
    id: string,
    body: {
      root_cause: string;
      verified_resolution: string;
      guardrails: string;
      approved_by?: string;
    }
  ) =>
    req<{ ticket: TicketRecord; memory_id: string }>(`/api/tickets/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  getMemories: () => req<{ memories: SharedMemoryRecord[]; total: number }>("/api/memories"),
  supersedeMemory: (
    id: string,
    body: {
      new_resolution: string;
      new_guardrails?: string;
      reason: string;
      approved_by?: string;
    }
  ) =>
    req<{ old_memory_id: string; new_memory_id: string; new_version: number }>(
      `/api/memories/${id}/supersede`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  getMcpLogs: () => req<{ logs: MekoMcpLogRecord[] }>("/api/mcp-logs?limit=50"),
  exportAudit: () =>
    req<{ artifact: { content_hash: string; filename: string }; markdown: string }>(
      "/api/artifacts/audit-report",
      { method: "POST" }
    ),
  resetDemo: () => req<{ ok: boolean }>("/api/demo/reset", { method: "POST" }),
};
