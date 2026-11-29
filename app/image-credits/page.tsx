import Link from "next/link";

import { editorialImages, editorialRecord } from "@/lib/image-provenance";

export default function ImageCredits() {
  return <main style={{ maxWidth: 700, margin: "0 auto", padding: "60px 24px", lineHeight: 1.8 }}><Link href="/">← Back to JATA FOODS</Link><h1>Photography credits</h1><p>These photographs are illustrative, not images of specific JATA products or suppliers. Sources describe these as free to use under the <a href="https://unsplash.com/license">Unsplash License</a> or the <a href="https://www.pexels.com/license/">Pexels License</a> or, where applicable, <a href="https://www.pexels.com/creative-commons-images/">Creative Commons terms</a>.</p><ul>{Object.values(editorialImages).map((image) => { const record = editorialRecord(image); return <li key={record.src}><a href={record.source.page}>{record.alt}</a> by {record.source.creator}, via {record.permission.basis === "unsplash-license" ? "Unsplash" : "Pexels"} · {record.dimensions.width} × {record.dimensions.height}px local copy</li>; })}</ul></main>;
}
