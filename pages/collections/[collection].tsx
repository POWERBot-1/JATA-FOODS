import Head from "next/head";
import Link from "next/link";
import type { GetServerSideProps } from "next";
import { CollectionView } from "@/components/collection-view";
import { collections } from "@/lib/marketplace-collections";
import { boundedCollectionRead } from "@/lib/collection-read-boundary";
// Next removes imports used exclusively by getServerSideProps from client bundles.
import { loadCollection, parseCollectionPage } from "@/lib/collection-data-node";
import type { CollectionResult } from "@/lib/collection-data-types";

type Props = { slug: string; page: number } & (
  | { kind: "ready"; result: CollectionResult | null }
  | { kind: "error" }
);

export const getServerSideProps: GetServerSideProps<Props> = async ({ params, query, res }) => {
  const slug = typeof params?.collection === "string" ? params.collection : "";
  if (!collections.some(item => item.slug === slug)) return { notFound: true };
  const page = parseCollectionPage(query.page);
  res.setHeader("Cache-Control", "no-store");
  try {
    const result = await boundedCollectionRead(databaseStarted => loadCollection(slug, page, databaseStarted));
    return { props: { kind: "ready", slug, page, result } };
  } catch {
    // Set the real status before rendering. Never pass exception details into HTML.
    res.statusCode = 500;
    return { props: { kind: "error", slug, page } };
  }
};

export default function CollectionDocument(props: Props) {
  const title = collections.find(item => item.slug === props.slug)?.name ?? "Collection";
  if (props.kind === "ready") return <><Head><title>{title} | JATA FOODS</title><meta name="description" content="Explore published food listings in the JATA FOODS marketplace." /></Head><CollectionView slug={props.slug} page={props.page} result={props.result} /></>;
  const retry = `/collections/${props.slug}${props.page > 1 ? `?page=${props.page}` : ""}`;
  return <><Head><title>Collection unavailable | JATA FOODS</title><meta name="robots" content="noindex" /></Head><main className="detail-page"><div className="announcement">A BETTER WAY TO STOCK YOUR KITCHEN <span aria-hidden="true">✳</span> KENYA</div><div className="wrap"><section className="detail-empty"><div className="overline green">COLLECTION UNAVAILABLE</div><h1>We couldn&apos;t load this collection<span>.</span></h1><p>Prices and availability are not shown. Please try again or return to the market.</p><a className="button dark" href={retry}>Try this collection again <span aria-hidden="true">↗</span></a><p><Link href="/#collections">Return to all collections</Link></p></section></div></main></>;
}
