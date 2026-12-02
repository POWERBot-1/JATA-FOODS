import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "JATA FOODS | Your Kitchen. Our Supply.",
  description: "WhatsApp-first food procurement and distribution for kitchens and businesses in Kenya.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        {children}
        <footer className="border-t border-slate-200 px-5 py-6 text-center text-sm text-slate-600">
          <nav aria-label="Legal" className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2">
            <a className="underline-offset-4 hover:underline" href="/privacy-policy">Privacy Policy</a>
            <a className="underline-offset-4 hover:underline" href="/terms">Terms of Service</a>
          </nav>
          <p className="mt-3">© {new Date().getFullYear()} JATA FOODS · Kenya</p>
        </footer>
      </body>
    </html>
  );
}
