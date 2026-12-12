import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ArrowUp,
  Plus,
  MessageSquare,
  FileText,
  Users,
  Wallet,
  PanelRight,
  Menu,
  X,
  ChevronDown,
  Check,
  Search,
  SlidersHorizontal,
  Clock,
  Download,
  RefreshCw,
  LogOut,
  Sparkles,
  Layers,
  ShieldCheck,
  ArrowUpRight,
  CheckCircle2,
  MoreHorizontal,
  Send,
  Paperclip,
  LoaderCircle,
  Command,
  ExternalLink,
  type LucideIcon,
} from "lucide-react";
import { createSampleAdapter } from "./sample";
import { createLiveAdapter } from "./api";
import type {
  Agent,
  CreateInput,
  DecisionInput,
  DocumentKind,
  Member,
  QuoteInput,
  Requisition,
  Session,
  Status,
} from "./types";

const statusNames: Record<Status, string> = {
  SUBMITTED: "Submitted",
  AWAITING_SUPPLIER_QUOTE: "Awaiting quote",
  QUEUED_FOR_NEGOTIATION: "Queued",
  NEGOTIATING: "Negotiating",
  AWAITING_HUMAN_REVIEW: "Ready for review",
  AGREED: "Agreed",
  WALKED_AWAY: "Walked away",
  RENEGOTIATING: "New attempt started",
};
const navItems: { id: string; label: string; icon: LucideIcon }[] = [
  { id: "home", label: "Home", icon: Command },
  { id: "chat", label: "Conversations", icon: MessageSquare },
  { id: "requisitions", label: "Requisitions", icon: Layers },
  { id: "relationships", label: "Relationships", icon: Users },
  { id: "documents", label: "Documents", icon: FileText },
  { id: "agents", label: "Agents", icon: Sparkles },
];
type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools?: number;
  agentName?: string;
};
const amount = (n: number) => new Intl.NumberFormat("en-CA").format(n);
const date = (s: string) =>
  new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric" }).format(
    new Date(s),
  );
