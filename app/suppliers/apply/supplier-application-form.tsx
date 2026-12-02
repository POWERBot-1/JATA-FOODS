"use client";

import { useState, type FormEvent } from "react";
import Link from "next/link";
import styles from "./supplier-application.module.css";

interface SupplierFormState {
  legalName: string;
  contactName: string;
  businessDescription: string;
  tradingName: string;
  supplierType: string;
  productCategories: string;
  phoneE164: string;
  email: string;
  county: string;
  locality: string;
}

const emptyForm: SupplierFormState = {
  legalName: "",
  contactName: "",
  businessDescription: "",
  tradingName: "",
  supplierType: "",
  productCategories: "",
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
      <main className={styles.page}>
        <div className={styles.container}>
          <section className={styles.successCard}>
            <p className={styles.brand}>JATA FOODS</p>
            <h1 className={styles.successTitle}>Application received</h1>
            <p className={styles.successCopy}>Thank you. Your supplier application has been recorded for procurement review. Submission does not mean approval, and no purchase commitment has been made.</p>
            <button className={styles.successButton} onClick={() => setSuccess(false)}>Submit another application</button>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className={styles.page}>
      <div className={styles.container}>
        <Link href="/" className={styles.brand}>JATA FOODS</Link>
        <h1 className={styles.title}>Become a supplier</h1>
        <p className={styles.copy}>Apply to supply food products to JATA FOODS. Our procurement team reviews every application and verifies food-safety documentation before approval.</p>

        <form onSubmit={submit} className={styles.form}>
          <div className={styles.field}>
            <label htmlFor="legalName" className={styles.label}>Registered / legal business name</label>
            <input id="legalName" required maxLength={160} value={form.legalName} onChange={(e) => update("legalName", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.field}>
            <label htmlFor="contactName" className={styles.label}>Applicant contact name</label>
            <input id="contactName" required maxLength={120} value={form.contactName} onChange={(e) => update("contactName", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.field}>
            <label htmlFor="businessDescription" className={styles.label}>Tell us about your business (optional)</label>
            <textarea id="businessDescription" maxLength={2000} rows={4} value={form.businessDescription} onChange={(e) => update("businessDescription", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.field}>
            <label htmlFor="tradingName" className={styles.label}>Trading name (optional)</label>
            <input id="tradingName" maxLength={160} value={form.tradingName} onChange={(e) => update("tradingName", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.field}>
            <label htmlFor="supplierType" className={styles.label}>Supplier type / products</label>
            <input id="supplierType" required maxLength={64} placeholder="e.g. Farm cooperative, dairy, fresh produce" value={form.supplierType} onChange={(e) => update("supplierType", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.field}>
            <label htmlFor="productCategories" className={styles.label}>Products / categories (comma-separated)</label>
            <input id="productCategories" required maxLength={500} placeholder="Fresh produce, dairy, eggs, grains" value={form.productCategories} onChange={(e) => update("productCategories", e.target.value)} className={styles.input} />
          </div>
          <div className={styles.grid}>
            <div className={styles.field}>
              <label htmlFor="phoneE164" className={styles.label}>Business phone (E.164)</label>
              <input id="phoneE164" required inputMode="tel" pattern="\+[1-9][0-9]{7,14}" placeholder="+2547XXXXXXXX" value={form.phoneE164} onChange={(e) => update("phoneE164", e.target.value)} className={styles.input} />
            </div>
            <div className={styles.field}>
              <label htmlFor="email" className={styles.label}>Business email (optional)</label>
              <input id="email" type="email" maxLength={254} value={form.email} onChange={(e) => update("email", e.target.value)} className={styles.input} />
            </div>
          </div>
          <div className={styles.grid}>
            <div className={styles.field}>
              <label htmlFor="county" className={styles.label}>County</label>
              <input id="county" required maxLength={100} value={form.county} onChange={(e) => update("county", e.target.value)} className={styles.input} />
            </div>
            <div className={styles.field}>
              <label htmlFor="locality" className={styles.label}>Town / locality</label>
              <input id="locality" required maxLength={100} value={form.locality} onChange={(e) => update("locality", e.target.value)} className={styles.input} />
            </div>
          </div>
          {error ? <p role="alert" className={styles.error}>{error}</p> : null}
          <button type="submit" disabled={submitting} className={styles.submit}>{submitting ? "Submitting..." : "Submit supplier application"}</button>
          <p className={styles.disclaimer}>Your details are used to assess this supplier application. Submission is not approval and does not create a purchase order or supply commitment.</p>
        </form>
      </div>
    </main>
  );
}
