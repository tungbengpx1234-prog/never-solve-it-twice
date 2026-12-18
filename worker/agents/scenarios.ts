import type { AgentId, DemoScenario } from "../../shared/types.ts";

export interface SyntheticKbDoc {
  doc_id: string;
  incident_class: string;
  title: string;
  excerpt: string;
  tags: string[];
}

export const SYNTHETIC_KB_DOCS: SyntheticKbDoc[] = [
  {
    doc_id: "kb-psd2-3ds",
    incident_class: "billing.3ds_timeout",
    title: "Runbook: PSD2 SCA & 3DS2 Retry Policy",
    excerpt:
      "EU card issuers enforce Strong Customer Authentication (3DS2). Default gateway challenge timeout is 8s; EU banks often take 12-18s during peak hours. Never retry a timed-out 3DS challenge without a fresh idempotency token.",
    tags: ["3ds", "3ds2", "psd2", "sca", "eu", "visa", "mastercard", "checkout", "timeout"],
  },
  {
    doc_id: "kb-stripe-webhooks",
    incident_class: "infra.webhook_retry",
    title: "Runbook: Payment Webhook Delivery & Idempotency",
    excerpt:
      "Payment webhooks use at-least-once delivery. Handlers must return 200 within 5s and deduplicate on event.id before mutating ledger balances.",
    tags: ["webhook", "stripe", "invoice", "duplicate", "idempotency", "retry", "credits"],
  },
  {
    doc_id: "kb-sso-saml",
    incident_class: "auth.sso_clock_skew",
    title: "Runbook: Enterprise SAML 2.0 Assertion Validation",
    excerpt:
      "SAML assertions contain NotBefore and NotOnOrAfter timestamps. Strict 0s tolerance rejects logins when enterprise IdP clocks drift by 30-90 seconds.",
    tags: ["saml", "sso", "okta", "clock", "skew", "notbefore", "idp", "auth"],
  },
  {
    doc_id: "kb-vat-proration",
    incident_class: "billing.proration_vat",
    title: "Policy: EU B2B VAT Reverse-Charge on Mid-Cycle Upgrades",
    excerpt:
      "Validated EU VAT IDs outside the seller country qualify for 0% reverse-charge. Mid-cycle plan proration line items must inherit the subscription's tax_exempt status.",
    tags: ["vat", "tax", "proration", "reverse", "charge", "b2b", "eu", "invoice"],
  },
  {
    doc_id: "kb-api-ratelimit",
    incident_class: "infra.rate_limit_burst",
    title: "Runbook: Bulk Export API Rate Limiting (HTTP 429)",
    excerpt:
      "Synchronous /v2/exports endpoints cap at 60 req/min per tenant. Large exports must switch to async cursor pagination with Retry-After jitter.",
    tags: ["429", "rate", "limit", "burst", "export", "bulk", "throttle", "api"],
  },
];

export interface ColdPlaybook {
  incident_class: string;
  default_agent: AgentId;
  tags: string[];
  root_cause: string;
  resolution: string;
  guardrails: string;
}

export const COLD_PLAYBOOKS: Record<string, ColdPlaybook> = {
  "billing.3ds_timeout": {
    incident_class: "billing.3ds_timeout",
    default_agent: "billing-agent",
    tags: ["3ds", "psd2", "eu", "checkout", "timeout", "sca", "visa", "mastercard"],
    root_cause:
      "EU issuer ACS challenge exceeded the gateway's 8s synchronous read timeout on PSD2 3DS2 flows, causing checkout HTTP 504s before the bank callback completed.",
    resolution:
      "Enable async 3DS2 challenge polling (25s issuer window), pin EU card routing to gateway-eu-west v2.14+, and instruct the client to reuse the payment_intent_id rather than creating a new charge.",
    guardrails:
      "Do NOT blindly retry card authorization on 504 without checking payment_intent status first (prevents double holds).",
  },
  "infra.webhook_retry": {
    incident_class: "infra.webhook_retry",
    default_agent: "infra-agent",
    tags: ["webhook", "stripe", "invoice", "duplicate", "idempotency", "retry", "credits"],
    root_cause:
      "Downstream ledger write took 6.2s, exceeding Stripe's 5s webhook timeout; Stripe retried invoice.paid 3x and each retry credited the workspace because event.id was not deduplicated.",
    resolution:
      "Temporary v1 mitigation: pause manual webhook replay for 15 minutes and reconcile duplicate ledger rows by invoice_id.",
    guardrails:
      "Verify ledger balance diff before issuing debit adjustments; never delete raw webhook audit logs.",
  },
  "auth.sso_clock_skew": {
    incident_class: "auth.sso_clock_skew",
    default_agent: "infra-agent",
    tags: ["saml", "sso", "okta", "clock", "skew", "notbefore", "idp", "auth"],
    root_cause:
      "Enterprise Okta/ADFS IdP server clock drifted +47s ahead of our auth gateway, tripping strict SAML NotBefore validation and rejecting valid logins.",
    resolution:
      "Set tenant SAML clockSkewToleranceSeconds to 120s in Auth Config, clear cached IdP metadata, and ask the customer IT admin to verify NTP sync.",
    guardrails:
      "Never raise clockSkewToleranceSeconds above 300s (violates SOC2 replay-window policy).",
  },
  "billing.proration_vat": {
    incident_class: "billing.proration_vat",
    default_agent: "billing-agent",
    tags: ["vat", "tax", "proration", "reverse", "charge", "b2b", "eu", "invoice"],
    root_cause:
      "Mid-cycle seat upgrade generated a proration line item with tax_behavior='inclusive' instead of inheriting the verified EU VAT reverse-charge exemption.",
    resolution:
      "Re-issue credit note for the 19% VAT delta, enable inherit_tax_exempt_on_proration=true on the tenant billing profile, and re-sync VIES VAT ID.",
    guardrails:
      "Confirm VIES VAT validation status is 'valid' in the billing audit log before voiding tax.",
  },
  "infra.rate_limit_burst": {
    incident_class: "infra.rate_limit_burst",
    default_agent: "infra-agent",
    tags: ["429", "rate", "limit", "burst", "export", "bulk", "throttle", "api"],
    root_cause:
      "Customer ETL job polled /v2/exports synchronously in 20 parallel workers, exhausting the 60 req/min token bucket and triggering HTTP 429 cascades.",
    resolution:
      "Switch client to POST /v2/exports/async with webhook completion callback, cap concurrency at 4 workers, and honor Retry-After header with exponential jitter.",
    guardrails:
      "Do not raise global tenant rate limit above 120 req/min without confirming D1/YSQL connection pool headroom.",
  },
};

