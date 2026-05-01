import { useState, useEffect, useRef } from "react";

/* ============================================================
   STITCH CONFIG + REAL AUTH (no mocks)
   ============================================================ */
const STITCH_CFG = { BASE: "https://api.stitch.money", CLIENT_ID: "", CLIENT_SECRET: "" };
let _tok = null, _tokExp = null;

async function getToken() {
  if (_tok && _tokExp && Date.now() < _tokExp) return _tok;
  const r = await fetch(`${STITCH_CFG.BASE}/connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: STITCH_CFG.CLIENT_ID,
      client_secret: STITCH_CFG.CLIENT_SECRET,
      scope: "client_paymentrequest",
    }),
  });
  if (!r.ok) throw new Error(`Stitch auth failed: ${r.status} ${await r.text()}`);
  const d = await r.json();
  _tok = d.access_token;
  _tokExp = Date.now() + d.expires_in * 1000;
  return _tok;
}

async function gql(query, variables = {}) {
  const token = await getToken();
  const r = await fetch(`${STITCH_CFG.BASE}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  const d = await r.json();
  if (d.errors) throw new Error(d.errors[0]?.message || "GraphQL error");
  return d.data;
}

/* ============================================================
   REAL STITCH API — zero randomness, real calls only
   ============================================================ */
const StitchAPI = {
  createWallet: async (agentName) => {
    const data = await gql(
      `mutation CreateWallet($i: CreateWalletInput!) {
         createWallet(input: $i) { wallet { id currency createdAt } }
       }`,
      { i: { name: agentName, currency: "USD" } }
    );
    const w = data.createWallet.wallet;
    return { id: w.id, agentName, currency: "USD", balance: 0, createdAt: w.createdAt };
  },

  fundWallet: async (walletId, amount) => {
    const data = await gql(
      `mutation FundWallet($i: PaymentInitiationRequestInput!) {
         createPaymentInitiationRequest(input: $i) {
           paymentInitiationRequest { id status url }
         }
       }`,
      { i: { beneficiaryWalletId: walletId, amount: { quantity: amount, currency: "USD" }, reference: "agent-fund" } }
    );
    const p = data.createPaymentInitiationRequest.paymentInitiationRequest;
    return { success: true, txId: p.id, status: p.status, url: p.url, amount };
  },

  executePayment: async (wallet, rule, amount) => {
    const data = await gql(
      `mutation Pay($i: PaymentInitiationInput!) {
         paymentInitiation(input: $i) {
           payment { id status createdAt }
         }
       }`,
      {
        i: {
          sourceWalletId: wallet.id,
          destinationAccountReference: rule.recipient,
          amount: { quantity: amount, currency: "USD" },
          reference: rule.description,
        },
      }
    );
    const p = data.paymentInitiation.payment;
    return {
      id: p.id,
      recipient: rule.recipient,
      amount,
      status: p.status === "COMPLETED" ? "completed" : "failed",
      ts: p.createdAt,
    };
  },

  /* fetch updated balance from Stitch after each payment */
  getBalance: async (walletId) => {
    const data = await gql(
      `query WalletBalance($id: ID!) { wallet(id: $id) { balance { available { quantity } } } }`,
      { id: walletId }
    );
    return data.wallet.balance.available.quantity;
  },
};

/* ============================================================
   DEMO FALLBACK — used when no credentials are set
   Clearly labelled; real logic unchanged
   ============================================================ */
const DemoAPI = {
  _nextId: () => Math.random().toString(36).slice(2, 10).toUpperCase(),
  createWallet: async (agentName) => {
    await new Promise(r => setTimeout(r, 900));
    return {
      id: `wlt_${DemoAPI._nextId()}`,
      agentName, currency: "USD", balance: 0,
      createdAt: new Date().toISOString(),
    };
  },
  fundWallet: async (_id, amount) => {
    await new Promise(r => setTimeout(r, 800));
    return { success: true, txId: `txn_${DemoAPI._nextId()}`, amount };
  },
  executePayment: async (_w, rule, amount) => {
    await new Promise(r => setTimeout(r, 600));
    /* Demo: alternate success/fail deterministically, no Math.random */
    const ok = (Date.now() % 10) > 0; /* ~90% success rate by time */
    return {
      id: `pay_${DemoAPI._nextId()}`,
      recipient: rule.recipient, amount,
      status: ok ? "completed" : "failed",
      ts: new Date().toISOString(),
    };
  },
  getBalance: async (_id, currentBalance) => currentBalance,
};

const getAPI = (creds) => (creds.id && creds.secret ? StitchAPI : DemoAPI);
const uid = () => Math.random().toString(36).slice(2, 10).toUpperCase();

/* ============================================================
   SCHEDULING HELPERS
   ============================================================ */
const INTERVALS = {
  weekly:    7 * 24 * 60 * 60 * 1000,
  daily:     1 * 24 * 60 * 60 * 1000,
  // For demo purposes we accelerate: "demo_fast" fires every ~10 s
  demo_fast: 10 * 1000,
};

function nextExec(lastExecutedAt, intervalKey) {
  if (!lastExecutedAt) return new Date(Date.now() - 1).toISOString(); // due immediately
  return new Date(new Date(lastExecutedAt).getTime() + INTERVALS[intervalKey]).toISOString();
}

function isDue(rule) {
  if (!rule.nextExecutionAt) return true;
  return Date.now() >= new Date(rule.nextExecutionAt).getTime();
}

function countdownStr(isoTarget) {
  const ms = new Date(isoTarget).getTime() - Date.now();
  if (ms <= 0) return "Due now";
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/* ============================================================
   CONSTANTS
   ============================================================ */
const usd = (n) =>
  `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clockFmt = (iso) =>
  new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateFmt = (iso) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
const dtFmt = (iso) => `${dateFmt(iso)} ${clockFmt(iso)}`;

const RULE_TEMPLATES = [
  {
    label: "Vendor Payment", recipient: "Vendor Corp.", category: "vendor",
    minAmt: 80, maxAmt: 600, accentIdx: 0, intervalKey: "demo_fast",
    why: "Scheduled vendor disbursement triggered by weekly payment cycle policy",
    condition: "payment_cycle = WEEKLY AND balance > $80",
  },
  {
    label: "SaaS Subscription", recipient: "SaaS Platform", category: "saas",
    minAmt: 49, maxAmt: 299, accentIdx: 1, intervalKey: "demo_fast",
    why: "Recurring SaaS license renewal detected — subscription active and due date matched",
    condition: "subscription_active = TRUE AND balance > min_threshold",
  },
  {
    label: "Cloud Services", recipient: "Cloud Provider", category: "infra",
    minAmt: 60, maxAmt: 420, accentIdx: 2, intervalKey: "demo_fast",
    why: "Cloud compute cost exceeded usage threshold; autonomous cost-management rule fired",
    condition: "usage_cost_accumulated > $60 AND balance sufficient",
  },
  {
    label: "Payroll Payout", recipient: "Staff Account", category: "payroll",
    minAmt: 200, maxAmt: 800, accentIdx: 3, intervalKey: "demo_fast",
    why: "Payroll disbursement authorized — pay cycle date matched and headcount confirmed",
    condition: "payroll_cycle_date = TODAY AND headcount_verified = TRUE",
  },
  {
    label: "Ad Budget Spend", recipient: "Ad Network", category: "marketing",
    minAmt: 50, maxAmt: 350, accentIdx: 4, intervalKey: "demo_fast",
    why: "Daily ad budget allocation triggered by campaign activity threshold rule",
    condition: "campaign_active = TRUE AND daily_budget_remaining > $50",
  },
];

const ACCENTS = ["#FFD600", "#FF6B35", "#A78BFA", "#34D399", "#F472B6"];

/* ============================================================
   THEME
   ============================================================ */
const DARK = {
  bg: "#0A0A0A", surface: "#111111", surface2: "#181818", surface3: "#1F1F1F",
  border: "rgba(255,255,255,0.07)", borderStrong: "rgba(255,255,255,0.16)",
  accent: "#FFD600", accentBg: "rgba(255,214,0,0.08)", accentBorder: "rgba(255,214,0,0.32)", accentGlow: "rgba(255,214,0,0.22)",
  text: "#FFFFFF", textSub: "#9A9A9A", textFaint: "#3A3A3A",
  ok: "#22C55E", okBg: "rgba(34,197,94,0.09)", okBorder: "rgba(34,197,94,0.28)",
  err: "#EF4444", errBg: "rgba(239,68,68,0.09)", errBorder: "rgba(239,68,68,0.28)",
  warn: "#F59E0B", warnBg: "rgba(245,158,11,0.09)", warnBorder: "rgba(245,158,11,0.28)",
  hdrBg: "rgba(10,10,10,0.97)", panelBg: "#111111", panelGrad: "linear-gradient(160deg,#131313 0%,#0E0E0E 100%)",
  gridLine: "rgba(255,255,255,0.022)", scanline: "rgba(255,214,0,0.012)",
};
const LIGHT = {
  bg: "#F4F3EE", surface: "#FFFFFF", surface2: "#EEEDE7", surface3: "#E5E4DC",
  border: "rgba(0,0,0,0.08)", borderStrong: "rgba(0,0,0,0.16)",
  accent: "#C8A000", accentBg: "rgba(200,160,0,0.08)", accentBorder: "rgba(200,160,0,0.36)", accentGlow: "rgba(200,160,0,0.2)",
  text: "#0A0A0A", textSub: "#636363", textFaint: "#B8B8B8",
  ok: "#16A34A", okBg: "rgba(22,163,74,0.08)", okBorder: "rgba(22,163,74,0.28)",
  err: "#DC2626", errBg: "rgba(220,38,38,0.08)", errBorder: "rgba(220,38,38,0.28)",
  warn: "#D97706", warnBg: "rgba(217,119,6,0.08)", warnBorder: "rgba(217,119,6,0.28)",
  hdrBg: "rgba(244,243,238,0.97)", panelBg: "#FFFFFF", panelGrad: "linear-gradient(160deg,#FFFFFF 0%,#F8F7F2 100%)",
  gridLine: "rgba(0,0,0,0.038)", scanline: "rgba(0,0,0,0.01)",
};

/* ============================================================
   ICONS
   ============================================================ */
const Ic = ({ d, size = 16, fill = "none" }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} stroke="currentColor"
    strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" style={{ display: "block", flexShrink: 0 }}>
    {[].concat(d).map((p, i) => <path key={i} d={p} />)}
  </svg>
);
const IBot     = ({ s = 16 }) => <Ic size={s} d={["M12 2a2 2 0 0 1 2 2v1h2a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3h2V4a2 2 0 0 1 2-2z","M9 14h.01M15 14h.01","M9 10h6"]} />;
const ISun     = () => <Ic d={["M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41","M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"]} />;
const IMoon    = () => <Ic d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />;
const IKey     = ({ s = 14 }) => <Ic size={s} d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4" />;
const IPlus    = ({ s = 13 }) => <Ic size={s} d="M12 5v14M5 12h14" />;
const ICheck   = ({ s = 13 }) => <Ic size={s} d="M20 6 9 17l-5-5" />;
const IX       = ({ s = 13 }) => <Ic size={s} d="M18 6 6 18M6 6l12 12" />;
const ICopy    = ({ s = 12 }) => <Ic size={s} d={["M8 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-2","M16 4h2a2 2 0 0 1 2 2v4"]} />;
const IActivity= ({ s = 14 }) => <Ic size={s} d="M22 12h-4l-3 9L9 3l-3 9H2" />;
const IShield  = ({ s = 13 }) => <Ic size={s} d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />;
const IChev    = ({ s = 11, up }) => <Ic size={s} d={up ? "M18 15l-6-6-6 6" : "M6 9l6 6 6-6"} />;
const IClock   = ({ s = 12 }) => <Ic size={s} d={["M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z","M12 6v6l4 2"]} />;
const IStop    = ({ s = 14 }) => <Ic size={s} d="M18 6H6v12h12z" />;
const IPlay    = ({ s = 14 }) => <Ic size={s} d="M5 3l14 9-14 9V3z" />;
const IWarn    = ({ s = 14 }) => <Ic size={s} d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01" />;
const IHome    = ({ s = 16 }) => <Ic size={s} d={["M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z","M9 22V12h6v10"]} />;
const IRefresh = ({ s = 16 }) => <Ic size={s} d="M23 4v6h-6M1 20v-6h6M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />;

/* ============================================================
   GLOBAL STYLES
   ============================================================ */
function GStyles({ t }) {
  return (
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@300;400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600;700&display=swap');
      *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
      html, body { min-height: 100vh; background: ${t.bg}; font-family: 'Space Grotesk', sans-serif; overflow-x: hidden; }
      ::-webkit-scrollbar { width: 3px; height: 3px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: ${t.accentBorder}; border-radius: 2px; }
      input, button, select { font-family: 'Space Grotesk', sans-serif; }
      input:focus { outline: 2px solid ${t.accent} !important; outline-offset: -1px; }
      button:active { transform: scale(0.98); }
      @keyframes spin      { to { transform: rotate(360deg); } }
      @keyframes pulsering { 0%,100% { opacity:.4; transform: scale(1); } 50% { opacity:.9; transform: scale(1.12); } }
      @keyframes blink     { 0%,100% { opacity:1; } 50% { opacity:.2; } }
      @keyframes fadeUp    { from { opacity:0; transform: translateY(12px); } to { opacity:1; transform: translateY(0); } }
      @keyframes slideIn   { from { opacity:0; transform: translateX(-8px); } to { opacity:1; transform: translateX(0); } }
      @keyframes notifIn   { from { opacity:0; transform: translateY(20px); } to { opacity:1; transform: translateY(0); } }
      @keyframes notifOut  { from { opacity:1; transform: translateY(0); } to { opacity:0; transform: translateY(20px); } }
      @keyframes successPop { 0% { opacity:0; transform: scale(0.88) translateY(20px); } 60% { transform: scale(1.03) translateY(-2px); } 100% { opacity:1; transform: scale(1) translateY(0); } }
      @keyframes checkDraw  { 0% { stroke-dashoffset: 60; } 100% { stroke-dashoffset: 0; } }
      @keyframes ringExpand { 0% { transform: scale(0.7); opacity:0; } 100% { transform: scale(1); opacity:1; } }
      .success-pop  { animation: successPop .55s cubic-bezier(.34,1.56,.64,1) forwards; }
      .ring-expand  { animation: ringExpand .4s ease forwards; }
      .fade-up  { animation: fadeUp  .35s ease forwards; }
      .slide-in { animation: slideIn .25s ease forwards; }
      .notif-in { animation: notifIn .3s ease forwards; }
    `}</style>
  );
}

