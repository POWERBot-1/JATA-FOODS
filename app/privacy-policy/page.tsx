import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy Policy | JATA FOODS",
  description:
    "How JATA FOODS collects, uses, shares, and protects personal information when you use our website and WhatsApp ordering channel.",
  robots: { index: true, follow: true },
};

const updated = "2 December 2026";

export default function PrivacyPolicyPage() {
  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-12 text-slate-900 sm:px-8">
      <article className="space-y-8">
        <header className="space-y-3 border-b border-slate-200 pb-7">
          <p className="text-sm font-semibold uppercase tracking-[0.18em] text-emerald-700">
            JATA FOODS
          </p>
          <h1 className="text-4xl font-bold tracking-tight">Privacy Policy</h1>
          <p className="text-sm text-slate-600">Last updated: {updated}</p>
          <p className="max-w-3xl leading-7 text-slate-700">
            This policy explains how JATA FOODS handles personal information
            when you visit our website, contact us, or interact with our
            WhatsApp ordering and customer-service channels.
          </p>
        </header>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">1. Who we are</h2>
          <p className="leading-7">
            “JATA ATLAS” is the legal entity operating the JATA FOODS
            service in Kenya. In this policy, “JATA FOODS”, “we”, “us” and
            “our” refer to JATA ATLAS trading as JATA FOODS. JATA ATLAS is
            the data controller for personal information processed to
            operate our website, communicate with customers, and receive
            and manage orders.
          </p>
          <p className="leading-7">
            For privacy questions or requests, contact us by telephone or
            WhatsApp on <a className="font-semibold underline" href="tel:+254724317010">+254 724 317 010</a>.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">2. Information we may collect</h2>
          <ul className="list-disc space-y-2 pl-6 leading-7">
            <li>Contact details such as your name, telephone number and, where provided, email address.</li>
            <li>Order information, including products selected, quantities, order notes, delivery address and delivery instructions.</li>
            <li>Messages and customer-service communications you send to us, including messages exchanged through WhatsApp.</li>
            <li>Payment and transaction references or payment status supplied by a payment service. We do not ask you to send card PINs, passwords or one-time passcodes in chat.</li>
            <li>Technical information such as device, browser, log and security information generated when you use our website.</li>
            <li>Preferences and consent records, including requests to stop receiving messages.</li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">3. How we use information</h2>
          <ul className="list-disc space-y-2 pl-6 leading-7">
            <li>To respond to enquiries and provide customer support.</li>
            <li>To display products, prepare carts, receive orders and communicate order status.</li>
            <li>To coordinate fulfilment and delivery where you request an order.</li>
            <li>To process or reconcile payments through the payment method you choose, where available.</li>
            <li>To protect the service, prevent fraud and abuse, resolve disputes, and maintain operational records.</li>
            <li>To meet applicable legal and regulatory obligations.</li>
            <li>To send promotional or marketing messages only where permitted by law and subject to your choices and applicable consent requirements.</li>
          </ul>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">4. WhatsApp communications</h2>
          <p className="leading-7">
            If you contact JATA FOODS through WhatsApp, we use the phone
            number and message content to identify the conversation, respond
            to you, and handle requests or orders. WhatsApp and Meta process
            information under their own terms and privacy policies. Message
            delivery and processing may involve service providers acting on
            our behalf.
          </p>
          <p className="leading-7">
            You can ask us to stop sending non-essential messages at any time.
            If our WhatsApp service supports the STOP instruction, you may
            reply STOP. We retain the minimum information needed to respect
            your opt-out and maintain appropriate records.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">5. Sharing information</h2>
          <p className="leading-7">
            We do not sell personal information. We may share information
            where necessary with service providers that support website
            hosting, database and infrastructure operations, communications,
            payment processing, security, customer support, and delivery.
            Those providers may process information only for the services
            they provide or as otherwise permitted by law.
          </p>
          <p className="leading-7">
            We may also disclose information where required by law, to
            protect customers or our rights, or in connection with a
            legitimate business reorganisation. We do not make customer
            contact details public unless you choose to provide information
            for a public-facing purpose.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">6. International processing</h2>
          <p className="leading-7">
            Some technology and communications providers may process or store
            information outside Kenya. Where this occurs, we take steps
            intended to ensure that transfers are handled in accordance with
            applicable Kenyan data-protection requirements.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">7. Retention and security</h2>
          <p className="leading-7">
            We keep personal information only for as long as reasonably
            necessary for the purposes described in this policy, including
            order fulfilment, customer support, accounting, dispute
            resolution, security and legal obligations. Retention periods
            depend on the type of information and the reason it was collected.
          </p>
          <p className="leading-7">
            We use reasonable technical and organisational safeguards to
            protect information. No website, messaging service or electronic
            storage system can be guaranteed to be completely secure.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">8. Your data-protection rights</h2>
          <p className="leading-7">
            Subject to applicable law, you may request access to your
            personal information, correction of inaccurate information,
            deletion, restriction or objection to certain processing, and
            withdrawal of consent where processing is based on consent. You
            may also have the right to data portability and to complain to
            the Office of the Data Protection Commissioner in Kenya.
          </p>
          <p className="leading-7">
            To make a request, contact us on{" "}
            <a className="font-semibold underline" href="tel:+254724317010">+254 724 317 010</a>.
            We may need to verify your identity before acting. Some information
            may need to be retained where the law permits or requires it.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">9. Children</h2>
          <p className="leading-7">
            Our website and ordering services are intended for people able to
            make purchases or enquiries under applicable law. We do not
            knowingly seek to collect personal information from children
            without appropriate authorisation. A parent or guardian who
            believes a child has provided personal information may contact us.
          </p>
        </section>

        <section className="space-y-3">
          <h2 className="text-xl font-semibold">10. Changes to this policy</h2>
          <p className="leading-7">
            We may update this policy when our services, practices or legal
            obligations change. The “Last updated” date at the top indicates
            when the current version was published. Material changes will be
            communicated through an appropriate channel where required.
          </p>
        </section>

        <section className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-5">
          <h2 className="text-xl font-semibold">11. Contact us</h2>
          <p className="leading-7">
            For privacy questions, data requests or concerns about how JATA
            FOODS handles your information, contact our team:
          </p>
          <p className="font-semibold">
            JATA FOODS · Kenya<br />
            <a className="underline" href="tel:+254724317010">+254 724 317 010</a>
          </p>
        </section>
      </article>
    </main>
  );
}
