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
import { api } from "./api";

interface AppState {
  theme: "dark" | "light";
  scenarios: DemoScenario[];
  metrics: DeskMetrics | null;
  tickets: TicketRecord[];
  selectedTicketId: string | null;
  selectedTraces: DecisionTraceStep[];
  memories: SharedMemoryRecord[];
  mcpLogs: MekoMcpLogRecord[];
  inspectorTab: "memories" | "mcp";
  supersedingMemoryId: string | null;
  guidedStep: number; // 0 = idle, 1 = cold created, 2 = promoted, 3 = cross-agent hit
  busy: boolean;
  toast: string | null;
}

const state: AppState = {
  theme: "dark",
  scenarios: [],
  metrics: null,
  tickets: [],
  selectedTicketId: null,
  selectedTraces: [],
  memories: [],
  mcpLogs: [],
  inspectorTab: "memories",
  supersedingMemoryId: null,
  guidedStep: 0,
  busy: false,
  toast: null,
};

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const NOT_MEASURED = "not measured yet";

function formatMeasuredNumber(value: number | null | undefined, suffix = ""): string {
  if (value === null || value === undefined) return NOT_MEASURED;
  return `${value.toLocaleString()}${suffix}`;
}

function formatTokenPair(mekoTokens: number | null, baselineTokens: number | null): string {
  if (mekoTokens === null || baselineTokens === null) return `Tokens: ${NOT_MEASURED}`;
  return `Tokens: ${mekoTokens.toLocaleString()} vs ${baselineTokens.toLocaleString()} baseline`;
}

function formatSavedTokens(baselineTokens: number | null, mekoTokens: number | null): string {
  if (baselineTokens === null || mekoTokens === null) return `Saved tokens: ${NOT_MEASURED}`;
  return `Saved ${(baselineTokens - mekoTokens).toLocaleString()} tokens`;
}

function formatTraceMetrics(tokensUsed: number | null, latencyMs: number | null): string {
  if (tokensUsed === null && latencyMs === null) return NOT_MEASURED;
  const tokens = tokensUsed === null ? NOT_MEASURED : `${tokensUsed} tok`;
  const latency = latencyMs === null ? NOT_MEASURED : `${latencyMs}ms`;
  return `${tokens} · ${latency}`;
}

function formatTicketMetrics(stepsTaken: number | null, mekoTokens: number | null): string {
  if (stepsTaken === null && mekoTokens === null) return NOT_MEASURED;
  return `${formatMeasuredNumber(stepsTaken, " step(s)")} · ${formatMeasuredNumber(mekoTokens, " tok")}`;
}

function showToast(msg: string) {
  state.toast = msg;
  render();
  setTimeout(() => {
    if (state.toast === msg) {
      state.toast = null;
      render();
    }
  }, 3600);
}

async function refreshAll(selectId?: string) {
  const [mRes, tRes, memRes, logRes] = await Promise.all([
    api.getMetrics(),
    api.getTickets(),
    api.getMemories(),
    api.getMcpLogs(),
  ]);
  state.metrics = mRes.metrics;
  state.tickets = tRes.tickets;
  state.memories = memRes.memories;
  state.mcpLogs = logRes.logs;

  const targetId = selectId ?? state.selectedTicketId ?? state.tickets[0]?.id ?? null;
  state.selectedTicketId = targetId;
  if (targetId) {
    try {
      const detail = await api.getTicketDetail(targetId);
      state.selectedTraces = detail.traces;
    } catch {
      state.selectedTraces = [];
    }
  } else {
    state.selectedTraces = [];
  }
  render();
}

