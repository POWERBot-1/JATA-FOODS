import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "JATA FOODS | Your Kitchen. Our Supply.",
  description: "WhatsApp-first food procurement and distribution for kitchens and businesses in Kenya.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
