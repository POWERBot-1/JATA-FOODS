"use client";

import { useState, type FormEvent } from "react";

interface SupplierFormState {
  legalName: string;
  tradingName: string;
  supplierType: string;
  phoneE164: string;
  email: string;
  county: string;
  locality: string;
}

const emptyForm: SupplierFormState = {
  legalName: "",
  tradingName: "",
  supplierType: "",
  phoneE164: "",
  email: "",
  county: "",
  locality: "",
};

export default function SupplierApplicationForm({ referralCode }: { referralCode: string }) {
  const [form, setForm] = useState<SupplierFormState>(emptyForm);
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState("");

  function update<K extends keyof SupplierFormState>(key: K, value: SupplierFormState[K]) {
    setIdempotencyKey("");
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError("");
    const key = idempotencyKey || crypto.randomUUID();
    setIdempotencyKey(key);
    try {
      const suffix = referralCode ? `?ref=${encodeURIComponent(referralCode)}` : "";
      const response = await fetch(`/api/suppliers/apply${suffix}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(form),
      });
      if (response.ok) {
        setSuccess(true);
        setForm(emptyForm);
        setIdempotencyKey("");
      } else if (response.status === 429) {
        const retry = response.headers.get("Retry-After");
        setError(retry ? `Please wait ${retry} seconds before trying again.` : "Too many attempts. Please try again later.");
      } else if (response.status === 409) {
        setError("An application may already exist for this contact. Please contact the JATA FOODS procurement team.");
      } else if (response.status === 400) {
        setError("Check the details and phone number format, then try again.");
      } else {
        setError("We could not submit your application right now. Please try again later.");
      }
    } catch {
      setError("Connection problem. Your submission key has been retained so you can safely retry.");
    } finally {
      setSubmitting(false);
    }
  }

  if (success) {
    return (
      <main className="min-h-screen bg-[#11151b] px-5 py-16 text-white">
        <div className="mx-auto max-w-xl rounded-2xl border border-white/10 bg-[#1a2028] p-8">
          <p className="text-sm font-semibold uppercase tracking-[0.2em] text-lime-300">JATA FOODS</p>
          <h1 className="mt-4 text-3xl font-bold">Application received</h1>
          <p className="mt-3 text-white/70">Thank you. Your supplier application has been recorded for procurement review. Submission does not mean approval, and no purchase commitment has been made.</p>
          <button className="mt-8 rounded-lg bg-lime-300 px-5 py-3 font-semibold text-black" onClick={() => setSuccess(false)}>Submit another application</button>
        </div>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-[#11151b] px-5 py-12 text-white">
      <div className="mx-auto max-w-2xl">
        <a href="/" className="text-sm font-semibold tracking-[0.18em] text-lime-300">JATA FOODS</a>
        <h1 className="mt-5 text-3xl font-bold sm:text-4xl">Become a supplier</h1>
        <p className="mt-3 max-w-xl text-white/70">Apply to supply food products to JATA FOODS. Our procurement team reviews every application and verifies food-safety documentation before approval.</p>

        <form onSubmit={submit} className="mt-8 space-y-5 rounded-2xl border border-white/10 bg-[#1a2028] p-6 sm:p-8">
          <div>
            <label htmlFor="legalName" className="mb-2 block text-sm font-medium">Registered / legal business name</label>
            <input id="legalName" required maxLength={160} value={form.legalName} onChange={(e) => update("legalName", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
          </div>
          <div>
            <label htmlFor="tradingName" className="mb-2 block text-sm font-medium">Trading name (optional)</label>
            <input id="tradingName" maxLength={160} value={form.tradingName} onChange={(e) => update("tradingName", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
          </div>
          <div>
            <label htmlFor="supplierType" className="mb-2 block text-sm font-medium">Supplier type / products</label>
            <input id="supplierType" required maxLength={64} placeholder="e.g. Farm cooperative, dairy, fresh produce" value={form.supplierType} onChange={(e) => update("supplierType", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="phoneE164" className="mb-2 block text-sm font-medium">Business phone (E.164)</label>
              <input id="phoneE164" required inputMode="tel" pattern="\+[1-9][0-9]{7,14}" placeholder="+2547XXXXXXXX" value={form.phoneE164} onChange={(e) => update("phoneE164", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
            </div>
            <div>
              <label htmlFor="email" className="mb-2 block text-sm font-medium">Business email (optional)</label>
              <input id="email" type="email" maxLength={254} value={form.email} onChange={(e) => update("email", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
            </div>
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <div>
              <label htmlFor="county" className="mb-2 block text-sm font-medium">County</label>
              <input id="county" required maxLength={100} value={form.county} onChange={(e) => update("county", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
            </div>
            <div>
              <label htmlFor="locality" className="mb-2 block text-sm font-medium">Town / locality</label>
              <input id="locality" required maxLength={100} value={form.locality} onChange={(e) => update("locality", e.target.value)} className="w-full rounded-lg border border-white/15 bg-[#10151b] px-4 py-3 text-white outline-none focus:border-lime-300" />
            </div>
          </div>
          {error ? <p role="alert" className="rounded-lg border border-red-400/30 bg-red-400/10 px-4 py-3 text-sm text-red-200">{error}</p> : null}
          <button type="submit" disabled={submitting} className="w-full rounded-lg bg-lime-300 px-5 py-3 font-semibold text-black transition hover:bg-lime-200 disabled:cursor-not-allowed disabled:opacity-60">{submitting ? "Submitting..." : "Submit supplier application"}</button>
          <p className="text-xs leading-5 text-white/50">Your details are used to assess this supplier application. Submission is not approval and does not create a purchase order or supply commitment.</p>
        </form>
      </div>
    </main>
  );
}