async function runGuidedDemo() {
  if (state.busy) return;
  state.busy = true;
  state.guidedStep = 1;
  render();

  try {
    state.selectedTicketId = null;
    state.selectedTraces = [];
    await api.resetDemo();
    // Step 1: Cold incident hits Billing Agent
    const s1 = state.scenarios[0];
    const r1 = await api.createTicket({
      title: s1.title,
      description: s1.description,
      channel: s1.channel,
      customer_tier: s1.customer_tier,
      force_agent: "billing-agent",
    });
    await refreshAll(r1.ticket.id);
    showToast("Step 1/3: Cold incident MISS on billing-agent -> promoting verified fix...");

    // Step 2: Human operator approves & promotes to Meko Shared Memory
    state.guidedStep = 2;
    render();
    await api.approveTicket(r1.ticket.id, {
      root_cause: r1.ticket.draft_root_cause,
      verified_resolution: r1.ticket.draft_resolution,
      guardrails: r1.ticket.draft_guardrails,
      approved_by: "oncall-lead@acme.dev",
    });
    await refreshAll(r1.ticket.id);
    showToast("Step 2/3: Fix promoted to Meko Collective Memory -> sending repeat ticket to infra-agent...");

    // Step 3: Related incident hits DIFFERENT agent (Infra Agent) on Slack channel -> HIT!
    state.guidedStep = 3;
    render();
    const s2 = state.scenarios[1];
    const r2 = await api.createTicket({
      title: s2.title,
      description: s2.description,
      channel: s2.channel,
      customer_tier: s2.customer_tier,
      force_agent: "infra-agent",
    });
    await refreshAll(r2.ticket.id);
    showToast("Step 3/3: CROSS-AGENT HIT! infra-agent resolved from billing-agent's Meko memory.");
  } catch (err) {
    showToast(`Demo error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    state.busy = false;
    render();
  }
}

function render(): void {
  document.documentElement.setAttribute("data-theme", state.theme);
  const root = document.getElementById("app")!;
  const m = state.metrics;
  const selected = state.tickets.find((t) => t.id === state.selectedTicketId) ?? null;

  root.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">M</div>
        <div>
          <h1>Never Solve It Twice</h1>
          <div class="brand-sub">Multi-Agent Support Desk · Meko Collective Shared Memory (YugabyteDB ContextCon)</div>
        </div>
      </div>
      <div class="topbar-actions">
        <span class="mode-pill ${m?.mode === "cloud" ? "cloud" : ""}">
          MEKO: ${m ? `${m.mode.toUpperCase()} · ${m.datapack_id}` : "loading..."}
        </span>
        <button id="btn-guided" class="btn-primary" ${state.busy ? "disabled" : ""}>
          ▶ Run Guided 3-Step Demo
        </button>
        <button id="btn-audit" class="btn-ghost" ${state.busy ? "disabled" : ""}>
          Export Audit Artifact
        </button>
        <button id="btn-reset" class="btn-ghost" ${state.busy ? "disabled" : ""}>
          Reset Demo
        </button>
        <button id="btn-theme" class="btn-ghost">
          ${state.theme === "dark" ? "☀ Light" : "☾ Dark"}
        </button>
      </div>
    </header>

    <main class="shell">
      <section class="metrics-grid">
        <div class="metric-card">
          <div class="metric-label">Shared Memory Hits</div>
          <div class="metric-value val-green">${m?.memory_hits ?? 0} / ${m?.total_tickets ?? 0}</div>
          <div class="metric-sub">cold misses: ${m?.cold_misses ?? 0}</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Cross-Agent Reuses</div>
          <div class="metric-value val-accent">${m?.cross_agent_reuses ?? 0}</div>
          <div class="metric-sub">total reuses: ${m?.total_memory_reuses ?? 0}</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Memory hit rate</div>
          <div class="metric-value val-green">${m?.memory_hit_rate_numerator ?? 0} / ${m?.memory_hit_rate_denominator ?? 0}</div>
          <div class="metric-sub">${
            m?.memory_hit_rate_pct == null ? "no tickets yet" : `${m.memory_hit_rate_pct}% of tickets`
          } · escalation reduction: ${NOT_MEASURED}</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Steps: Cold → Hit</div>
          <div class="metric-value">${
            m?.avg_steps_cold == null || m?.avg_steps_hit == null
              ? NOT_MEASURED
              : `${m.avg_steps_cold} → ${m.avg_steps_hit}`
          }</div>
          <div class="metric-sub">avg agent steps/ticket</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Tokens Saved</div>
          <div class="metric-value val-green">${
            m?.token_savings_pct == null ? NOT_MEASURED : `${m.token_savings_pct}%`
          }</div>
          <div class="metric-sub">${
            m?.tokens_saved == null ? "token counts pending" : `${m.tokens_saved.toLocaleString()} tokens`
          }</div>
        </div>
        <div class="metric-card">
          <div class="metric-label">Live Meko MCP Calls</div>
          <div class="metric-value val-amber">${m?.total_mcp_calls ?? 0}</div>
          <div class="metric-sub">active mem: ${m?.active_memories ?? 0} · sup: ${m?.superseded_memories ?? 0}</div>
        </div>
      </section>

      <section class="guided-bar">
        <div class="guided-steps">
          <span class="guided-step ${state.guidedStep >= 1 ? "done" : ""}">1. Cold Incident → Billing Agent (MISS)</span>
          <span class="guided-step ${state.guidedStep >= 2 ? "done" : ""}">2. Operator Approves → Promote to Meko Collective Memory</span>
          <span class="guided-step ${state.guidedStep >= 3 ? "done" : ""}">3. Repeat Ticket → Infra Agent (Cross-Agent HIT)</span>
          <span class="guided-step">4. Supersede Outdated Fix → Stale Workaround Blocked</span>
        </div>
        <div style="font-size:11.5px;color:var(--muted);">
          3 Agents sharing 1 Meko datapack: <code>triage-agent</code> · <code>billing-agent</code> · <code>infra-agent</code>
        </div>
      </section>

      <section class="workspace">
        <!-- LEFT: Ticket Intake + Pre-seeded Scenarios + Inbox -->
        <div style="display:flex;flex-direction:column;gap:14px;">
          <div class="panel">
            <div class="panel-head">
              <h2>Incoming Ticket Intake</h2>
              <span class="badge">3 Agents</span>
            </div>
            <div class="panel-body">
              <form id="ticket-form">
                <div class="field">
                  <label for="f-title">Incident Title</label>
                  <input id="f-title" required placeholder="e.g. EU card checkout 504 on 3DS challenge" />
                </div>
                <div class="field">
                  <label for="f-desc">Symptoms & Context</label>
                  <textarea id="f-desc" required placeholder="Describe error logs, affected region, or customer report..."></textarea>
                </div>
                <div class="row-2">
                  <div class="field">
                    <label for="f-channel">Channel</label>
                    <select id="f-channel">
                      <option value="web-chat">web-chat</option>
                      <option value="slack-alert">slack-alert</option>
                      <option value="api-webhook">api-webhook</option>
                      <option value="email">email</option>
                    </select>
                  </div>
                  <div class="field">
                    <label for="f-agent">Target Specialist</label>
                    <select id="f-agent">
                      <option value="">Auto (Triage Agent)</option>
                      <option value="billing-agent">billing-agent</option>
                      <option value="infra-agent">infra-agent</option>
                    </select>
                  </div>
                </div>
                <button type="submit" class="btn-primary" style="width:100%;" ${state.busy ? "disabled" : ""}>
                  Submit Ticket → Query Meko Memory
                </button>
              </form>

              <div style="margin-top:12px;font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:650;">
                Pre-seeded Scenarios (1-click load & run)
              </div>
              <div class="scenario-list">
                ${state.scenarios
                  .map(
                    (s) => `
                  <button type="button" class="scenario-btn" data-scenario="${esc(s.id)}">
                    <span class="scenario-step">${esc(s.step_label)}</span>
                    <span class="scenario-title">${esc(s.title)}</span>
                    <span class="scenario-hint">${esc(s.hint)}</span>
                  </button>
                `
                  )
                  .join("")}
              </div>
            </div>
          </div>

          <div class="panel">
            <div class="panel-head">
              <h2>Ticket Queue (${state.tickets.length})</h2>
            </div>
            <div class="panel-body">
              ${
                state.tickets.length === 0
                  ? '<div class="empty">No tickets yet. Click <strong>Run Guided 3-Step Demo</strong> or pick a scenario above.</div>'
                  : `<div class="ticket-list">${state.tickets
                      .map(
                        (t) => `
                    <div class="ticket-item ${t.id === state.selectedTicketId ? "selected" : ""}" data-ticket="${esc(t.id)}">
                      <div class="ticket-row">
                        <span style="font-family:var(--mono);font-size:11px;color:var(--muted);">${esc(t.external_ref)} · ${esc(t.channel)}</span>
                        <span class="badge ${t.memory_hit ? "badge-hit" : "badge-miss"}">
                          ${t.memory_hit ? "MEMORY HIT" : t.status === "resolved_human_approved" ? "PROMOTED" : "COLD MISS"}
                        </span>
                      </div>
                      <div style="font-weight:600;font-size:12.5px;">${esc(t.title)}</div>
                      <div class="ticket-row" style="font-size:11px;color:var(--muted);">
                        <span>${esc(t.assigned_agent)}</span>
                        <span>${esc(formatTicketMetrics(t.steps_taken, t.meko_tokens))}</span>
                      </div>
                    </div>
                  `
                      )
                      .join("")}</div>`
              }
            </div>
          </div>
        </div>

        <!-- CENTER: Active Ticket Workspace + Human Approval Gate + Decision Trace -->
        <div class="panel">
          <div class="panel-head">
            <h2>${selected ? `${esc(selected.external_ref)} · Active Agent Workspace` : "Agent Workspace & Decision Trace"}</h2>
            ${
              selected
                ? `<div style="display:flex;gap:6px;">
                    <span class="badge badge-agent">${esc(selected.assigned_agent)}</span>
                    <span class="badge">${esc(selected.incident_class)}</span>
                  </div>`
                : ""
            }
          </div>
          <div class="panel-body">
            ${selected ? renderTicketDetail(selected, state.selectedTraces) : '<div class="empty">Select a ticket or click <strong>Run Guided 3-Step Demo</strong> to watch Triage, Billing, and Infra agents share Meko collective memory in real time.</div>'}
          </div>
        </div>

        <!-- RIGHT: Live Meko Memory Inspector & MCP Call Log -->
        <div class="panel inspector-col">
          <div class="panel-head">
            <h2>Meko Inspector</h2>
            <div class="tabs">
              <button class="tab-btn ${state.inspectorTab === "memories" ? "active" : ""}" data-tab="memories">
                Shared Memory (${state.memories.length})
              </button>
              <button class="tab-btn ${state.inspectorTab === "mcp" ? "active" : ""}" data-tab="mcp">
                MCP Call Log (${state.mcpLogs.length})
              </button>
            </div>
          </div>
          <div class="panel-body" style="max-height:780px;overflow-y:auto;">
            ${state.inspectorTab === "memories" ? renderMemoryInspector() : renderMcpLog()}
          </div>
        </div>
      </section>
    </main>
    ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ""}
  `;

  bindEvents();
}

function renderTicketDetail(t: TicketRecord, traces: DecisionTraceStep[]): string {
  const recalledBanner = t.memory_hit
    ? `
      <div class="hit-banner">
        <h3>✓ Solved from Meko Shared Memory</h3>
        <div style="font-size:12.5px;margin-bottom:6px;">${esc(t.match_reasoning ?? "")}</div>
        <div style="display:flex;flex-wrap:wrap;gap:6px;">
          <span class="badge badge-hit">Memory: ${esc(t.recalled_memory_id ?? "")}</span>
          <span class="badge">Score: ${(t.recalled_memory_score ?? 0).toFixed(2)}</span>
          <span class="badge badge-agent">Learned by: ${esc(t.recalled_from_agent ?? "")} → Reused by: ${esc(t.assigned_agent)}</span>
          <span class="badge">${esc(formatSavedTokens(t.baseline_tokens, t.meko_tokens))}</span>
        </div>
      </div>
    `
    : "";

  const supersededNotice =
    t.skipped_superseded.length > 0
      ? `
      <div class="superseded-notice">
        <strong>⚠ Stale workaround prevented:</strong> Meko search filtered out ${t.skipped_superseded.length} superseded memory version(s):
        ${t.skipped_superseded
          .map(
            (s) =>
              `<code>${esc(s.memory_id)}</code> (v${s.version}, replaced by <code>${esc(s.superseded_by_memory_id ?? "newer")}</code>: ${esc(s.supersede_reason ?? "updated")})`
          )
          .join("; ")}
      </div>
    `
      : "";

  const approvalSection =
    t.status === "awaiting_approval"
      ? `
      <div style="border:1px solid var(--amber);border-radius:8px;padding:12px;margin:12px 0;background:var(--amber-soft);">
        <div style="font-weight:650;margin-bottom:8px;color:var(--amber);">
          Human-in-the-Loop Gate — Verify & Promote Fix to Meko Shared Memory
        </div>
        <form id="approve-form" data-ticket-id="${esc(t.id)}">
          <div class="field">
            <label>Verified Root Cause</label>
            <textarea id="ap-root" required>${esc(t.draft_root_cause)}</textarea>
          </div>
          <div class="field">
            <label>Verified Resolution</label>
            <textarea id="ap-res" required>${esc(t.draft_resolution)}</textarea>
          </div>
          <div class="field">
            <label>Guardrails (What agents must NOT do)</label>
            <textarea id="ap-guard" required>${esc(t.draft_guardrails)}</textarea>
          </div>
          <div class="field">
            <label>Approved By (Provenance)</label>
            <input id="ap-by" value="oncall-lead@acme.dev" required />
          </div>
          <button type="submit" class="btn-success" style="width:100%;" ${state.busy ? "disabled" : ""}>
            ✓ Approve & Promote to Meko Shared Memory (memory_add + memory_promote)
          </button>
        </form>
      </div>
    `
      : `
      <div class="kv-grid">
        <div class="kv-box">
          <strong>Root Cause</strong>
          ${esc(t.draft_root_cause)}
        </div>
        <div class="kv-box">
          <strong>Verified Resolution</strong>
          ${esc(t.draft_resolution)}
        </div>
        <div class="kv-box" style="grid-column:1 / -1;">
          <strong>Guardrails</strong>
          ${esc(t.draft_guardrails)}
        </div>
      </div>
    `;

  return `
    <div style="margin-bottom:10px;">
      <div style="font-size:16px;font-weight:650;">${esc(t.title)}</div>
      <div style="color:var(--muted);margin-top:4px;">${esc(t.description)}</div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
        <span class="badge">Channel: ${esc(t.channel)}</span>
        <span class="badge">Conversation: ${esc(t.meko_conversation_id)}</span>
        <span class="badge">${esc(formatTokenPair(t.meko_tokens, t.baseline_tokens))}</span>
        ${t.promoted_memory_id ? `<span class="badge badge-hit">Promoted: ${esc(t.promoted_memory_id)}</span>` : ""}
      </div>
    </div>

    ${recalledBanner}
    ${supersededNotice}
    ${approvalSection}

    <div style="margin-top:14px;">
      <div style="font-size:11.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);font-weight:650;">
        Decision Trace ("Why did the agent do that?")
      </div>
      <div class="trace-list">
        ${traces
          .map(
            (tr) => `
          <div class="trace-step">
            <div class="trace-head">
              <div>
                <span class="badge badge-agent">Step ${tr.step_index} · ${esc(tr.agent_id)}</span>
                <span class="badge" style="margin-left:4px;">${esc(tr.action)}</span>
              </div>
              <div style="font-family:var(--mono);font-size:10.5px;color:var(--muted);">
                ${tr.meko_tool ? `MCP: ${esc(tr.meko_tool)} · ` : ""}${esc(formatTraceMetrics(tr.tokens_used, tr.latency_ms))}
              </div>
            </div>
            <div style="font-size:12.5px;">${esc(tr.reasoning)}</div>
          </div>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderMemoryInspector(): string {
  if (state.memories.length === 0) {
    return '<div class="empty">No collective memories yet. Approve a cold incident to promote your first verified fix into Meko Shared Memory.</div>';
  }
  return state.memories
    .map((mem) => {
      const isSuperseding = state.supersedingMemoryId === mem.memory_id;
      return `
      <div class="mem-card ${mem.status === "superseded" ? "superseded" : ""}">
        <div class="ticket-row">
          <span class="badge ${mem.status === "superseded" ? "badge-superseded" : "badge-hit"}">
            ${mem.status.toUpperCase()} · v${mem.version}
          </span>
          <span class="badge">${esc(mem.incident_class)}</span>
        </div>
        <div style="font-weight:650;margin-top:5px;">${esc(mem.title)}</div>
        <div class="mem-meta">
          <span>id: ${esc(mem.memory_id)}</span>
          <span>by: ${esc(mem.learned_by_agent)}</span>
          <span>approved: ${esc(mem.approved_by)}</span>
          <span>reuses: ${mem.reuse_count} (cross-agent: ${mem.cross_agent_reuse_count})</span>
        </div>
        <div style="font-size:12px;margin-top:4px;"><strong>Fix:</strong> ${esc(mem.verified_resolution)}</div>
        <div style="font-size:11.5px;color:var(--muted);margin-top:3px;"><strong>Guardrail:</strong> ${esc(mem.guardrails)}</div>
        ${
          mem.status === "superseded"
            ? `<div style="font-size:11.5px;color:var(--red);margin-top:5px;">Superseded by <code>${esc(mem.superseded_by_memory_id ?? "")}</code>: ${esc(mem.supersede_reason ?? "")}</div>`
            : `
              <div style="margin-top:8px;">
                <button type="button" class="btn-warn" data-start-supersede="${esc(mem.memory_id)}" style="font-size:11.5px;padding:4px 9px;">
                  ${isSuperseding ? "Cancel Update" : "Supersede / Update Fix"}
                </button>
              </div>
            `
        }
        ${
          isSuperseding
            ? `
            <form class="supersede-form" data-memory-id="${esc(mem.memory_id)}" style="margin-top:8px;padding-top:8px;border-top:1px solid var(--border);">
              <div class="field">
                <label>New Verified Fix (v${mem.version + 1})</label>
                <textarea class="sup-res" required>Permanent fix: enforce idempotency key (event.id) via YSQL UNIQUE index and return HTTP 200 within 1.5s via async queue.</textarea>
              </div>
              <div class="field">
                <label>Reason Old Fix Is Invalidated</label>
                <input class="sup-reason" required value="Temporary v1 workaround caused delayed credits; v2 permanent idempotency index deployed." />
              </div>
              <button type="submit" class="btn-primary" style="width:100%;">
                Save v${mem.version + 1} & Invalidate v${mem.version}
              </button>
            </form>
          `
            : ""
        }
      </div>
    `;
    })
    .join("");
}

function renderMcpLog(): string {
  if (state.mcpLogs.length === 0) {
    return '<div class="empty">No Meko MCP calls logged yet.</div>';
  }
  return state.mcpLogs
    .map(
      (l) => `
      <div class="mcp-log">
        <div class="ticket-row">
          <span style="color:${l.is_error ? "var(--red)" : "var(--green)"};font-weight:650;">
            ${esc(l.rpc_method)} → ${esc(l.tool_name)}
          </span>
          <span style="color:var(--muted);">${esc(l.mode)} · ${l.latency_ms}ms</span>
        </div>
        <div style="color:var(--muted);margin-top:2px;">
          agent=${esc(l.agent_id)} ${l.conversation_id ? `· conv=${esc(l.conversation_id)}` : ""}
          ${
            l.measurement_status === "invalid_unmeasured"
              ? " · invalid/unmeasured token usage (legacy; not a real measurement)"
              : ""
          }
        </div>
        <pre>${
          l.measurement_status === "invalid_unmeasured" ? "legacy audit args (unmeasured): " : "args: "
        }${esc(JSON.stringify(l.request))}</pre>
      </div>
    `
    )
    .join("");
}

function bindEvents(): void {
  document.getElementById("btn-guided")?.addEventListener("click", () => void runGuidedDemo());
  document.getElementById("btn-theme")?.addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    render();
  });
  document.getElementById("btn-reset")?.addEventListener("click", async () => {
    state.busy = true;
    state.guidedStep = 0;
    state.supersedingMemoryId = null;
    state.selectedTicketId = null;
    state.selectedTraces = [];
    render();
    await api.resetDemo();
    await refreshAll();
    state.busy = false;
    showToast("Demo state reset.");
  });
  document.getElementById("btn-audit")?.addEventListener("click", async () => {
    try {
      const res = await api.exportAudit();
      await refreshAll();
      showToast(`Stored Meko artifact ${res.artifact.filename} (${res.artifact.content_hash.slice(0, 10)}...)`);
    } catch (err) {
      showToast(`Audit export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  document.getElementById("ticket-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = (document.getElementById("f-title") as HTMLInputElement).value.trim();
    const description = (document.getElementById("f-desc") as HTMLTextAreaElement).value.trim();
    const channel = document.querySelector<HTMLSelectElement>("#f-channel")!.value as TicketChannel;
    const forceAgentRaw = document.querySelector<HTMLSelectElement>("#f-agent")!.value;
    const force_agent = forceAgentRaw ? (forceAgentRaw as AgentId) : undefined;
    if (!title || !description) return;
    state.busy = true;
    render();
    try {
      const res = await api.createTicket({ title, description, channel, force_agent });
      await refreshAll(res.ticket.id);
      showToast(
        res.ticket.memory_hit
          ? `MEMORY HIT! ${res.ticket.assigned_agent} resolved ${res.ticket.external_ref} from shared memory.`
          : `COLD MISS on ${res.ticket.assigned_agent}. Review & promote fix to Meko.`
      );
    } catch (err) {
      showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = false;
      render();
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-scenario]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const sc = state.scenarios.find((s) => s.id === btn.dataset.scenario);
      if (!sc || state.busy) return;
      state.busy = true;
      render();
      try {
        const res = await api.createTicket({
          title: sc.title,
          description: sc.description,
          channel: sc.channel,
          customer_tier: sc.customer_tier,
          force_agent: sc.suggested_agent,
        });
        await refreshAll(res.ticket.id);
        showToast(
          res.ticket.memory_hit
            ? `HIT! ${res.ticket.assigned_agent} recalled ${res.ticket.recalled_memory_id} from shared memory.`
            : `Cold incident created (${res.ticket.external_ref}) — ready for human approval.`
        );
      } catch (err) {
        showToast(`Error: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        state.busy = false;
        render();
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-ticket]").forEach((el) => {
    el.addEventListener("click", () => {
      const id = el.dataset.ticket;
      if (id) void refreshAll(id);
    });
  });

  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.inspectorTab = btn.dataset.tab === "mcp" ? "mcp" : "memories";
      render();
    });
  });

  document.getElementById("approve-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.currentTarget as HTMLFormElement;
    const ticketId = form.dataset.ticketId!;
    const root_cause = (document.getElementById("ap-root") as HTMLTextAreaElement).value;
    const verified_resolution = (document.getElementById("ap-res") as HTMLTextAreaElement).value;
    const guardrails = (document.getElementById("ap-guard") as HTMLTextAreaElement).value;
    const approved_by = (document.getElementById("ap-by") as HTMLInputElement).value;
    state.busy = true;
    render();
    try {
      const res = await api.approveTicket(ticketId, {
        root_cause,
        verified_resolution,
        guardrails,
        approved_by,
      });
      await refreshAll(ticketId);
      showToast(`Promoted ${res.memory_id} to Meko Collective Shared Memory!`);
    } catch (err) {
      showToast(`Approval failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      state.busy = false;
      render();
    }
  });

  document.querySelectorAll<HTMLButtonElement>("[data-start-supersede]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.startSupersede!;
      state.supersedingMemoryId = state.supersedingMemoryId === id ? null : id;
      render();
    });
  });

  document.querySelectorAll<HTMLFormElement>(".supersede-form").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const memId = form.dataset.memoryId!;
      const new_resolution = (form.querySelector(".sup-res") as HTMLTextAreaElement).value;
      const reason = (form.querySelector(".sup-reason") as HTMLInputElement).value;
      state.busy = true;
      render();
      try {
        const res = await api.supersedeMemory(memId, { new_resolution, reason });
        state.supersedingMemoryId = null;
        await refreshAll();
        showToast(`Superseded ${res.old_memory_id} -> promoted ${res.new_memory_id} (v${res.new_version})`);
      } catch (err) {
        showToast(`Supersede failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        state.busy = false;
        render();
      }
    });
  });
}

async function boot() {
  const sc = await api.getScenarios();
  state.scenarios = sc.scenarios;
  await refreshAll();
}

void boot();
