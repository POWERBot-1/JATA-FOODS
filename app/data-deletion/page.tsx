import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Data Deletion Requests | JATA FOODS",
  description:
    "How to request access to, correction of, or deletion of personal information held by JATA FOODS.",
  robots: { index: true, follow: true },
};

const contactEmail = "gitanyakariuki@gmail.com";

export default function DataDeletionPage() {
  return (
    <main className="min-h-screen bg-[#f9f8f1] px-5 py-12 text-[#182e22] sm:px-8">
      <article className="mx-auto max-w-3xl">
        <Link href="/" className="text-sm font-bold text-[#254d35] underline underline-offset-4">
          JATA FOODS
        </Link>

        <p className="mt-12 text-xs font-bold uppercase tracking-[0.2em] text-[#64834c]">
          Privacy · Personal information
        </p>
        <h1 className="mt-4 font-serif text-4xl leading-tight tracking-tight sm:text-5xl">
          Data deletion requests
        </h1>
        <p className="mt-6 text-lg leading-8 text-[#526257]">
          You can ask JATA FOODS to delete personal information associated with
          your use of our services. This page explains how to submit a request
          and what happens next.
        </p>

        <section className="mt-10 border-t border-[#dce2d7] pt-8">
          <h2 className="font-serif text-2xl">How to submit a request</h2>
          <ol className="mt-5 list-decimal space-y-3 pl-6 leading-7 text-[#526257]">
            <li>
              Email <a className="font-bold text-[#254d35] underline" href={`mailto:${contactEmail}`}>{contactEmail}</a>.
            </li>
            <li>
              Use the subject line <strong>JATA FOODS — Personal Data Deletion Request</strong>.
            </li>
            <li>
              Tell us which JATA FOODS service or account the request relates to
              and, where relevant, the email address or phone number associated
              with that account.
            </li>
            <li>
              We may ask for proportionate information to verify that you
              control the account or are authorised to make the request. Do not
              email passwords, one-time passcodes, payment-card details or
              identity documents unless we explain a secure and necessary
              verification method.
            </li>
          </ol>
          <p className="mt-6">
            <a
              className="inline-flex rounded-sm bg-[#254d35] px-5 py-3 font-bold text-white no-underline hover:bg-[#183b28]"
              href={`mailto:${contactEmail}?subject=JATA%20FOODS%20%E2%80%94%20Personal%20Data%20Deletion%20Request`}
            >
              Email a deletion request <span className="ml-3" aria-hidden="true">→</span>
            </a>
          </p>
        </section>

        <section className="mt-10 border-t border-[#dce2d7] pt-8">
          <h2 className="font-serif text-2xl">What we will do</h2>
          <p className="mt-4 leading-7 text-[#526257]">
            We will acknowledge your request, verify it where reasonably
            necessary, identify the relevant information and assess the request
            under applicable data-protection law. Where deletion is required
            and permitted, we will take steps to delete or irreversibly
            anonymise the relevant personal information in the systems we
            control and communicate the outcome.
          </p>
          <p className="mt-4 leading-7 text-[#526257]">
            Some information may need to be retained where the law requires or
            permits it, including for accounting, tax, fraud prevention,
            security, dispute resolution or the establishment or defence of
            legal claims. If an exception applies, we will explain this where
            we are legally able to do so. Deletion from active systems may not
            immediately remove information held in protected backups; such
            information remains subject to applicable safeguards and retention
            controls.
          </p>
        </section>

        <section className="mt-10 border-t border-[#dce2d7] pt-8">
          <h2 className="font-serif text-2xl">Requests about WhatsApp</h2>
          <p className="mt-4 leading-7 text-[#526257]">
            If your request concerns conversations or contact details shared
            with JATA FOODS through WhatsApp, mention this in your email and
            provide the phone number in international format. Deleting a
            conversation from your own WhatsApp account does not by itself
            submit a deletion request to JATA FOODS.
          </p>
        </section>

        <section className="mt-10 border-t border-[#dce2d7] pt-8">
          <h2 className="font-serif text-2xl">Contact</h2>
          <p className="mt-4 leading-7 text-[#526257]">
            Privacy and data requests:{" "}
            <a className="font-bold text-[#254d35] underline" href={`mailto:${contactEmail}`}>{contactEmail}</a>
          </p>
          <p className="mt-4 text-sm leading-6 text-[#778379]">
            JATA FOODS is a trading name of JATA ATLAS. This page describes the
            request process; it does not guarantee that every request can be
            fulfilled in full where a lawful retention obligation or exception
            applies.
          </p>
        </section>

        <footer className="mt-14 border-t border-[#dce2d7] pt-6 text-xs text-[#778379]">
          © {new Date().getFullYear()} JATA FOODS
        </footer>
      </article>
    </main>
  );
}
