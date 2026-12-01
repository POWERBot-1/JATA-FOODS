"use client";

import { useCallback, useEffect, useState } from "react";

type SupplierApplication = {
  id: string;
  legalName: string;
  applicantContactName: string | null;
  tradingName: string | null;
  businessDescription: string | null;
  supplierType: string;
  productCategories: string[];
  phoneE164: string;
  email: string | null;
  county: string;
  locality: string;
  status: "APPLIED" | "UNDER_REVIEW" | "APPROVED" | "REJECTED" | "SUSPENDED";
  appliedAt: string | null;
  reviewedAt: string | null;
  foodSafetyVerified: boolean;
  foodSafetyValidUntil: string | null;
};

const panel: React.CSSProperties = {
  border: "1px solid #deded8", borderRadius: 14, padding: 20, background: "#fff",
};
const action: React.CSSProperties = {
  border: "1px solid #1d382b", borderRadius: 8, padding: "9px 12px",
  background: "#1d382b", color: "#fff", cursor: "pointer", margin: "5px 8px 5px 0",
};

export default function SupplierApplicationsPage() {
  const [items, setItems] = useState<SupplierApplication[]>([]);
  const [message, setMessage] = useState("Loading supplier applications…");
  const [busyId, setBusyId] = useState("");

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/staff/suppliers", { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      const result = await response.json() as { suppliers: SupplierApplication[] };
      setItems(result.suppliers);
      setMessage(result.suppliers.length ? "" : "No pending supplier applications.");
    } catch {
      setItems([]);
      setMessage("Applications unavailable. Sign in with an authorized staff account and recent MFA.");
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function review(item: SupplierApplication, actionName: "START_REVIEW" | "VERIFY_FOOD_SAFETY" | "APPROVE" | "REJECT") {
    if (actionName === "APPROVE" && !window.confirm("Approve this supplier? Confirm that the evidence has been independently checked.")) return;
    if (actionName === "REJECT" && !window.confirm("Reject this supplier application?")) return;
    const body: Record<string, string> = { action: actionName };
    if (actionName === "VERIFY_FOOD_SAFETY") {
      const evidenceRef = window.prompt("Enter the verified food-safety evidence reference:");
      if (!evidenceRef) return;
      const validUntil = window.prompt("Enter the evidence expiry date (YYYY-MM-DD):");
      if (!validUntil || !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) {
        setMessage("A valid evidence expiry date is required.");
        return;
      }
      const expiry = new Date(validUntil + "T23:59:59.000Z");
      if (!Number.isFinite(expiry.getTime()) || expiry.toISOString().slice(0, 10) !== validUntil) {
        setMessage("The evidence expiry date is invalid.");
        return;
      }
      body.evidenceRef = evidenceRef;
      body.validUntil = expiry.toISOString();
    }
    if (actionName === "REJECT") body.reasonCode = "OTHER";

    setBusyId(item.id);
    setMessage("");
    try {
      const response = await fetch(`/api/staff/suppliers/${encodeURIComponent(item.id)}/review`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error("review_failed");
      setMessage("Supplier review action recorded.");
      await refresh();
    } catch {
      setMessage("The review action was refused or unavailable. Verify the supplier record before retrying.");
    } finally {
      setBusyId("");
    }
  }

  return <main style={{ maxWidth: 1100, margin: "0 auto", padding: "32px 20px 60px", color: "#20372b", fontFamily: "system-ui, sans-serif" }}>
    <p style={{ letterSpacing: ".12em", fontSize: 12, fontWeight: 700 }}>JATA FOODS · PROCUREMENT</p>
    <h1 style={{ fontSize: "clamp(30px, 5vw, 44px)", marginBottom: 8 }}>Supplier applications</h1>
    <p>Review supplier applications and verify food-safety evidence. Submission does not grant supplier access or approval.</p>
    <p><a href="/staff/catalogue/proposals" style={{ color: "#1d382b", fontWeight: 700 }}>Review supplier product proposals →</a></p>
    <p role="status" aria-live="polite">{message}</p>
    <button style={{ ...action, background: "#fff", color: "#1d382b" }} onClick={() => void refresh()}>Refresh applications</button>
    <div style={{ display: "grid", gap: 16, marginTop: 20 }}>
      {items.map((item) => <article key={item.id} style={panel}>
        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 12 }}>
          <div><p style={{ fontSize: 12, letterSpacing: ".1em", margin: 0 }}>{item.status}</p>
            <h2 style={{ margin: "6px 0" }}>{item.tradingName || item.legalName}</h2>
            <p style={{ margin: 0 }}>{item.legalName}</p></div>
          <div><strong>{item.county}</strong><p style={{ margin: "4px 0" }}>{item.locality}</p></div>
        </div>
        <dl style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: 12 }}>
          <div><dt>Applicant</dt><dd>{item.applicantContactName || "Not supplied"}</dd></div>
          <div><dt>Phone</dt><dd>{item.phoneE164}</dd></div>
          <div><dt>Email</dt><dd>{item.email || "Not supplied"}</dd></div>
          <div><dt>Supplier type</dt><dd>{item.supplierType}</dd></div>
          <div><dt>Categories</dt><dd>{item.productCategories.join(", ")}</dd></div>
          <div><dt>Food-safety evidence</dt><dd>{item.foodSafetyVerified && item.foodSafetyValidUntil ? `Verified until ${new Date(item.foodSafetyValidUntil).toLocaleDateString()}` : "Not verified"}</dd></div>
        </dl>
        {item.businessDescription && <p>{item.businessDescription}</p>}
        <p style={{ fontSize: 12, color: "#58675e" }}>Application ID: {item.id} · Submitted: {item.appliedAt ? new Date(item.appliedAt).toLocaleString() : "Unknown"}</p>
        {item.status === "APPLIED" && <button style={action} disabled={busyId === item.id} onClick={() => void review(item, "START_REVIEW")}>Start review</button>}
        {item.status === "UNDER_REVIEW" && <>
          {!item.foodSafetyVerified && <button style={action} disabled={busyId === item.id} onClick={() => void review(item, "VERIFY_FOOD_SAFETY")}>Record food-safety verification</button>}
          {item.foodSafetyVerified && <button style={action} disabled={busyId === item.id} onClick={() => void review(item, "APPROVE")}>Approve supplier</button>}
          <button style={{ ...action, background: "#fff", color: "#8b2525", borderColor: "#8b2525" }} disabled={busyId === item.id} onClick={() => void review(item, "REJECT")}>Reject</button>
        </>}
      </article>)}
    </div>
    <p style={{ marginTop: 28, fontSize: 13 }}>Administrative actions require an authorized staff session, current permissions and recent MFA. Food-safety evidence must be verified before approval.</p>
  </main>;
}
