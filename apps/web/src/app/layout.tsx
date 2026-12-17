import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Geist } from "next/font/google";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

const geist = Geist({subsets:['latin'],variable:'--font-sans'});

export const metadata: Metadata = {
  title: "nextAi — Full-Stack AI App Builder",
  description:
    "Describe any product and build a complete full-stack web application with accounts, database, media storage, live preview, and one-click publishing.",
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
    <html lang="en" className={cn("dark", "font-sans", geist.variable)}>
      <body className="min-h-screen bg-[#08090B] text-[#F5F3EF] antialiased selection:bg-[#FFC900] selection:text-[#08090B]">
        <TooltipProvider>{children}</TooltipProvider>
      </body>
    </html>
  );
}
