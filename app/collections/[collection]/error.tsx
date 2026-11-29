"use client";

import Link from "next/link";

export default function CollectionError() {
  return <main className="detail-page"><div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span>✳</span> KENYA</div><div className="wrap"><section className="detail-empty"><div role="alert"><div className="overline green">COLLECTION UNAVAILABLE</div><h1>We couldn&apos;t load this collection<span>.</span></h1><p>Prices and availability are not shown. Please retry or return to the market.</p></div><a className="button dark" href="">Try again <span aria-hidden="true">↗</span></a><p><Link href="/">Return to the market</Link></p></section></div></main>;
}
