import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { MIGRATIONS, runMigrations } from "../src/db/migrations";

let n = 0;
const stub = () => env.CEPOT.getByName(`migrations-test-${n++}`);

function ids(state: DurableObjectState, query: string, ...args: SqlStorageValue[]): number[] {
  return state.storage.sql
    .exec<{ rowid: number }>(query, ...args)
    .toArray()
    .map((r) => Number(r.rowid));
}

function insertMessage(state: DurableObjectState, updateId: number, text: string): number {
  state.storage.sql.exec(
    "INSERT INTO messages (chat_id, role, text, update_id, created_at) VALUES (1, 'user', ?, ?, 0)",
    text,
    updateId,
  );
  return Number(state.storage.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id);
}

/** Puts the DO storage back to a pristine, unmigrated state (the constructor already migrated it). */
function resetToUnmigrated(state: DurableObjectState) {
  const sql = state.storage.sql;
  for (const t of ["messages_fts", "memories_fts"]) sql.exec(`DROP TABLE IF EXISTS ${t}`);
  for (const t of ["payments", "payment_stages", "traveller_checklist", "travellers", "bookings", "brand_profile", "content_items", "pending_interactions", "turn_runs", "summaries", "memories", "usage_models", "usage_daily", "settings", "messages", "processed_updates"]) {
    sql.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  sql.exec("UPDATE schema_version SET version = 0");
}

describe("migration v2", () => {
  it("brings the schema to version 7 and is idempotent", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      expect(runMigrations(state.storage)).toBe(7);
      expect(runMigrations(state.storage)).toBe(7);
    });
  });

  it("indexes messages inserted after migrating", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const id = insertMessage(state, 1, "tolong cek paspor Bu A");
      expect(ids(state, "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'paspor'")).toEqual([id]);
    });
  });

  it("indexes messages that already existed at version 1 when upgrading", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      resetToUnmigrated(state);
      expect(runMigrations(state.storage, [MIGRATIONS[0]!])).toBe(1);
      const id = insertMessage(state, 1, "paspor Bu A");
      expect(runMigrations(state.storage)).toBe(7);
      expect(ids(state, "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'paspor'")).toEqual([id]);
    });
  });

  it("keeps messages_fts in sync when a message is deleted", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const id = insertMessage(state, 1, "paspor Bu A");
      state.storage.sql.exec("DELETE FROM messages WHERE id = ?", id);
      expect(ids(state, "SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'paspor'")).toEqual([]);
    });
  });

  it("keeps memories_fts in sync on insert and update", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const sql = state.storage.sql;
      sql.exec("INSERT INTO memories (scope, kind, text, created_at, updated_at) VALUES ('u', 'fact', 'suka kopi', 0, 0)");
      const id = Number(sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id").one().id);
      expect(ids(state, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'kopi'")).toEqual([id]);
      sql.exec("UPDATE memories SET text = 'suka teh' WHERE id = ?", id);
      expect(ids(state, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'kopi'")).toEqual([]);
      expect(ids(state, "SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'teh'")).toEqual([id]);
    });
  });
});
