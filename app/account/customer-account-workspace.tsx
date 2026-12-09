"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { MarketplaceCatalogueResult, MarketplaceProductCard } from "@/lib/services/marketplace-catalogue";

type BuyerContext = {
  tenantId: string;
  buyerName: string;
  tradingName: string | null;
  buyerStatus: string;
  tenantStatus: string;
  membershipStatus: string;
  role: string;
  capabilities: string[];
  expiresAt: string | null;
};
type Session = { authenticated: true; expiresAt: string; assurance: string; stepUpSatisfied: boolean };
type CartLine = {
  lineId: string; productId: string; sku: string; name: string; baseUnit: string; quantity: number;
  currency: string | null; unitPrice: number | null; lineTotal: number | null; minimumQty: number | null; needsReview: boolean;
};
type Cart = { cartId: string | null; version: number; lines: CartLine[] };
type DeliverySite = {
  id: string; label: string; county: string; locality: string; addressText: string; instructions: string | null;
  isActive: boolean;
};
type QuoteRequest = {
  requestNumber: string; status: string; currency: string; observedSubtotal: string; submittedAt: string;
  lines: Array<{ productName: string; productSku: string; baseUnit: string; quantity: string; observedUnitPrice: string; observedLineTotal: string }>;
};
type QuoteOffers = {
  selection: { selectionNumber: string; status: string; subtotal: string; offerNumber: string } | null;
  offers: Array<{ offerNumber: string; supplierName: string; supplierLocation: string; selectable: boolean; subtotal: string; validUntil: string }>;
};
type Order = {
  orderNumber: string; status: string; currency: string; total: string; createdAt: string;
  lines: Array<{ productName: string; quantity: string; baseUnit: string; lineTotal: string }>;
  deliveries: Array<{ status: string; trackingReference: string | null; dispatchedAt: string | null }>;
};
type ApiEnvelope<T> = { response: Response; data: T | null };

type WorkspaceTab = "overview" | "catalogue" | "cart" | "sites" | "quotes" | "orders";
const TABS: Array<{ id: WorkspaceTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "catalogue", label: "Catalogue" },
  { id: "cart", label: "Cart" },
  { id: "sites", label: "Delivery sites" },
  { id: "quotes", label: "Quotes" },
  { id: "orders", label: "Orders & delivery" },
];

async function api<T>(url: string, init?: RequestInit): Promise<ApiEnvelope<T>> {
  try {
    const response = await fetch(url, {
      ...init,
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      headers: { Accept: "application/json", ...(init?.headers ?? {}) },
    });
    let data: T | null = null;
    try { data = await response.json() as T; } catch { /* Keep the failure generic. */ }
    return { response, data };
  } catch {
    return { response: new Response(null, { status: 503 }), data: { error: "Customer service is temporarily unavailable." } as T };
  }
}

