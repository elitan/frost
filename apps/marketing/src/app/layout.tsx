import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import { Header } from "@/components/header";

const geistSans = Geist({
  subsets: ["latin"],
  variable: "--font-geist-sans",
  display: "swap",
});

const geistMono = Geist_Mono({
  subsets: ["latin"],
  variable: "--font-geist-mono",
  display: "swap",
});

const title =
  "Frost - Open Source Alternative to Vercel, Netlify, Railway, Render and Neon";
const description =
  "Self-hosted open source PaaS for your own VPS. Deploy Docker apps, Postgres databases with scale-to-zero, and S3 object storage with automatic SSL and zero platform markup.";
const url = "https://frost.build";

export const metadata: Metadata = {
  title,
  description,
  icons: {
    icon: "/favicon.svg",
  },
  metadataBase: new URL(url),
  openGraph: {
    title,
    description,
    url,
    siteName: "Frost",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
  },
};

async function getGitHubStars(): Promise<number | null> {
  try {
    const res = await fetch("https://api.github.com/repos/elitan/frost", {
      next: { revalidate: 3600 },
      signal: AbortSignal.timeout(3000),
      headers: {
        Accept: "application/vnd.github+json",
      },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { stargazers_count?: unknown };
    return typeof data.stargazers_count === "number"
      ? data.stargazers_count
      : null;
  } catch {
    return null;
  }
}

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const stars = await getGitHubStars();

  return (
    <html lang="en" className={`${geistSans.variable} ${geistMono.variable}`}>
      <head>
        <Script
          defer
          data-domain="frost.build"
          src="https://analytics.j4labs.se/js/script.js"
        />
      </head>
      <body className="antialiased">
        <div className="noise-overlay" />
        <Header stars={stars} />
        {children}
      </body>
    </html>
  );
}