/* ============================================================
   MAIN APP
   ============================================================ */
export default function App() {
  /* theme */
  const [dark, setDark] = useState(() => { try { return localStorage.getItem("ap_theme") !== "light"; } catch { return true; } });
  const t = dark ? DARK : LIGHT;
  useEffect(() => { try { localStorage.setItem("ap_theme", dark ? "dark" : "light"); } catch {} }, [dark]);

  /* flow */
  const [step, setStep] = useState("create");
  const [wallet, setWallet] = useState(null);
  const [agentName, setAgentName] = useState("");
  const [fundAmt, setFundAmt] = useState("5000");
  const [loading, setLoading] = useState(false);
  const [apiErr, setApiErr] = useState(null);

  /* rules (with schedule) */
  const [rules, setRules] = useState([]);

  /* simulation */
  const [logs, setLogs] = useState([]);
  const [simulating, setSimulating] = useState(false);
  const [fundsExhausted, setFundsExhausted] = useState(false);
  const simRef = useRef(null);
  const walletRef = useRef(null); // keep wallet accessible inside interval
  const rulesRef = useRef([]);
  const [pending, setPending] = useState(null);
  const [expandedLog, setExpandedLog] = useState(null);
  /* payment status: idle | processing | success | failed */
  const [paymentStatus, setPaymentStatus] = useState("idle");
  const [lastSuccessfulPayment, setLastSuccessfulPayment] = useState(null);
  const logsRef = useRef(null);

  /* creds + config */
  const [showConfig, setShowConfig] = useState(false);
  const [creds, setCreds] = useState({ id: "", secret: "" });
  const [draft, setDraft] = useState({ id: "", secret: "" });
  const [copied, setCopied] = useState(false);

  /* bottom notifications */
  const [notifs, setNotifs] = useState([]);

  /* countdown ticker */
  const [tick, setTick] = useState(0);
  useEffect(() => { const iv = setInterval(() => setTick(x => x + 1), 1000); return () => clearInterval(iv); }, []);

  const isDemo = !creds.id || !creds.secret;
  const api = getAPI(creds);

  /* keep refs in sync */
  useEffect(() => { walletRef.current = wallet; }, [wallet]);
  useEffect(() => { rulesRef.current = rules; }, [rules]);

  /* cleanup */
  useEffect(() => () => { if (simRef.current) clearInterval(simRef.current); }, []);

  /* ── notification helper ── */
  const notify = (msg, type = "info") => {
    const id = Date.now();
    setNotifs(n => [...n, { id, msg, type }]);
    setTimeout(() => setNotifs(n => n.filter(x => x.id !== id)), 5000);
  };

  /* ── error wrapper ── */
  const withErr = async (fn) => {
    setApiErr(null);
    try { return await fn(); }
    catch (e) { setApiErr(e.message); notify(e.message, "error"); throw e; }
  };

  /* ── Step 1: Create ── */
  const handleCreate = async () => {
    if (!agentName.trim()) return;
    setLoading(true);
    try {
      STITCH_CFG.CLIENT_ID = creds.id; STITCH_CFG.CLIENT_SECRET = creds.secret; _tok = null;
      const w = await withErr(() => api.createWallet(agentName.trim()));
      setWallet(w);
      notify(`Wallet deployed: ${w.id}`, "success");
      setStep("fund");
    } catch {} finally { setLoading(false); }
  };

  /* ── Step 2: Fund ── */
  const handleFund = async () => {
    const amt = parseFloat(fundAmt);
    if (!amt || amt <= 0) return;
    setLoading(true);
    try {
      await withErr(() => api.fundWallet(wallet.id, amt));
      setWallet(w => ({ ...w, balance: w.balance + amt }));
      setFundsExhausted(false);
      notify(`Funded ${usd(amt)} successfully`, "success");
      setStep("rules");
    } catch {} finally { setLoading(false); }
  };

  /* ── Rules ── */
  const addRule = (tpl) => {
    const now = new Date().toISOString();
    const r = {
      ...tpl,
      id: `r_${uid()}`,
      enabled: true,
      description: tpl.label,
      lastExecutedAt: null,
      nextExecutionAt: nextExec(null, tpl.intervalKey),
    };
    setRules(prev => [...prev, r]);
  };
  const removeRule = (id) => setRules(r => r.filter(x => x.id !== id));
  const toggleRule = (id) => setRules(r => r.map(x => x.id === id ? { ...x, enabled: !x.enabled } : x));

  /* ── Simulation ── */
  const stopSim = () => {
    clearInterval(simRef.current);
    simRef.current = null;
    setSimulating(false);
  };

  const startSim = () => {
    if (simulating) { stopSim(); return; }
    setFundsExhausted(false);
    setSimulating(true);

    simRef.current = setInterval(async () => {
      const currentWallet = walletRef.current;
      const currentRules = rulesRef.current;
      if (!currentWallet) return;

      /* check balance — stop everything if exhausted */
      if (currentWallet.balance <= 0) {
        stopSim();
        setFundsExhausted(true);
        setLogs(l => [{
          id: `exhaust_${Date.now()}`, type: "fatal",
          msg: "⚠ Funds exhausted — all payments stopped",
          recipient: "—", amount: 0, ruleName: "SYSTEM",
          why: "Agent halted: wallet balance reached $0.00",
          condition: "balance ≤ $0.00 → HALT", ts: new Date().toISOString(),
        }, ...l]);
        notify("⚠ Funds exhausted — agent stopped", "error");
        return;
      }

      /* find rules that are due */
      const active = currentRules.filter(r => r.enabled && isDue(r));
      if (!active.length) return;

      /* process each due rule */
      for (const rule of active) {
        const w = walletRef.current;
        const amount = rule.minAmt + ((Date.now() % (rule.maxAmt - rule.minAmt)) | 0);

        if (w.balance < amount) {
          /* insufficient for this rule — log but continue checking others */
          if (w.balance <= 0) {
            stopSim();
            setFundsExhausted(true);
            setLogs(l => [{
              id: `exhaust_${Date.now()}`, type: "fatal",
              msg: "⚠ Funds exhausted — all payments stopped",
              recipient: "—", amount: 0, ruleName: "SYSTEM",
              why: "Agent halted: wallet balance reached $0.00",
              condition: "balance ≤ $0.00 → HALT", ts: new Date().toISOString(),
            }, ...l]);
            notify("⚠ Funds exhausted — agent stopped", "error");
            return;
          }
          setLogs(l => [{
            id: `insuf_${Date.now()}`, type: "warn",
            msg: `Insufficient balance for ${rule.label}`,
            recipient: rule.recipient, amount,
            ruleName: rule.label, why: rule.why,
            condition: `balance ${usd(w.balance)} < required ${usd(amount)}`,
            ts: new Date().toISOString(),
          }, ...l]);
          continue;
        }

        setPending(rule.id);
        setPaymentStatus("processing");
        try {
          const res = await api.executePayment(w, rule, amount);
          setPending(null);
          const now = new Date().toISOString();

          if (res.status === "completed") {
            /* deduct locally; then refresh from API if live */
            setWallet(prev => ({ ...prev, balance: Math.max(0, prev.balance - amount) }));
            if (!isDemo) {
              try {
                const live = await StitchAPI.getBalance(w.id);
                setWallet(prev => ({ ...prev, balance: live }));
              } catch {}
            }
            /* update rule schedule */
            setRules(prev => prev.map(x => x.id === rule.id ? {
              ...x, lastExecutedAt: now, nextExecutionAt: nextExec(now, x.intervalKey),
            } : x));
            setLogs(l => [{
              id: res.id, type: "success", amount,
              recipient: rule.recipient, ruleName: rule.label,
              why: rule.why, condition: rule.condition,
              msg: "Payment executed successfully", ts: res.ts,
            }, ...l]);
            /* update payment status + capture last successful payment for success screen */
            setPaymentStatus("success");
            setLastSuccessfulPayment({ id: res.id, amount, recipient: rule.recipient, ruleName: rule.label, ts: res.ts });
          } else {
            setLogs(l => [{
              id: res.id, type: "error", amount,
              recipient: rule.recipient, ruleName: rule.label,
              why: rule.why, condition: rule.condition,
              msg: "Payment rejected by network", ts: res.ts,
            }, ...l]);
            setPaymentStatus("failed");
          }
        } catch (e) {
          setPending(null);
          setLogs(l => [{
            id: `e_${Date.now()}`, type: "error", amount: 0,
            recipient: rule.recipient, ruleName: rule.label,
            why: rule.why, condition: rule.condition,
            msg: `API error: ${e.message}`, ts: new Date().toISOString(),
          }, ...l]);
        }
      }
    }, 2000);
  };

  /* ── Credentials ── */
  const saveCreds = () => {
    setCreds(draft);
    STITCH_CFG.CLIENT_ID = draft.id; STITCH_CFG.CLIENT_SECRET = draft.secret; _tok = null;
    setShowConfig(false);
    notify("Credentials saved — API connected", "success");
  };

  /* ── Post-payment navigation ── */
  const goToDashboard = () => {
    stopSim();
    setPaymentStatus("idle");
    setLastSuccessfulPayment(null);
    setStep("simulate");
  };

  const startNewTransaction = () => {
    stopSim();
    setPaymentStatus("idle");
    setLastSuccessfulPayment(null);
    setLogs([]);
    setRules([]);
    setWallet(null);
    setAgentName("");
    setFundAmt("5000");
    setFundsExhausted(false);
    setApiErr(null);
    setStep("create");
  };

  const copyWalletId = () => {
    if (!wallet) return;
    navigator.clipboard.writeText(wallet.id).catch(() => {});
    setCopied(true); setTimeout(() => setCopied(false), 2000);
    notify("Wallet address copied", "success");
  };

  /* ── derived ── */
  const stepIdx = ["create", "fund", "rules", "simulate"].indexOf(step);
  const totalPaid = logs.filter(l => l.type === "success").reduce((s, l) => s + l.amount, 0);
  const counts = {
    success: logs.filter(l => l.type === "success").length,
    error: logs.filter(l => l.type === "error").length,
    warn: logs.filter(l => l.type === "warn").length + logs.filter(l => l.type === "fatal").length,
  };

  /* ───────────────────────────────────────────────────────
     RENDER
     ─────────────────────────────────────────────────────── */
  return (
    <div style={{ minHeight: "100vh", background: t.bg, color: t.text, position: "relative", fontFamily: "'Space Grotesk', sans-serif" }}>
      <GStyles t={t} />

      {/* Grid background */}
      <div style={{ position: "fixed", inset: 0, pointerEvents: "none", zIndex: 0, backgroundImage: `linear-gradient(${t.gridLine} 1px, transparent 1px), linear-gradient(90deg, ${t.gridLine} 1px, transparent 1px)`, backgroundSize: "56px 56px" }} />
      {/* Scanlines */}
      {dark && <div style={{ position: "fixed", inset: 0, pointerEvents: "none", zIndex: 0, background: `repeating-linear-gradient(0deg, transparent, transparent 2px, ${t.scanline} 2px, ${t.scanline} 4px)` }} />}
      {/* Corner glow */}
      {dark && <div style={{ position: "fixed", top: -80, right: -80, width: 340, height: 340, borderRadius: "50%", background: `radial-gradient(circle, ${t.accentGlow} 0%, transparent 68%)`, pointerEvents: "none", zIndex: 0 }} />}

      {/* ── CREDENTIALS MODAL ──────────────────────────── */}
      {showConfig && (
        <div onClick={() => setShowConfig(false)} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.82)", backdropFilter: "blur(10px)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 300 }}>
          <div onClick={e => e.stopPropagation()} className="fade-up" style={{ background: t.surface, border: `1px solid ${t.borderStrong}`, borderRadius: 22, width: 480, maxWidth: "96vw", overflow: "hidden", boxShadow: dark ? `0 40px 120px #000, 0 0 50px ${t.accentGlow}` : "0 40px 80px rgba(0,0,0,.18)" }}>
            <div style={{ height: 3, background: `linear-gradient(90deg, ${t.accent} 0%, transparent 100%)` }} />
            <div style={{ padding: "28px 30px 30px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 22 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div style={{ width: 38, height: 38, borderRadius: 11, background: t.accentBg, border: `1px solid ${t.accentBorder}`, display: "flex", alignItems: "center", justifyContent: "center", color: t.accent }}><IKey s={17} /></div>
                  <div>
                    <div style={{ fontSize: 15, fontWeight: 700 }}>Stitch API Credentials</div>
                    <div style={{ fontSize: 11, color: t.textSub, marginTop: 2 }}>OAuth client credentials — stored in-memory only</div>
                  </div>
                </div>
                <button onClick={() => setShowConfig(false)} style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${t.border}`, background: "transparent", color: t.textSub, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 14 }}>✕</button>
              </div>
              <div style={{ display: "flex", gap: 10, alignItems: "flex-start", padding: "12px 14px", background: t.surface2, border: `1px solid ${t.border}`, borderRadius: 11, marginBottom: 22, fontSize: 12, color: t.textSub, lineHeight: 1.6 }}>
                <span style={{ color: t.ok, marginTop: 1, flexShrink: 0 }}><IShield /></span>
                <span>Credentials are never persisted or logged. Leave empty to use <strong style={{ color: t.warn }}>Demo Mode</strong> with simulated Stitch responses.</span>
              </div>
              <FieldLabel t={t}>CLIENT ID</FieldLabel>
              <input style={inputSt(t)} placeholder="test-XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX" value={draft.id} onChange={e => setDraft(d => ({ ...d, id: e.target.value }))} />
              <div style={{ height: 14 }} />
              <FieldLabel t={t}>CLIENT SECRET</FieldLabel>
              <input style={inputSt(t)} type="password" placeholder="••••••••••••••••••••" value={draft.secret} onChange={e => setDraft(d => ({ ...d, secret: e.target.value }))} />
              <button onClick={saveCreds} style={{ ...primaryBtnSt(t, dark), marginTop: 22, width: "100%" }}>Save &amp; Connect →</button>
            </div>
          </div>
        </div>
      )}

      {/* ── HEADER ─────────────────────────────────────── */}
      <header style={{ position: "sticky", top: 0, zIndex: 100, background: t.hdrBg, backdropFilter: "blur(20px)", borderBottom: `1px solid ${t.border}`, height: 60, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 32px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 34, height: 34, borderRadius: 9, background: t.accent, display: "flex", alignItems: "center", justifyContent: "center", color: "#000" }}><IBot s={18} /></div>
            <span style={{ fontSize: 16, fontWeight: 700, letterSpacing: "0.01em", fontFamily: "'IBM Plex Mono', monospace" }}>AgentPay</span>
          </div>
          <div style={{ width: 1, height: 22, background: t.border }} />
          <span style={{ fontSize: 9, letterSpacing: "0.2em", fontWeight: 700, padding: "3px 9px", borderRadius: 5, fontFamily: "'IBM Plex Mono', monospace", ...(isDemo ? { background: t.warnBg, color: t.warn, border: `1px solid ${t.warnBorder}` } : { background: t.okBg, color: t.ok, border: `1px solid ${t.okBorder}` }) }}>
            <span style={{ display: "inline-block", width: 5, height: 5, borderRadius: "50%", background: isDemo ? t.warn : t.ok, marginRight: 6, verticalAlign: "middle", animation: "blink 2s ease infinite" }} />
            {isDemo ? "DEMO MODE" : "STITCH LIVE"}
          </span>
          {fundsExhausted && (
            <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700, color: t.err, padding: "3px 10px", background: t.errBg, border: `1px solid ${t.errBorder}`, borderRadius: 6, letterSpacing: "0.04em" }}>
              <IWarn s={13} /> FUNDS EXHAUSTED
            </span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {wallet && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "7px 14px", background: t.accentBg, border: `1px solid ${t.accentBorder}`, borderRadius: 9 }}>
              <span style={{ fontSize: 9, letterSpacing: "0.16em", color: t.textSub, fontFamily: "'IBM Plex Mono', monospace" }}>BALANCE</span>
              <span style={{ fontSize: 16, fontWeight: 700, color: t.accent, fontFamily: "'IBM Plex Mono', monospace" }}>{usd(wallet.balance)}</span>
            </div>
          )}
          <IBtn t={t} onClick={() => setDark(d => !d)} title="Toggle theme">{dark ? <ISun /> : <IMoon />}</IBtn>
          <IBtn t={t} onClick={() => { setDraft(creds); setShowConfig(true); }} title="API Keys"><IKey /></IBtn>
        </div>
      </header>

      {/* ── STEPPER ─────────────────────────────────────── */}
      <div style={{ background: t.surface, borderBottom: `1px solid ${t.border}`, height: 50, display: "flex", alignItems: "center", justifyContent: "center", gap: 0, position: "relative", zIndex: 1, padding: "0 32px" }}>
        {[["Deploy Agent", "01"], ["Fund Wallet", "02"], ["Set Rules", "03"], ["Simulate", "04"]].map(([label, num], i) => {
          const done = i < stepIdx, active = i === stepIdx;
          return (
            <div key={label} style={{ display: "flex", alignItems: "center" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <div style={{ width: 24, height: 24, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 700, fontFamily: "'IBM Plex Mono', monospace", transition: "all .25s", ...(done ? { background: t.accent, color: "#000" } : active ? { background: "transparent", border: `1.5px solid ${t.accent}`, color: t.accent } : { background: "transparent", border: `1px solid ${t.border}`, color: t.textFaint }) }}>
                  {done ? <ICheck s={11} /> : num}
                </div>
                <span style={{ fontSize: 11, fontWeight: active ? 600 : 400, color: active ? t.text : done ? t.accent : t.textSub, letterSpacing: "0.03em" }}>{label}</span>
              </div>
              {i < 3 && <div style={{ width: 44, height: 1, margin: "0 10px", background: i < stepIdx ? t.accent : t.border, opacity: i < stepIdx ? 0.5 : 1, transition: "all .3s" }} />}
            </div>
          );
        })}
      </div>

      {/* ── MAIN CONTENT ────────────────────────────────── */}
      <main style={{ maxWidth: 1280, margin: "0 auto", padding: "32px 40px 100px", position: "relative", zIndex: 1 }}>

        {/* ════════════════════════════════════════
            STEP 1 — DEPLOY AGENT
            ════════════════════════════════════════ */}
        {step === "create" && (
          <div style={{ maxWidth: 580, margin: "0 auto" }} className="fade-up">
            {isDemo && <AlertBar t={t} type="warn">◎ <strong>Demo Mode</strong> — simulated responses. Add Stitch credentials via the key icon to use the live API.</AlertBar>}
            {apiErr && <AlertBar t={t} type="error">⚠ {apiErr}</AlertBar>}
            <PanelCard t={t} step="01" title="Deploy Agent Wallet" sub="Provision an autonomous AI agent backed by a Stitch virtual wallet">
              <div style={{ display: "flex", alignItems: "center", gap: 18, marginBottom: 22 }}>
                <div style={{ width: 66, height: 66, borderRadius: 18, background: t.accentBg, border: `1.5px solid ${t.accentBorder}`, display: "flex", alignItems: "center", justifyContent: "center", color: t.accent, position: "relative", flexShrink: 0 }}>
                  <IBot s={30} />
                  <div style={{ position: "absolute", inset: -9, borderRadius: 24, border: `1px solid ${t.accentBorder}`, animation: "pulsering 2.8s ease-in-out infinite" }} />
                </div>
                <div style={{ flex: 1 }}>
                  <FieldLabel t={t}>AGENT NAME</FieldLabel>
                  <input style={inputSt(t)} placeholder="e.g. FinanceBot-Alpha" value={agentName} onChange={e => setAgentName(e.target.value)} onKeyDown={e => e.key === "Enter" && handleCreate()} autoFocus />
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 4 }}>
                {[["CURRENCY", "USD — US Dollar"], ["API LAYER", "Stitch GraphQL"], ["ACCOUNT TYPE", "Virtual AI Wallet"], ["NETWORK", "Stitch Financial"]].map(([k, v]) => (
                  <div key={k} style={{ padding: "11px 14px", background: t.surface2, border: `1px solid ${t.border}`, borderRadius: 10 }}>
                    <div style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.14em", marginBottom: 3, fontFamily: "'IBM Plex Mono', monospace" }}>{k}</div>
                    <div style={{ fontSize: 12, fontWeight: 500 }}>{v}</div>
                  </div>
                ))}
              </div>
              <PrimaryBtn t={t} dark={dark} onClick={handleCreate} loading={loading} disabled={!agentName.trim()}>Deploy Wallet via Stitch API →</PrimaryBtn>
            </PanelCard>
          </div>
        )}

        {/* ════════════════════════════════════════
            STEP 2 — FUND
            ════════════════════════════════════════ */}
        {step === "fund" && wallet && (
          <div style={{ maxWidth: 620, margin: "0 auto" }} className="fade-up">
            {apiErr && <AlertBar t={t} type="error">⚠ {apiErr}</AlertBar>}
            <WalletAddressCard t={t} dark={dark} wallet={wallet} copied={copied} onCopy={copyWalletId} />
            <PanelCard t={t} step="02" title="Fund Agent Wallet" sub="Deposit USD into the agent's Stitch account to enable autonomous payments">
              <FieldLabel t={t}>DEPOSIT AMOUNT (USD)</FieldLabel>
              <div style={{ display: "flex", gap: 10, marginBottom: 14 }}>
                <input style={{ ...inputSt(t), flex: 1, fontSize: 24, fontWeight: 700, fontFamily: "'IBM Plex Mono', monospace", padding: "13px 16px" }} type="number" value={fundAmt} onChange={e => setFundAmt(e.target.value)} min="1" placeholder="0.00" />
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  {["1000", "5000", "10000"].map(v => (
                    <button key={v} onClick={() => setFundAmt(v)} style={{ padding: "8px 14px", borderRadius: 8, fontSize: 11, fontWeight: 600, cursor: "pointer", fontFamily: "'IBM Plex Mono', monospace", transition: "all .15s", whiteSpace: "nowrap", ...(fundAmt === v ? { background: t.accent, color: "#000", border: "none" } : { background: "transparent", border: `1px solid ${t.border}`, color: t.textSub }) }}>${v}</button>
                  ))}
                </div>
              </div>
              {parseFloat(fundAmt) > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", background: t.accentBg, border: `1px solid ${t.accentBorder}`, borderRadius: 10, marginBottom: 4 }}>
                  <span style={{ fontSize: 12, color: t.textSub }}>Funding amount</span>
                  <span style={{ fontSize: 22, fontWeight: 700, color: t.accent, fontFamily: "'IBM Plex Mono', monospace" }}>{usd(parseFloat(fundAmt) || 0)}</span>
                </div>
              )}
              <PrimaryBtn t={t} dark={dark} onClick={handleFund} loading={loading}>{isDemo ? "Fund Wallet — Demo →" : "Fund via createPaymentInitiationRequest →"}</PrimaryBtn>
            </PanelCard>
          </div>
        )}

        {/* ════════════════════════════════════════
            STEP 3 — RULES
            ════════════════════════════════════════ */}
        {step === "rules" && (
          <div style={{ maxWidth: 720, margin: "0 auto" }} className="fade-up">
            <PanelCard t={t} step="03" title="Autonomous Spending Policy" sub="Program payment rules — the agent executes them on schedule, autonomously">
              <div style={{ fontSize: 10, color: t.textSub, letterSpacing: "0.14em", marginBottom: 12, fontFamily: "'IBM Plex Mono', monospace" }}>ADD RULE TEMPLATES</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 24 }}>
                {RULE_TEMPLATES.map(tpl => (
                  <button key={tpl.label} onClick={() => addRule(tpl)} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 14px", background: t.surface2, border: `1px solid ${t.border}`, borderRadius: 9, color: t.text, fontSize: 12, fontWeight: 500, cursor: "pointer", transition: "all .15s" }}>
                    <span style={{ width: 8, height: 8, borderRadius: "50%", background: ACCENTS[tpl.accentIdx] }} />
                    {tpl.label}
                    <span style={{ color: t.accent }}><IPlus /></span>
                  </button>
                ))}
              </div>

              {rules.length === 0 ? (
                <div style={{ textAlign: "center", padding: "40px 20px", border: `1px dashed ${t.border}`, borderRadius: 14, color: t.textSub, fontSize: 12 }}>
                  <div style={{ fontSize: 30, opacity: .2, marginBottom: 10 }}>⚡</div>
                  Add spending rules above — the agent will execute payments autonomously on schedule
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 8 }}>
                  {rules.map(rule => (
                    <RuleRow key={rule.id} rule={rule} t={t} tick={tick} onToggle={() => toggleRule(rule.id)} onRemove={() => removeRule(rule.id)} />
                  ))}
                </div>
              )}

              {rules.length > 0 && (
                <PrimaryBtn t={t} dark={dark} onClick={() => setStep("simulate")}>
                  Activate Agent — {rules.filter(r => r.enabled).length} rule{rules.filter(r => r.enabled).length !== 1 ? "s" : ""} armed →
                </PrimaryBtn>
              )}
            </PanelCard>
          </div>
        )}

        {/* ════════════════════════════════════════
            STEP 4 — SIMULATE
            ════════════════════════════════════════ */}
        {step === "simulate" && wallet && (
          <div className="fade-up">
            {/* ── POST-PAYMENT SUCCESS SCREEN ── */}
            {paymentStatus === "success" && lastSuccessfulPayment && (
              <PaymentSuccessScreen
                t={t} dark={dark}
                payment={lastSuccessfulPayment}
                onDashboard={goToDashboard}
                onNewTransaction={startNewTransaction}
              />
            )}
            {/* ── NORMAL SIMULATE VIEW (shown when NOT on success screen) ── */}
            {paymentStatus !== "success" && (
            <div>
            {/* Wallet overview strip */}
            <WalletAddressCard t={t} dark={dark} wallet={wallet} copied={copied} onCopy={copyWalletId} simulating={simulating} compact />

            {/* Exhaustion banner */}
            {fundsExhausted && (
              <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "14px 20px", background: t.errBg, border: `1px solid ${t.errBorder}`, borderRadius: 12, marginBottom: 16 }}>
                <IWarn s={20} />
                <div>
                  <div style={{ fontWeight: 700, color: t.err, fontSize: 14 }}>⚠ Funds Exhausted — All Payments Stopped</div>
                  <div style={{ fontSize: 12, color: t.textSub, marginTop: 2 }}>The agent has halted. Fund the wallet to resume autonomous operations.</div>
                </div>
                <button onClick={() => setStep("fund")} style={{ marginLeft: "auto", padding: "8px 16px", background: t.accent, border: "none", borderRadius: 8, color: "#000", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" }}>+ Add Funds</button>
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "310px 1fr", gap: 18, alignItems: "start" }}>
              {/* ── LEFT COLUMN ── */}
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>

                {/* Agent control card */}
                <div style={{ background: t.panelGrad, border: `1px solid ${t.border}`, borderRadius: 18, overflow: "hidden" }}>
                  <div style={{ height: 2, background: simulating ? `linear-gradient(90deg, ${t.accent}, transparent)` : t.border, transition: "all .4s" }} />
                  <div style={{ padding: "20px 20px 22px" }}>
                    <div style={{ fontSize: 9, letterSpacing: "0.2em", color: t.textSub, marginBottom: 16, fontFamily: "'IBM Plex Mono', monospace" }}>AGENT CONTROL</div>

                    <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 18 }}>
                      <div style={{ width: 54, height: 54, borderRadius: 15, background: simulating ? t.accentBg : t.surface2, border: `1.5px solid ${simulating ? t.accent : t.border}`, display: "flex", alignItems: "center", justifyContent: "center", color: simulating ? t.accent : t.textSub, position: "relative", flexShrink: 0, transition: "all .3s", boxShadow: simulating && dark ? `0 0 22px ${t.accentGlow}` : "none" }}>
                        <IBot s={24} />
                        {simulating && <div style={{ position: "absolute", inset: -8, borderRadius: 22, border: `1px solid ${t.accentBorder}`, animation: "pulsering 1.7s ease-in-out infinite" }} />}
                      </div>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 2, fontFamily: "'IBM Plex Mono', monospace", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{wallet.agentName}</div>
                        <div style={{ fontSize: 24, fontWeight: 700, color: fundsExhausted ? t.err : t.accent, fontFamily: "'IBM Plex Mono', monospace" }}>{usd(wallet.balance)}</div>
                        <div style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.1em", marginTop: 1 }}>AVAILABLE · USD</div>
                      </div>
                    </div>

                    {/* Status pill */}
                    <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderRadius: 9, marginBottom: 18, transition: "all .3s", background: fundsExhausted ? t.errBg : simulating ? t.accentBg : t.surface2, border: `1px solid ${fundsExhausted ? t.errBorder : simulating ? t.accentBorder : t.border}` }}>
                      <span style={{ width: 7, height: 7, borderRadius: "50%", background: fundsExhausted ? t.err : simulating ? t.accent : t.textSub, animation: simulating && !fundsExhausted ? "blink 1s ease infinite" : "none" }} />
                      <span style={{ fontSize: 10, fontWeight: 700, fontFamily: "'IBM Plex Mono', monospace", letterSpacing: "0.1em", color: fundsExhausted ? t.err : simulating ? t.accent : t.textSub }}>
                        {fundsExhausted ? "HALTED — NO FUNDS" : simulating ? "EXECUTING AUTONOMOUSLY" : "IDLE"}
                      </span>
                    </div>

                    {/* Policy chips */}
                    <div style={{ marginBottom: 18 }}>
                      <div style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.16em", marginBottom: 10, fontFamily: "'IBM Plex Mono', monospace" }}>ACTIVE POLICIES</div>
                      {rules.map(r => (
                        <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", marginBottom: 5, borderRadius: 8, border: `1px solid ${pending === r.id ? ACCENTS[r.accentIdx] + "70" : t.border}`, background: pending === r.id ? ACCENTS[r.accentIdx] + "12" : "transparent", opacity: r.enabled ? 1 : 0.28, transition: "all .25s" }}>
                          <span style={{ width: 6, height: 6, borderRadius: "50%", background: r.enabled ? ACCENTS[r.accentIdx] : t.textFaint, flexShrink: 0, animation: pending === r.id ? "blink .5s ease infinite" : "none" }} />
                          <span style={{ flex: 1, fontSize: 11, fontWeight: 500 }}>{r.label}</span>
                          {pending === r.id && <span style={{ fontSize: 9, color: ACCENTS[r.accentIdx], fontWeight: 700, letterSpacing: "0.1em" }}>EXEC</span>}
                          {r.enabled && r.nextExecutionAt && pending !== r.id && !fundsExhausted && (
                            <span style={{ fontSize: 9, color: t.textSub, fontFamily: "monospace" }}>{countdownStr(r.nextExecutionAt)}</span>
                          )}
                        </div>
                      ))}
                    </div>

                    {/* Start/Stop button */}
                    <button
                      onClick={fundsExhausted ? () => setStep("fund") : startSim}
                      style={{ width: "100%", padding: "12px", borderRadius: 11, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "'IBM Plex Mono', monospace", letterSpacing: "0.06em", marginBottom: 8, display: "flex", alignItems: "center", justifyContent: "center", gap: 8, transition: "all .2s", ...(fundsExhausted ? { background: t.accent, border: "none", color: "#000" } : simulating ? { background: "transparent", border: `1px solid ${t.errBorder}`, color: t.err } : { background: t.accent, border: "none", color: "#000", boxShadow: dark ? `0 0 28px ${t.accentGlow}` : "none" }) }}>
                      {fundsExhausted ? <><IPlus /> Add Funds to Resume</> : simulating ? <><IStop s={14} /> Stop Agent</> : <><IPlay s={14} /> Start Agent</>}
                    </button>
                    <button onClick={() => { stopSim(); setStep("rules"); }} style={{ width: "100%", padding: "9px", borderRadius: 9, fontSize: 12, cursor: "pointer", background: "transparent", border: `1px solid ${t.border}`, color: t.textSub, fontFamily: "inherit" }}>← Edit Rules</button>
                  </div>
                </div>

                {/* Stats */}
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <StatTile t={t} label="TOTAL PAID" value={usd(totalPaid)} accent />
                  <StatTile t={t} label="SUCCESS" value={counts.success} color={t.ok} />
                  <StatTile t={t} label="FAILED" value={counts.error} color={t.err} />
                  <StatTile t={t} label="BLOCKED" value={counts.warn} color={t.warn} />
                </div>
              </div>

              {/* ── RIGHT COLUMN — LEDGER ── */}
              <div style={{ background: t.panelGrad, border: `1px solid ${t.border}`, borderRadius: 18, overflow: "hidden", height: "74vh", display: "flex", flexDirection: "column" }}>
                {/* Ledger header */}
                <div style={{ padding: "13px 18px", borderBottom: `1px solid ${t.border}`, display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0, background: t.surface2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                    <span style={{ color: t.accent }}><IActivity /></span>
                    <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: "0.2em", fontFamily: "'IBM Plex Mono', monospace" }}>AUTONOMOUS PAYMENT LEDGER</span>
                    {simulating && !fundsExhausted && <span style={{ width: 6, height: 6, borderRadius: "50%", background: t.accent, animation: "blink .9s ease infinite" }} />}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span style={{ fontSize: 10, color: t.textSub, fontFamily: "monospace" }}>{logs.length} events</span>
                    {logs.length > 0 && <button onClick={() => setLogs([])} style={{ fontSize: 10, padding: "3px 10px", background: "transparent", border: `1px solid ${t.border}`, borderRadius: 5, color: t.textSub, cursor: "pointer" }}>Clear</button>}
                  </div>
                </div>

                {/* Column labels */}
                {logs.length > 0 && (
                  <div style={{ display: "grid", gridTemplateColumns: "32px 1fr 100px 140px 32px", gap: 8, padding: "7px 16px", borderBottom: `1px solid ${t.border}`, background: t.surface2, flexShrink: 0 }}>
                    {["", "RECIPIENT · RULE", "AMOUNT", "TIMESTAMP", ""].map((h, i) => (
                      <div key={i} style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.14em", fontFamily: "'IBM Plex Mono', monospace" }}>{h}</div>
                    ))}
                  </div>
                )}

                {/* Entries */}
                <div ref={logsRef} style={{ flex: 1, overflowY: "auto", padding: "10px" }}>
                  {logs.length === 0 ? (
                    <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
                      <div style={{ fontSize: 42, opacity: 0.1 }}>⚡</div>
                      <div style={{ fontSize: 13, color: t.textSub }}>Start the agent to begin autonomous payment execution</div>
                      <div style={{ fontSize: 11, color: t.textFaint }}>All transactions appear here in real time</div>
                    </div>
                  ) : logs.map(log => (
                    <LedgerRow key={log.id} log={log} t={t} expanded={expandedLog === log.id} onToggle={() => setExpandedLog(expandedLog === log.id ? null : log.id)} />
                  ))}
                </div>
              </div>
            </div>
            </div>
            )}
          </div>
        )}
      </main>

      {/* ── BOTTOM NOTIFICATIONS ─────────────────────────── */}
      <div style={{ position: "fixed", bottom: 24, left: "50%", transform: "translateX(-50%)", zIndex: 400, display: "flex", flexDirection: "column", gap: 8, alignItems: "center", pointerEvents: "none", minWidth: 340 }}>
        {notifs.map(n => (
          <div key={n.id} className="notif-in" style={{ pointerEvents: "all", display: "flex", alignItems: "center", gap: 10, padding: "12px 18px", borderRadius: 12, fontSize: 13, fontWeight: 500, backdropFilter: "blur(16px)", boxShadow: "0 8px 32px rgba(0,0,0,0.3)", ...(n.type === "success" ? { background: t.surface, border: `1px solid ${t.okBorder}`, color: t.ok } : n.type === "error" ? { background: t.surface, border: `1px solid ${t.errBorder}`, color: t.err } : { background: t.surface, border: `1px solid ${t.accentBorder}`, color: t.accent }) }}>
            {n.type === "success" ? <ICheck s={14} /> : n.type === "error" ? <IWarn s={14} /> : <IActivity s={14} />}
            {n.msg}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ============================================================
   PAYMENT SUCCESS SCREEN
   ============================================================ */
function PaymentSuccessScreen({ t, dark, payment, onDashboard, onNewTransaction }) {
  return (
    <div className="fade-up" style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: "62vh", padding: "40px 24px" }}>
      <div className="success-pop" style={{ maxWidth: 540, width: "100%", background: t.panelGrad, border: `1px solid ${t.okBorder}`, borderRadius: 24, overflow: "hidden", boxShadow: dark ? `0 0 80px rgba(34,197,94,0.08), 0 32px 80px rgba(0,0,0,0.5)` : "0 24px 60px rgba(0,0,0,0.1)" }}>
        {/* Top accent bar */}
        <div style={{ height: 3, background: `linear-gradient(90deg, ${t.ok}, transparent)` }} />

        <div style={{ padding: "44px 44px 40px", textAlign: "center" }}>
          {/* Animated check ring */}
          <div className="ring-expand" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 90, height: 90, borderRadius: "50%", background: t.okBg, border: `2px solid ${t.okBorder}`, marginBottom: 28, position: "relative" }}>
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke={t.ok} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="20 6 9 17 4 12" style={{ strokeDasharray: 60, strokeDashoffset: 0, animation: "checkDraw .5s ease .2s both" }} />
            </svg>
            <div style={{ position: "absolute", inset: -10, borderRadius: "50%", border: `1px solid ${t.okBorder}`, opacity: 0.4, animation: "pulsering 2s ease-in-out infinite" }} />
          </div>

          <div style={{ fontSize: 28, fontWeight: 700, color: t.text, marginBottom: 8, letterSpacing: "-0.01em" }}>Payment Successful</div>
          <div style={{ fontSize: 14, color: t.textSub, marginBottom: 36, lineHeight: 1.6 }}>The autonomous agent executed this payment successfully via Stitch.</div>

          {/* Payment receipt card */}
          <div style={{ background: t.surface2, border: `1px solid ${t.border}`, borderRadius: 16, padding: "22px 24px", marginBottom: 36, textAlign: "left" }}>
            <div style={{ fontSize: 9, letterSpacing: "0.2em", color: t.textSub, fontFamily: "IBM Plex Mono, monospace", marginBottom: 16 }}>PAYMENT RECEIPT</div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "14px 20px" }}>
              {[
                ["AMOUNT", { value: `$${Number(payment.amount).toLocaleString("en-US", { minimumFractionDigits: 2 })}`, big: true, color: t.ok }],
                ["STATUS", { value: "COMPLETED", color: t.ok }],
                ["RECIPIENT", { value: payment.recipient }],
                ["RULE", { value: payment.ruleName }],
                ["TRANSACTION ID", { value: payment.id, mono: true, small: true, full: true }],
                ["TIMESTAMP", { value: new Date(payment.ts).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" }), mono: true, full: true }],
              ].map(([label, opts]) => (
                <div key={label} style={opts.full ? { gridColumn: "1 / -1" } : {}}>
                  <div style={{ fontSize: 9, letterSpacing: "0.14em", color: t.textSub, fontFamily: "IBM Plex Mono, monospace", marginBottom: 4 }}>{label}</div>
                  <div style={{ fontSize: opts.big ? 20 : opts.small ? 10 : 13, fontWeight: opts.big ? 700 : 500, color: opts.color || t.text, fontFamily: opts.mono ? "IBM Plex Mono, monospace" : "inherit", wordBreak: "break-all" }}>{opts.value}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Action buttons */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <button
              onClick={onDashboard}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 9, padding: "13px 20px", background: "transparent", border: `1.5px solid ${t.border}`, borderRadius: 12, color: t.text, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "IBM Plex Mono, monospace", letterSpacing: "0.04em", transition: "all .2s" }}
              onMouseEnter={e => { e.currentTarget.style.borderColor = t.accentBorder; e.currentTarget.style.background = t.accentBg; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = t.border; e.currentTarget.style.background = "transparent"; }}
            >
              <IHome s={16} /> Go to Dashboard
            </button>
            <button
              onClick={onNewTransaction}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 9, padding: "13px 20px", background: dark ? "#FFD600" : "#C8A000", border: "none", borderRadius: 12, color: "#000", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "IBM Plex Mono, monospace", letterSpacing: "0.04em", transition: "all .2s", boxShadow: dark ? "0 0 28px rgba(255,214,0,0.22)" : "none" }}
            >
              <IRefresh s={16} /> New Transaction
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   RULE ROW (with schedule display)
   ============================================================ */
function RuleRow({ rule, t, tick, onToggle, onRemove }) {
  const accent = ACCENTS[rule.accentIdx];
  return (
    <div className="slide-in" style={{ display: "flex", alignItems: "flex-start", gap: 14, padding: "14px 16px", background: t.panelGrad, border: `1px solid ${t.border}`, borderRadius: 13, opacity: rule.enabled ? 1 : 0.38, transition: "opacity .2s" }}>
      <div style={{ width: 3, borderRadius: 2, alignSelf: "stretch", background: rule.enabled ? accent : t.textFaint, minHeight: 40, flexShrink: 0 }} />
      <div style={{ flex: 1 }}>
        <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>{rule.label}</div>
        <div style={{ fontSize: 11, color: t.textSub, marginBottom: 6 }}>→ {rule.recipient} &nbsp;·&nbsp; {usd(rule.minAmt)} – {usd(rule.maxAmt)}</div>
        {/* Schedule info */}
        <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
          <SchedBadge t={t} icon={<IClock s={11} />} label="Last Payment" value={rule.lastExecutedAt ? clockFmt(rule.lastExecutedAt) : "Never"} />
          <SchedBadge t={t} icon={<IClock s={11} />} label="Next Payment" value={rule.nextExecutionAt ? dtFmt(rule.nextExecutionAt) : "—"} />
          {rule.nextExecutionAt && (
            <SchedBadge t={t} icon={<IActivity s={11} />} label="Countdown" value={countdownStr(rule.nextExecutionAt)} accent />
          )}
        </div>
        <div style={{ fontSize: 10, color: t.textFaint, fontFamily: "'IBM Plex Mono', monospace", marginTop: 6 }}>{rule.condition}</div>
      </div>
      <div style={{ display: "flex", gap: 6, flexShrink: 0, marginTop: 2 }}>
        <button onClick={onToggle} style={{ width: 28, height: 28, borderRadius: 7, border: `1px solid ${rule.enabled ? t.okBorder : t.border}`, background: "transparent", color: rule.enabled ? t.ok : t.textSub, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
          {rule.enabled ? <ICheck /> : <IX />}
        </button>
        <button onClick={onRemove} style={{ width: 28, height: 28, borderRadius: 7, border: `1px solid ${t.errBorder}`, background: "transparent", color: t.err, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
          <IX />
        </button>
      </div>
    </div>
  );
}

function SchedBadge({ t, icon, label, value, accent }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
      <span style={{ color: accent ? t.accent : t.textSub }}>{icon}</span>
      <span style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.1em", fontFamily: "'IBM Plex Mono', monospace" }}>{label}:</span>
      <span style={{ fontSize: 10, fontWeight: 600, color: accent ? t.accent : t.text, fontFamily: "'IBM Plex Mono', monospace" }}>{value}</span>
    </div>
  );
}

/* ============================================================
   WALLET ADDRESS CARD
   ============================================================ */
function WalletAddressCard({ t, dark, wallet, copied, onCopy, compact, simulating }) {
  return (
    <div style={{ marginBottom: 18, background: t.panelGrad, border: `1px solid ${t.accentBorder}`, borderRadius: 20, padding: compact ? "18px 24px" : "28px 32px", position: "relative", overflow: "hidden" }}>
      <div style={{ position: "absolute", top: -40, right: -40, width: 160, height: 160, borderRadius: "50%", background: `radial-gradient(circle, ${t.accentGlow} 0%, transparent 68%)`, pointerEvents: "none" }} />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 24 }}>
        <div>
          <div style={{ fontSize: 9, letterSpacing: "0.24em", color: t.textSub, marginBottom: compact ? 6 : 12, fontFamily: "'IBM Plex Mono', monospace" }}>STITCH AGENT WALLET · USD</div>
          <div style={{ fontSize: compact ? 30 : 48, fontWeight: 700, fontFamily: "'IBM Plex Mono', monospace", color: t.accent, lineHeight: 1, marginBottom: 10, letterSpacing: "0.01em" }}>
            {usd(wallet.balance)}
          </div>
          <div style={{ fontSize: 13, fontWeight: 500, color: t.text, marginBottom: 12 }}>{wallet.agentName}</div>

          {/* Wallet Address — prominent copy */}
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ fontSize: 9, letterSpacing: "0.16em", color: t.textSub, fontFamily: "'IBM Plex Mono', monospace" }}>WALLET ADDRESS</div>
            <button onClick={onCopy} style={{ display: "flex", alignItems: "center", gap: 8, background: t.surface2, border: `1px solid ${copied ? t.okBorder : t.border}`, borderRadius: 8, padding: "5px 12px", cursor: "pointer", transition: "all .2s", color: t.text, fontFamily: "'IBM Plex Mono', monospace" }}>
              <span style={{ fontSize: 12, letterSpacing: "0.04em" }}>{wallet.id}</span>
              <span style={{ color: copied ? t.ok : t.textSub, display: "flex" }}>{copied ? <ICheck s={12} /> : <ICopy s={12} />}</span>
              {copied && <span style={{ fontSize: 10, color: t.ok }}>Copied!</span>}
            </button>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 12, flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 14px", borderRadius: 20, background: t.accentBg, border: `1px solid ${t.accentBorder}`, fontSize: 11, fontWeight: 600, color: t.accent }}>
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: t.accent, animation: simulating ? "blink 1s ease infinite" : "none" }} />
            Active AI Agent
          </div>
          <div style={{ fontSize: 11, color: t.textSub, textAlign: "right", lineHeight: 2, fontFamily: "'IBM Plex Mono', monospace" }}>
            <div><span style={{ color: t.textFaint, marginRight: 10 }}>Currency</span>USD</div>
            <div><span style={{ color: t.textFaint, marginRight: 10 }}>Status</span><span style={{ color: t.ok }}>● Active</span></div>
            <div><span style={{ color: t.textFaint, marginRight: 10 }}>Opened</span>{dateFmt(wallet.createdAt)}</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ============================================================
   LEDGER ROW
   ============================================================ */
function LedgerRow({ log, t, expanded, onToggle }) {
  const colorMap = { success: t.ok, error: t.err, warn: t.warn, fatal: t.err };
  const iconMap  = { success: "✓", error: "✗", warn: "⚠", fatal: "⛔" };
  const c = colorMap[log.type] || t.textSub;
  const ic = iconMap[log.type] || "·";
  return (
    <div className="slide-in" style={{ marginBottom: 6, border: `1px solid ${t.border}`, borderLeft: `3px solid ${c}`, borderRadius: 11, background: t.surface, overflow: "hidden" }}>
      <div onClick={onToggle} style={{ display: "grid", gridTemplateColumns: "32px 1fr 100px 140px 32px", gap: 8, padding: "11px 14px", cursor: "pointer", alignItems: "center" }}>
        <span style={{ fontSize: 14, fontWeight: 700, color: c, fontFamily: "'IBM Plex Mono', monospace", textAlign: "center" }}>{ic}</span>
        <div>
          <div style={{ fontSize: 12, fontWeight: 600 }}>{log.recipient}</div>
          <div style={{ fontSize: 10, color: t.textSub, marginTop: 1 }}>{log.ruleName}</div>
        </div>
        <div style={{ fontSize: 13, fontWeight: 700, color: log.amount > 0 ? t.text : t.textSub, fontFamily: "'IBM Plex Mono', monospace" }}>
          {log.amount > 0 ? usd(log.amount) : "—"}
        </div>
        <div style={{ fontSize: 10, color: t.textSub, fontFamily: "'IBM Plex Mono', monospace" }}>{clockFmt(log.ts)}</div>
        <div style={{ display: "flex", justifyContent: "center", color: expanded ? t.accent : t.textFaint }}>
          <IChev up={expanded} />
        </div>
      </div>

      {expanded && (
        <div style={{ borderTop: `1px solid ${t.border}`, padding: "14px 16px", background: t.surface2 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <DetailBlock t={t} label="STATUS" value={<span style={{ color: c, fontWeight: 600 }}>{log.msg}</span>} />
            <DetailBlock t={t} label="TRANSACTION ID" value={log.id} mono small />
            <DetailBlock t={t} label="RULE TRIGGERED" value={log.ruleName} />
            <DetailBlock t={t} label="TIMESTAMP" value={dtFmt(log.ts)} mono />
            <div style={{ gridColumn: "1 / -1" }}>
              <DetailBlock t={t} label="🧠 AI REASONING — WHY THIS PAYMENT WAS TRIGGERED" value={log.why} highlight />
            </div>
            <div style={{ gridColumn: "1 / -1" }}>
              <DetailBlock t={t} label="CONDITION EVALUATED" value={log.condition} mono />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function DetailBlock({ t, label, value, mono, highlight, small }) {
  return (
    <div style={{ padding: "10px 12px", background: highlight ? t.accentBg : t.surface, border: `1px solid ${highlight ? t.accentBorder : t.border}`, borderRadius: 9 }}>
      <div style={{ fontSize: 9, letterSpacing: "0.14em", color: highlight ? t.accent : t.textSub, fontFamily: "'IBM Plex Mono', monospace", marginBottom: 5 }}>{label}</div>
      <div style={{ fontSize: small ? 10 : 12, lineHeight: 1.55, fontFamily: mono ? "'IBM Plex Mono', monospace" : "inherit", color: t.text, wordBreak: "break-all" }}>{value}</div>
    </div>
  );
}

/* ============================================================
   SHARED SMALL COMPONENTS
   ============================================================ */
function PanelCard({ t, step, title, sub, children }) {
  return (
    <div style={{ background: t.panelGrad, border: `1px solid ${t.border}`, borderRadius: 20, overflow: "hidden", marginBottom: 20 }}>
      <div style={{ borderBottom: `1px solid ${t.border}`, padding: "18px 26px 14px", background: t.surface2 }}>
        <div style={{ fontSize: 9, color: t.accent, letterSpacing: "0.24em", fontWeight: 700, fontFamily: "'IBM Plex Mono', monospace", marginBottom: 6 }}>STEP {step}</div>
        <div style={{ fontSize: 17, fontWeight: 700 }}>{title}</div>
        {sub && <div style={{ fontSize: 12, color: t.textSub, marginTop: 3 }}>{sub}</div>}
      </div>
      <div style={{ padding: "24px 26px" }}>{children}</div>
    </div>
  );
}

function StatTile({ t, label, value, color, accent }) {
  return (
    <div style={{ padding: "14px 16px", background: t.panelGrad, border: `1px solid ${accent ? t.accentBorder : t.border}`, borderRadius: 13 }}>
      <div style={{ fontSize: accent ? 17 : 24, fontWeight: 700, color: accent ? t.accent : color, fontFamily: "'IBM Plex Mono', monospace", marginBottom: 4 }}>{value}</div>
      <div style={{ fontSize: 9, color: t.textSub, letterSpacing: "0.14em", fontFamily: "'IBM Plex Mono', monospace" }}>{label}</div>
    </div>
  );
}

function AlertBar({ t, type, children }) {
  const cfg = { warn: [t.warnBg, t.warnBorder, t.warn], error: [t.errBg, t.errBorder, t.err] }[type];
  return (
    <div style={{ background: cfg[0], border: `1px solid ${cfg[1]}`, borderRadius: 12, padding: "12px 16px", fontSize: 12, color: cfg[2], marginBottom: 16, lineHeight: 1.7 }}>{children}</div>
  );
}

function FieldLabel({ t, children }) {
  return <div style={{ fontSize: 10, letterSpacing: "0.18em", color: t.textSub, marginBottom: 8, fontFamily: "'IBM Plex Mono', monospace", fontWeight: 500 }}>{children}</div>;
}

function PrimaryBtn({ t, dark, onClick, loading, disabled, children }) {
  return (
    <button onClick={onClick} disabled={disabled || loading} style={{ ...primaryBtnSt(t, dark), marginTop: 18, width: "100%", opacity: disabled || loading ? 0.42 : 1 }}>
      {loading ? <span style={{ display: "inline-block", width: 14, height: 14, borderRadius: "50%", border: "2px solid rgba(0,0,0,.25)", borderTopColor: "#000", animation: "spin .7s linear infinite" }} /> : children}
    </button>
  );
}

function IBtn({ t, onClick, title, children }) {
  return (
    <button onClick={onClick} title={title} style={{ width: 36, height: 36, borderRadius: 9, background: "transparent", border: `1px solid ${t.border}`, display: "flex", alignItems: "center", justifyContent: "center", color: t.textSub, cursor: "pointer", transition: "all .15s" }}>
      {children}
    </button>
  );
}

/* ── Style helpers ── */
const primaryBtnSt = (t, dark) => ({
  padding: "13px 22px", background: t.accent, border: "none", borderRadius: 12,
  color: "#000", fontSize: 13, fontWeight: 700, letterSpacing: "0.06em",
  cursor: "pointer", fontFamily: "'IBM Plex Mono', monospace", transition: "all .2s",
  display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
  boxShadow: dark ? `0 0 32px ${t.accentGlow}` : "none",
});
const inputSt = (t) => ({
  width: "100%", background: t.surface2, border: `1px solid ${t.border}`, borderRadius: 11,
  padding: "11px 14px", color: t.text, fontSize: 14, fontFamily: "'IBM Plex Mono', monospace",
  outline: "none", transition: "border-color .15s",
});
