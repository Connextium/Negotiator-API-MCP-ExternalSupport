# Implementation Plan: External Negotiation Integration API Layer

## 0. Design principle

The buyer and supplier agents negotiate autonomously through all configured rounds in a single run, producing either an agreed outcome or a walk-away for human review. Intermediate rounds are never exposed externally or reviewed by a human — only the final result is. If a human wants to try again with different terms, that starts a brand-new negotiation run, not a resumption of the old one.

This principle has one direct consequence for the architecture: **the negotiation engine only needs to be called once per attempt**, after both sides' private mandates are known. Everything before that call (collecting each side's input) is asynchronous and external; everything during it is autonomous and internal; everything after it is a human decision on a finished result.

## 1. The negotiation engine

An existing, published Quick flow already does exactly this job:

**Buyer–supplier negotiation with draft agreement** (flow id `dcb4fb12-92ce-46fb-861f-552b68881560`)

Given `buyer_mandate`, `supplier_mandate`, and `supplier_opening_quote` (plus optional naming and deal-detail inputs), it runs the Buyer Agent and Supplier Agent through up to `max_rounds` of autonomous back-and-forth, stopping on agreement, an escalation rule, or the round limit — all inside one bounded call, no pause or external input needed partway through. It returns:
- `outcome`: `PRELIMINARY_AGREEMENT` or `ESCALATION_REQUIRED`
- `final_terms`, `escalation_reason`, `rounds_used`
- Generated Word documents: a Buyer Brief, a Supplier Brief (each private to its side, with a recommendation and decision options), and one shared Draft Supply Agreement

No new flow needs to be built. The API layer's job is to collect both sides' private inputs, trigger this flow once per attempt, and manage what happens with its output.

## 2. Architecture

```
3rd-party Buyer / Supplier systems (ERP, custom backend, or AI-agent partner)
        │ REST (OAuth2) / MCP
        ▼
┌─────────────────────────────────────────────────────────────┐
│ EXTERNAL API LAYER (new infrastructure — this plan's scope)   │
│                                                                 │
│  Public surface:                                                │
│   - OAuth2 client-credentials issuance per org                  │
│   - POST /requisitions             (buyer submits mandate)       │
│   - POST /requisitions/{id}/quote  (supplier submits mandate      │
│          + opening quote — the call that unlocks the negotiation) │
│   - GET  /requisitions/{id}        (status, and the final result   │
│          with document links once the run completes)               │
│   - POST /requisitions/{id}/decision (human approves, or requests   │
│          a fresh re-negotiation attempt with an updated mandate)     │
│   - Webhooks: negotiation.quote_received, .completed,                │
│               .renegotiation_started                                  │
│   - MCP server wrapping the same REST operations                       │
│                                                                 │
│  State owned here (Quick holds none of this):                   │
│   - requisition records: both mandates, opening quote, status,  │
│     outcome, final_terms, generated-document links               │
│   - idempotency-key store for the decision endpoint                │
│                                                                 │
│  Internal bridge surface (polled by a Quick routine):             │
│   - GET  /internal/pending-negotiations                           │
│   - POST /internal/negotiation-completed                           │
└───────────────┬─────────────────────────────────────────────────┘
                │ polled every 1–2 minutes by one Quick routine/agent
                ▼
┌─────────────────────────────────────────────────────────────┐
│ QUICK — one existing, published flow                            │
│  Buyer–supplier negotiation with draft agreement                 │
│  (dcb4fb12-92ce-46fb-861f-552b68881560)                            │
│  Runs the Buyer Agent and Supplier Agent autonomously, no pause    │
└─────────────────────────────────────────────────────────────┘
```

Quick cannot host inbound public REST, push outbound webhooks to arbitrary partner URLs, or serve an MCP server to outside callers — it can only be called from inside its own runtime (a chat session, an agent, a scheduled routine). So the external-facing surface — OAuth2, REST, webhooks, MCP — has to live in infrastructure you own, with a scheduled routine bridging into Quick.

## 3. Requisition lifecycle

