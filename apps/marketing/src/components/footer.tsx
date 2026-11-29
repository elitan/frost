"use client";

import { motion } from "framer-motion";
import { Github } from "lucide-react";
import Link from "next/link";
import { FrostLogo } from "./frost-logo";

export function Footer() {
  const demoUrl =
    process.env.NEXT_PUBLIC_DEMO_URL || "https://demo.frost.build";

  return (
    <footer className="relative py-16 px-6 border-t border-border">
      <div className="max-w-5xl mx-auto">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="flex flex-col md:flex-row items-center justify-between gap-8"
        >
          <div className="flex flex-col items-center md:items-start gap-3">
            <Link href="/" className="flex items-center gap-3">
              <FrostLogo size={28} />
              <span className="font-semibold text-lg">Frost</span>
            </Link>
            <p className="text-sm text-muted-foreground text-center md:text-left">
              Self-hosted open source PaaS for your own VPS.
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-6 text-sm text-muted-foreground">
            <Link
              href="/docs"
              className="hover:text-foreground transition-colors"
            >
              Docs
            </Link>
            <Link
              href="/api-reference"
              className="hover:text-foreground transition-colors"
            >
              API
            </Link>
            <a
              href={demoUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-foreground transition-colors"
            >
              Live Demo
            </a>
            <a
              href="https://github.com/elitan/frost"
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2 hover:text-foreground transition-colors"
            >
              <Github size={16} />
              <span>GitHub</span>
            </a>
          </div>
        </motion.div>

        <motion.div
          initial={{ opacity: 0 }}
          whileInView={{ opacity: 1 }}
          viewport={{ once: true }}
          transition={{ delay: 0.2 }}
          className="mt-12 pt-8 border-t border-border flex flex-col md:flex-row items-center justify-between gap-4 text-xs text-muted"
        >
          <span>Open source under MIT License</span>
          <span className="flex items-center gap-1.5">
            Built by{" "}
            <a
              href="https://x.com/elitasson"
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-foreground transition-colors"
            >
              Johan
            </a>{" "}
            in Sweden
            <svg
              width="14"
              height="10"
              viewBox="0 0 16 12"
              className="rounded-[2px] ml-0.5"
              role="img"
              aria-label="Swedish flag"
            >
              <rect width="16" height="12" fill="#006AA7" />
              <rect x="5" width="2" height="12" fill="#FECC00" />
              <rect y="5" width="16" height="2" fill="#FECC00" />
            </svg>
          </span>
        </motion.div>
      </div>
    </footer>
  );
}
