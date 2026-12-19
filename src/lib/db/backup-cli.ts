import fs from "node:fs";
import path from "node:path";

import { exportDatabaseSnapshot } from "@/lib/db/backup";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { createDbClient } from "@/lib/db/client";

async function main() {
  const outArgIndex = process.argv.indexOf("--out");
  const outPath =
    outArgIndex >= 0 && process.argv[outArgIndex + 1]
      ? path.resolve(process.cwd(), process.argv[outArgIndex + 1]!)
      : path.resolve(
          process.cwd(),
          "backups",
          `xcura-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
        );

  const db = createDbClient();
  try {
    await ensureDbReady(db, { seedIfEmpty: false });
    const snapshot = await exportDatabaseSnapshot(db);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    const totalRows = Object.values(snapshot.row_counts).reduce((a, b) => a + b, 0);
    console.log(
      JSON.stringify(
        {
          status: "ok",
          output: outPath,
          schema_version: snapshot.schema_version,
          total_rows: totalRows,
          sha256: snapshot.sha256,
        },
        null,
        2,
      ),
    );
  } finally {
    await db.close();
  }
}

void main().catch((err: unknown) => {
  console.error("[xcura:backup] failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
