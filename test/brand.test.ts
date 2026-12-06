import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { BRAND_FIELD_MAX_CHARS, BrandStore, type BrandProfile } from "../src/brand/store";
import { MIGRATIONS, runMigrations } from "../src/db/migrations";

let n = 0;
const stub = () => env.CEPOT.getByName(`brand-test-${n++}`);
const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);

const EMPTY: BrandProfile = {
  story: "",
  voice: "",
  audience: "",
  offers: "",
  pillars: "",
  wordsUse: "",
  wordsAvoid: "",
  voiceId: "",
  voiceStyle: "",
  updatedAt: 0,
};

function withStore(fn: (store: BrandStore, setNow: (at: number) => void) => void): Promise<void> {
  return runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
    let now = NOW;
    fn(new BrandStore(state.storage.sql, () => now), (at) => (now = at));
  });
}

describe("BrandStore", () => {
  it("starts empty", () =>
    withStore((store) => {
      expect(store.isEmpty()).toBe(true);
      expect(store.get()).toEqual(EMPTY);
    }));

  it("trims the fields it is given and records when it was updated", () =>
    withStore((store) => {
      expect(store.update({ story: "  Mulai dari nol  ", voice: "Hangat" })).toEqual({
        ...EMPTY,
        story: "Mulai dari nol",
        voice: "Hangat",
        updatedAt: NOW,
      });
      expect(store.isEmpty()).toBe(false);
    }));

  it("keeps fields that are absent from the patch", () =>
    withStore((store, setNow) => {
      store.update({ story: "Mulai dari nol", voice: "Hangat" });
      setNow(NOW + 1000);
      expect(store.update({ audience: "Ibu-ibu" })).toEqual({
        ...EMPTY,
        story: "Mulai dari nol",
        voice: "Hangat",
        audience: "Ibu-ibu",
        updatedAt: NOW + 1000,
      });
    }));

  it("caps a long field", () =>
    withStore((store) => {
      expect(store.update({ story: "x".repeat(3000) }).story).toHaveLength(BRAND_FIELD_MAX_CHARS);
    }));
});

describe("migration v4", () => {
  it("brings the schema to version 5 and is idempotent", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      expect(runMigrations(state.storage)).toBe(7);
      expect(runMigrations(state.storage)).toBe(7);
    });
  });

  it("creates brand_profile when upgrading from version 3", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      state.storage.sql.exec("DROP TABLE brand_profile");
      state.storage.sql.exec("DROP TABLE IF EXISTS usage_models");
      state.storage.sql.exec("DROP TABLE IF EXISTS content_items");
      for (const t of ["payments", "payment_stages", "traveller_checklist", "travellers", "bookings"]) {
        state.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
      }
      state.storage.sql.exec("UPDATE schema_version SET version = 3");
      expect(runMigrations(state.storage, MIGRATIONS.slice(0, 3))).toBe(3);
      expect(runMigrations(state.storage)).toBe(7);
      expect(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'brand_profile'").one().n,
      ).toBe(1);
    });
  });
});
