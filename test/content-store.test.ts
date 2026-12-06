import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { ContentItemStore } from "../src/content/store";
import type { ContentItem } from "../src/content/types";
import { MIGRATIONS, runMigrations } from "../src/db/migrations";

let n = 0;
const stub = () => env.CEPOT.getByName(`content-store-test-${n++}`);
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);

function withStore(fn: (store: ContentItemStore, setNow: (at: number) => void) => void): Promise<void> {
  return runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
    runMigrations(state.storage);
    let now = NOW;
    fn(new ContentItemStore(state.storage.sql, () => now), (at) => (now = at));
  });
}

describe("ContentItemStore", () => {
  it("inserts an item with defaults and reads it back", () =>
    withStore((store) => {
      const id = store.insert({ chatId: 42, format: "carousel", angle: "storytelling" });
      expect(id).toBeGreaterThan(0);
      expect(store.get(id)).toEqual({
        id,
        chatId: 42,
        format: "carousel",
        angle: "storytelling",
        pillar: "",
        draft: "",
        status: "idea",
        scheduledDate: null,
        createdAt: NOW,
        updatedAt: NOW,
      });
    }));

  it("keeps the fields it is given on insert", () =>
    withStore((store) => {
      const id = store.insert({
        chatId: 7,
        format: "video",
        angle: "hard-sell",
        pillar: "Produk",
        draft: "Tiga alasan",
        status: "draft",
        scheduledDate: "2026-12-10",
      });
      const item = store.get(id);
      expect(item).toMatchObject({
        chatId: 7,
        format: "video",
        angle: "hard-sell",
        pillar: "Produk",
        draft: "Tiga alasan",
        status: "draft",
        scheduledDate: "2026-12-10",
      });
    }));

  it("returns null for a missing id", () =>
    withStore((store) => {
      expect(store.get(999)).toBeNull();
    }));

  it("lists items for a chat and filters by status", () =>
    withStore((store) => {
      const a = store.insert({ chatId: 1, format: "single", angle: "soft-sell", status: "idea" });
      store.insert({ chatId: 1, format: "single", angle: "soft-sell", status: "posted" });
      store.insert({ chatId: 2, format: "single", angle: "soft-sell", status: "idea" });

      expect(store.list({ chatId: 1 }).map((i) => i.id)).toEqual([a, a + 1]);
      expect(store.list({ chatId: 1, status: "idea" }).map((i) => i.id)).toEqual([a]);
      expect(store.list({ chatId: 2 }).map((i) => i.id)).toEqual([a + 2]);
    }));

  it("filters by scheduled date range (from/to inclusive)", () =>
    withStore((store) => {
      const early = store.insert({ chatId: 1, format: "single", angle: "soft-sell", status: "scheduled", scheduledDate: "2026-12-01" });
      const mid = store.insert({ chatId: 1, format: "single", angle: "soft-sell", status: "scheduled", scheduledDate: "2026-12-05" });
      const late = store.insert({ chatId: 1, format: "single", angle: "soft-sell", status: "scheduled", scheduledDate: "2026-12-09" });

      expect(store.list({ chatId: 1, from: "2026-12-02", to: "2026-12-06" }).map((i) => i.id)).toEqual([mid]);
      expect(store.list({ chatId: 1, from: "2026-12-05" }).map((i) => i.id)).toEqual([mid, late]);
      expect(store.list({ chatId: 1, to: "2026-12-01" }).map((i) => i.id)).toEqual([early]);
    }));

  it("updates fields and bumps updated_at", () =>
    withStore((store, setNow) => {
      const id = store.insert({ chatId: 1, format: "single", angle: "soft-sell", draft: "awal" });
      setNow(NOW + 5000);
      store.update(id, { draft: "baru", status: "draft", pillar: "Testimoni" });
      expect(store.get(id)).toMatchObject({
        draft: "baru",
        status: "draft",
        pillar: "Testimoni",
        format: "single",
        angle: "soft-sell",
        createdAt: NOW,
        updatedAt: NOW + 5000,
      });
    }));

  it("transitions schedule then markPosted", () =>
    withStore((store, setNow) => {
      const id = store.insert({ chatId: 1, format: "carousel", angle: "storytelling" });

      setNow(NOW + 1000);
      store.schedule(id, "2026-12-12");
      expect(store.get(id)).toMatchObject({ status: "scheduled", scheduledDate: "2026-12-12", updatedAt: NOW + 1000 });

      setNow(NOW + 2000);
      store.markPosted(id);
      const posted = store.get(id);
      expect(posted).toMatchObject({ status: "posted", scheduledDate: "2026-12-12", updatedAt: NOW + 2000 });
    }));

  it("removes an item", () =>
    withStore((store) => {
      const id = store.insert({ chatId: 1, format: "single", angle: "soft-sell" });
      store.remove(id);
      expect(store.get(id)).toBeNull();
    }));

  it("keeps each chat's items separate", () =>
    withStore((store) => {
      const a = store.insert({ chatId: 1, format: "single", angle: "soft-sell" });
      store.insert({ chatId: 2, format: "single", angle: "soft-sell" });
      const other: ContentItem | null = store.get(a);
      expect(other?.chatId).toBe(1);
    }));
});

describe("migration v6", () => {
  it("brings the schema to version 6 and creates content_items", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      expect(runMigrations(state.storage)).toBe(7);
      expect(runMigrations(state.storage)).toBe(7);
      expect(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'content_items'").one().n,
      ).toBe(1);
    });
  });

  it("adds content_items when upgrading from version 5", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      state.storage.sql.exec("DROP TABLE content_items");
      for (const t of ["payments", "payment_stages", "traveller_checklist", "travellers", "bookings"]) {
        state.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      state.storage.sql.exec("UPDATE schema_version SET version = 5");
      expect(runMigrations(state.storage, MIGRATIONS.slice(0, 5))).toBe(5);
      expect(runMigrations(state.storage)).toBe(7);
      expect(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'content_items'").one().n,
      ).toBe(1);
    });
  });
});