export type Scope = "buyer" | "supplier";
export type Status =
  | "SUBMITTED"
  | "AWAITING_SUPPLIER_QUOTE"
  | "QUEUED_FOR_NEGOTIATION"
  | "NEGOTIATING"
  | "AWAITING_HUMAN_REVIEW"
  | "AGREED"
  | "WALKED_AWAY"
  | "RENEGOTIATING";
export type Member = {
  key: string;
  org_id: string;
  scope: Scope;
  name: string;
};
export type Session = {
  user: { id: string; email?: string; name: string } | null;
  memberships: Member[];
  google_enabled: boolean;
  advisor_enabled: boolean;
  billing_enabled: boolean;
};
export type Requisition = {
  requisition_id: string;
  status: Status;
  buyer_org_id: string;
  supplier_org_id: string;
  updated_at: string;
  outcome?: string;
  final_terms?: string | null;
  rounds_used?: number;
  buyer_opening_ask?: string;
  escalation_reason?: string | null;
  buyer_brief_url?: string | null;
  supplier_brief_url?: string | null;
  draft_agreement_url?: string | null;
  renegotiated_from_id?: string;
  title?: string;
  part_number?: string;
};
export type CreateInput = {
  supplier_org_id: string;
  buyer_mandate: string;
  buyer_opening_ask?: string;
  buyer_name?: string;
  supplier_name?: string;
  max_rounds: number;
  part_number?: string;
  item_specification?: string;
  agreement_start_date?: string;
  unit_weight_lb?: number;
};
export type QuoteInput = {
  supplier_mandate: string;
  supplier_opening_quote: string;
  supplier_signatory?: string;
};
export type DecisionInput =
  | { decision: "approve"; comment?: string }
  | { decision: "renegotiate"; comment?: string; updated_mandate: string };
export type DocumentKind = "buyer-brief" | "supplier-brief" | "draft-agreement";
export type Agent = {
  id: string;
  name: string;
  description: string;
  transport: string;
  connected: boolean;
  read_only: boolean;
};
export type Adapter = {
  sample: boolean;
  agents: (m: Member) => Promise<Agent[]>;
  session: () => Promise<Session>;
  list: (m: Member) => Promise<Requisition[]>;
  get: (m: Member, id: string) => Promise<Requisition>;
  create: (m: Member, data: CreateInput) => Promise<Requisition>;
  quote: (m: Member, id: string, data: QuoteInput) => Promise<Requisition>;
  decide: (
    m: Member,
    id: string,
    data: DecisionInput,
    key: string,
  ) => Promise<{ status: Status; new_requisition_id?: string }>;
  chat: (
    m: Member,
    message: string,
    id?: string,
    agentId?: string,
  ) => Promise<{ text: string; tools_used?: number }>;
  document: (
    m: Member,
    id: string,
    kind: DocumentKind,
  ) => Promise<{ blob: Blob; filename: string }>;
  credits: () => number | null;
  logout: () => Promise<void>;
};
