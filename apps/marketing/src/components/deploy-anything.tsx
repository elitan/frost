"use client";

import { motion } from "framer-motion";
import { Box, Database, HardDrive, Layers, Lock, Server } from "lucide-react";
import { IconBox } from "./icon-box";

const deployables = [
  {
    icon: Box,
    title: "Any Docker Container",
    description:
      "If it has a Dockerfile, Frost builds and runs it. Configure via UI or frost.yaml.",
  },
  {
    icon: Database,
    title: "Managed Databases",
    description:
      "Postgres with scale-to-zero and automated S3 backups, plus MySQL, MongoDB, and Redis templates.",
  },
  {
    icon: HardDrive,
    title: "Managed Object Storage",
    description:
      "Built-in S3-compatible buckets and scoped access keys without managing a separate console.",
  },
  {
    icon: Layers,
    title: "Multi-Service Projects",
    description:
      "Frontend, API, workers, and public TCP ports—all connected over a private Docker network.",
  },
  {
    icon: Lock,
    title: "Private Registries",
    description:
      "Pull prebuilt images from GHCR, Docker Hub, or any custom container registry.",
  },
  {
    icon: Server,
    title: "Long-Running Jobs & Volumes",
    description:
      "Workers, queues, and persistent volumes with CPU/memory limits and no serverless timeouts.",
  },
];

export function DeployAnything() {
  return (
    <section id="features" className="pt-24 pb-8 px-6 relative scroll-mt-20">
      <div
        className="absolute inset-0 pointer-events-none"
        style={{
          background:
            "radial-gradient(ellipse 60% 40% at 50% 50%, rgba(var(--color-accent-rgb),0.04), transparent)",
        }}
      />

      <div className="max-w-4xl mx-auto relative">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          className="text-center mb-16"
        >
          <span className="text-sm uppercase tracking-widest text-accent mb-4 block">
            Flexible
          </span>
          <h2 className="text-3xl md:text-4xl font-bold mb-4">
            Deploy anything
          </h2>
          <p className="text-muted-foreground">
            Docker-native. No Kubernetes, no vendor lock-in. Your code, your
            server.
          </p>
        </motion.div>

        <div className="grid md:grid-cols-2 gap-x-12 gap-y-8">
          {deployables.map((item, i) => (
            <motion.div
              key={item.title}
              initial={{ opacity: 0, y: 20 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ delay: i * 0.05 }}
              className="flex items-start gap-4"
            >
              <IconBox icon={item.icon} size="md" className="shrink-0" />
              <div>
                <h3 className="font-medium mb-1">{item.title}</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">
                  {item.description}
                </p>
              </div>
            </motion.div>
          ))}
        </div>
      </div>
    </section>
  );
}
