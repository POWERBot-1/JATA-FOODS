"use client";

import { useCallback, useEffect, useState } from "react";

type Sample = {
  observedAt: string;
  connection: "UNKNOWN";
  outboundControl: "PAUSED" | "ACTIVE";
  lastWorkerCompletedAt: string | null;
  sample: { candidateLimit: number; candidateLimitReached: boolean; eventLimitReached: boolean; scopedReceipts: number; latestReceivedAt: string | null };
  inbound: { persisted: number; processed: number; pending: number; withRecordedError: number; optOuts: number };
  deliveryStatusEvents: { sent: number; delivered: number; read: number; failed: number };
  queue: { processed: number; pending: number; leased: number; deadLettered: number; withRetryAttempts: number; withRecordedError: number };
  deadLetterEventIds: string[];
  unhandled: { inbound: number; statuses: number; other: number };
  unavailable: string[];
};

const box = { border: "1px solid #d4ded6", borderRadius: "12px", background: "#fff", padding: "20px" };
const button = { border: "1px solid #174d34", borderRadius: "8px", background: "#174d34", color: "white", padding: "10px 14px", cursor: "pointer", marginRight: "8px" };

export default function WhatsAppOperationsPage() {
  const [data, setData] = useState<Sample | null>(null);
  const [message, setMessage] = useState("Loading owner-only records…");
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch("/api/staff/whatsapp/operations", { cache: "no-store" });
      if (!response.ok) throw new Error("unavailable");
      setData(await response.json() as Sample); setMessage("");
    } catch { setData(null); setMessage("Records unavailable. Sign in as the owner with recent MFA, then try again."); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  async function change(state: "PAUSED" | "ACTIVE") {
    const prompt = state === "PAUSED"
      ? "Pause new outbound sends? Receiving, STOP handling and the inbound worker remain enabled if configured."
      : "Resume the outbound database gate? Other live switches and safety checks still apply.";
    if (!window.confirm(prompt)) return;
    setBusy(true);
    try {
      const response = await fetch("/api/staff/whatsapp/outbound-control", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ state, reason: state === "PAUSED" ? "INCIDENT" : "CONTROLLED_ACTIVATION" }) });
      if (!response.ok) throw new Error("unavailable");
      await refresh(); setMessage(state === "PAUSED" ? "Pause recorded. In-flight requests may still be accepted or delivered; reconcile unknown attempts." : "Database gate resumed; this alone does not enable messaging.");
    } catch { setMessage("Control unavailable; do not assume the change took effect."); }
    finally { setBusy(false); }
  }

  async function retry(eventId: string) {
    if (!window.confirm("Replay this dead-lettered inbound webhook? This does not resend outbound messages.")) return;
    setBusy(true);
    try {
      const response = await fetch("/api/staff/outbox/replay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ eventId }) });
      if (!response.ok) throw new Error("unavailable");
      await refresh(); setMessage("Inbound event requeued and audited. Processing is not yet proven.");
    } catch { setMessage("Replay was refused or unavailable; inspect the event before trying again."); }
    finally { setBusy(false); }
  }

  return <main style={{ maxWidth: "1050px", margin: "0 auto", padding: "36px 20px 60px", color: "#193629", fontFamily: "system-ui, sans-serif" }}>
    <p style={{ textTransform: "uppercase", letterSpacing: ".1em", fontSize: "12px", fontWeight: 700 }}>JATA FOODS · owner operations</p>
    <h1>WhatsApp operations</h1>
    <p>Connection: <strong>unknown</strong>. A configuration flag or a stored receipt does not prove the channel is live.</p>
    <p role="status" aria-live="polite">{message}</p>
    {data && <>
      <section style={box} aria-labelledby="control-title">
        <h2 id="control-title">Outbound control: {data.outboundControl}</h2>
        <p>Pauses only this application’s owner-initiated outbound path. Webhooks, opt-outs and inbound processing are not paused. Other Meta or app send paths are not controlled here.</p>
        <button style={button} disabled={busy} onClick={() => void change("PAUSED")}>Pause outbound</button>
        <button style={button} disabled={busy} onClick={() => void change("ACTIVE")}>Resume gate</button>
        <button style={{ ...button, background: "white", color: "#174d34" }} disabled={busy} onClick={() => void refresh()}>Refresh</button>
      </section>
      <p style={{ marginTop: "24px" }}>Counts below cover only the latest {data.sample.candidateLimit} matching receipt candidates, not all traffic. Sampled receipts: <strong>{data.sample.scopedReceipts}</strong>. Latest: {data.sample.latestReceivedAt ? new Date(data.sample.latestReceivedAt).toLocaleString() : "none observed"}.
        {(data.sample.candidateLimitReached || data.sample.eventLimitReached) && " A sample limit was reached; totals are incomplete."}</p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "16px" }}>
        <section style={box}><h2>Inbound</h2><p>Persisted {data.inbound.persisted} · processed {data.inbound.processed} · pending {data.inbound.pending}</p><p>Opt-outs {data.inbound.optOuts} · recorded errors {data.inbound.withRecordedError}</p></section>
        <section style={box}><h2>Delivery events</h2><p>Sent {data.deliveryStatusEvents.sent} · delivered {data.deliveryStatusEvents.delivered}</p><p>Read {data.deliveryStatusEvents.read} · failed {data.deliveryStatusEvents.failed}</p><small>Events, not unique messages; acceptance is not delivery.</small></section>
        <section style={box}><h2>Inbound queue</h2><p>Last recorded worker completion: {data.lastWorkerCompletedAt ? new Date(data.lastWorkerCompletedAt).toLocaleString() : "none observed"}. This is not continuous health.</p><p>Processed {data.queue.processed} · pending {data.queue.pending} (leased {data.queue.leased})</p><p>Dead-lettered {data.queue.deadLettered} · retried {data.queue.withRetryAttempts} · recorded errors {data.queue.withRecordedError}</p></section>
        <section style={box}><h2>Unhandled in sample</h2><p>Inbound {data.unhandled.inbound} · statuses {data.unhandled.statuses} · other {data.unhandled.other}</p><small>Review possible opt-outs before resuming sends.</small></section>
      </div>
      {data.deadLetterEventIds.length > 0 && <section style={{ ...box, marginTop: "16px" }}><h2>Dead letters in sample</h2>
        {data.deadLetterEventIds.map((id) => <p key={id}><code>{id}</code> <button style={button} disabled={busy} onClick={() => void retry(id)}>Requeue inbound</button></p>)}
      </section>}
      <section style={{ ...box, marginTop: "16px" }}><h2>Review and escalation</h2><p><a href="/api/staff/whatsapp/handoffs">Review handoffs</a> · <a href="/api/staff/whatsapp/unhandled-webhooks">Review unhandled receipts</a></p>
        <p>Escalate incidents to the owner through the agreed out-of-band process; no incident notification or ledger is implemented here.</p>
        <p><strong>Not available:</strong> {data.unavailable.join(", ")}.</p>
      </section>
    </>}
  </main>;
}
