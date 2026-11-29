import { DeployAnything } from "@/components/deploy-anything";
import { FaqSection } from "@/components/faq-section";
import { Footer } from "@/components/footer";
import { Hero } from "@/components/hero";
import { Install } from "@/components/install";
import { OpenSourceSection } from "@/components/open-source-section";
import { PricingSection } from "@/components/pricing-section";
import { TechScroll } from "@/components/tech-scroll";
import { WhatYouGet } from "@/components/what-you-get";

export default function Home() {
  return (
    <main>
      <Hero />
      <PricingSection />
      <DeployAnything />
      <TechScroll />
      <WhatYouGet />
      <FaqSection />
      <OpenSourceSection />
      <Install />
      <Footer />
    </main>
  );
}
