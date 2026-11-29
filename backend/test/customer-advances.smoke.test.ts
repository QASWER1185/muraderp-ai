import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { it } from "vitest";

it("posts full, partial and advance receipts, and applies advances without a second financial posting", async () => {
  const db = new PGlite({ extensions: { pg_trgm } });
  try {
    await db.exec(await readFile("../scripts/database-test-bootstrap.sql", "utf8"));
    const directory = "../supabase/migrations";
    for (const file of (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(directory + "/" + file, "utf8"));
    }
    await db.exec(await readFile("../supabase/tests/customer_advances.sql", "utf8"));
    await db.exec(await readFile("../supabase/tests/atomic_record_reversal.sql", "utf8"));
  } finally {
    await db.close();
  }
}, 60_000);