```
SUBMITTED               — buyer has posted their mandate
AWAITING_SUPPLIER_QUOTE — waiting on the supplier's mandate + opening quote
QUEUED_FOR_NEGOTIATION  — both sides known; queued for the bridge routine
NEGOTIATING             — the flow run is in progress (the entire multi-round
                          negotiation happens inside this one run)
AWAITING_HUMAN_REVIEW   — run completed; outcome, briefs, and draft agreement are ready
AGREED                  — a human approved a PRELIMINARY_AGREEMENT outcome
WALKED_AWAY             — a human accepted an ESCALATION_REQUIRED outcome as final
RENEGOTIATING           — a human asked for another attempt with an updated mandate;
                          a NEW requisition is created, linked to this one, and
                          re-enters at QUEUED_FOR_NEGOTIATION
```

Only `AWAITING_HUMAN_REVIEW` requires a person to act. Every other transition is automatic.

## 4. Phased build plan

### Phase 1 — Data model
- `requisitions` table: `requisition_id`, `buyer_org_id`, `supplier_org_id`, `buyer_mandate`, `buyer_opening_ask`, `supplier_mandate`, `supplier_opening_quote`, `status`, `outcome`, `final_terms`, `escalation_reason`, `rounds_used`, `buyer_brief_path`, `supplier_brief_path`, `draft_agreement_path`, `renegotiated_from_id` (nullable, self-referencing), timestamps.
- `idempotency_keys` table for the decision endpoint.

### Phase 2 — OAuth2 and public REST surface
Implement the four endpoints in §2 exactly per the accompanying OpenAPI spec. The public handlers never call Quick directly — they write to the requisitions table and leave work queued for Phase 4's bridge, decoupling the public API's response time from the flow's run time.

### Phase 3 — Webhooks
HMAC-signed delivery for `negotiation.quote_received`, `negotiation.completed`, `negotiation.renegotiation_started`, fired from the bridge's write-back handler once a result actually exists — never from the public REST handlers at submission time.

### Phase 4 — The Quick bridge
- `GET /internal/pending-negotiations` returns each requisition in `QUEUED_FOR_NEGOTIATION`, shaped exactly as the flow's own input contract: `buyer_mandate, supplier_mandate, supplier_opening_quote, buyer_name, supplier_name, max_rounds, part_number, item_specification, buyer_signatory, supplier_signatory, agreement_start_date, unit_weight_lb`.
- One scheduled Quick routine (1–2 minute cadence) running a single small agent: for each pending item, call `run_flow_tool(flow_id="dcb4fb12-92ce-46fb-861f-552b68881560", stage="published", inputs={...})`, then `POST /internal/negotiation-completed` with the flow's full output.
- This is the one piece that must be created inside Quick (via the Schedule Management skill) rather than your own deploy pipeline — flag this to whoever owns that step.

### Phase 5 — Document delivery
The flow writes its Buyer Brief, Supplier Brief, and Draft Supply Agreement as `.docx` files into that run's own workspace, which does not persist after the run. The bridge routine's write-back step must copy these out to durable storage you control (a Space, or your own object storage) before storing their links on the requisition record.

### Phase 6 — MCP server
A thin wrapper over the Phase 2 REST endpoints: `submit_requisition`, `submit_supplier_quote`, `get_negotiation_result`, `submit_decision`. Each tool call maps 1:1 onto the matching REST call — no separate logic, no separate state.

### Phase 7 — End-to-end test and rollout
Test the full path: buyer submits → supplier submits a quote → the routine picks it up → the flow runs to completion → the write-back lands → `GET /requisitions/{id}` shows the outcome and document links → a human records a decision. Pilot with one buyer org and one supplier org before opening to more partners.

## 5. Open question
Whether your AWS/Quick Suite plan exposes a direct control-plane API to invoke a flow by ARN from outside this chat surface — which would let Phase 4 skip the routine's polling cadence entirely — is unconfirmed from this session and needs checking with your AWS/Quick Suite account team. If it exists, it's a drop-in latency improvement to Phase 4, not a redesign.
