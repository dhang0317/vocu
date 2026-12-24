import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { WakeLockManager } from "@/components/WakeLockManager";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const viewport: Viewport = {
  themeColor: "#000000",
};

export const metadata: Metadata = {
  title: "Vocu",
  description:
    "現代極簡深色模式英文單字學習 Web App：單字集管理、作答記錄驅動的動態防重複出題、文意選填、首尾字母提示填空、單句克漏字與看中選英／看英選中、MCP AI 助理題庫串接。",
  manifest: "/manifest.json?v=3",
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Vocu",
  },
  icons: {
    apple: "/apple-touch-icon.png?v=3",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="zh-Hant"
      className={`${geistSans.variable} ${geistMono.variable} dark h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-[#000000] text-zinc-100 overscroll-none">
        <WakeLockManager />
        {children}
      </body>
    </html>
  );
}
