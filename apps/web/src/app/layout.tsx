import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "next-amber — Self-Healing Next.js 16 + Supabase Harness",
  description: "Build, verify, and ship full-stack Next.js 16 apps to your own GitHub & Vercel.",
};

export const viewport: Viewport = {
  colorScheme: "dark",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-[#08090B] text-[#F5F3EF] antialiased selection:bg-[#FFC900] selection:text-[#08090B]">
        {children}
      </body>
    </html>
  );
}
