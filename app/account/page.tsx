import type { Metadata } from "next";
import { CustomerAccountWorkspace } from "./customer-account-workspace";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Buyer account | JATA FOODS",
  description: "Manage your authorized JATA FOODS buyer catalogue, cart, quote requests and order history.",
  robots: { index: false, follow: false },
};

export default function CustomerAccountPage() {
  return <CustomerAccountWorkspace />;
}