export const DEMO_SCENARIOS: DemoScenario[] = [
  {
    id: "eu-3ds-cold",
    group: "Guided Demo (Cross-Agent Recall)",
    step_label: "1. Cold Incident -> Billing Agent",
    title: "EU Visa/Mastercard checkout failing with 3DS timeout",
    description:
      "Multiple customers in Germany and France report checkout hanging and returning HTTP 504 during PSD2 3DS2 bank verification. Cards are not charged, but conversion dropped 18%.",
    channel: "web-chat",
    customer_tier: "enterprise",
    suggested_agent: "billing-agent",
    hint: "Cold MISS on Billing Agent -> edit/approve -> Promote to Meko Shared Memory.",
  },
  {
    id: "eu-3ds-repeat",
    group: "Guided Demo (Cross-Agent Recall)",
    step_label: "2. Repeat Incident -> Infra Agent (Cross-Agent HIT)",
    title: "Checkout API 504 gateway timeout on EU card SCA retries",
    description:
      "PagerDuty/Slack alert on payment-gateway-eu: elevated 504 timeouts during EU issuer SCA challenge callbacks for Visa and Mastercard checkout flows.",
    channel: "slack-alert",
    customer_tier: "enterprise",
    suggested_agent: "infra-agent",
    hint: "Hits Infra Agent on a different channel -> recalls Billing Agent's promoted Meko memory in 1 step!",
  },
  {
    id: "webhook-dup-cold",
    group: "Fix Update & Supersede Demo",
    step_label: "3. Webhook Duplicate Credits (v1 Workaround)",
    title: "Stripe invoice.paid webhook firing 3x causing duplicate credits",
    description:
      "API webhook monitor flagged 3 identical invoice.paid deliveries for tenant acme-corp after 6s timeout, tripling workspace credit balance.",
    channel: "api-webhook",
    customer_tier: "pro",
    suggested_agent: "infra-agent",
    hint: "Approve v1 workaround, then supersede it with v2 permanent idempotency fix in the Memory Inspector.",
  },
  {
    id: "sso-clock-skew",
    group: "Additional Scenarios",
    step_label: "4. Enterprise SSO SAML Login Rejections",
    title: "Okta SAML SSO login rejected with NotBefore assertion error",
    description:
      "Enterprise customer NordBank cannot sign in via Okta SAML SSO since 08:00 UTC. Auth logs show AssertionNotYetValid (NotBefore timestamp ~45s in the future).",
    channel: "email",
    customer_tier: "enterprise",
    suggested_agent: "infra-agent",
    hint: "Tests SAML clock-skew incident class & guardrail enforcement.",
  },
  {
    id: "vat-proration",
    group: "Additional Scenarios",
    step_label: "5. EU B2B VAT Proration Overcharge",
    title: "Mid-cycle seat upgrade charged 19% VAT despite valid EU VAT ID",
    description:
      "German B2B customer upgraded from 20 to 35 seats mid-cycle. The prorated invoice charged 19% VAT even though their verified DE VAT ID qualifies for reverse-charge.",
    channel: "web-chat",
    customer_tier: "enterprise",
    suggested_agent: "billing-agent",
    hint: "Tests Billing Agent VAT reverse-charge runbook + promotion.",
  },
];
