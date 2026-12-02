import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Terms of Service | JATA FOODS",
  description: "Terms governing JATA FOODS website, digital ordering and WhatsApp services.",
  robots: { index: true, follow: true },
};

const updated = "2 December 2026";

const sections = [
  { title: "1. About JATA FOODS", body: ["JATA ATLAS is the legal entity operating the JATA FOODS service in Kenya. In these Terms, “JATA FOODS”, “we”, “us” and “our” refer to JATA ATLAS trading as JATA FOODS. These Terms apply to customers and other users of the Services. Individual product listings, promotions or order confirmations may contain additional terms."] },
  { title: "2. Eligibility and account information", body: ["You must be legally capable of entering into a binding agreement under applicable law to place an order. You agree to provide accurate, current contact and delivery information and to keep it updated. You are responsible for activity carried out through your account or phone number, except where applicable law provides otherwise. Do not impersonate another person or use another person's account without permission."] },
  { title: "3. Products, prices and availability", body: ["We aim to keep product descriptions, images, prices and availability accurate, but errors may occur and images are illustrative. Products are subject to availability. We may correct errors, update listings, limit quantities or withdraw a product before accepting an order. The price and any applicable delivery charge will be communicated during checkout or order confirmation."] },
  { title: "4. Orders and acceptance", body: ["Submitting an order request, cart or WhatsApp message is an offer to purchase; it is not by itself confirmation that JATA FOODS has accepted the order. An order is accepted only when we expressly confirm acceptance through an authorised channel. We may contact you to clarify details, confirm availability, delivery arrangements or the total price. We may decline or cancel an order where an item is unavailable, information is materially inaccurate, a pricing or system error has occurred, fulfilment is not possible, or we reasonably suspect fraud or misuse. If we cannot fulfil an order after payment has been taken, any refund due will be handled in accordance with applicable law and the relevant payment provider's process."] },
  { title: "5. Payment", body: ["Payment methods, timing and availability will be shown or communicated at the point of order. Unless expressly stated otherwise, JATA FOODS does not ask you to share card PINs, passwords, mobile-money PINs or one-time passcodes with staff in chat. Payments may be processed by third-party payment providers and are subject to their terms. Do not treat an order request or pending approval status as proof that payment has been received or that an order is accepted."] },
  { title: "6. Delivery, collection and fulfilment", body: ["Delivery areas, fees, estimated times and collection options (if available) will be communicated during ordering or confirmation. Delivery estimates are not guarantees and may be affected by traffic, weather, operational constraints or events beyond our reasonable control. You must provide a correct delivery address and reachable contact number and make reasonable arrangements to receive the order. If delivery cannot be completed because the information supplied is incorrect or no one is available, additional arrangements or charges may apply where lawful and communicated to you."] },
  { title: "7. Cancellations, complaints and refunds", body: ["If you need to change or cancel an order, contact us promptly on +254 724 317 010. Whether a change or cancellation can be made depends on the order's preparation and fulfilment stage and applicable consumer law. Nothing in these Terms removes rights or remedies that cannot lawfully be excluded, including rights relating to defective, incorrect or undelivered goods. Contact us with your order reference and details of any issue so we can investigate and explain the available remedy."] },
  { title: "8. WhatsApp and electronic communications", body: ["When you use WhatsApp or another electronic channel, you authorise us to use that channel to respond to your enquiry and communicate about your order. Message delivery may depend on the relevant network and platform. WhatsApp and Meta are independent third-party services subject to their own terms and privacy policies. You can opt out of non-essential promotional messages by contacting us or using an opt-out instruction provided in the message. Essential service messages about an active order may still be sent where permitted by law."] },
  { title: "9. Acceptable use", body: ["You must not use the Services for unlawful, fraudulent, abusive or misleading purposes; submit false orders or another person's personal information without authority; interfere with, probe, disrupt or attempt to gain unauthorised access to the Services or their systems; introduce malware, scrape or harvest information without permission, or bypass security controls; infringe our rights or the rights of other people; or misuse promotions, ordering functions or communications channels. We may restrict or suspend access where reasonably necessary to protect users, our staff, the Services or our legal rights."] },
  { title: "10. Intellectual property", body: ["The Services and their content, including branding, text, graphics, software and design, are owned by or licensed to JATA FOODS or the relevant rights holder and are protected by applicable intellectual-property laws. You may use the Services for personal, lawful ordering and browsing. You may not copy, modify, distribute, commercially exploit or create derivative works from our content except with our permission or as permitted by law. Product names, logos and third-party materials remain the property of their respective owners."] },
  { title: "11. Third-party services and links", body: ["The Services may rely on or link to third-party platforms, including WhatsApp, payment providers, hosting providers and delivery services. We do not control independent third-party services and are not responsible for their separate terms, availability or privacy practices. This does not limit any responsibility that applicable law places on us for services we provide."] },
  { title: "12. Privacy", body: ["Our handling of personal information is described in our Privacy Policy. By using the Services, you acknowledge that personal information will be handled as described there and under applicable data-protection law."] },
  { title: "13. Disclaimers and liability", body: ["We provide the Services with reasonable care and skill. To the extent permitted by law, we do not guarantee uninterrupted or error-free access, and we are not liable for losses caused by events outside our reasonable control or by your misuse of the Services. Nothing in these Terms excludes or limits liability where doing so would be unlawful, including liability that cannot be excluded under Kenyan consumer-protection or other applicable law. Subject to that, our liability is limited to losses that are reasonably foreseeable and arise directly from our breach of these Terms."] },
  { title: "14. Changes or suspension of the Services", body: ["We may update, suspend or discontinue part of the Services for operational, security, legal or business reasons. We will take reasonable steps to communicate material changes where appropriate. Changes to these Terms will be posted at the Terms URL and take effect when posted, unless a later effective date is stated. Your continued use after a change takes effect means you accept the updated Terms, to the extent permitted by law."] },
  { title: "15. Governing law and disputes", body: ["These Terms are governed by the laws of Kenya. The parties will try in good faith to resolve disputes by contacting us first. If a dispute cannot be resolved informally, it may be brought before the courts or other competent dispute-resolution bodies in Kenya. Nothing in this section limits statutory consumer rights or access to a competent regulator or tribunal."] },
];

