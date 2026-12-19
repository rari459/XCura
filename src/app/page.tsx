import { loadConfig, toPublicConfig } from "@/lib/config";

export default function HomePage() {
  const publicConfig = toPublicConfig(loadConfig());

  return (
    <main>
      <header style={{ borderBottom: "1px solid var(--border)", paddingBottom: "1rem" }}>
        <h1 style={{ margin: 0, fontSize: "1.75rem", letterSpacing: "-0.02em" }}>xcura</h1>
        <p style={{ margin: "0.25rem 0 0", color: "var(--muted)" }}>
          Mobile-first CS fundamentals, applied systems, and frontier discovery.
        </p>
      </header>
      <section style={{ marginTop: "1.5rem" }}>
        <p>
          Standalone v1.1 scaffold active. Daily feed cap: {publicConfig.daily_feed_max} unique
          items ({Math.round(publicConfig.cs_share * 100)}% CS,{" "}
          {Math.round(publicConfig.reinforcement_share * 100)}% reinforcement).
        </p>
      </section>
    </main>
  );
}
