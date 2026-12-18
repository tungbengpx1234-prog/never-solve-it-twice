import type {
  AgentId,
  DecisionTraceStep,
  DeskMetrics,
  SkippedSupersededRef,
  TicketChannel,
  TicketRecord,
} from "../../shared/types.ts";
import type { LoggedMekoService } from "../meko/index.ts";
import { COLD_PLAYBOOKS } from "./scenarios.ts";

const HIT_THRESHOLD = 0.56;

export function classifyIncident(title: string, description: string): {
  incident_class: string;
  default_agent: AgentId;
  signals: string[];
} {
  const text = `${title} ${description}`.toLowerCase();

  if (/(3ds|3ds2|psd2|sca|issuer|visa|mastercard|checkout)/.test(text)) {
    return {
      incident_class: "billing.3ds_timeout",
      default_agent: "billing-agent",
      signals: ["3DS2/SCA", "EU card issuer", "checkout 504"],
    };
  }
  if (/(webhook|invoice\.paid|duplicate|idempoten|credit.*3x|triple)/.test(text)) {
    return {
      incident_class: "infra.webhook_retry",
      default_agent: "infra-agent",
      signals: ["webhook retry", "duplicate ledger credit", "idempotency"],
    };
  }
  if (/(saml|sso|okta|notbefore|clock|skew|assertion|idp)/.test(text)) {
    return {
      incident_class: "auth.sso_clock_skew",
      default_agent: "infra-agent",
      signals: ["SAML 2.0", "NotBefore clock skew", "enterprise IdP"],
    };
  }
  if (/(vat|reverse[- ]charge|prorat|tax|b2b.*upgrade)/.test(text)) {
    return {
      incident_class: "billing.proration_vat",
      default_agent: "billing-agent",
      signals: ["EU B2B VAT", "mid-cycle proration", "reverse-charge"],
    };
  }
  if (/(429|rate[- ]?limit|burst|throttl|bulk export)/.test(text)) {
    return {
      incident_class: "infra.rate_limit_burst",
      default_agent: "infra-agent",
      signals: ["HTTP 429", "rate limit burst", "bulk export"],
    };
  }
  return {
    incident_class: "infra.general_api",
    default_agent: "infra-agent",
    signals: ["general incident"],
  };
}