export default function TermsPage() {
  return (
    <main className="mx-auto w-full max-w-4xl px-5 py-12 text-slate-900 sm:px-8">
      <article className="space-y-8">
        <header className="space-y-3 border-b border-slate-200 pb-7">
          <p className="text-sm font-semibold uppercase tracking-[0.18em] text-emerald-700">JATA FOODS</p>
          <h1 className="text-4xl font-bold tracking-tight">Terms of Service</h1>
          <p className="text-sm text-slate-600">Last updated: {updated}</p>
          <p className="max-w-3xl leading-7 text-slate-700">These Terms govern your access to and use of JATA FOODS websites, digital ordering tools, WhatsApp ordering and customer-service channels, and related services (together, the “Services”). By accessing or using the Services, you agree to these Terms. If you do not agree, do not use the Services.</p>
        </header>
        {sections.map((section) => (
          <section key={section.title} className="space-y-3">
            <h2 className="text-xl font-semibold">{section.title}</h2>
            {section.body.map((paragraph) => <p key={paragraph} className="leading-7">{paragraph}</p>)}
            {section.title.startsWith("12.") && <p className="leading-7"><a className="font-semibold underline" href="/privacy-policy">Read the JATA FOODS Privacy Policy</a>.</p>}
          </section>
        ))}
        <section className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-5">
          <h2 className="text-xl font-semibold">16. Contact</h2>
          <p className="leading-7">Questions, complaints or order-related requests:</p>
          <p className="font-semibold">JATA FOODS · Kenya<br /><a className="underline" href="tel:+254724317010">+254 724 317 010</a></p>
        </section>
      </article>
    </main>
  );
}