function displayMoney(currency: string | null | undefined, value: number | string | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "Price needs review";
  return `${currency ?? "KES"} ${Number(value).toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function errorText(data: unknown, fallback: string): string {
  if (data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string") {
    return (data as { error: string }).error;
  }
  return fallback;
}

export function CustomerAccountWorkspace() {
  const [session, setSession] = useState<Session | null>(null);
  const [buyers, setBuyers] = useState<BuyerContext[]>([]);
  const [tenantId, setTenantId] = useState("");
  const tenantIdRef = useRef("");
  const [tab, setTab] = useState<WorkspaceTab>("overview");
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState("");
  const [notice, setNotice] = useState("");
  const [stepUpPrompt, setStepUpPrompt] = useState(false);
  const [emailAddress, setEmailAddress] = useState("");
  const [emailChallengeSent, setEmailChallengeSent] = useState(false);
  const [emailCode, setEmailCode] = useState("");
  const [catalogue, setCatalogue] = useState<MarketplaceCatalogueResult | null>(null);
  const [catalogueSearch, setCatalogueSearch] = useState("");
  const [catalogueAppliedSearch, setCatalogueAppliedSearch] = useState("");
  const [cataloguePage, setCataloguePage] = useState(1);
  const [catalogueLoading, setCatalogueLoading] = useState(false);
  const [cart, setCart] = useState<Cart | null>(null);
  const [sites, setSites] = useState<DeliverySite[]>([]);
  const [quotes, setQuotes] = useState<QuoteRequest[]>([]);
  const [offers, setOffers] = useState<Record<string, QuoteOffers>>({});
  const [orders, setOrders] = useState<Order[]>([]);
  const [quantityByProduct, setQuantityByProduct] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState("");

  const activeBuyer = useMemo(() => buyers.find((buyer) => buyer.tenantId === tenantId) ?? null, [buyers, tenantId]);
  const capabilities = useMemo(() => activeBuyer?.capabilities ?? [], [activeBuyer]);
  const hasCapability = useCallback((capability: string) => capabilities.includes(capability), [capabilities]);

  const loadIdentity = useCallback(async () => {
    setLoading(true);
    setPageError("");
    try {
      const sessionResult = await api<Session | { authenticated: false }>("/api/customer/session");
      if (sessionResult.response.status === 401) {
        tenantIdRef.current = "";
        setSession(null); setBuyers([]); setTenantId(""); setLoading(false); return;
      }
      if (!sessionResult.response.ok || !sessionResult.data || !("authenticated" in sessionResult.data) || !sessionResult.data.authenticated) {
        setPageError("Customer sign-in is temporarily unavailable. Please try again later.");
        setSession(null); setLoading(false); return;
      }
      const verifiedSession = sessionResult.data as Session;
      setSession(verifiedSession);
      const contextResult = await api<{ authenticated: boolean; buyers: BuyerContext[] }>("/api/customer/buyer-context");
      if (!contextResult.response.ok || !contextResult.data?.authenticated) {
        setPageError("Your buyer access could not be loaded. Please try again.");
        setBuyers([]); setLoading(false); return;
      }
      const nextBuyers = contextResult.data.buyers.filter((buyer) => typeof buyer.tenantId === "string");
      setBuyers(nextBuyers);
      const selectedTenantId = nextBuyers.some((buyer) => buyer.tenantId === tenantIdRef.current)
        ? tenantIdRef.current
        : nextBuyers.find((buyer) => buyer.capabilities.length > 0)?.tenantId ?? nextBuyers[0]?.tenantId ?? "";
      tenantIdRef.current = selectedTenantId;
      setTenantId(selectedTenantId);
      const params = new URLSearchParams(location.search);
      if (params.get("auth") === "unavailable") setNotice("Customer sign-in is not configured for this deployment yet.");
      if (params.get("auth") === "failed") setNotice("We could not verify your sign-in. Please try again.");
      setLoading(false);
    } catch {
      setPageError("We could not reach the customer account service.");
      setSession(null); setLoading(false);
    }
  }, []);

  const loadCart = useCallback(async () => {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const result = await api<Cart | { error?: string }>(`/api/customer/cart?tenantId=${encodeURIComponent(requestedTenantId)}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data && "lines" in result.data) setCart(result.data);
    else setNotice(errorText(result.data, "Your cart could not be loaded."));
  }, [tenantId]);

  const loadCatalogue = useCallback(async (search = "", page = 1, append = false) => {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    setCatalogueLoading(true);
    const params = new URLSearchParams({ tenantId: requestedTenantId, search: search.trim(), page: String(page), pageSize: "20" });
    const result = await api<MarketplaceCatalogueResult | { error?: string }>(`/api/customer/catalogue?${params}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data && "items" in result.data) {
      const receivedCatalogue = result.data;
      setCatalogue((current) => append && current
        ? { ...receivedCatalogue, items: [...current.items, ...receivedCatalogue.items] }
        : receivedCatalogue);
      setCataloguePage(page);
      setCatalogueAppliedSearch(search.trim());
    } else setNotice(errorText(result.data, "Your buyer catalogue could not be loaded."));
    setCatalogueLoading(false);
  }, [tenantId]);

  const loadSites = useCallback(async () => {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const result = await api<{ sites: DeliverySite[] }>(`/api/customer/delivery-sites?tenantId=${encodeURIComponent(requestedTenantId)}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data) setSites(result.data.sites);
    else setNotice(errorText(result.data, "Delivery sites could not be loaded."));
  }, [tenantId]);

  const loadQuotes = useCallback(async () => {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const result = await api<{ requests: QuoteRequest[] }>(`/api/customer/quote-requests?tenantId=${encodeURIComponent(requestedTenantId)}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data) setQuotes(result.data.requests);
    else setNotice(errorText(result.data, "Quote requests could not be loaded."));
  }, [tenantId]);

  const loadOrders = useCallback(async () => {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const result = await api<{ orders: Order[] }>(`/api/customer/orders?tenantId=${encodeURIComponent(requestedTenantId)}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data && Array.isArray(result.data.orders)) setOrders(result.data.orders);
    else setNotice(errorText(result.data, "Orders could not be loaded."));
  }, [tenantId]);

  useEffect(() => { void loadIdentity(); }, [loadIdentity]);

  useEffect(() => {
    if (!session || !tenantId) return;
    if (tab === "catalogue" && !catalogue && hasCapability("CATALOGUE_READ")) void loadCatalogue();
    if (tab === "cart" && !cart && hasCapability("CART_READ")) void loadCart();
    if (tab === "sites" && hasCapability("SITE_MANAGE")) void loadSites();
    if (tab === "quotes" && hasCapability("QUOTE_REQUEST")) void loadQuotes();
    if (tab === "orders" && hasCapability("ORDER_READ")) void loadOrders();
  }, [session, tenantId, tab, catalogue, cart, hasCapability, loadCatalogue, loadCart, loadSites, loadQuotes, loadOrders]);

  function mutationError(result: ApiEnvelope<unknown>, fallback: string) {
    if (result.response.status === 428 || (result.data && typeof result.data === "object" && "code" in result.data && (result.data as { code?: unknown }).code === "STEP_UP_REQUIRED")) {
      setStepUpPrompt(true);
      setNotice("For your security, verify your identity again before making this change.");
      return;
    }
    setNotice(errorText(result.data, fallback));
  }

  async function addToCart(product: MarketplaceProductCard) {
    if (!tenantId || !cart) { setTab("cart"); return; }
    const quantityText = quantityByProduct[product.id] ?? product.price.minimumQty;
    const quantity = Number(quantityText);
    if (!Number.isFinite(quantity) || quantity <= 0) { setNotice("Enter a valid quantity."); return; }
    setBusyAction(`add:${product.id}`); setNotice("");
    const result = await api("/api/customer/cart", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId, productId: product.id, quantity, expectedVersion: cart.version }),
    });
    if (!result.response.ok) mutationError(result, "This item could not be added to the cart.");
    else { setNotice(`${product.name} was added to your shared buyer cart.`); setCart(null); setTab("cart"); }
    setBusyAction("");
  }

  async function removeCartLine(line: CartLine) {
    if (!tenantId || !cart) return;
    setBusyAction(`remove:${line.lineId}`); setNotice("");
    const result = await api("/api/customer/cart", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenantId, lineId: line.lineId, expectedVersion: cart.version }),
    });
    if (!result.response.ok) mutationError(result, "This cart line could not be removed.");
    else { setCart(null); setNotice("The cart was updated."); }
    setBusyAction("");
  }

  async function submitQuoteRequest() {
    if (!tenantId || !cart || cart.lines.length === 0) return;
    setBusyAction("quote"); setNotice("");
    const idempotencyKey = globalThis.crypto?.randomUUID?.();
    if (!idempotencyKey) { setBusyAction(""); setNotice("A secure request identifier is unavailable in this browser. Try again using an up-to-date browser."); return; }
    const result = await api<{ requestNumber: string; status: string; observedSubtotal: string }>("/api/customer/quote-requests", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ tenantId, expectedVersion: cart.version }),
    });
    if (!result.response.ok) mutationError(result, "Your quote request could not be submitted.");
    else {
      setNotice(`Quote request ${result.data?.requestNumber ?? ""} was submitted for review. This is not an order or a payment request.`);
      setCart(null); setQuotes([]); setTab("quotes");
    }
    setBusyAction("");
  }

  async function createSite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const form = new FormData(formElement);
    const body = Object.fromEntries(["label", "county", "locality", "addressText", "instructions"].map((key) => [key, String(form.get(key) ?? "")]));
    setBusyAction("site"); setNotice("");
    const result = await api("/api/customer/delivery-sites?tenantId=" + encodeURIComponent(requestedTenantId), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!result.response.ok) mutationError(result, "The delivery site could not be saved.");
    else { formElement.reset(); setNotice("The delivery site was saved to this buyer organization."); void loadSites(); }
    setBusyAction("");
  }

  async function loadOffers(requestNumber: string) {
    const requestedTenantId = tenantId;
    if (!requestedTenantId) return;
    const result = await api<QuoteOffers>(`/api/customer/quote-requests/${encodeURIComponent(requestNumber)}/offers?tenantId=${encodeURIComponent(requestedTenantId)}`);
    if (tenantIdRef.current !== requestedTenantId) return;
    if (result.response.ok && result.data) setOffers((current) => ({ ...current, [requestNumber]: result.data! }));
    else setNotice(errorText(result.data, "Supplier offers could not be loaded."));
  }

  async function selectOffer(requestNumber: string, offerNumber: string) {
    if (!tenantId) return;
    setBusyAction(`offer:${requestNumber}`); setNotice("");
    const result = await api<{ selected: boolean; status?: string; selectionNumber?: string }>(
      `/api/customer/quote-requests/${encodeURIComponent(requestNumber)}/offers/${encodeURIComponent(offerNumber)}/select?tenantId=${encodeURIComponent(tenantId)}`,
      { method: "POST" },
    );
    if (!result.response.ok) mutationError(result, "This offer could not be sent for review.");
    else { setNotice("Offer selection was sent for procurement review. It is not an order and does not reserve stock or funds."); void loadOffers(requestNumber); }
    setBusyAction("");
  }

  async function requestEmailCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const submittedEmail = String(new FormData(form).get("email") ?? "").trim();
    setBusyAction("email-request"); setNotice("");
    const result = await api<{ requested?: boolean }>("/api/customer/auth/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: submittedEmail }),
    });
    if (result.response.status === 202 && result.data?.requested === true) {
      setEmailAddress(submittedEmail);
      setEmailCode("");
      setEmailChallengeSent(true);
      setNotice("If this email is linked to an eligible customer identity, a sign-in code will be sent. No account or buyer access is created by this request.");
    } else {
      setNotice("We could not send a sign-in code right now. Try the linked identity-provider option or come back later.");
    }
    setBusyAction("");
  }

  async function verifyEmailCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusyAction("email-verify"); setNotice("");
    const result = await api<{ authenticated?: boolean }>("/api/customer/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: emailAddress, code: emailCode }),
    });
    if (result.response.ok && result.data?.authenticated === true) {
      window.location.assign("/account");
      return;
    }
    setNotice("That sign-in code could not be verified. Check it and try again, or request a new code.");
    setBusyAction("");
  }

  if (loading) return <main className="account-page"><div className="account-loading" role="status">Loading your JATA FOODS account…</div></main>;

  if (!session) return <main className="account-page">
    <a className="skip-link" href="#account-heading">Skip to main content</a>
    <header className="account-header"><Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link><Link href="/" className="detail-back">← Return to marketplace</Link></header>
    <section className="account-signin" aria-labelledby="account-heading">
      <div className="overline green">BUYER ACCOUNT</div>
      <h1 id="account-heading" tabIndex={-1}>Your JATA marketplace<span>.</span></h1>
      <p>Sign in with an identity provider or verified email already linked to your approved customer account. Sign-in does not create a buyer organization or grant purchasing authority.</p>
      {pageError && <p className="account-alert" role="alert">{pageError}</p>}
      {notice && <p className="account-alert" role="status">{notice}</p>}
      <form action="/api/customer/oidc/start" method="post"><button className="button dark" type="submit">Sign in with identity provider <span aria-hidden="true">→</span></button></form>
      <div className="email-auth"><div className="email-auth-divider"><span>OR USE A VERIFIED EMAIL</span></div>
        {!emailChallengeSent ? <form onSubmit={(event) => void requestEmailCode(event)}><label htmlFor="customer-email">Email address</label><input id="customer-email" name="email" type="email" autoComplete="email" inputMode="email" maxLength={254} required value={emailAddress} onChange={(event) => setEmailAddress(event.target.value)} placeholder="you@yourbusiness.co.ke" /><button className="outline-button" type="submit" disabled={busyAction === "email-request"}>{busyAction === "email-request" ? "Requesting code…" : "Send a sign-in code"}</button></form>
          : <form onSubmit={(event) => void verifyEmailCode(event)}><p className="account-small">Enter the six-digit code sent to <b>{emailAddress}</b>. If this address is not linked to an eligible customer identity, authentication will not be granted.</p><label htmlFor="customer-email-code">Six-digit sign-in code</label><input id="customer-email-code" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} required value={emailCode} onChange={(event) => setEmailCode(event.target.value.replace(/\D/g, "").slice(0, 6))} /><button className="button dark" type="submit" disabled={busyAction === "email-verify" || emailCode.length !== 6}>{busyAction === "email-verify" ? "Verifying…" : "Verify and sign in"}<span aria-hidden="true">→</span></button><button className="text-button email-change" type="button" onClick={() => { setEmailChallengeSent(false); setEmailCode(""); setNotice(""); }}>Use a different email address</button></form>}
      </div>
      <p className="account-small">New buyer organizations require identity verification and staff approval before catalogue or purchasing access is granted. A sign-in code cannot create a customer principal or self-approve a buyer membership. If you need access, contact JATA FOODS through your usual verified channel.</p>
      <p><Link href="/">Browse published catalogue without signing in →</Link></p>
    </section>
    <AccountFooter />
  </main>;

  const membershipNotExpired = !activeBuyer?.expiresAt || Date.parse(activeBuyer.expiresAt) > Date.now();
  const buyerActive = !!activeBuyer && membershipNotExpired && activeBuyer.buyerStatus === "ACTIVE" && activeBuyer.tenantStatus === "ACTIVE" && activeBuyer.membershipStatus === "ACTIVE";
  return <main className="account-page">
    <a className="skip-link" href="#workspace-heading">Skip to main content</a>
    <header className="account-header"><Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link><nav aria-label="Account navigation"><Link href="/">Marketplace</Link><Link href="/whatsapp">WhatsApp entry</Link><form action="/api/customer/logout" method="post"><button type="submit" className="account-logout">Sign out</button></form></nav></header>
    <div className="account-shell">
      <section className="account-title"><div><div className="overline green">JATA FOODS / BUYER WORKSPACE</div><h1 id="workspace-heading" tabIndex={-1}>Your marketplace<span>.</span></h1><p>Browse real published listings, manage your buyer cart and follow your organization&apos;s requests.</p></div>
        <div className="account-auth-badge"><span className={session.stepUpSatisfied ? "auth-dot verified" : "auth-dot"} />
          <span>{session.stepUpSatisfied ? "Recent verification active" : "Re-verification required for changes"}</span>
          {!session.stepUpSatisfied && <form action="/api/customer/oidc/step-up" method="post"><button type="submit" className="small-outline">Verify securely</button></form>}
        </div>
      </section>
      {pageError && <p className="account-alert" role="alert">{pageError}</p>}
      {notice && <p className="account-alert" role="status">{notice}</p>}
      {stepUpPrompt && <section className="stepup-panel" aria-labelledby="stepup-heading"><div><h2 id="stepup-heading">Secure verification needed</h2><p>Authenticate again with your linked identity provider. Sensitive changes remain blocked until a recent provider authentication is verified.</p></div><form action="/api/customer/oidc/step-up" method="post"><button className="button dark" type="submit">Continue to secure verification <span aria-hidden="true">→</span></button></form></section>}
      {buyers.length === 0 ? <section className="account-empty"><h2>No buyer organization is linked yet.</h2><p>Customer access is provisioned only after the organization, identity and membership are reviewed. This sign-in cannot create or approve purchasing authority.</p><Link href="/" className="outline-button">Continue browsing <span aria-hidden="true">↗</span></Link></section> : <>
        <div className="buyer-context"><label htmlFor="buyer-organization">Buyer organization</label><select id="buyer-organization" value={tenantId} disabled={busyAction !== ""} onChange={(event) => { const nextTenantId = event.target.value; tenantIdRef.current = nextTenantId; setTenantId(nextTenantId); setCatalogue(null); setCatalogueSearch(""); setCatalogueAppliedSearch(""); setCataloguePage(1); setCatalogueLoading(false); setCart(null); setSites([]); setQuotes([]); setOrders([]); setOffers({}); setNotice(""); }}>
          {buyers.map((buyer) => <option key={buyer.tenantId} value={buyer.tenantId}>{buyer.tradingName || buyer.buyerName}{buyer.capabilities.length ? "" : " — access pending"}</option>)}
        </select>
        {activeBuyer && <span className="buyer-meta">{activeBuyer.capabilities.length ? `${activeBuyer.role.replaceAll("_", " ")} · ${activeBuyer.capabilities.length} granted capabilities` : "No active purchasing capabilities are available on this membership."}</span>}
        </div>
        {!buyerActive && <p className="account-alert" role="status">This organization&apos;s buyer access is pending or inactive. It cannot be used for catalogue, cart, quote or order actions.</p>}
        <nav className="workspace-tabs" aria-label="Buyer workspace">{TABS.map((item) => <button key={item.id} type="button" aria-pressed={tab === item.id} onClick={() => { setTab(item.id); setNotice(""); }}>{item.label}</button>)}</nav>
        {!buyerActive ? <section className="account-empty"><h2>Access is not active</h2><p>When the organization and your membership are approved, authorized services will become available here.</p></section> : <div className="workspace-content">
          {tab === "overview" && <section className="workspace-overview"><div className="workspace-intro"><div className="overline green">WELCOME BACK</div><h2>{activeBuyer?.tradingName || activeBuyer?.buyerName}</h2><p>Your customer identity, organization membership and capabilities are checked again by every protected service. The selector only chooses a view; it does not grant access.</p></div><div className="workspace-cards">
            <button type="button" onClick={() => setTab("catalogue")}><b>Explore products</b><span>Search the buyer-scoped catalogue and published prices.</span><i>↗</i></button>
            <button type="button" onClick={() => setTab("cart")}><b>Shared cart</b><span>See the same buyer cart used by linked WhatsApp reads.</span><i>↗</i></button>
            <button type="button" onClick={() => setTab("quotes")}><b>Requests & offers</b><span>Track quote review and supplier offer selection.</span><i>↗</i></button>
            <button type="button" onClick={() => setTab("orders")}><b>Orders & delivery</b><span>Read authorized order and delivery status, when available.</span><i>↗</i></button>
          </div><p className="commerce-caveat">Quote submission and offer selection are not order confirmation. Checkout and payments are not enabled.</p></section>}

          {tab === "catalogue" && <section aria-labelledby="buyer-catalogue-heading"><div className="workspace-section-head"><div><div className="overline green">BUYER-SCOPED LISTINGS</div><h2 id="buyer-catalogue-heading">Your catalogue<span>.</span></h2><p>Prices and availability are rechecked by the server when you update your cart.</p></div></div>
            {!hasCapability("CATALOGUE_READ") && <p className="account-alert" role="status">Your membership does not include catalogue access.</p>}
            {hasCapability("CATALOGUE_READ") && <form className="buyer-search" onSubmit={(event) => { event.preventDefault(); void loadCatalogue(catalogueSearch); }}><label htmlFor="buyer-search">Search products</label><div><input id="buyer-search" type="search" maxLength={100} value={catalogueSearch} onChange={(event) => setCatalogueSearch(event.target.value)} placeholder="Product, SKU or description" /><button type="submit" disabled={catalogueLoading}>{catalogueLoading ? "Searching…" : "Search"}</button></div></form>}
            {catalogueLoading && <p role="status">Loading the buyer catalogue…</p>}
            {catalogue && catalogue.items.length === 0 && <div className="account-empty"><h3>No published listings match this search.</h3><p>Try another search term. No sample products or prices are substituted.</p></div>}
            {catalogue && catalogue.items.length > 0 && <div className="buyer-product-grid">{catalogue.items.map((product) => <article className="buyer-product" key={product.id}><div className="buyer-product-heading"><span>{product.category.name}</span><h3>{product.name}</h3><p>{product.packDescription || `Per ${product.baseUnit}`}</p></div><strong>{product.price.currency} {product.price.unitPrice} <small>/ {product.baseUnit}</small></strong><p>Minimum {product.price.minimumQty} {product.baseUnit} · availability is not reserved</p><label htmlFor={`qty-${product.id}`}>Quantity ({product.baseUnit})</label><input id={`qty-${product.id}`} type="number" min={product.price.minimumQty} step="0.001" value={quantityByProduct[product.id] ?? product.price.minimumQty} onChange={(event) => setQuantityByProduct((current) => ({ ...current, [product.id]: event.target.value }))} />
              {hasCapability("CART_CHANGE") && hasCapability("CART_READ") ? <button type="button" className="product-action buyer-add" disabled={busyAction === `add:${product.id}`} onClick={() => void addToCart(product)}>{busyAction === `add:${product.id}` ? "Adding…" : "Add to buyer cart"}<span aria-hidden="true">↗</span></button> : <p className="permission-note">{!hasCapability("CART_READ") ? "Your membership does not include cart access." : "Your membership does not include cart changes."}</p>}
              <Link href={`/products/${encodeURIComponent(product.id)}`}>Full product details →</Link></article>)}</div>}
            {catalogue && <p className="catalogue-note">Showing {catalogue.items.length} buyer-scoped listings{catalogueAppliedSearch ? ` for “${catalogueAppliedSearch}”` : ""} · page {cataloguePage}.</p>}
            {catalogue?.hasMore && <button type="button" className="small-outline load-more-button" disabled={catalogueLoading} onClick={() => void loadCatalogue(catalogueAppliedSearch, cataloguePage + 1, true)}>{catalogueLoading ? "Loading listings…" : "Load more listings"}</button>}
          </section>}

          {tab === "cart" && <section aria-labelledby="buyer-cart-heading"><div className="workspace-section-head"><div><div className="overline green">SHARED BUYER CART</div><h2 id="buyer-cart-heading">Your cart<span>.</span></h2><p>Cart lines are shared with linked WhatsApp read-only access. Prices are checked again when requesting a quote.</p></div>{hasCapability("CART_READ") && <button type="button" className="small-outline" onClick={() => void loadCart()}>Refresh cart</button>}</div>
            {!hasCapability("CART_READ") && <p className="account-alert" role="status">Your membership does not include cart access.</p>}
            {cart && cart.lines.length === 0 && <div className="account-empty"><h3>Your cart is empty.</h3><p>Browse the current buyer catalogue to add published products.</p><button type="button" className="outline-button" onClick={() => setTab("catalogue")}>Browse products <span aria-hidden="true">↗</span></button></div>}
            {cart && cart.lines.length > 0 && <><div className="cart-lines">{cart.lines.map((line) => <article className="cart-line" key={line.lineId}><div><b>{line.name}</b><small>{line.sku} · {line.quantity} {line.baseUnit}{line.needsReview ? " · review required" : ""}</small></div><span>{displayMoney(line.currency, line.lineTotal)}</span>{hasCapability("CART_CHANGE") && hasCapability("CART_READ") && <button type="button" className="text-button" disabled={busyAction === `remove:${line.lineId}`} onClick={() => void removeCartLine(line)}>Remove</button>}</article>)}</div>
              <div className="cart-actions"><p>Cart version {cart.version} · totals are estimates using current buyer pricing.</p>{hasCapability("QUOTE_REQUEST") && <button className="button dark" type="button" disabled={busyAction === "quote"} onClick={() => void submitQuoteRequest()}>{busyAction === "quote" ? "Submitting…" : "Request a quote"}<span aria-hidden="true">→</span></button>}</div>
              <p className="commerce-caveat">A quote request is not an order. No stock, supplier capacity or funds are reserved.</p>
            </>}
          </section>}

          {tab === "sites" && <section aria-labelledby="buyer-sites-heading"><div className="workspace-section-head"><div><div className="overline green">DELIVERY LOCATIONS</div><h2 id="buyer-sites-heading">Delivery sites<span>.</span></h2><p>Sites are stored on this buyer organization and require a recent secure reauthentication to create.</p></div></div>
            {!hasCapability("SITE_MANAGE") && <p className="account-alert" role="status">Your membership does not include delivery-site management.</p>}
            {hasCapability("SITE_MANAGE") && <form className="site-form" onSubmit={(event) => void createSite(event)}><h3>Add a delivery site</h3><label>Site label<input name="label" required maxLength={80} /></label><div className="site-form-row"><label>County<input name="county" required maxLength={80} /></label><label>Locality<input name="locality" required maxLength={100} /></label></div><label>Address or directions<textarea name="addressText" required maxLength={500} rows={3} /></label><label>Delivery instructions (optional)<textarea name="instructions" maxLength={500} rows={2} /></label><button className="button dark" type="submit" disabled={busyAction === "site"}>{busyAction === "site" ? "Saving…" : "Save delivery site"}<span aria-hidden="true">→</span></button></form>}
            {sites.length > 0 ? <div className="site-list">{sites.map((site) => <article key={site.id}><b>{site.label}</b><p>{site.addressText}</p><small>{site.locality}, {site.county}{site.isActive ? " · Active" : " · Inactive"}</small>{site.instructions && <p className="site-instructions">Instructions: {site.instructions}</p>}</article>)}</div> : <p className="account-small">No delivery sites are currently available for this buyer organization.</p>}
          </section>}

          {tab === "quotes" && <section aria-labelledby="buyer-quotes-heading"><div className="workspace-section-head"><div><div className="overline green">SOURCING & REVIEW</div><h2 id="buyer-quotes-heading">Quote requests<span>.</span></h2><p>Supplier offers are not binding orders. Selection enters review and does not reserve stock or funds.</p></div>{hasCapability("QUOTE_REQUEST") && <button type="button" className="small-outline" onClick={() => void loadQuotes()}>Refresh requests</button>}</div>
            {!hasCapability("QUOTE_REQUEST") ? <p className="account-alert" role="status">Your membership does not include quote-request access.</p> : quotes.length === 0 ? <div className="account-empty"><h3>No quote requests are visible.</h3><p>Build a buyer cart to submit a request, subject to your authorization and secure reauthentication.</p></div> : <div className="quote-list">{quotes.map((quote) => <article key={quote.requestNumber}><div className="quote-card-head"><div><span>{quote.status.replaceAll("_", " ")}</span><h3>{quote.requestNumber}</h3></div><strong>{quote.currency} {quote.observedSubtotal}</strong></div><ul>{quote.lines.map((line, index) => <li key={`${line.productSku}-${index}`}>{line.productName} · {line.quantity} {line.baseUnit} · {quote.currency} {line.observedLineTotal}</li>)}</ul>
              <button type="button" className="small-outline" onClick={() => void loadOffers(quote.requestNumber)}>{offers[quote.requestNumber] ? "Refresh supplier offers" : "View supplier offers"}</button>
              {offers[quote.requestNumber] && <div className="offer-list">{offers[quote.requestNumber].selection && <p role="status">Selection {offers[quote.requestNumber].selection?.selectionNumber} is {offers[quote.requestNumber].selection?.status.replaceAll("_", " ")}.</p>}{offers[quote.requestNumber].offers.map((offer) => <div className="offer-row" key={offer.offerNumber}><span><b>{offer.supplierName}</b><small>{offer.supplierLocation} · valid until {new Date(offer.validUntil).toLocaleDateString("en-KE")}</small></span><strong>KES {offer.subtotal}</strong>{offer.selectable && hasCapability("ORDER_SUBMIT") && !offers[quote.requestNumber].selection && <button type="button" className="small-outline" disabled={busyAction === `offer:${quote.requestNumber}`} onClick={() => void selectOffer(quote.requestNumber, offer.offerNumber)}>Request review</button>}</div>)}</div>}
            </article>)}</div>}
          </section>}

          {tab === "orders" && <section aria-labelledby="buyer-orders-heading"><div className="workspace-section-head"><div><div className="overline green">AUTHORIZED ORDER READS</div><h2 id="buyer-orders-heading">Orders & delivery<span>.</span></h2><p>Delivery updates reflect recorded operational events; they are not payment confirmation.</p></div>{hasCapability("ORDER_READ") && <button type="button" className="small-outline" onClick={() => void loadOrders()}>Refresh orders</button>}</div>
            {!hasCapability("ORDER_READ") && <p className="account-alert" role="status">Your membership does not include order history access.</p>}
            {orders.length === 0 && hasCapability("ORDER_READ") && <div className="account-empty"><h3>No orders are visible for this organization.</h3><p>Order creation and checkout are not available in this release.</p></div>}
            {orders.length > 0 && <div className="order-list">{orders.map((order) => <article key={order.orderNumber}><div className="quote-card-head"><div><span>{order.status.replaceAll("_", " ")}</span><h3>{order.orderNumber}</h3></div><strong>{order.currency} {order.total}</strong></div><p>Created {new Date(order.createdAt).toLocaleDateString("en-KE")}</p><ul>{order.lines.map((line, index) => <li key={`${line.productName}-${index}`}>{line.productName} · {line.quantity} {line.baseUnit} · {order.currency} {line.lineTotal}</li>)}</ul>{order.deliveries.length > 0 ? <div className="delivery-events"><b>Delivery status</b>{order.deliveries.map((delivery, index) => <p key={`${delivery.status}-${index}`}><span>{delivery.status.replaceAll("_", " ")}</span>{delivery.trackingReference && <span> · Tracking: {delivery.trackingReference}</span>}{delivery.dispatchedAt && <span> · Dispatched {new Date(delivery.dispatchedAt).toLocaleDateString("en-KE")}</span>}</p>)}</div> : <p className="account-small">No delivery event is currently recorded.</p>}</article>)}</div>}
          </section>}
        </div>}
      </>}
      <p className="account-footnote">Payments and checkout are not enabled. A chat message, quote, offer selection or tracking update is never proof of payment.</p>
    </div>
    <AccountFooter />
  </main>;
}

function AccountFooter() {
  return <footer className="account-footer"><span>JATA FOODS · KENYA</span><span><Link href="/">Marketplace</Link><Link href="/data-deletion">Data deletion</Link><Link href="/image-credits">Photo credits</Link></span></footer>;
}
