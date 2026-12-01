import type { Metadata } from "next";
import SupplierApplicationForm from "./supplier-application-form";

export const metadata: Metadata = {
  title: "Become a JATA FOODS Supplier",
  description: "Apply to supply verified food products through JATA FOODS.",
};

export default async function SupplierApplyPage({
  searchParams,
}: {
  searchParams: Promise<{ ref?: string }>;
}) {
  const params = await searchParams;
  return <SupplierApplicationForm referralCode={typeof params.ref === "string" ? params.ref : ""} />;
}
