import Link from "next/link";

const credits = [
  ["Market vegetables", "Magda Ehlers", "https://www.pexels.com/photo/vibrant-farmer-s-market-fresh-vegetables-display-31930012/"],
  ["Tomatoes", "Paco Álamo", "https://www.pexels.com/photo/red-cherry-tomatoes-in-close-up-photography-7288779/"],
  ["Eggs", "Engin Akyurt", "https://www.pexels.com/photo/brown-eggs-on-a-tray-10111498/"],
  ["Rice", "Polina Tankilevitch", "https://www.pexels.com/photo/photo-of-rice-on-wooden-spoon-4110260/"],
  ["Chicken", "Leeloo The First", "https://www.pexels.com/photo/chicken-meat-on-white-ceramic-plate-5769384/"],
  ["Potatoes", "Doğan Alpaslan Demir", "https://www.pexels.com/photo/mound-of-potatoes-26859575/"],
];
export default function ImageCredits() {
  return <main style={{ maxWidth: 700, margin: "0 auto", padding: "60px 24px", lineHeight: 1.8 }}><Link href="/">← Back to JATA FOODS</Link><h1>Photography credits</h1><p>These photographs are illustrative, not images of specific JATA products or suppliers. Used under the <a href="https://www.pexels.com/license/">Pexels License</a>.</p><ul>{credits.map(([name, photographer, url]) => <li key={name}><a href={url}>{name}</a> by {photographer}, via Pexels</li>)}</ul></main>;
}
