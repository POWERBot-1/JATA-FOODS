import Link from "next/link";

export default function NotFound() {
  return <main className="detail-page not-found-page"><a className="skip-link" href="#not-found-content">Skip to main content</a><div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span>✳</span> KENYA</div><header className="site-header wrap"><Link className="brand" href="/" aria-label="JATA FOODS home"><span className="brand-mark">j<span>.</span></span><span>JATA <b>FOODS</b><small>GOOD FOOD, GOOD BUSINESS.</small></span></Link></header><div className="wrap"><section className="detail-empty" id="not-found-content" tabIndex={-1}><div className="overline green">NOT FOUND / 404</div><h1>We couldn&apos;t find that page<span>.</span></h1><p>The listing or collection may have changed. Explore the published catalogue instead.</p><Link className="button dark" href="/#catalogue">Back to the catalogue <span>↗</span></Link></section></div></main>;
}
