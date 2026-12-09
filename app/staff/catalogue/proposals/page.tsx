"use client";

import { useCallback, useEffect, useState } from "react";

type Proposal = {
  id: string;
  name: string;
  description: string | null;
  baseUnit: string;
  unitWeightKg: string | null;
  packDescription: string | null;
  storageType: string;
  requiresColdChain: boolean;
  proposedUnitPrice: string;
  currency: string;
  minimumOrderQty: string;
  status: "PENDING_REVIEW" | "APPROVED" | "REJECTED" | "WITHDRAWN";
  supplier: {
    id: string; legalName: string; tradingName: string | null;
    county: string; locality: string; status: string;
    foodSafetyVerified: boolean; foodSafetyValidUntil: string | null;
  };
  category: { id: string; name: string; slug: string };
  createdAt: string;
};

const panel: React.CSSProperties = {
  border: "1px solid #deded8", borderRadius: 14, padding: 20, background: "#fff",
};
const action: React.CSSProperties = {
  border: "1px solid #1d382b", borderRadius: 8, padding: "9px 12px",
  background: "#1d382b", color: "#fff", cursor: "pointer", margin: "5px 8px 5px 0",
};

export default function SupplierProductProposalsPage() {
  const [items, setItems] = useState<Proposal[]>([]);
  const [message, setMessage] = useState("Loading product proposals…");
  const [busyId, setBusyId] = useState("");
  const [skuById, setSkuById] = useState<Record<string, string>>({});
  const [notesById, setNotesById] = useState<Record<string, string>>({});

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/staff/supplier-product-proposals?status=PENDING_REVIEW", { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      const result = await response.json() as { proposals: Proposal[] };
      setItems(result.proposals);
      setMessage(result.proposals.length ? "" : "No product proposals are waiting for review.");
    } catch {
      setItems([]);
      setMessage("Proposal queue unavailable. Sign in with an OWNER staff account and recent MFA.");
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function review(item: Proposal, decision: "APPROVE" | "REJECT") {
    const sku = skuById[item.id]?.trim().toUpperCase() ?? "";
    if (decision === "APPROVE" && !/^[A-Z0-9][A-Z0-9_-]{1,39}$/.test(sku)) {
      setMessage("Enter a final catalogue SKU (2–40 uppercase letters, numbers, _ or -) before approval.");
      return;
    }
    if (!window.confirm(decision === "APPROVE"
      ? "Publish this as an ACTIVE catalogue product with an active KES price?"
      : "Reject this supplier product proposal?")) return;

    setBusyId(item.id);
    setMessage("");
    try {
      const response = await fetch("/api/staff/supplier-product-proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          proposalId: item.id, decision,
          ...(decision === "APPROVE" ? { sku } : {}),
          reviewNotes: notesById[item.id] ?? "",
        }),
      });
      if (!response.ok) throw new Error("review_failed");
      setMessage(decision === "APPROVE" ? "Catalogue product published." : "Proposal rejected.");
      await refresh();
    } catch {
      setMessage("Review was refused or unavailable. Confirm permissions, SKU uniqueness and supplier evidence before retrying.");
    } finally {
      setBusyId("");
    }
  }

  return <main style={{ maxWidth: 1100, margin: "0 auto", padding: "32px 20px 60px", color: "#20372b", fontFamily: "system-ui, sans-serif" }}>
    <p style={{ letterSpacing: ".12em", fontSize: 12, fontWeight: 700 }}>JATA FOODS · CATALOGUE GOVERNANCE</p>
    <h1 style={{ fontSize: "clamp(30px, 5vw, 44px)", marginBottom: 8 }}>Supplier product proposals</h1>
    <p>Review proposed catalogue items. Only an authorized OWNER can publish a new active product and its customer-facing KES price.</p>
    <p role="status" aria-live="polite">{message}</p>
    <button style={{ ...action, background: "#fff", color: "#1d382b" }} onClick={() => void refresh()}>Refresh queue</button>
    <div style={{ display: "grid", gap: 16, marginTop: 20 }}>
      {items.map(item => <article key={item.id} style={panel}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 12 }}>
          <div><p style={{ fontSize: 12, letterSpacing: ".1em", margin: 0 }}>{item.status} · {item.category.name}</p>
            <h2 style={{ margin: "6px 0" }}>{item.name}</h2>
            <p style={{ margin: 0 }}>{item.description || "No description supplied."}</p></div>
          <div><strong>Proposed KES {Number(item.proposedUnitPrice).toLocaleString("en-KE", { minimumFractionDigits: 2 })}</strong>
            <p style={{ margin: "4px 0" }}>Minimum {item.minimumOrderQty} {item.baseUnit}</p></div>
        </div>
        <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 }}>
          <div><dt>Supplier</dt><dd>{item.supplier.tradingName || item.supplier.legalName}</dd></div>
          <div><dt>Location</dt><dd>{item.supplier.locality}, {item.supplier.county}</dd></div>
          <div><dt>Food-safety status</dt><dd>{item.supplier.foodSafetyVerified && item.supplier.foodSafetyValidUntil ? "Verified until " + new Date(item.supplier.foodSafetyValidUntil).toLocaleDateString() : "Not currently verified"}</dd></div>
          <div><dt>Storage</dt><dd>{item.storageType}{item.requiresColdChain ? " · Cold chain required" : ""}</dd></div>
          <div><dt>Pack</dt><dd>{item.packDescription || "Not specified"}</dd></div>
          <div><dt>Unit weight</dt><dd>{item.unitWeightKg ? item.unitWeightKg + " kg" : "Not specified"}</dd></div>
        </dl>
        <p style={{ fontSize: 12, color: "#58675e" }}>Proposal {item.id} · Submitted {new Date(item.createdAt).toLocaleString()}</p>
        <label htmlFor={"sku-" + item.id}>Final catalogue SKU (OWNER approval)</label>
        <input id={"sku-" + item.id} value={skuById[item.id] ?? ""} onChange={event => setSkuById(current => ({ ...current, [item.id]: event.target.value.toUpperCase() }))} maxLength={40} placeholder="e.g. JATA-CHICKEN-001" style={{ display: "block", width: "100%", maxWidth: 420, padding: 10, margin: "6px 0 12px", border: "1px solid #aeb8b0", borderRadius: 8 }} />
        <label htmlFor={"notes-" + item.id}>Review notes</label>
        <textarea id={"notes-" + item.id} value={notesById[item.id] ?? ""} onChange={event => setNotesById(current => ({ ...current, [item.id]: event.target.value }))} maxLength={2000} rows={3} style={{ display: "block", width: "100%", padding: 10, margin: "6px 0 12px", border: "1px solid #aeb8b0", borderRadius: 8 }} />
        <button style={action} disabled={busyId === item.id} onClick={() => void review(item, "APPROVE")}>Approve and publish</button>
        <button style={{ ...action, background: "#fff", color: "#8b2525", borderColor: "#8b2525" }} disabled={busyId === item.id} onClick={() => void review(item, "REJECT")}>Reject proposal</button>
      </article>)}
    </div>
    <p style={{ marginTop: 28, fontSize: 13 }}>Publication is transactional. A proposal cannot publish if the supplier is no longer approved or its food-safety evidence has expired. This screen does not upload or verify compliance documents.</p>
  </main>;
}
