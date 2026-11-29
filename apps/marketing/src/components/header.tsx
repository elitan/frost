"use client";

import { Github, Menu, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { FrostLogo } from "./frost-logo";

const navLinks = [
  { href: "/docs", label: "Docs", match: "/docs" },
  { href: "/api-reference", label: "API", match: "/api-reference" },
  { href: "/#features", label: "Features", match: null },
  { href: "/#faq", label: "FAQ", match: null },
  { href: "/#install", label: "Install", match: null },
];

export function Header({ stars }: { stars: number | null }) {
  const pathname = usePathname();
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const demoUrl =
    process.env.NEXT_PUBLIC_DEMO_URL || "https://demo.frost.build";

  useEffect(() => {
    function handleScroll() {
      setScrolled(window.scrollY > 20);
    }
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => window.removeEventListener("scroll", handleScroll);
  }, []);

  return (
    <header
      className={`fixed top-0 left-0 right-0 z-50 transition-all duration-300 ${
        scrolled || mobileMenuOpen
          ? "bg-background/90 backdrop-blur-xl border-b border-border"
          : "bg-transparent"
      }`}
    >
      <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between">
        <Link href="/" className="flex items-center gap-2">
          <FrostLogo size={28} />
          <span className="font-semibold text-lg">Frost</span>
        </Link>

        <nav className="hidden md:flex items-center gap-8 select-none">
          {navLinks.map((link) => {
            const isActive = link.match && pathname.startsWith(link.match);
            return (
              <Link
                key={link.href}
                href={link.href}
                className={cn(
                  "text-sm transition-colors relative",
                  isActive
                    ? "text-foreground"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {link.label}
                {isActive && (
                  <span className="absolute -bottom-1 left-0 right-0 h-px bg-foreground" />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="flex items-center gap-2">
          <a
            href={demoUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="hidden sm:inline-flex px-3 py-1.5 rounded-lg border border-border/50 hover:border-border bg-card/30 hover:bg-card/50 transition-all text-sm"
          >
            Live Demo
          </a>
          <a
            href="https://github.com/elitan/frost"
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Frost on GitHub"
            className="flex items-center gap-2.5 px-3 py-1.5 rounded-lg border border-border/50 hover:border-border bg-card/30 hover:bg-card/50 transition-all text-sm select-none"
          >
            <Github size={16} className="text-muted-foreground" />
            {stars !== null && (
              <span className="text-muted-foreground font-mono text-xs">
                {stars.toLocaleString()}
              </span>
            )}
          </a>
          <button
            type="button"
            onClick={() => setMobileMenuOpen((open) => !open)}
            aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
            aria-expanded={mobileMenuOpen}
            className="md:hidden inline-flex items-center justify-center p-2 rounded-lg border border-border/50 hover:border-border bg-card/30 hover:bg-card/50 text-muted-foreground hover:text-foreground transition-all"
          >
            {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
          </button>
        </div>
      </div>

      {mobileMenuOpen && (
        <nav className="md:hidden border-t border-border bg-background/95 backdrop-blur-xl px-6 py-4">
          <div className="flex flex-col gap-1">
            {navLinks.map((link) => {
              const isActive = link.match && pathname.startsWith(link.match);
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className={cn(
                    "py-2.5 text-sm transition-colors",
                    isActive
                      ? "text-foreground font-medium"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {link.label}
                </Link>
              );
            })}
            <a
              href={demoUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setMobileMenuOpen(false)}
              className="sm:hidden mt-2 pt-3 border-t border-border text-sm text-foreground font-medium"
            >
              Open Live Demo →
            </a>
          </div>
        </nav>
      )}
    </header>
  );
}
