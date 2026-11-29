"use client";

import { motion } from "framer-motion";
import { ChevronDown } from "lucide-react";

const faqs = [
  {
    question: "Does Frost require Kubernetes?",
    answer:
      "No. Frost runs directly on Docker and SQLite on a single Linux VPS. Every service is a standard Docker container on a project network, so you can always inspect containers, volumes, and logs directly over SSH.",
  },
  {
    question: "What happens if Frost itself goes down?",
    answer:
      "Your deployed app containers and reverse proxy continue running independently. Restarting or upgrading Frost does not take down your production services.",
  },
  {
    question: "How are backups and updates handled?",
    answer:
      "Frost automatically snapshots its own SQLite database daily and before migrations, with optional offsite S3 uploads alongside automated Postgres S3 backups. Updates are a single command with built-in health checks and automatic rollback.",
  },
  {
    question: "What server specs do I need?",
    answer:
      "Any Linux VPS with Docker works (Ubuntu 20.04+ recommended). A ~$4/mo server with 2 vCPU and 4 GB RAM easily runs Frost alongside multiple apps and Postgres—especially with scale-to-zero enabled for idle services.",
  },
  {
    question: "How does AI-agent setup work?",
    answer:
      "Give your coding agent (Claude Code, Cursor, Codex, etc.) https://frost.build/install.md. It walks the agent through provisioning, installing Frost, and using the REST API to deploy services and read build logs.",
  },
];

export function FaqSection() {
  return (
    <section id="faq" className="py-24 px-6 scroll-mt-20">
      <div className="max-w-3xl mx-auto">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="text-center mb-12"
        >
          <span className="text-sm uppercase tracking-widest text-muted-foreground mb-4 block">
            FAQ
          </span>
          <h2 className="text-3xl md:text-4xl font-bold mb-4">
            Common questions
          </h2>
          <p className="text-muted-foreground">
            Simple architecture, zero lock-in.
          </p>
        </motion.div>

        <div className="space-y-3">
          {faqs.map((faq, i) => (
            <motion.details
              key={faq.question}
              initial={{ opacity: 0, y: 12 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: i * 0.04 }}
              className="group rounded-xl border border-white/[0.08] bg-[#141414] px-5 py-4 transition-colors hover:border-white/[0.14]"
            >
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-sm font-medium text-white/90 [&::-webkit-details-marker]:hidden">
                <span>{faq.question}</span>
                <ChevronDown
                  size={16}
                  className="shrink-0 text-white/40 transition-transform duration-200 group-open:rotate-180"
                />
              </summary>
              <p className="mt-3 text-sm text-muted-foreground leading-relaxed">
                {faq.answer}
              </p>
            </motion.details>
          ))}
        </div>
      </div>
    </section>
  );
}
