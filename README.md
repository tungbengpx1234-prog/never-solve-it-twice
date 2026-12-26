# Never Solve It Twice — Meko Collective Memory Support Desk

**ContextCon: Remember Everything** (YugabyteDB Meko Hackathon) · **Theme 02: Agentic Support**  
Built for **Grand Prize** & **Best Use of Shared Memory** by **Tung Luu**.

**Live demo:** https://never-solve-it-twice.tungbengpx1.workers.dev/  
**Health:** https://never-solve-it-twice.tungbengpx1.workers.dev/api/health

Most AI support agents start from zero every session. When one agent resolves an incident, that knowledge dies in a single chat thread. **Never Solve It Twice** connects **3 specialized support agents** (`triage-agent`, `billing-agent`, `infra-agent`) to **one governed Meko Collective Memory datapack** over Streamable HTTP MCP — with a human-in-the-loop promotion gate, versioned fix superseding, full decision traces, and a live Meko MCP call inspector.

---

## Architecture

```mermaid
flowchart LR
  UI[Support Desk UI\nDark/Light Web App] -->|JSON API| W[Cloudflare Worker\nworker/index.ts]
  W --> T[Triage Agent\nClassify & Route]
  T --> B[Billing / Payments Agent]
  T --> I[Infra / API Agent]

  T & B & I -->|MCP JSON-RPC 2.0\nStreamable HTTP| M{Meko Context Engine}
  M -->|MEKO_API_KEY set| MC[Meko Cloud\nhttps://mcp.mekodata.ai/mcp\nYugabyteDB YSQL + Vector]
  M -->|Local / Dev Mode| LD[Local D1 Meko Engine\nSame 11 MCP Tools]

  H[Human Operator] -->|Approve & Promote\nor Supersede v1 -> v2| W
  W --> D1[(Cloudflare D1\nTickets · Traces · MCP Log)]
```

---

## Meko MCP Integration (11 Tools Implemented)

The Worker implements Meko's exact Streamable HTTP MCP JSON-RPC 2.0 lifecycle (`initialize` `protocolVersion: 2025-06-18` → `notifications/initialized` → `tools/call`, `Mcp-Session-Id`, SSE/JSON parsing, and double-encoded JSON unwrapping) in `worker/meko/protocol.ts`, threading `conversation_id` and `datapack_id` on every call:

| Meko MCP Tool | How Never Solve It Twice Uses It |
|---|---|
| `conversation_create` | Mints a deduped `conversation_id` per ticket/session (required for trace nesting). |
| `context_search` | "Search Before Solving" across collective memory, KB runbooks, and past conversations; returns `match_quality` and `agent_hint`. |
| `memory_search` | Hybrid semantic + keyword + incident-class recall across agent namespaces. |
| `memory_add` | Stores human-verified root cause, resolution, guardrails, tags, and provenance (`learned_by_agent`, `approved_by`, `source_ticket_id`, `version`). |
| `memory_promote` | Promotes approved private memories into **Meko Collective Memory** so every agent in the datapack can reuse them. |
| `memory_update` | Marks outdated workarounds `status: superseded` with `superseded_by_memory_id` and `supersede_reason` so agents never repeat stale fixes. |
| `memory_get_all` | Powers the live **Meko Shared Memory Inspector** panel. |
| `conversation_add_message` | Saves agent turns with `reasoning` and `plan` arrays for Meko decision traces. |
| `track_token_usage` | Implemented in the Meko client, but **not called yet**. Token counts are not measured, so fabricated usage is never sent to Meko. |
| `artifact_put` | Exports SHA-256 content-addressed Markdown audit reports (`collective-memory-audit.md`). |
| `selflearning_status` | Surfaces low-match cold queries as actionable context-improvement to-dos. |

---

## 60-Second Interactive Demo Flow

1. Click **▶ Run Guided 3-Step Demo** in the top bar:
   - **Step 1 (Cold Incident):** Ticket arrives on `web-chat` → `triage-agent` routes to `billing-agent` → `context_search` returns **MISS** → drafts diagnosis & escalates.
   - **Step 2 (Human-in-the-Loop Promotion):** Operator approves fix → calls `memory_add` + `memory_promote` into Meko Collective Memory.
   - **Step 3 (Cross-Agent Recall HIT):** Related incident arrives on `slack-alert` → routed to `infra-agent` (a **different** agent!) → `context_search` returns **HIT** → resolves from recalled memory with the memory card, provenance, and similarity score.
2. Click **Supersede / Update Fix** on any memory card in the right-hand **Meko Inspector** to invalidate v1 and promote v2 — subsequent tickets automatically recall v2 and display v1 in the **Stale Workaround Prevented** notice.
3. Switch to the **MCP Call Log** tab in the inspector to view every live Meko JSON-RPC `tools/call` invocation with arguments and latency.

Token counts, token-savings percentages, agent step counts, agent latencies, and escalation reduction are **not measured yet**. The UI, API, and audit report show that status instead of placeholder numbers. The dashboard **Memory hit rate** is `memory hits / total tickets`, not an escalation-drop measurement.

---

## Local Setup & Testing

```bash
# 1. Install dependencies
npm install

# 2. Apply local D1 migration
npm run db:migrate:local

# 3. Run unit + end-to-end API integration tests
npm test

# 4. Build frontend + typecheck
npm run build

# 5. Start local Cloudflare Worker + D1 dev server
npm run dev
# Open http://127.0.0.1:8787
```

---

## Wiring Live Meko Cloud & Deploying to Cloudflare

1. Create a free Meko account at [https://cloud.mekodata.ai/signup](https://cloud.mekodata.ai/signup) and generate a Personal Access Token (`mko_tkn_...`) under **Settings → API Keys**.
2. Create a datapack (e.g. `support-collective`) and copy its `datapack_id`.
3. Create the Cloudflare D1 database and update `database_id` in `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create never-solve-it-twice
   npx wrangler d1 migrations apply never-solve-it-twice --remote
   ```
4. Set the Meko Cloud API key as a Worker secret (never commit secrets):
   ```bash
   npx wrangler secret put MEKO_API_KEY
   ```
5. Set `MEKO_DATAPACK_ID` in `wrangler.jsonc` `vars` and deploy:
   ```bash
   npm run deploy
   ```
   Once `MEKO_API_KEY` and `MEKO_DATAPACK_ID` are present, the Worker automatically switches from `LOCAL-D1` mode to live `CLOUD` mode (`https://mcp.mekodata.ai/mcp`).

---

## License

MIT — see [LICENSE](./LICENSE).
