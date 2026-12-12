# Reserved implementation tasks

## BILLING-01 — Subscriptions, credit funding and usage ledger

Status: reserved. The UI presents proposed monthly/yearly plans and illustrative allowances. No prices, checkout, card collection, webhook or real credit balance is active. The sample's local balance has no monetary value. This task covers SaaS subscription payment and negotiation usage; supplier settlement is a separate future capability.

### Business requirements to settle

- Confirm merchant legal entity, account country, settlement account, tax treatment and supported presentment currencies, including whether CAD is the initial currency.
- Approve monthly and annual prices, included credit allowances, top-up bundles, trial rules, proration, cancellation, refunds, rollover and expiry.
- Define the charging principal for each negotiation, whether suppliers share any usage cost, retry rules and what happens when negotiation execution fails or needs human escalation.
- Set a cost schedule for negotiation attempts, Advisor usage and additional agents. Show the estimate and require acceptance before reserving credits. Do not confuse a credit with a currency deposit.
- Assign billing-admin permissions and agree invoices, receipts, failed-payment handling and customer support procedures.

### Stripe setup and backend work

1. Create/configure the merchant's Stripe account after commercial details are agreed. Use restricted server API keys and provider-hosted Checkout and Customer Portal. Never collect or store card numbers in this app.
2. Configure Product/Price IDs for monthly and yearly plans and top-up bundles. Keep IDs and keys in server settings; use test mode before live activation.
3. Add an organization billing account and an immutable, transactional credit ledger. Record grants, purchases, reservations, captures, releases, expiries and reversals with a unique source event and balance reconciliation.
4. Reserve credits atomically before queuing a chargeable job. Capture once on the defined billable outcome, release on defined failures, and reconcile jobs whose outcome is uncertain. Enforce insufficient-balance checks on the server under concurrent requests.
5. Implement a raw-body Stripe webhook endpoint with signature verification, bounded replay tolerance, unique event deduplication and transactional state updates. Keep the signing secret in server settings.
6. Grant recurring credits only from verified successful invoice/payment events and the agreed period policy. A checkout redirect is not proof of payment. Handle delayed payment, subscription changes, cancellation, refunds, disputes and charge reversals without duplicate grants.
7. Authorize Checkout/Portal creation using verified membership and billing role. Fix permitted return URLs server-side. Add the ledger and pending/settled usage to the Credits screen.
8. Test monthly and yearly renewals, duplicate/out-of-order webhooks, plan changes, concurrent reservations, retry/resume, refunds, disputes, insufficient funds and interrupted negotiations. Reconcile provider payments, invoices, jobs and the ledger before live activation.

Required deployment values: Stripe restricted API key, webhook signing secret, price IDs, application return origin, approved billing rules and a transactional datastore migration. None are required to review the current UI.

## ACCESS-01 — Durable team access and operational controls

Replace operator-managed membership JSON with durable organization membership, invitation, requester/approver/admin roles and auditable revocation. Add distributed rate limiting and durable action/tool audit events with redacted content. Exercise account/session recovery and tenant-isolation tests against a staging environment before launch.

## AGENTS-02 — Approved action agents

Add a typed proposal/approval/execution flow before enabling new MCP tools that modify ERP, SRM, CRM or financial records. Bind approval to the exact payload and current organization, revalidate state, enforce idempotency and record the human actor. Delegated OAuth and automatic credential rotation can be added as gateway authentication strategies without changing the frontend catalog contract.

## DATA-01 — Richer workspace records

Extend the original API's authorized list projection with item title/reference if needed. Add durable conversation history, explicit attachment ingestion/scanning and retention policy, a full negotiation transcript endpoint if available, and external SRM/CRM synchronization. Preserve private buyer/supplier mandates and principal-specific document access throughout.