const title = (r: Requisition) => r.title ?? `Requisition ${r.requisition_id}`;
function Brand() {
  return (
    <div className="brand">
      <div className="brand-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32" fill="none">
          <path
            d="M7 24V8h8a6 6 0 010 12h-3M20 8h5v16H13"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <div>
        Procurement Lead<span>Work, thoughtfully.</span>
      </div>
    </div>
  );
}
function Badge({ status }: { status: Status }) {
  return (
    <span className={`status status-${status.toLowerCase()}`}>
      <i />
      {statusNames[status]}
    </span>
  );
}
function Empty({
  icon: Icon = Layers,
  title: heading,
  children,
}: {
  icon?: LucideIcon;
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={24} />
      </div>
      <h3>{heading}</h3>
      <div>{children}</div>
    </div>
  );
}
function Modal({
  title: heading,
  subtitle,
  children,
  onClose,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      className="modal"
      ref={ref}
      onCancel={onClose}
      aria-labelledby="modal-title"
    >
      <div className="modal-head">
        <div>
          <h2 id="modal-title">{heading}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <button
          className="icon-button"
          onClick={onClose}
          aria-label="Close dialog"
        >
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export default function App() {
  const [sample, setSample] = useState(
    import.meta.env.VITE_SAMPLE_MODE === "true",
  );
  const adapter = useMemo(
    () => (sample ? createSampleAdapter() : createLiveAdapter()),
    [sample],
  );
  const [session, setSession] = useState<Session | null>(null),
    [member, setMember] = useState<Member | null>(null),
    [cases, setCases] = useState<Requisition[]>([]),
    [selected, setSelected] = useState<Requisition | null>(null),
    [agents, setAgents] = useState<Agent[]>([]),
    [agentId, setAgentId] = useState("negotiation-advisor");
  const [page, setPage] = useState(() =>
    navItems.some((n) => n.id === location.hash.slice(1))
      ? location.hash.slice(1)
      : "home",
  );
  const [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [advisorOpen, setAdvisorOpen] = useState(() => window.innerWidth >= 1281),
    [mobileNav, setMobileNav] = useState(false),
    [modal, setModal] = useState<
      | "create"
      | "quote"
      | "approve"
      | "renegotiate"
      | "signin"
      | "billing"
      | null
    >(null);
  const [chatInput, setChatInput] = useState(""),
    [chat, setChat] = useState<ChatMessage[]>([]),
    [advice, setAdvice] = useState<ChatMessage[]>([]),
    [advisorInput, setAdvisorInput] = useState(""),
    [search, setSearch] = useState(""),
    [statusFilter, setStatusFilter] = useState("all"),
    [toast, setToast] = useState(""),
    [cycle, setCycle] = useState<"monthly" | "annual">("monthly");
  const [create, setCreate] = useState<CreateInput>({
    supplier_org_id: "pacific-components",
    buyer_mandate: "",
    buyer_opening_ask: "",
    max_rounds: 6,
    part_number: "",
    item_specification: "",
  });
  const [quote, setQuote] = useState<QuoteInput>({
      supplier_mandate: "",
      supplier_opening_quote: "",
    }),
    [reviewNote, setReviewNote] = useState(""),
    [mandate, setMandate] = useState("");
  const epoch = useRef(0),
    selectedId = useRef(selected?.requisition_id),
    decisionKey = useRef(crypto.randomUUID()),
    chatEnd = useRef<HTMLDivElement>(null),
    toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const agent = agents.find((a) => a.id === agentId) ?? agents[0];
  selectedId.current = selected?.requisition_id;
  useEffect(() => {
    setAdvice([]);
  }, [selected?.requisition_id]);
  const notify = (text: string) => {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 5500);
  };
  function go(next: string) {
    setPage(next);
    location.hash = next;
    setMobileNav(false);
    setError("");
  }
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError("");
    adapter
      .session()
      .then((s) => {
        if (!alive) return;
        setSession(s);
        setMember(s.memberships[0] ?? null);
      })
      .catch((e) => alive && setError(e.message))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [adapter]);
  useEffect(() => {
    const thisEpoch = ++epoch.current;
    setCases([]);
    setSelected(null);
    setChat([]);
    setAdvice([]);
    setError("");
    if (!member) return;
    setLoading(true);
    Promise.all([adapter.list(member), adapter.agents(member)])
      .then(([rows, catalog]) => {
        if (epoch.current !== thisEpoch) return;
        setCases(rows);
        setAgents(catalog);
        setAgentId(catalog[0]?.id ?? "negotiation-advisor");
      })
      .catch((e) => epoch.current === thisEpoch && setError(e.message))
      .finally(() => epoch.current === thisEpoch && setLoading(false));
  }, [adapter, member]);
  useEffect(() => {
    chatEnd.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [chat, busy]);
  useEffect(() => {
    if (
      !member ||
      !selected ||
      !["QUEUED_FOR_NEGOTIATION", "NEGOTIATING"].includes(selected.status)
    )
      return;
    const key = epoch.current;
    const timer = setInterval(() => {
      adapter
        .get(member, selected.requisition_id)
        .then((r) => {
          if (key === epoch.current) {
            setSelected(r);
            setCases((old) =>
              old.map((x) =>
                x.requisition_id === r.requisition_id ? { ...x, ...r } : x,
              ),
            );
          }
        })
        .catch(() => {});
    }, 5000);
    return () => clearInterval(timer);
  }, [adapter, member, selected?.requisition_id, selected?.status]);
  useEffect(() => {
    const update = () => {
      const p = location.hash.slice(1);
      if ([...navItems.map((n) => n.id), "credits"].includes(p)) setPage(p);
    };
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  async function refresh() {
    if (!member) return;
    const e = epoch.current;
    setLoading(true);
    try {
      const rows = await adapter.list(member);
      if (e === epoch.current) setCases(rows);
      if (selected) {
        const r = await adapter.get(member, selected.requisition_id);
        if (e === epoch.current) setSelected(r);
      }
    } catch (err) {
      if (e === epoch.current) setError((err as Error).message);
    } finally {
      if (e === epoch.current) setLoading(false);
    }
  }
  async function openCase(r: Requisition) {
    if (!member) return;
    const e = epoch.current;
    setBusy(true);
    try {
      const value = await adapter.get(member, r.requisition_id);
      if (e !== epoch.current) return;
      setSelected(value);
      setCases((old) =>
        old.map((item) =>
          item.requisition_id === value.requisition_id
            ? { ...item, ...value }
            : item,
        ),
      );
      go("requisitions");
      setAdvice([]);
    } catch (err) {
      if (e === epoch.current) notify((err as Error).message);
    } finally {
      if (e === epoch.current) setBusy(false);
    }
  }
  async function loadDocuments(record: Requisition) {
    if (!member || busy) return;
    const current = epoch.current;
    setBusy(true);
    try {
      const detail = await adapter.get(member, record.requisition_id);
      if (current !== epoch.current) return;
      setCases((old) =>
        old.map((item) =>
          item.requisition_id === detail.requisition_id
            ? { ...item, ...detail }
            : item,
        ),
      );
      if (
        !detail.buyer_brief_url &&
        !detail.supplier_brief_url &&
        !detail.draft_agreement_url
      )
        notify("No generated documents have been published for this case.");
    } catch (err) {
      if (current === epoch.current) notify((err as Error).message);
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }
  async function ask(text: string, side = false, selectedAgentId?: string) {
    if (!text.trim() || busy || !member) return;
    const e = epoch.current;
    const caseId = selected?.requisition_id;
    const name =
      agents.find((a) => a.id === (selectedAgentId ?? agent?.id))?.name ??
      "Advisor";
    const agentName = sample ? `Sample ${name}` : name;
    const inContext = () =>
      e === epoch.current && (!side || selectedId.current === caseId);
    const add = side ? setAdvice : setChat;
    add((old) => [
      ...old,
      { id: crypto.randomUUID(), role: "user", text: text.trim() },
    ]);
    if (side) setAdvisorInput("");
    else {
      setChatInput("");
      go("chat");
    }
    setBusy(true);
    try {
      const answer = await adapter.chat(
        member,
        text,
        selected?.requisition_id,
        selectedAgentId ?? agent?.id,
      );
      if (inContext())
        add((old) => [
          ...old,
          {
            id: crypto.randomUUID(),
            role: "assistant",
            text: answer.text,
            tools: answer.tools_used,
            agentName,
          },
        ]);
    } catch (err) {
      if (inContext())
        add((old) => [
          ...old,
          {
            id: crypto.randomUUID(),
            role: "assistant",
            text: (err as Error).message,
            agentName,
          },
        ]);
    } finally {
      if (e === epoch.current) setBusy(false);
    }
  }
  async function download(r: Requisition, kind: DocumentKind) {
    if (!member) return;
    setBusy(true);
    try {
      const file = await adapter.document(member, r.requisition_id, kind);
      const url = URL.createObjectURL(file.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = file.filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function startReview(kind: "approve" | "renegotiate") {
    setReviewNote("");
    setMandate("");
    decisionKey.current = crypto.randomUUID();
    setModal(kind);
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!member || busy) return;
    setBusy(true);
    setError("");
    const current = epoch.current;
    const action = modal;
    let mutated = false;
    try {
      let id: string | undefined;
      let notice = "";
      if (action === "create") {
        const result = await adapter.create(member, create);
        mutated = true;
        id = result.requisition_id;
        notice = "Requisition submitted. The supplier can now quote.";
      } else if (action === "quote" && selected) {
        const result = await adapter.quote(
          member,
          selected.requisition_id,
          quote,
        );
        mutated = true;
        id = result.requisition_id;
        notice = "Quote submitted. Negotiation is queued.";
      } else if (
        (action === "approve" || action === "renegotiate") &&
        selected
      ) {
        const input: DecisionInput =
          action === "approve"
            ? { decision: "approve", comment: reviewNote }
            : {
                decision: "renegotiate",
                comment: reviewNote,
                updated_mandate: mandate,
              };
        const result = await adapter.decide(
          member,
          selected.requisition_id,
          input,
          decisionKey.current,
        );
        mutated = true;
        id = result.new_requisition_id ?? selected.requisition_id;
        notice =
          action === "approve"
            ? "Human decision recorded."
            : "A new negotiation attempt is queued.";
      }
      if (!id) return;
      // Close the action immediately after acknowledgment so a failed refresh never resubmits it.
      if (epoch.current === current) {
        setModal(null);
        setSelected(null);
        go("requisitions");
        notify(notice);
      }
      const [detail, rows] = await Promise.all([
        adapter.get(member, id),
        adapter.list(member),
      ]);
      if (epoch.current === current) {
        setSelected(detail);
        setCases(rows);
      }
    } catch (err) {
      if (epoch.current === current)
        setError(
          mutated
            ? "The action was recorded, but the latest view could not load. Refresh to retrieve it."
            : (err as Error).message,
        );
    } finally {
      if (epoch.current === current) setBusy(false);
    }
  }

  const ready = cases.filter((r) => r.status === "AWAITING_HUMAN_REVIEW");
  const visible = cases.filter(
    (r) =>
      (statusFilter === "all" || r.status === statusFilter) &&
      `${r.requisition_id} ${r.title ?? ""} ${r.buyer_org_id} ${r.supplier_org_id}`
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  const hasDocuments = (r: Requisition) =>
    r.draft_agreement_url || r.buyer_brief_url || r.supplier_brief_url;
  const documents = cases.filter(
    (r) =>
      hasDocuments(r) ||
      [
        "AWAITING_HUMAN_REVIEW",
        "AGREED",
        "WALKED_AWAY",
        "RENEGOTIATING",
      ].includes(r.status),
  );
  function newRequisition(prefill = "") {
    setCreate({
      supplier_org_id: sample ? "pacific-components" : "",
      buyer_mandate: prefill,
      buyer_opening_ask: "",
      max_rounds: 6,
      part_number: "",
      item_specification: "",
    });
    setError("");
    setModal("create");
  }
  function composer(side = false) {
    const text = side ? advisorInput : chatInput;
    return (
      <form
        className={side ? "advisor-composer" : "composer"}
        onSubmit={(e) => {
          e.preventDefault();
          void ask(text, side);
        }}
      >
        <label
          className="sr-only"
          htmlFor={side ? "advisor-message" : "workspace-message"}
        >
          {side ? "Ask Advisor" : "Message your agent"}
        </label>
        <textarea
          id={side ? "advisor-message" : "workspace-message"}
          value={text}
          onChange={(e) =>
            (side ? setAdvisorInput : setChatInput)(e.target.value)
          }
          placeholder={
            side
              ? "Ask about this result…"
              : "Ask a question, explore terms, or describe a sourcing need…"
          }
          maxLength={4000}
          rows={side ? 2 : 3}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void ask(text, side);
            }
          }}
        />
        <div className="composer-bottom">
          {!side && (
            <div className="agent-selector">
              <Sparkles size={15} />
              <label className="sr-only" htmlFor="agent-select">
                Select an agent
              </label>
              <select
                id="agent-select"
                value={agent?.id ?? ""}
                onChange={(e) => setAgentId(e.target.value)}
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <ChevronDown size={12} />
            </div>
          )}
          <span className="composer-hint">
            {side
              ? "Read. Reflect. Decide."
              : selected
                ? selected.requisition_id
                : "Your workspace, in context"}
          </span>
          <button
            className="send-button"
            type="submit"
            aria-label={side ? "Send to Advisor" : "Send message"}
            disabled={!text.trim() || busy || !member}
          >
            {busy ? (
              <LoaderCircle size={17} className="spin" />
            ) : (
              <ArrowUp size={18} />
            )}
          </button>
        </div>
      </form>
    );
  }
  function caseRow(r: Requisition) {
    return (
      <button
        className="case-row"
        key={r.requisition_id}
        onClick={() => void openCase(r)}
      >
        <div className="case-icon">
          <Layers size={18} />
        </div>
        <div className="case-name">
          <strong>{title(r)}</strong>
          <span>
            {r.requisition_id} ·{" "}
            {member?.scope === "buyer" ? r.supplier_org_id : r.buyer_org_id}
          </span>
        </div>
        <Badge status={r.status} />
        <span className="row-date">{date(r.updated_at)}</span>
        <ChevronDown className="case-chevron" size={15} />
      </button>
    );
  }
  function renderDocuments(r: Requisition) {
    return (
      <div className="document-list">
        {(
          [
            [
              "buyer-brief",
              "Your buyer brief",
              r.buyer_brief_url && member?.scope === "buyer",
            ],
            [
              "supplier-brief",
              "Your supplier brief",
              r.supplier_brief_url && member?.scope === "supplier",
            ],
            [
              "draft-agreement",
              "Shared draft agreement",
              r.draft_agreement_url,
            ],
          ] as const
        )
          .filter((x) => x[2])
          .map(([kind, label]) => (
            <button
              className="document-card"
              key={kind}
              disabled={busy}
              onClick={() => void download(r, kind)}
            >
              <div className="document-icon">
                <FileText size={21} />
              </div>
              <div>
                <strong>{label}</strong>
                <span>
                  {sample ? "Sample text report" : "Generated Word document"}
                </span>
              </div>
              <Download size={17} />
            </button>
          ))}
      </div>
    );
  }
  function content() {
    if (page === "home")
      return (
        <>
          <section className="welcome">
            <div className="eyebrow">
              <span className="quiet-dot" />
              {member?.scope === "supplier"
                ? "A little space to think like a supplier."
                : "A little space for better decisions."}
            </div>
            <h1>
              A clearer conversation.
              <br />
              <span>A better agreement.</span>
            </h1>
            <p>
              Bring your sourcing questions, your priorities, and your next
              decision.
              <br className="desktop-break" /> We’ll work through the details
              together.
            </p>
            {composer()}
            <div className="suggestions">
              <button
                onClick={() =>
                  member?.scope === "buyer"
                    ? newRequisition()
                    : go("requisitions")
                }
              >
                <Plus size={14} />
                {member?.scope === "buyer"
                  ? "Draft a requisition"
                  : "Find a requisition"}
              </button>
              <button
                onClick={() =>
                  void ask(
                    "What should I review before approving an agreement?",
                  )
                }
              >
                <ShieldCheck size={14} />
                Review an agreement
              </button>
              <button
                onClick={() =>
                  void ask("Explain the cost and payment tradeoffs.")
                }
              >
                <SlidersHorizontal size={14} />
                Explore the tradeoffs
              </button>
            </div>
          </section>
          <section className="recent">
            <div className="section-title">
              <h2>Pick up where you left off</h2>
              <button
                className="text-button"
                onClick={() => go("requisitions")}
              >
                All requisitions
              </button>
            </div>
            <div className="case-list">
              {loading ? (
                <div className="loading">
                  <LoaderCircle className="spin" size={19} />
                  Loading your workspace
                </div>
              ) : cases.length ? (
                cases.slice(0, 3).map(caseRow)
              ) : (
                <Empty title="A fresh start">
                  <p>Your next sourcing conversation can start here.</p>
                </Empty>
              )}
            </div>
            <div className="gentle-note">
              <ShieldCheck size={15} />
              <span>
                Your priorities stay private. Shared terms stay clear.
              </span>
            </div>
          </section>
        </>
      );
    if (page === "chat")
      return (
        <section className="conversation-page">
          <div className="page-heading">
            <div className="eyebrow">A CONSIDERED CONVERSATION</div>
            <h1>Think it through.</h1>
            <p>
              {agent?.name ?? "Advisor"} ·{" "}
              {sample
                ? "Guided sample responses"
                : "Authorized tools, grounded answers"}
            </p>
          </div>
          <div className="thread">
            {!chat.length && (
              <Empty icon={MessageSquare} title="Start with what matters">
                <p>
                  Ask about a sourcing need, a result, or a generated document.
                </p>
                <button
                  className="soft-button"
                  onClick={() =>
                    void ask("Which requisitions need my attention?")
                  }
                >
                  What needs my attention?
                </button>
              </Empty>
            )}
            {chat.map((m) => (
              <div key={m.id} className={`message message-${m.role}`}>
                <div className="message-avatar">
                  {m.role === "assistant" ? (
                    <Sparkles size={15} />
                  ) : (
                    <span>You</span>
                  )}
                </div>
                <div>
                  <small>
                    {m.role === "assistant"
                      ? (m.agentName ?? "Advisor")
                      : "You"}
                  </small>
                  <p>{m.text}</p>
                  {!!m.tools && (
                    <span className="tool-receipt">
                      <Check size={12} />
                      {m.tools} authorized tool{" "}
                      {m.tools === 1 ? "read" : "reads"}
                    </span>
                  )}
                </div>
              </div>
            ))}
            {busy && (
              <div className="thinking">
                <LoaderCircle className="spin" size={16} />
                Working through the context…
              </div>
            )}
            <div ref={chatEnd} />
          </div>
          {composer()}
          <div className="chat-footnote">
            {sample
              ? "Sample responses use preset guidance. No model or supplier is contacted."
              : "Advisor can read authorized information. You submit requisitions and review decisions."}
          </div>
        </section>
      );
    if (page === "requisitions" && selected)
      return (
        <section className="detail-page">
          <button className="back-button" onClick={() => setSelected(null)}>
            All requisitions
          </button>
          <div className="page-heading">
            <div className="eyebrow">{selected.requisition_id}</div>
            <h1>{selected.title?.split(" · ")[0] ?? "Your requisition"}</h1>
            <div className="detail-meta">
              <Badge status={selected.status} />
              <span>Updated {date(selected.updated_at)}</span>
              <button className="text-button" onClick={() => void refresh()}>
                <RefreshCw size={13} />
                Refresh
              </button>
            </div>
          </div>
          <div className="party-strip">
            <div>
              <small>BUYER</small>
              <strong>{selected.buyer_org_id}</strong>
            </div>
            <div className="party-connector">
              <i />
              <span />
              <i />
            </div>
            <div>
              <small>SUPPLIER</small>
              <strong>{selected.supplier_org_id}</strong>
            </div>
          </div>
          {selected.buyer_opening_ask && (
            <section className="surface">
              <div className="section-title">
                <h2>The opening ask</h2>
                <span className="mini-label">Shared with both parties</span>
              </div>
              <p className="preserve">{selected.buyer_opening_ask}</p>
            </section>
          )}
          {selected.status === "AWAITING_SUPPLIER_QUOTE" && (
            <div className="next-step">
              <Clock size={22} />
              <div>
                <h3>
                  {member?.scope === "supplier"
                    ? "Your perspective is next."
                    : "A little room for the supplier."}
                </h3>
                <p>
                  {member?.scope === "supplier"
                    ? "Add your private mandate and a shared opening quote."
                    : "The supplier can respond with an opening quote and their private mandate."}
                </p>
              </div>
              {member?.scope === "supplier" && (
                <button
                  className="primary-button"
                  onClick={() => {
                    setQuote({
                      supplier_mandate: "",
                      supplier_opening_quote: "",
                    });
                    setModal("quote");
                  }}
                >
                  Prepare quote
                </button>
              )}
            </div>
          )}
          {["QUEUED_FOR_NEGOTIATION", "NEGOTIATING"].includes(
            selected.status,
          ) && (
            <div className="next-step">
              <LoaderCircle className="spin" size={22} />
              <div>
                <h3>
                  {selected.status === "NEGOTIATING"
                    ? "The conversation is in progress."
                    : "Ready for the next conversation."}
                </h3>
                <p>
                  {sample
                    ? "This is a sample queue state. The connected edition receives results from your negotiation service."
                    : "The negotiation service will publish the outcome and documents when the run completes."}
                </p>
              </div>
            </div>
          )}
          {selected.final_terms && (
            <section className="surface result-surface">
              <div className="section-title">
                <h2>The proposed outcome</h2>
                <span className="mini-label">
                  {selected.rounds_used ?? "—"} rounds used
                </span>
              </div>
              <p className="preserve">{selected.final_terms}</p>
              {selected.escalation_reason && (
                <div className="notice">{selected.escalation_reason}</div>
              )}
            </section>
          )}
          {hasDocuments(selected) && (
            <section>
              <div className="section-title">
                <h2>A little more context</h2>
                <button
                  className="text-button"
                  onClick={() => {
                    setAgentId("document-reviewer");
                    setAdvisorOpen(true);
                    void ask(
                      "Read my brief and summarize the assumptions I should review.",
                      true,
                      "document-reviewer",
                    );
                  }}
                >
                  Ask Advisor
                </button>
              </div>
              {renderDocuments(selected)}
            </section>
          )}
          {selected.status === "AWAITING_HUMAN_REVIEW" && (
            <div className="decision-bar">
              <div>
                <ShieldCheck size={19} />
                <span>The next decision is yours.</span>
              </div>
              <button
                className="soft-button"
                onClick={() => startReview("renegotiate")}
              >
                Request a new attempt
              </button>
              <button
                className="primary-button"
                onClick={() => startReview("approve")}
              >
                Review outcome
              </button>
            </div>
          )}
          {["AGREED", "WALKED_AWAY"].includes(selected.status) && (
            <div className="notice">
              <CheckCircle2 size={17} />
              The human decision is recorded as{" "}
              {statusNames[selected.status].toLowerCase()}. This application
              does not issue purchase orders or execute payments.
            </div>
          )}
        </section>
      );
    if (page === "requisitions")
      return (
        <section>
          <div className="page-heading split">
            <div>
              <div className="eyebrow">A PLACE FOR EACH CONVERSATION</div>
              <h1>Requisitions.</h1>
              <p>From a clear opening ask to a considered decision.</p>
            </div>
            {member?.scope === "buyer" && (
              <button
                className="primary-button"
                onClick={() => newRequisition()}
              >
                <Plus size={16} />
                New requisition
              </button>
            )}
          </div>
          <div className="list-toolbar">
            <div className="search-input">
              <Search size={16} />
              <input
                aria-label="Search requisitions"
                placeholder="Find a requisition…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="all">All statuses</option>
              {Object.entries(statusNames).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <button
              className="icon-button"
              aria-label="Refresh requisitions"
              onClick={() => void refresh()}
            >
              <RefreshCw size={16} className={loading ? "spin" : ""} />
            </button>
          </div>
          <div className="case-list">
            {visible.length ? (
              visible.map(caseRow)
            ) : (
              <Empty
                title={
                  loading
                    ? "Loading requisitions…"
                    : "A little space for the next one"
                }
              >
                <p>
                  {search
                    ? "Try a different search or status."
                    : "Your organization’s requisitions will appear here."}
                </p>
              </Empty>
            )}
          </div>
          <div className="mini-summary">
            <span>{cases.length} requisitions</span>
            <span>{ready.length} ready for your review</span>
          </div>
        </section>
      );
    if (page === "relationships") {
      const orgs = [
        ...new Set(
          cases.map((r) =>
            member?.scope === "buyer" ? r.supplier_org_id : r.buyer_org_id,
          ),
        ),
      ];
      return (
        <section>
          <div className="page-heading">
            <div className="eyebrow">
              {member?.scope === "buyer"
                ? "SUPPLIER RELATIONSHIPS"
                : "CUSTOMER RELATIONSHIPS"}
            </div>
            <h1>People behind the terms.</h1>
            <p>A shared view of the organizations you work with.</p>
          </div>
          <div className="relationship-grid">
            {orgs.map((org) => {
              const linked = cases.filter(
                (r) => r.supplier_org_id === org || r.buyer_org_id === org,
              );
              return (
                <button
                  className="relationship-card"
                  key={org}
                  onClick={() => {
                    setSearch(org);
                    setStatusFilter("all");
                    setSelected(null);
                    go("requisitions");
                  }}
                >
                  <div className="org-avatar">
                    {org.slice(0, 1).toUpperCase()}
                  </div>
                  <span className="mini-label">
                    {member?.scope === "buyer" ? "Supplier" : "Customer"}
                  </span>
                  <h2>{org.replaceAll("-", " ")}</h2>
                  <p>
                    {linked.length} shared{" "}
                    {linked.length === 1 ? "requisition" : "requisitions"}
                  </p>
                  <div className="relationship-footer">
                    <span>View conversations</span>
                    <ArrowUpRight size={15} />
                  </div>
                </button>
              );
            })}
          </div>
          {!orgs.length && (
            <Empty icon={Users} title="Relationships begin with a requisition">
              <p>
                Linked organizations will appear when a sourcing case is
                created.
              </p>
            </Empty>
          )}
          <div className="gentle-note">
            <Users size={16} />
            <span>
              Relationships are derived from authorized requisitions. External
              SRM and CRM sync is a future connector.
            </span>
          </div>
        </section>
      );
    }
    if (page === "documents")
      return (
        <section>
          <div className="page-heading">
            <div className="eyebrow">EVIDENCE FOR THE NEXT DECISION</div>
            <h1>Words worth reviewing.</h1>
            <p>Your private briefs and the agreements you share.</p>
          </div>
          {documents.length ? (
            documents.map((r) => (
              <section className="document-group" key={r.requisition_id}>
                <div className="section-title">
                  <h2>{title(r)}</h2>
                  <button
                    className="text-button"
                    onClick={() => void openCase(r)}
                  >
                    Open requisition
                  </button>
                </div>
                {hasDocuments(r) ? (
                  renderDocuments(r)
                ) : (
                  <button
                    className="soft-button"
                    disabled={busy}
                    onClick={() => void loadDocuments(r)}
                  >
                    <FileText size={16} />
                    Find generated documents
                  </button>
                )}
              </section>
            ))
          ) : (
            <Empty icon={FileText} title="The story is still taking shape">
              <p>
                Documents appear here once the negotiation service publishes a
                result.
              </p>
            </Empty>
          )}
        </section>
      );
    if (page === "agents")
      return (
        <section>
          <div className="page-heading">
            <div className="eyebrow">A LITTLE SPECIALIST PERSPECTIVE</div>
            <h1>The right mind for the task.</h1>
            <p>Choose an agent. Keep the context. Stay in control.</p>
          </div>
          <div className="agent-grid">
            {agents.map((a) => (
              <article className="agent-card" key={a.id}>
                <div className="agent-card-top">
                  <div className="agent-symbol">
                    <Sparkles size={23} />
                  </div>
                  <span className="mini-label">
                    {sample
                      ? "Sample profile"
                      : a.connected
                        ? "Connected"
                        : "Setup needed"}
                  </span>
                </div>
                <h2>{a.name}</h2>
                <p>{a.description}</p>
                <div className="agent-capabilities">
                  <span>
                    <Layers size={13} />
                    {a.transport}
                  </span>
                  <span>
                    <ShieldCheck size={13} />
                    Read-only tools
                  </span>
                </div>
                <button
                  className={
                    agent?.id === a.id ? "soft-button" : "primary-button"
                  }
                  onClick={() => {
                    setAgentId(a.id);
                    go("chat");
                  }}
                  disabled={!a.connected}
                >
                  {agent?.id === a.id
                    ? "Continue conversation"
                    : "Start a conversation"}
                </button>
              </article>
            ))}
          </div>
          <section className="surface connection-note">
            <Command size={24} />
            <div>
              <h2>One workspace. More possibilities.</h2>
              <p>
                Additional agents can be connected through the server’s agent
                registry, with their own MCP service, role policy and permitted
                tools.
              </p>
            </div>
          </section>
        </section>
      );
    if (page === "credits")
      return (
        <section>
          <div className="page-heading split">
            <div>
              <div className="eyebrow">ROOM TO WORK, AT YOUR PACE</div>
              <h1>Credits & your plan.</h1>
              <p>A simple way to plan for the work ahead.</p>
            </div>
            <div className="billing-toggle">
              <button
                className={cycle === "monthly" ? "active" : ""}
                onClick={() => setCycle("monthly")}
              >
                Monthly
              </button>
              <button
                className={cycle === "annual" ? "active" : ""}
                onClick={() => setCycle("annual")}
              >
                Yearly
              </button>
            </div>
          </div>
          <div className="credit-balance">
            <div>
              <span>{sample ? "Sample credit balance" : "Credit balance"}</span>
              <strong>
                {adapter.credits() === null ? "—" : amount(adapter.credits()!)}
                <small>
                  {sample ? "sample credits" : "Billing not connected"}
                </small>
              </strong>
              <p>
                {sample
                  ? "An illustrative balance for exploring negotiation workflows."
                  : "Credit funding will be enabled after the billing service is configured."}
              </p>
            </div>
            <button
              className="primary-button"
              onClick={() => setModal("billing")}
            >
              <Plus size={16} />
              Add credits
            </button>
          </div>
          <div className="plan-grid">
            {[
              {
                name: "Explore",
                credits: 100,
                desc: "Make room for your first sourcing conversations.",
              },
              {
                name: "Studio",
                credits: 750,
                desc: "For regular negotiation and a clearer view of your work.",
              },
              {
                name: "Team",
                credits: 2500,
                desc: "A shared foundation for buyer and supplier teams.",
              },
            ].map((p, i) => (
              <article
                className={`plan-card ${i === 1 ? "featured" : ""}`}
                key={p.name}
              >
                <div className="section-title">
                  <h2>{p.name}</h2>
                  {i === 1 && (
                    <span className="mini-label">Suggested starting point</span>
                  )}
                </div>
                <p>{p.desc}</p>
                <div className="plan-amount">
                  {amount(p.credits)}
                  <span>
                    credits /{" "}
                    {cycle === "monthly" ? "month" : "month, billed yearly"}
                  </span>
                </div>
                <ul>
                  <li>
                    <Check size={14} />
                    Requisition workspace
                  </li>
                  <li>
                    <Check size={14} />
                    Buyer or supplier workflows
                  </li>
                  <li>
                    <Check size={14} />
                    Advisor & document review
                  </li>
                </ul>
                <button
                  className={i === 1 ? "primary-button" : "soft-button"}
                  onClick={() => setModal("billing")}
                >
                  Explore {p.name}
                </button>
              </article>
            ))}
          </div>
          <div className="notice">
            <Wallet size={18} />
            <span>
              Plan allowances are proposals, not live offers. Prices, renewal,
              credit expiry and top-ups are not yet configured. No payment is
              collected.
            </span>
          </div>
          <section className="surface">
            <h2>How credits could work</h2>
            <div className="credit-steps">
              <div>
                <span>01</span>
                <h3>Choose a plan</h3>
                <p>Receive an agreed allowance each billing period.</p>
              </div>
              <div>
                <span>02</span>
                <h3>Review the estimate</h3>
                <p>See the expected credit cost before an attempt begins.</p>
              </div>
              <div>
                <span>03</span>
                <h3>Keep a clear balance</h3>
                <p>
                  Reserve, settle or release credits with an auditable record.
                </p>
              </div>
            </div>
          </section>
        </section>
      );
    return null;
  }

  if (!sample && !session?.user)
    return (
      <div className="auth-page">
        <div className="auth-brand">
          <Brand />
        </div>
        <div className="auth-art" aria-hidden="true">
          <div />
          <div />
          <div />
        </div>
        <main className="auth-content">
          <span className="eyebrow">A LITTLE SPACE FOR BETTER AGREEMENTS</span>
          <h1>
            Good conversations.
            <br />
            <span>Considered decisions.</span>
          </h1>
          <p>
            Your buyer and supplier workspace, with an advisor
            <br />
            alongside the details that matter.
          </p>
          <button
            className="google-button"
            disabled={loading || !session?.google_enabled}
            onClick={() => location.assign("/api/auth/google")}
          >
            <GoogleIcon />
            Continue with Google
          </button>
          {!loading && !session?.google_enabled && (
            <p className="auth-note">
              Google sign-in is ready to connect once the Auth settings are
              provided.
            </p>
          )}
          <button className="text-button" onClick={() => setSample(true)}>
            Explore the sample workspace
          </button>
          {error && (
            <div role="alert" className="error-banner">
              {error}
            </div>
          )}
          <p className="auth-footnote">
            Your organization controls access to requisitions, documents and
            agents.
          </p>
        </main>
      </div>
    );
  return (
    <div
      className={`app ${advisorOpen ? "with-advisor" : ""} ${mobileNav ? "mobile-nav-open" : ""}`}
    >
      <a className="skip-link" href="#workspace-main">
        Skip to workspace
      </a>
      <aside className="sidebar">
        <Brand />
        <div className="workspace-switch">
          <div className="workspace-initial">
            {member?.name.slice(0, 1) ?? "W"}
          </div>
          <div>
            <span>{member?.name ?? "Your workspace"}</span>
            <small>
              {member?.scope === "supplier"
                ? "Supplier workspace"
                : "Buyer workspace"}
            </small>
          </div>
          <ChevronDown size={13} />
          <label className="sr-only" htmlFor="workspace-select">
            Choose your workspace
          </label>
          <select
            id="workspace-select"
            value={member?.key ?? ""}
            onChange={(e) => {
              setBusy(false);
              setMember(
                session?.memberships.find((m) => m.key === e.target.value) ??
                  null,
              );
              go("home");
            }}
          >
            {session?.memberships.map((m) => (
              <option key={m.key} value={m.key}>
                {m.name} · {m.scope}
              </option>
            ))}
          </select>
        </div>
        <button
          className="new-conversation"
          onClick={() => {
            setChat([]);
            go("chat");
          }}
        >
          <Plus size={16} />
          New conversation<span>⌘ N</span>
        </button>
        <nav aria-label="Main navigation">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              className={`nav-item ${page === id ? "active" : ""}`}
              onClick={() => {
                if (id === "requisitions") setSelected(null);
                go(id);
              }}
            >
              <Icon size={17} />
              <span>{label}</span>
              {id === "requisitions" && ready.length > 0 && (
                <small>{ready.length}</small>
              )}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button
            className={`nav-item ${page === "credits" ? "active" : ""}`}
            onClick={() => go("credits")}
          >
            <Wallet size={17} />
            Credits & plan
            <span className="credit-chip">{adapter.credits() ?? "—"}</span>
          </button>
          <div className="sidebar-rule" />
          <button
            className="profile"
            onClick={() =>
              sample
                ? setModal("signin")
                : void adapter
                    .logout()
                    .then(() => {
                      setSession(null);
                      setMember(null);
                      setCases([]);
                      setSelected(null);
                      setChat([]);
                      setAdvice([]);
                    })
                    .catch((err) => notify(err.message))
            }
          >
            <div className="profile-avatar">
              {sample ? "S" : (session?.user?.name.slice(0, 1) ?? "U")}
            </div>
            <div>
              {sample ? "Sample workspace" : session?.user?.name}
              <small>
                {sample ? "A quiet place to explore" : "Signed in with Google"}
              </small>
            </div>
            {sample ? <ChevronDown size={14} /> : <LogOut size={15} />}
          </button>
        </div>
      </aside>
      <div className="workspace-column">
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="icon-button mobile-menu"
              aria-label="Toggle navigation"
              onClick={() => setMobileNav(!mobileNav)}
            >
              <Menu size={18} />
            </button>
            <span className="breadcrumb">
              Workspace<span>/</span>
              <b>
                {selected && page === "requisitions"
                  ? "Requisition"
                  : (navItems.find((n) => n.id === page)?.label ??
                    "Credits & plan")}
              </b>
            </span>
          </div>
          <div className="topbar-actions">
            <span className="mode-label">
              <i />
              {sample ? "Sample workspace" : "Connected workspace"}
            </span>
            {sample && (
              <button
                className="text-button signin-link"
                onClick={() => setModal("signin")}
              >
                Sign in
              </button>
            )}
            <button
              className={`advisor-toggle ${advisorOpen ? "active" : ""}`}
              aria-label="Toggle Advisor"
              aria-expanded={advisorOpen}
              onClick={() => setAdvisorOpen(!advisorOpen)}
            >
              <PanelRight size={16} />
              <span>Advisor</span>
            </button>
          </div>
        </header>
        <main id="workspace-main" className={`main main-${page}`} tabIndex={-1}>
          {sample && (
            <div className="sample-strip">
              <span>SAMPLE</span>
              <p>
                Synthetic cases. Local changes. No supplier contact or payments.
              </p>
            </div>
          )}
          {error && !modal && (
            <div className="error-banner" role="alert">
              {error}
              <button className="text-button" onClick={() => void refresh()}>
                Retry
              </button>
            </div>
          )}
          {!member && !loading ? (
            <Empty icon={ShieldCheck} title="Your workspace access is pending">
              <p>
                Ask your administrator to assign your verified Google account to
                an organization and role.
              </p>
            </Empty>
          ) : (
            content()
          )}
        </main>
        <footer className="workspace-footer">
          <span>Procurement Lead AI</span>
          <span>Good work starts with a little clarity.</span>
        </footer>
      </div>
      {advisorOpen && (
        <aside className="advisor">
          <div className="advisor-heading">
            <div className="advisor-icon">
              <Sparkles size={18} />
            </div>
            <div>
              <h2>Advisor</h2>
              <small>{sample ? "Guided sample" : "Authorized context"}</small>
            </div>
            <button
              className="icon-button"
              aria-label="Close Advisor"
              onClick={() => setAdvisorOpen(false)}
            >
              <X size={16} />
            </button>
          </div>
          <div className="advisor-intro">
            <span className="mini-label">A SECOND PERSPECTIVE</span>
            <h3>
              Before the next
              <br />
              <span>important decision.</span>
            </h3>
            <p>
              {selected
                ? `Let’s look a little closer at ${selected.requisition_id}.`
                : "A little interpretation. A useful question. A clearer next step."}
            </p>
          </div>
          <div className="advisor-context">
            <div>
              <Layers size={14} />
              <span>
                {selected ? "Requisition context" : "Workspace context"}
              </span>
            </div>
            <small>
              {selected?.requisition_id ?? member?.name ?? "Your organization"}
            </small>
          </div>
          <div className="advisor-messages" aria-live="polite">
            {advice.length ? (
              advice.map((m) => (
                <div key={m.id} className={`advice advice-${m.role}`}>
                  <small>
                    {m.role === "user" ? "You" : (m.agentName ?? "Advisor")}
                  </small>
                  <p>{m.text}</p>
                </div>
              ))
            ) : (
              <div className="advisor-starters">
                <button
                  onClick={() =>
                    void ask("Which requisitions need my attention?", true)
                  }
                >
                  What needs my attention?
                  <Plus size={13} />
                </button>
                <button
                  onClick={() =>
                    void ask(
                      "Which assumptions should I check in this result?",
                      true,
                    )
                  }
                >
                  What should I look closer at?
                  <Plus size={13} />
                </button>
                <button
                  onClick={() =>
                    void ask("Explain the payment and cost tradeoffs.", true)
                  }
                >
                  Explain the tradeoffs
                  <Plus size={13} />
                </button>
              </div>
            )}
            {busy && (
              <div className="advisor-thinking">
                <span />
                <span />
                <span />
              </div>
            )}
          </div>
          {composer(true)}
          <p className="advisor-disclaimer">
            {sample
              ? "Sample guidance uses preset rules."
              : "AI interpretation needs your review."}{" "}
            Decisions stay with you.
          </p>
        </aside>
      )}
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={16} />
          {toast}
        </div>
      )}
      {modal === "create" && (
        <Modal
          title="Start with a clear ask."
          subtitle="Keep your private priorities separate from the opening position."
          onClose={() => {
            if (!busy) setModal(null);
          }}
        >
          <form onSubmit={submit} className="editor-form">
            <div className="form-two">
              <label>
                Part or reference
                <input
                  value={create.part_number}
                  onChange={(e) =>
                    setCreate({ ...create, part_number: e.target.value })
                  }
                  placeholder="e.g. PCB-5410"
                  maxLength={200}
                />
              </label>
              <label>
                Maximum rounds
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={create.max_rounds}
                  onChange={(e) =>
                    setCreate({ ...create, max_rounds: Number(e.target.value) })
                  }
                  required
                />
              </label>
            </div>
            <label>
              Supplier organization ID
              <input
                value={create.supplier_org_id}
                onChange={(e) =>
                  setCreate({ ...create, supplier_org_id: e.target.value })
                }
                placeholder="Your supplier’s organization ID"
                maxLength={100}
                required
              />
            </label>
            <label>
              Item specification
              <textarea
                rows={2}
                value={create.item_specification}
                onChange={(e) =>
                  setCreate({ ...create, item_specification: e.target.value })
                }
                placeholder="Scope, demand and delivery requirements"
                maxLength={10000}
              />
            </label>
            <label>
              <span>
                Private buyer mandate <ShieldCheck size={13} />
              </span>
              <textarea
                rows={4}
                value={create.buyer_mandate}
                onChange={(e) =>
                  setCreate({ ...create, buyer_mandate: e.target.value })
                }
                placeholder="Your limits, priorities, fallback and financial constraints"
                maxLength={30000}
                required
              />
              <small>
                Sent to the negotiation service. Not shared as the opening ask.
              </small>
            </label>
            <label>
              Shared opening ask
              <textarea
                rows={3}
                value={create.buyer_opening_ask}
                onChange={(e) =>
                  setCreate({ ...create, buyer_opening_ask: e.target.value })
                }
                placeholder="The position you want the supplier to see"
                maxLength={30000}
              />
            </label>
            <div className="form-notice">
              {sample
                ? "Sample creation stays in this browser. Negotiation credit costs are illustrative."
                : "Submitting opens a real requisition for the named supplier organization."}
            </div>
            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="soft-button"
                type="button"
                onClick={() => setModal(null)}
                disabled={busy}
              >
                Keep thinking
              </button>
              <button className="primary-button" type="submit" disabled={busy}>
                {busy ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <Plus size={16} />
                )}
                Submit requisition
              </button>
            </div>
          </form>
        </Modal>
      )}
      {modal === "quote" && (
        <Modal
          title="Bring your perspective."
          subtitle="Prepare a private supplier mandate and a shared opening quote."
          onClose={() => {
            if (!busy) setModal(null);
          }}
        >
          <form className="editor-form" onSubmit={submit}>
            <label>
              Private supplier mandate
              <textarea
                value={quote.supplier_mandate}
                onChange={(e) =>
                  setQuote({ ...quote, supplier_mandate: e.target.value })
                }
                rows={4}
                maxLength={30000}
                placeholder="Your margin floor, capacity and non-negotiable terms"
                required
              />
              <small>
                For the negotiation service. Keep sensitive limits out of the
                shared quote.
              </small>
            </label>
            <label>
              Shared opening quote
              <textarea
                value={quote.supplier_opening_quote}
                onChange={(e) =>
                  setQuote({ ...quote, supplier_opening_quote: e.target.value })
                }
                rows={4}
                maxLength={30000}
                placeholder="Price, quantity, delivery and payment terms"
                required
              />
            </label>
            <div className="form-notice">
              {sample
                ? "Submitting queues a sample attempt and uses 10 illustrative credits."
                : "Submitting the quote queues a real negotiation attempt."}
            </div>
            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="soft-button"
                type="button"
                onClick={() => setModal(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button className="primary-button" type="submit" disabled={busy}>
                Submit quote
              </button>
            </div>
          </form>
        </Modal>
      )}
      {(modal === "approve" || modal === "renegotiate") && selected && (
        <Modal
          title={
            modal === "approve"
              ? "A considered decision."
              : "Make room for another attempt."
          }
          subtitle={selected.requisition_id}
          onClose={() => {
            if (!busy) setModal(null);
          }}
        >
          <form className="editor-form" onSubmit={submit}>
            <div className="review-snapshot">
              <Badge status={selected.status} />
              <p className="preserve">
                {selected.final_terms ??
                  "Review the available outcome and documents before recording a decision."}
              </p>
            </div>
            {modal === "renegotiate" && (
              <label>
                Updated private {member?.scope} mandate
                <textarea
                  value={mandate}
                  onChange={(e) => setMandate(e.target.value)}
                  rows={4}
                  maxLength={30000}
                  placeholder="What changed, and what should guide the next attempt?"
                  required
                />
              </label>
            )}
            <label>
              Your review note
              <textarea
                rows={3}
                value={reviewNote}
                onChange={(e) => setReviewNote(e.target.value)}
                maxLength={4000}
                placeholder="Record your reasoning"
              />
            </label>
            <div className="form-notice">
              {sample
                ? "This records a sample decision in your browser."
                : modal === "approve"
                  ? "This records approval of the finished negotiation outcome. It does not execute a payment or issue a purchase order."
                  : "This starts a new negotiation attempt using your updated private mandate."}
              {sample && modal === "renegotiate"
                ? " A new sample attempt uses 10 illustrative credits."
                : ""}
            </div>
            {error && (
              <div className="error-banner" role="alert">
                {error}
              </div>
            )}
            <div className="modal-actions">
              <button
                className="soft-button"
                type="button"
                onClick={() => setModal(null)}
                disabled={busy}
              >
                Cancel
              </button>
              <button className="primary-button" type="submit" disabled={busy}>
                {busy ? (
                  <LoaderCircle className="spin" size={16} />
                ) : (
                  <Check size={16} />
                )}
                {modal === "approve"
                  ? "Record approval"
                  : "Start a new attempt"}
              </button>
            </div>
          </form>
        </Modal>
      )}
      {modal === "signin" && (
        <Modal
          title="Your own workspace."
          subtitle="Google sign-in connects your verified account to your organization."
          onClose={() => setModal(null)}
        >
          <div className="signin-content">
            <GoogleIcon />
            <p>
              This sample is separate from your live account. Google sign-in is
              implemented in the connected application and requires the Supabase
              Google provider, approved redirect URL and organization access
              settings.
            </p>
            <div className="notice">
              No Google account is signed in to this sample, and no real
              requisitions are loaded.
            </div>
            <button className="primary-button" onClick={() => setModal(null)}>
              Continue exploring
            </button>
          </div>
        </Modal>
      )}
      {modal === "billing" && (
        <Modal
          title="Room for the work ahead."
          subtitle="Credit funding and subscriptions are reserved for the billing milestone."
          onClose={() => setModal(null)}
        >
          <div className="billing-content">
            <Wallet size={30} />
            <p>
              Monthly and yearly plans, credit top-ups and a clear usage ledger
              are planned. Prices and allowances need confirmation before
              launch.
            </p>
            <div className="notice">
              No checkout is active and no payment will be taken. Stripe setup
              and webhook requirements are recorded in the project’s reserved
              billing task.
            </div>
            <button className="primary-button" onClick={() => setModal(null)}>
              Back to the workspace
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
function GoogleIcon() {
  return (
    <svg className="google-icon" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M21.6 12.23c0-.71-.06-1.39-.18-2.05H12v3.88h5.38a4.6 4.6 0 01-2 3.02v2.51h3.24c1.9-1.75 2.98-4.32 2.98-7.36Z"
        fill="#4285F4"
      />
      <path
        d="M12 22c2.7 0 4.97-.9 6.62-2.41l-3.24-2.51c-.9.6-2.04.96-3.38.96-2.6 0-4.8-1.76-5.58-4.13H3.08v2.59A10 10 0 0012 22Z"
        fill="#34A853"
      />
      <path
        d="M6.42 13.91a6 6 0 010-3.82V7.5H3.08a10 10 0 000 9l3.34-2.59Z"
        fill="#FBBC05"
      />
      <path
        d="M12 5.96c1.47 0 2.79.5 3.83 1.51l2.87-2.87A9.6 9.6 0 0012 2a10 10 0 00-8.92 5.5l3.34 2.59C7.2 7.72 9.4 5.96 12 5.96Z"
        fill="#EA4335"
      />
    </svg>
  );
}
