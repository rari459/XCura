import { createDbClient } from "./client";
import { runMigrations } from "./migrations";

async function main(): Promise<void> {
  const db = createDbClient();
  try {
    const result = await runMigrations(db);
    process.stdout.write(
      JSON.stringify({
        engine: db.engine,
        applied: result.applied,
        skipped: result.skipped,
      }) + "\n",
    );
  } finally {
    await db.close();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : "Migration failed";
  process.stderr.write(`Migration error: ${message}\n`);
  process.exitCode = 1;
});
