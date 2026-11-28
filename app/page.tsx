const pillars = [
  ["BUYER NETWORK", "WhatsApp orders, recurring kitchen lists, bulk quotes and purchase-order workflows."],
  ["SUPPLY NETWORK", "Verified producers, cooperatives, wholesalers, processors and distributors."],
  ["SUPPLY LINK", "Demand pooling, supplier RFQs, landed-cost comparison and controlled procurement."],
  ["FULFILMENT", "JATA stock, supplier-direct orders and cross-dock consolidation."],
  ["DELIVERY NETWORK", "Eligible carriers, route-aware dispatch, proof of delivery and cold-chain controls."],
  ["QUALITY & TRACEABILITY", "Supplier provenance, lot tracking, receiving checks, quarantine and recall readiness."],
];

export default function Home() {
  return (
    <main className="shell">
      <header className="topbar">
        <div className="wordmark"><span className="mark">J</span> JATA FOODS</div>
        <div className="top-actions"><a className="supplier-link" href="/suppliers/apply">Become a supplier</a><span className="status">ENGINEERING PREVIEW · SANDBOX ONLY</span></div>
      </header>
      <section className="hero">
        <p className="eyebrow">YOUR KITCHEN. OUR SUPPLY.</p>
        <h1>The kitchen<br /><em>never runs out.</em></h1>
        <p className="intro">A demand-led food procurement and distribution network connecting kitchens to dependable supply — from poultry and eggs to pantry essentials and hospitality operations.</p>
        <div className="channels"><span>WHATSAPP-FIRST COMMERCE</span><span>SUPPLIER NETWORK</span><span>SMART FULFILMENT</span></div>
      </section>
      <section className="grid" aria-label="Operating network">
        {pillars.map(([title, detail], i) => (
          <article className="tile" key={title}>
            <span className="number">0{i + 1}</span>
            <h2>{title}</h2>
            <p>{detail}</p>
          </article>
        ))}
      </section>
      <footer>
        <span>JATA FOODS · KENYA</span>
        <span>Customer ordering will be enabled through verified WhatsApp onboarding.</span>
      </footer>
    </main>
  );
}
