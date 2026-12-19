import fs from "node:fs";
import path from "node:path";

import {
  restoreDatabaseSnapshot,
  verifySnapshotChecksum,
  type DatabaseSnapshot,
} from "@/lib/db/backup";
import { ensureDbReady } from "@/lib/db/bootstrap";
import { createDbClient } from "@/lib/db/client";

async function main() {
  const inArgIndex = process.argv.indexOf("--in");
  const inArg = inArgIndex >= 0 ? process.argv[inArgIndex + 1] : process.argv[2];
  if (!inArg) {
    console.error("Usage: npm run db:restore -- --in <snapshot.json>");
    process.exit(2);
  }

  const inPath = path.resolve(process.cwd(), inArg);
  const raw = fs.readFileSync(inPath, "utf8");
  const snapshot = JSON.parse(raw) as DatabaseSnapshot;

  if (!verifySnapshotChecksum(snapshot)) {
    console.error("[xcura:restore] Snapshot checksum verification failed.");
    process.exit(1);
  }

  const db = createDbClient();
  try {
    await ensureDbReady(db, { seedIfEmpty: false });
    const summary = await restoreDatabaseSnapshot(db, snapshot);
    console.log(
      JSON.stringify(
        {
          status: "ok",
          input: inPath,
          ...summary,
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
  console.error("[xcura:restore] failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