export function rowToTicket(row: Record<string, unknown>): TicketRecord {
  return {
    id: String(row.id),
    external_ref: String(row.external_ref),
    title: String(row.title),
    description: String(row.description),
    channel: String(row.channel) as TicketChannel,
    customer_tier: String(row.customer_tier),
    incident_class: String(row.incident_class),
    assigned_agent: String(row.assigned_agent) as AgentId,
    status: String(row.status) as TicketRecord["status"],
    meko_conversation_id: String(row.meko_conversation_id),
    memory_hit: Number(row.memory_hit ?? 0) === 1,
    recalled_memory_id: row.recalled_memory_id ? String(row.recalled_memory_id) : null,
    recalled_memory_score: row.recalled_memory_score !== null && row.recalled_memory_score !== undefined ? Number(row.recalled_memory_score) : null,
    recalled_from_agent: row.recalled_from_agent ? (String(row.recalled_from_agent) as AgentId) : null,
    match_reasoning: row.match_reasoning ? String(row.match_reasoning) : null,
    skipped_superseded: JSON.parse(String(row.skipped_superseded_json || "[]")) as SkippedSupersededRef[],
    draft_root_cause: String(row.draft_root_cause),
    draft_resolution: String(row.draft_resolution),
    draft_guardrails: String(row.draft_guardrails),
    final_response: String(row.final_response),
    steps_taken: Number(row.steps_taken ?? 1),
    baseline_tokens: Number(row.baseline_tokens ?? 14800),
    meko_tokens: Number(row.meko_tokens ?? 1200),
    latency_ms: Number(row.latency_ms ?? 120),
    approved_by: row.approved_by ? String(row.approved_by) : null,
    promoted_memory_id: row.promoted_memory_id ? String(row.promoted_memory_id) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function rowToTrace(row: Record<string, unknown>): DecisionTraceStep {
  return {
    id: String(row.id),
    ticket_id: String(row.ticket_id),
    step_index: Number(row.step_index),
    agent_id: String(row.agent_id) as DecisionTraceStep["agent_id"],
    action: String(row.action),
    meko_tool: row.meko_tool ? String(row.meko_tool) : null,
    reasoning: String(row.reasoning),
    payload: JSON.parse(String(row.payload_json || "{}")) as Record<string, unknown>,
    tokens_used: Number(row.tokens_used ?? 0),
    latency_ms: Number(row.latency_ms ?? 0),
    created_at: String(row.created_at),
  };
}

async function addTraceStep(
  db: D1Database,
  step: Omit<DecisionTraceStep, "id" | "created_at">
): Promise<DecisionTraceStep> {
  const id = `tr_${crypto.randomUUID().slice(0, 12)}`;
  const created_at = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO decision_traces (
        id, ticket_id, step_index, agent_id, action, meko_tool, reasoning,
        payload_json, tokens_used, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      step.ticket_id,
      step.step_index,
      step.agent_id,
      step.action,
      step.meko_tool,
      step.reasoning,
      JSON.stringify(step.payload),
      step.tokens_used,
      step.latency_ms,
      created_at
    )
    .run();
  return { ...step, id, created_at };
}

export async function intakeTicket(
  db: D1Database,
  meko: LoggedMekoService,
  input: {
    title: string;
    description: string;
    channel: TicketChannel;
    customer_tier?: string;
    force_agent?: AgentId;
  }
): Promise<{ ticket: TicketRecord; traces: DecisionTraceStep[] }> {
  const t0 = Date.now();
  const ticketId = `tkt_${crypto.randomUUID().slice(0, 10)}`;
  const countRow = await db.prepare("SELECT COUNT(*) as c FROM tickets").first<{ c: number }>();
  const externalRef = `INC-${String((countRow?.c ?? 0) + 1041)}`;
  const now = new Date().toISOString();
  const tier = input.customer_tier || "pro";

  // STEP 1: Triage Agent classifies incident class & opens a Meko conversation
  const triage = classifyIncident(input.title, input.description);
  const assignedAgent: AgentId = input.force_agent ?? triage.default_agent;

  const conv = await meko.conversationCreate({
    agent_id: "triage-agent",
    session_id: `session-${ticketId}`,
    title: `${externalRef}: ${input.title}`,
    metadata: {
      ticket_id: ticketId,
      channel: input.channel,
      incident_class: triage.incident_class,
      assigned_agent: assignedAgent,
    },
  });

  const traces: DecisionTraceStep[] = [];
  traces.push(
    await addTraceStep(db, {
      ticket_id: ticketId,
      step_index: 1,
      agent_id: "triage-agent",
      action: "classify_and_open_conversation",
      meko_tool: "conversation_create",
      reasoning: `Classified incident as ${triage.incident_class} (signals: ${triage.signals.join(", ")}). Routed to ${assignedAgent} and minted Meko conversation ${conv.conversation_id}.`,
      payload: {
        incident_class: triage.incident_class,
        signals: triage.signals,
        routed_to: assignedAgent,
        conversation_id: conv.conversation_id,
      },
      tokens_used: 310,
      latency_ms: 28,
    })
  );

  // STEP 2: Assigned Specialist Agent queries Meko Collective Shared Memory ("Search Before Solving")
  const searchQuery = `${input.title} ${input.description}`;
  const searchRes = await meko.contextSearch({
    query: searchQuery,
    conversation_id: conv.conversation_id,
    agent_id: assignedAgent,
    incident_class: triage.incident_class,
    limit: 6,
  });

  // Separate active promoted memories from superseded memories so stale workarounds are never repeated
  const skippedSuperseded: SkippedSupersededRef[] = searchRes.memory
    .filter((m) => m.status === "superseded")
    .map((m) => ({
      memory_id: m.memory_id,
      title: m.title,
      version: m.version,
      superseded_by_memory_id: m.superseded_by_memory_id,
      supersede_reason: m.supersede_reason,
      raw_score: m.score,
    }));

  const bestActive = searchRes.memory.find(
    (m) => m.status === "active" && m.promoted && m.score >= HIT_THRESHOLD
  );

  traces.push(
    await addTraceStep(db, {
      ticket_id: ticketId,
      step_index: 2,
      agent_id: assignedAgent,
      action: bestActive ? "shared_memory_hit" : "shared_memory_miss",
      meko_tool: "context_search",
      reasoning: bestActive
        ? `HIT in Meko Collective Memory! Matched ${bestActive.memory_id} (v${bestActive.version}, score ${bestActive.score.toFixed(2)}, matched terms: ${bestActive.matched_terms.join(", ") || triage.incident_class}). Originally learned by ${bestActive.learned_by_agent} and approved by ${bestActive.approved_by}.${skippedSuperseded.length > 0 ? ` Filtered out ${skippedSuperseded.length} superseded memory version(s).` : ""}`
        : `MISS in Meko Collective Memory (match_quality=${searchRes.match_quality}).${skippedSuperseded.length > 0 ? ` Skipped ${skippedSuperseded.length} superseded memory version(s).` : ""} Retrieved ${searchRes.knowledge_base.length} KB runbook excerpt(s) for cold diagnosis.`,
      payload: {
        match_quality: searchRes.match_quality,
        agent_hint: searchRes.agent_hint,
        top_active_memory: bestActive
          ? {
              memory_id: bestActive.memory_id,
              version: bestActive.version,
              score: bestActive.score,
              learned_by_agent: bestActive.learned_by_agent,
              approved_by: bestActive.approved_by,
            }
          : null,
        skipped_superseded: skippedSuperseded,
        kb_hits: searchRes.knowledge_base.map((k) => ({ title: k.title, score: k.score })),
      },
      tokens_used: 440,
      latency_ms: 42,
    })
  );

  // Baseline context-stuffing cost (full ticket history + all runbooks + logs) vs Meko slice
  const baselineTokens = 16400;

  if (bestActive) {
    // RESOLVED IMMEDIATELY FROM SHARED MEMORY — 1 step, 0 repeat human work
    await meko.recordMemoryReuse({
      memory_id: bestActive.memory_id,
      reused_by_agent: assignedAgent,
    });

    const isCrossAgent = bestActive.learned_by_agent !== assignedAgent;
    const matchReasoning = `Recalled verified v${bestActive.version} fix (${bestActive.memory_id}, hybrid score ${bestActive.score.toFixed(2)}) via Meko context_search. ${
      isCrossAgent
        ? `Cross-agent transfer: learned by ${bestActive.learned_by_agent}, reused by ${assignedAgent}.`
        : `Same-agent cross-session recall by ${assignedAgent}.`
    } Matched terms: ${bestActive.matched_terms.join(", ") || triage.incident_class}.${
      skippedSuperseded.length > 0
        ? ` Automatically excluded superseded ${skippedSuperseded.map((s) => `v${s.version}`).join(", ")}.`
        : ""
    }`;

    const finalResponse = [
      `Solved in 1 step from Meko Collective Memory (${bestActive.memory_id}, v${bestActive.version}) — 0 repeat human work.`,
      `Root Cause: ${bestActive.root_cause}`,
      `Applied Fix: ${bestActive.verified_resolution}`,
      `Guardrail Checked: ${bestActive.guardrails}`,
    ].join("\n\n");

    const mekoTokens = 1180;
    await meko.conversationAddMessage({
      conversation_id: conv.conversation_id,
      agent_id: assignedAgent,
      input: searchQuery,
      output: finalResponse,
      reasoning: matchReasoning,
      plan: [
        "1. Search Meko collective memory before solving",
        `2. Verify active status (not superseded) and apply ${bestActive.memory_id} v${bestActive.version}`,
        "3. Enforce guardrails and close ticket without human escalation",
      ],
      metadata: {
        memory_hit: true,
        recalled_memory_id: bestActive.memory_id,
        cross_agent: isCrossAgent,
      },
    });

    await meko.trackTokenUsage({
      conversation_id: conv.conversation_id,
      agent_id: assignedAgent,
      name: "shared_memory_resolution",
      input_tokens: 890,
      output_tokens: 290,
      model: "meko-context-guided",
    });

    traces.push(
      await addTraceStep(db, {
        ticket_id: ticketId,
        step_index: 3,
        agent_id: assignedAgent,
        action: "resolved_from_shared_memory",
        meko_tool: "conversation_add_message",
        reasoning: `Resolved in 1 step without human escalation. Saved ${baselineTokens - mekoTokens} tokens (${Math.round(((baselineTokens - mekoTokens) / baselineTokens) * 100)}%) vs context-stuffing baseline.`,
        payload: {
          recalled_memory_id: bestActive.memory_id,
          cross_agent_transfer: isCrossAgent,
          tokens_saved: baselineTokens - mekoTokens,
        },
        tokens_used: 430,
        latency_ms: 35,
      })
    );

    const latencyMs = Math.max(45, Date.now() - t0);
    await db
      .prepare(
        `INSERT INTO tickets (
          id, external_ref, title, description, channel, customer_tier, incident_class,
          assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
          recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
          draft_root_cause, draft_resolution, draft_guardrails, final_response, steps_taken,
          baseline_tokens, meko_tokens, latency_ms, approved_by, promoted_memory_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'resolved_from_memory', ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .bind(
        ticketId,
        externalRef,
        input.title,
        input.description,
        input.channel,
        tier,
        triage.incident_class,
        assignedAgent,
        conv.conversation_id,
        bestActive.memory_id,
        bestActive.score,
        bestActive.learned_by_agent,
        matchReasoning,
        JSON.stringify(skippedSuperseded),
        bestActive.root_cause,
        bestActive.verified_resolution,
        bestActive.guardrails,
        finalResponse,
        baselineTokens,
        mekoTokens,
        latencyMs,
        now,
        now
      )
      .run();
  } else {
    // COLD MISS — specialist drafts diagnosis from KB runbook & escalates for human approval
    const playbook = COLD_PLAYBOOKS[triage.incident_class] ?? {
      incident_class: triage.incident_class,
      default_agent: assignedAgent,
      tags: ["incident", "support"],
      root_cause: `Unseen ${triage.incident_class} failure pattern; initial telemetry indicates upstream timeout or configuration drift.`,
      resolution: "Capture failing request trace, apply scoped mitigation, and verify recovery on canary tenant.",
      guardrails: "Confirm idempotency and rollback path before applying to all tenants.",
    };

    const mekoTokens = 3420;
    const draftSummary = `Cold incident — no verified shared memory found. Drafted diagnosis from KB runbook; awaiting human operator review & promotion to Meko Collective Memory.`;

    await meko.conversationAddMessage({
      conversation_id: conv.conversation_id,
      agent_id: assignedAgent,
      input: searchQuery,
      output: draftSummary,
      reasoning: `No active promoted memory exceeded threshold (${HIT_THRESHOLD}). Generated draft root cause and resolution for operator approval.`,
      plan: [
        "1. Query Meko collective memory (MISS)",
        "2. Consult indexed KB runbooks",
        "3. Draft root cause, resolution, and guardrails",
        "4. Escalate to human operator for verification & memory promotion",
      ],
      metadata: { memory_hit: false, incident_class: triage.incident_class },
    });

    await meko.trackTokenUsage({
      conversation_id: conv.conversation_id,
      agent_id: assignedAgent,
      name: "cold_incident_diagnosis",
      input_tokens: 2640,
      output_tokens: 780,
      model: "meko-context-guided",
    });

    traces.push(
      await addTraceStep(db, {
        ticket_id: ticketId,
        step_index: 3,
        agent_id: assignedAgent,
        action: "draft_diagnosis_and_escalate",
        meko_tool: "conversation_add_message",
        reasoning: "Drafted root cause, resolution, and guardrails from KB runbook. Escalated to human operator so only verified fixes enter Meko Collective Memory.",
        payload: {
          kb_docs_consulted: searchRes.knowledge_base.map((d) => d.doc_id),
          awaiting_human_approval: true,
        },
        tokens_used: 2670,
        latency_ms: 95,
      })
    );

    const latencyMs = Math.max(95, Date.now() - t0);
    await db
      .prepare(
        `INSERT INTO tickets (
          id, external_ref, title, description, channel, customer_tier, incident_class,
          assigned_agent, status, meko_conversation_id, memory_hit, recalled_memory_id,
          recalled_memory_score, recalled_from_agent, match_reasoning, skipped_superseded_json,
          draft_root_cause, draft_resolution, draft_guardrails, final_response, steps_taken,
          baseline_tokens, meko_tokens, latency_ms, approved_by, promoted_memory_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_approval', ?, 0, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, 4, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .bind(
        ticketId,
        externalRef,
        input.title,
        input.description,
        input.channel,
        tier,
        triage.incident_class,
        assignedAgent,
        conv.conversation_id,
        "Cold miss: no active promoted shared memory matched. Escalated for operator verification.",
        JSON.stringify(skippedSuperseded),
        playbook.root_cause,
        playbook.resolution,
        playbook.guardrails,
        draftSummary,
        baselineTokens,
        mekoTokens,
        latencyMs,
        now,
        now
      )
      .run();
  }

  const saved = await db
    .prepare("SELECT * FROM tickets WHERE id = ?")
    .bind(ticketId)
    .first<Record<string, unknown>>();

  return { ticket: rowToTicket(saved!), traces };
}

export async function approveAndPromoteTicket(
  db: D1Database,
  meko: LoggedMekoService,
  ticketId: string,
  input: {
    root_cause: string;
    verified_resolution: string;
    guardrails: string;
    approved_by?: string;
    tags?: string[];
  }
): Promise<{ ticket: TicketRecord; memory_id: string }> {
  const row = await db
    .prepare("SELECT * FROM tickets WHERE id = ?")
    .bind(ticketId)
    .first<Record<string, unknown>>();
  if (!row) throw new Error(`Ticket ${ticketId} not found`);

  const ticket = rowToTicket(row);
  const approver = input.approved_by?.trim() || "oncall-lead@acme.dev";
  const playbookTags = COLD_PLAYBOOKS[ticket.incident_class]?.tags ?? [];
  const tags = Array.from(
    new Set([
      ...(input.tags ?? []),
      ...playbookTags,
      ticket.incident_class,
      ticket.assigned_agent,
    ])
  );

  // 1. Store structured verified fix in Meko memory (memory_add)
  const added = await meko.memoryAdd({
    conversation_id: ticket.meko_conversation_id,
    agent_id: ticket.assigned_agent,
    incident_class: ticket.incident_class,
    title: ticket.title,
    root_cause: input.root_cause.trim(),
    verified_resolution: input.verified_resolution.trim(),
    guardrails: input.guardrails.trim(),
    tags,
    approved_by: approver,
    source_ticket_id: ticket.external_ref,
    version: 1,
  });

  // 2. Promote into Meko Collective Shared Memory (memory_promote)
  await meko.memoryPromote({
    conversation_id: ticket.meko_conversation_id,
    agent_id: ticket.assigned_agent,
    memory_ids: [added.memory_id],
  });

  const finalResponse = [
    `Verified & promoted to Meko Collective Memory (${added.memory_id}, v1) by ${approver}.`,
    `Root Cause: ${input.root_cause.trim()}`,
    `Verified Fix: ${input.verified_resolution.trim()}`,
    `Guardrails: ${input.guardrails.trim()}`,
  ].join("\n\n");

  await meko.conversationAddMessage({
    conversation_id: ticket.meko_conversation_id,
    agent_id: ticket.assigned_agent,
    input: `Operator ${approver} approved fix for ${ticket.external_ref}`,
    output: finalResponse,
    reasoning: "Human-in-the-loop gate passed. Promoted verified resolution to collective memory so every agent in the datapack can reuse it.",
    plan: [
      `1. memory_add(${added.memory_id}) with structured root cause, fix, guardrails, and provenance`,
      `2. memory_promote(${added.memory_id}) -> collective_memory`,
    ],
    metadata: { promoted_memory_id: added.memory_id, approved_by: approver },
  });

  await addTraceStep(db, {
    ticket_id: ticket.id,
    step_index: 4,
    agent_id: "human-operator",
    action: "approve_and_promote_memory",
    meko_tool: "memory_add + memory_promote",
    reasoning: `Operator ${approver} verified the fix and promoted ${added.memory_id} to Meko Collective Memory. Every specialist agent will now recall this fix automatically.`,
    payload: {
      memory_id: added.memory_id,
      incident_class: ticket.incident_class,
      approved_by: approver,
      destination: "collective_memory",
    },
    tokens_used: 0,
    latency_ms: 22,
  });

  const now = new Date().toISOString();
  await db
    .prepare(
      `UPDATE tickets
       SET status = 'resolved_human_approved',
           draft_root_cause = ?,
           draft_resolution = ?,
           draft_guardrails = ?,
           final_response = ?,
           approved_by = ?,
           promoted_memory_id = ?,
           updated_at = ?
       WHERE id = ?`
    )
    .bind(
      input.root_cause.trim(),
      input.verified_resolution.trim(),
      input.guardrails.trim(),
      finalResponse,
      approver,
      added.memory_id,
      now,
      ticket.id
    )
    .run();

  const updated = await db
    .prepare("SELECT * FROM tickets WHERE id = ?")
    .bind(ticket.id)
    .first<Record<string, unknown>>();

  return { ticket: rowToTicket(updated!), memory_id: added.memory_id };
}

export async function supersedeMemory(
  db: D1Database,
  meko: LoggedMekoService,
  memoryId: string,
  input: {
    new_root_cause?: string;
    new_resolution: string;
    new_guardrails?: string;
    reason: string;
    approved_by?: string;
  }
): Promise<{ old_memory_id: string; new_memory_id: string; new_version: number }> {
  const existing = await db
    .prepare("SELECT * FROM meko_memories WHERE memory_id = ?")
    .bind(memoryId)
    .first<Record<string, unknown>>();
  if (!existing) throw new Error(`Memory ${memoryId} not found`);

  const oldVersion = Number(existing.version ?? 1);
  const newVersion = oldVersion + 1;
  const approver = input.approved_by?.trim() || "oncall-lead@acme.dev";
  const agentId = String(existing.learned_by_agent) as AgentId;

  const conv = await meko.conversationCreate({
    agent_id: agentId,
    session_id: `supersede-${memoryId}-v${newVersion}`,
    title: `Supersede ${memoryId} (v${oldVersion} -> v${newVersion})`,
  });

  // 1. Add new versioned memory
  const added = await meko.memoryAdd({
    conversation_id: conv.conversation_id,
    agent_id: agentId,
    incident_class: String(existing.incident_class),
    title: String(existing.title),
    root_cause: (input.new_root_cause?.trim() || String(existing.root_cause)),
    verified_resolution: input.new_resolution.trim(),
    guardrails: (input.new_guardrails?.trim() || String(existing.guardrails)),
    tags: JSON.parse(String(existing.tags_json || "[]")) as string[],
    approved_by: approver,
    source_ticket_id: String(existing.source_ticket_id),
    version: newVersion,
    supersedes_memory_id: memoryId,
  });

  // 2. Promote new version to collective memory
  await meko.memoryPromote({
    conversation_id: conv.conversation_id,
    agent_id: agentId,
    memory_ids: [added.memory_id],
  });

  // 3. Mark old memory superseded so agents never repeat stale workarounds
  await meko.memoryUpdate({
    conversation_id: conv.conversation_id,
    agent_id: agentId,
    memory_id: memoryId,
    status: "superseded",
    superseded_by_memory_id: added.memory_id,
    supersede_reason: input.reason.trim(),
  });

  return {
    old_memory_id: memoryId,
    new_memory_id: added.memory_id,
    new_version: newVersion,
  };
}

export async function getDeskMetrics(
  db: D1Database,
  meko: LoggedMekoService
): Promise<DeskMetrics> {
  const [ticketsRes, memRes, logCount] = await Promise.all([
    db.prepare("SELECT status, memory_hit, steps_taken, baseline_tokens, meko_tokens FROM tickets").all<{
      status: string;
      memory_hit: number;
      steps_taken: number;
      baseline_tokens: number;
      meko_tokens: number;
    }>(),
    db.prepare("SELECT status, promoted, reuse_count, cross_agent_reuse_count FROM meko_memories").all<{
      status: string;
      promoted: number;
      reuse_count: number;
      cross_agent_reuse_count: number;
    }>(),
    db.prepare("SELECT COUNT(*) as c FROM meko_mcp_logs").first<{ c: number }>(),
  ]);

  const tickets = ticketsRes.results;
  const mems = memRes.results;

  const totalTickets = tickets.length;
  const memoryHits = tickets.filter((t) => t.memory_hit === 1).length;
  const coldMisses = totalTickets - memoryHits;
  const awaitingApproval = tickets.filter((t) => t.status === "awaiting_approval").length;

  const coldTickets = tickets.filter((t) => t.memory_hit === 0);
  const hitTickets = tickets.filter((t) => t.memory_hit === 1);

  const avgStepsCold =
    coldTickets.length > 0
      ? Number((coldTickets.reduce((a, b) => a + b.steps_taken, 0) / coldTickets.length).toFixed(1))
      : 0;
  const avgStepsHit =
    hitTickets.length > 0
      ? Number((hitTickets.reduce((a, b) => a + b.steps_taken, 0) / hitTickets.length).toFixed(1))
      : 0;

  const totalBaselineTokens = tickets.reduce((a, b) => a + b.baseline_tokens, 0);
  const totalMekoTokens = tickets.reduce((a, b) => a + b.meko_tokens, 0);
  const tokensSaved = Math.max(0, totalBaselineTokens - totalMekoTokens);
  const tokenSavingsPct =
    totalBaselineTokens > 0 ? Math.round((tokensSaved / totalBaselineTokens) * 100) : 0;

  const activeMemories = mems.filter((m) => m.status === "active").length;
  const promotedMemories = mems.filter((m) => m.status === "active" && m.promoted === 1).length;
  const supersededMemories = mems.filter((m) => m.status === "superseded").length;
  const totalReuses = mems.reduce((a, b) => a + b.reuse_count, 0);
  const crossAgentReuses = mems.reduce((a, b) => a + b.cross_agent_reuse_count, 0);

  // Repeat escalation drop: every memory hit avoided a repeat human escalation
  const repeatDropPct =
    totalTickets > 0 ? Math.round((memoryHits / totalTickets) * 100) : 0;

  return {
    mode: meko.mode,
    datapack_id: meko.datapackId,
    meko_endpoint: meko.endpoint,
    total_tickets: totalTickets,
    cold_misses: coldMisses,
    memory_hits: memoryHits,
    awaiting_approval: awaitingApproval,
    active_memories: activeMemories,
    promoted_memories: promotedMemories,
    superseded_memories: supersededMemories,
    total_memory_reuses: totalReuses,
    cross_agent_reuses: crossAgentReuses,
    repeat_escalation_rate_drop_pct: repeatDropPct,
    avg_steps_cold: avgStepsCold,
    avg_steps_hit: avgStepsHit,
    total_baseline_tokens: totalBaselineTokens,
    total_meko_tokens: totalMekoTokens,
    tokens_saved: tokensSaved,
    token_savings_pct: tokenSavingsPct,
    total_mcp_calls: logCount?.c ?? 0,
  };
}

export async function resetDemoData(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM decision_traces"),
    db.prepare("DELETE FROM tickets"),
    db.prepare("DELETE FROM meko_memories"),
    db.prepare("DELETE FROM meko_conversations"),
    db.prepare("DELETE FROM meko_mcp_logs"),
    db.prepare("DELETE FROM meko_artifacts"),
  ]);
}
