"use client";

import {
  ArrowRight,
  Bot,
  Check,
  Copy,
  ExternalLink,
  MousePointerClick,
} from "lucide-react";
import { useState } from "react";

const agentPrompt =
  "Install Frost on my VPS using https://frost.build/install.md";

export function Hero() {
  const demoUrl =
    process.env.NEXT_PUBLIC_DEMO_URL || "https://demo.frost.build";
  const demoAppUrl = demoUrl.endsWith("/") ? demoUrl.slice(0, -1) : demoUrl;
  const demoHost = demoAppUrl.replace(/^https?:\/\//, "");
  const [iframeInteractive, setIframeInteractive] = useState(false);
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(agentPrompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard API unavailable
    }
  }

  return (
    <section className="relative flex flex-col items-center justify-center px-6 overflow-hidden pt-24 pb-12">
      <div className="relative z-10 flex w-full max-w-6xl flex-col items-start text-left">
        <h1 className="text-4xl sm:text-5xl md:text-7xl font-bold tracking-tight mb-4 leading-[1.08]">
          Vercel experience.{" "}
          <span className="text-muted-foreground">VPS pricing.</span>
        </h1>

        <p className="text-lg md:text-xl text-muted-foreground mb-7 max-w-3xl leading-relaxed">
          Open-source alternative to Vercel, Railway, and Neon—on your own
          server.
        </p>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex max-w-full items-center gap-2.5 rounded-lg border border-white/15 bg-white px-5 py-3 text-sm text-background transition-all hover:bg-white/90 cursor-pointer"
            aria-label="Copy AI agent prompt"
          >
            <Bot size={16} className="shrink-0" />
            <span className="font-medium shrink-0">
              Copy for your AI agent:
            </span>
            <code className="font-mono text-xs bg-black/10 rounded px-2 py-0.5 truncate">
              frost.build/install.md
            </code>
            {copied ? (
              <Check size={15} className="text-emerald-700 shrink-0" />
            ) : (
              <Copy size={15} className="opacity-60 shrink-0" />
            )}
          </button>
          <a
            href="#install"
            className="inline-flex items-center justify-center gap-2 rounded-lg border border-white/[0.12] bg-white/[0.04] px-5 py-3 text-sm font-medium text-white/80 transition-colors hover:bg-white/[0.08] hover:text-white"
          >
            Manual install
            <ArrowRight size={15} />
          </a>
        </div>
      </div>

      <div className="relative z-10 mt-8 w-full max-w-6xl">
        <div className="rounded-xl border border-white/[0.1] bg-[#111111] overflow-hidden shadow-2xl">
          <div className="flex items-center justify-between gap-4 border-b border-white/[0.08] bg-[#141414] px-4 py-2.5">
            <div className="flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
              <span className="h-2.5 w-2.5 rounded-full bg-white/15" />
            </div>
            <div className="flex items-center gap-2 rounded-md border border-white/[0.06] bg-[#0a0a0a] px-3 py-1 text-xs font-mono text-white/60">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              <span>{demoHost}</span>
            </div>
            <a
              href={demoAppUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              <span className="hidden sm:inline">Open in new tab</span>
              <ExternalLink size={13} />
            </a>
          </div>

          <div className="hidden sm:block relative h-[68vh] min-h-[480px] max-h-[760px] w-full bg-[#0a0a0a]">
            <iframe
              src={demoAppUrl}
              title="Frost live demo"
              className={`h-full w-full bg-[#0a0a0a] ${
                iframeInteractive
                  ? "pointer-events-auto"
                  : "pointer-events-none"
              }`}
            />
            {!iframeInteractive && (
              <button
                type="button"
                onClick={() => setIframeInteractive(true)}
                className="group absolute inset-0 flex items-end justify-center bg-gradient-to-t from-black/60 via-transparent to-transparent pb-6 transition-opacity hover:from-black/70 cursor-pointer"
                aria-label="Interact with live demo"
              >
                <span className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-[#141414]/95 px-4 py-2 text-xs font-medium text-white shadow-lg backdrop-blur-md transition-transform group-hover:scale-105">
                  <MousePointerClick size={14} className="text-emerald-400" />
                  Click to interact with live demo
                </span>
              </button>
            )}
          </div>

          <div className="sm:hidden flex flex-col items-center justify-center gap-4 px-6 py-12 text-center bg-[#0a0a0a]">
            <p className="text-sm text-muted-foreground max-w-xs">
              Explore a live Frost instance with projects, deployments, logs,
              and databases.
            </p>
            <a
              href={demoAppUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-white px-5 py-2.5 text-sm font-medium text-background transition-all hover:bg-white/90"
            >
              Open Live Demo
              <ExternalLink size={14} />
            </a>
          </div>
        </div>
      </div>

      <div className="relative z-10 mt-12 w-full max-w-6xl">
        <div className="h-px bg-gradient-to-r from-transparent via-border to-transparent opacity-80" />
      </div>
    </section>
  );
}
