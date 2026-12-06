import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { BookingStore } from "../src/customer/store";
import { loadPack } from "../src/packs/registry";
import { MIGRATIONS, runMigrations } from "../src/db/migrations";

let n = 0;
const stub = () => env.CEPOT.getByName(`customer-store-test-${n++}`);
const NOW = Date.UTC(2026, 11, 5, 10, 0, 0);
const PACK = loadPack("umroh-consultant");

function withStore(fn: (store: BookingStore, setNow: (at: number) => void) => void): Promise<void> {
  return runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
    runMigrations(state.storage);
    let now = NOW;
    fn(new BookingStore(state.storage.sql, PACK, () => now), (at) => (now = at));
  });
}

describe("BookingStore", () => {
  it("seeds the checklist per traveller and the stages from the pack", () =>
    withStore((store) => {
      const id = store.addBooking({
        nickname: "Kel. Bu A",
        package: "Umroh Plus",
        agreedTotal: 10_000_000,
        departureDate: "2027-03-15",
        travellers: [{ nickname: "Bu A", relation: "jamaah" }, { nickname: "Anak A" }],
      });

      const detail = store.get(id)!;
      expect(detail.booking).toMatchObject({
        nickname: "Kel. Bu A",
        package: "Umroh Plus",
        agreedTotal: 10_000_000,
        departureDate: "2027-03-15",
        status: "active",
      });
      expect(detail.travellers).toHaveLength(2);
      for (const traveller of detail.travellers) {
        expect(traveller.checklist).toHaveLength(PACK.checklist.length);
        expect(traveller.checklist.every((item) => item.status === "missing")).toBe(true);
      }
      expect(detail.stages).toHaveLength(PACK.paymentStages.length);
      const dp = detail.stages.find((stage) => stage.key === "dp")!;
      const final = detail.stages.find((stage) => stage.key === "pelunasan")!;
      expect(dp.dueDate).toBeNull();
      expect(final.dueDate).toBe("2027-02-13");
      expect(detail.payments).toEqual([]);
    }));

  it("returns null for a missing booking", () =>
    withStore((store) => {
      expect(store.get(999)).toBeNull();
    }));

  it("recalculates the final stage when the departure date changes", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1, departureDate: "2027-03-15" });
      store.updateBooking(id, { departureDate: "2027-04-15" });
      const final = store.get(id)!.stages.find((stage) => stage.key === "pelunasan")!;
      expect(final.dueDate).toBe("2027-03-16");
    }));

  it("recalculates the final stage from the stored rule after a pack switch", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1, departureDate: "2027-03-15" });
      store.setPack(loadPack("general"));
      store.updateBooking(id, { departureDate: "2027-04-15" });
      const final = store.get(id)!.stages.find((stage) => stage.key === "pelunasan")!;
      expect(final.dueDate).toBe("2027-03-16");
    }));

  it("uses the WIB day, not the UTC day, for list windows", () =>
    withStore((store, setNow) => {
      setNow(Date.UTC(2026, 11, 5, 20, 0, 0));
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1, departureDate: "2026-12-06" });
      expect(store.list({ departingWithinDays: 0 }).map((s) => s.booking.id)).toEqual([id]);
    }));

  it("keeps a manually overridden stage date when the departure date changes", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1, departureDate: "2027-03-15" });
      store.updateBooking(id, { stageDueDates: { pelunasan: "2027-01-01" } });
      store.updateBooking(id, { departureDate: "2027-04-15" });
      const final = store.get(id)!.stages.find((stage) => stage.key === "pelunasan")!;
      expect(final.dueDate).toBe("2027-01-01");
      expect(final.isOverride).toBe(true);
    }));

  it("flips lunas only when payments reach the agreed total", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 10_000_000, departureDate: "2027-03-15" });
      expect(store.isLunas(id)).toBe(false);
      store.recordPayment(id, { amount: 4_000_000, datePaid: "2026-12-01" });
      expect(store.isLunas(id)).toBe(false);
      store.recordPayment(id, { amount: 6_000_000, datePaid: "2026-12-02", note: "pelunasan" });
      expect(store.isLunas(id)).toBe(true);
    }));

  it("treats an exact total as lunas", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 5_000_000, departureDate: "2027-03-15" });
      store.recordPayment(id, { amount: 5_000_000, datePaid: "2026-12-01" });
      expect(store.isLunas(id)).toBe(true);
    }));

  it("lists bookings and filters by status, lunas and missing documents", () =>
    withStore((store) => {
      const a = store.addBooking({
        nickname: "A",
        package: "P",
        agreedTotal: 1_000,
        departureDate: "2027-03-15",
        travellers: [{ nickname: "A1" }],
      });
      const b = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1_000, departureDate: "2027-03-20", status: "done" });
      store.recordPayment(a, { amount: 1_000, datePaid: "2026-12-01" });

      expect(store.list({}).map((s) => s.booking.id)).toEqual([a, b]);
      expect(store.list({ status: "active" }).map((s) => s.booking.id)).toEqual([a]);
      expect(store.list({ status: "done" }).map((s) => s.booking.id)).toEqual([b]);
      expect(store.list({ notLunas: true }).map((s) => s.booking.id)).toEqual([b]);
      expect(store.list({ documentsMissing: true }).map((s) => s.booking.id)).toEqual([a]);

      const summaryA = store.list({}).find((s) => s.booking.id === a)!;
      expect(summaryA.lunas).toBe(true);
      expect(summaryA.missingDocuments).toBe(PACK.checklist.length);
    }));

  it("filters by departure and payment-stage due windows", () =>
    withStore((store) => {
      const soon = store.addBooking({ nickname: "Soon", package: "P", agreedTotal: 1, departureDate: "2026-12-20" });
      const far = store.addBooking({ nickname: "Far", package: "P", agreedTotal: 1, departureDate: "2027-12-01" });

      expect(store.list({ departingWithinDays: 30 }).map((s) => s.booking.id)).toEqual([soon]);
      expect(store.list({ stageDueWithinDays: 30 }).map((s) => s.booking.id)).toEqual([soon]);
      expect(store.list({ departingWithinDays: 400 }).map((s) => s.booking.id)).toEqual([soon, far]);
    }));

  it("adds a traveller with a seeded checklist and removes it", () =>
    withStore((store) => {
      const id = store.addBooking({ nickname: "B", package: "P", agreedTotal: 1, departureDate: "2027-03-15" });
      const travellerId = store.addTraveller(id, { nickname: "Baru", relation: "mahram" });
      expect(store.get(id)!.travellers.find((t) => t.id === travellerId)!.checklist).toHaveLength(PACK.checklist.length);

      store.removeTraveller(travellerId);
      expect(store.get(id)!.travellers.find((t) => t.id === travellerId)).toBeUndefined();
    }));

  it("updates a traveller and a checklist item, bumping updated_at", () =>
    withStore((store, setNow) => {
      const id = store.addBooking({
        nickname: "B",
        package: "P",
        agreedTotal: 1,
        departureDate: "2027-03-15",
        travellers: [{ nickname: "X" }],
      });
      const traveller = store.get(id)!.travellers[0]!;
      setNow(NOW + 1000);
      store.updateTraveller(traveller.id, { nickname: "Y", notes: "catatan" });

      setNow(NOW + 2000);
      store.setChecklistItem(traveller.checklist[0]!.id, "received", "2027-01-10");

      const after = store.get(id)!;
      expect(after.travellers[0]).toMatchObject({ nickname: "Y", notes: "catatan", updatedAt: NOW + 1000 });
      expect(after.travellers[0]!.checklist[0]).toMatchObject({ status: "received", dueDate: "2027-01-10", updatedAt: NOW + 2000 });
    }));

  it("deletes a booking with its travellers, stages and payments", () =>
    withStore((store) => {
      const id = store.addBooking({
        nickname: "B",
        package: "P",
        agreedTotal: 1,
        departureDate: "2027-03-15",
        travellers: [{ nickname: "X" }],
      });
      store.recordPayment(id, { amount: 1, datePaid: "2026-12-01" });
      store.deleteBooking(id);
      expect(store.get(id)).toBeNull();
      expect(store.isLunas(id)).toBe(false);
    }));
});

describe("migration v7", () => {
  it("brings the schema to version 7 and creates the customer tables", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      expect(runMigrations(state.storage)).toBe(7);
      expect(runMigrations(state.storage)).toBe(7);
      for (const table of ["bookings", "travellers", "traveller_checklist", "payment_stages", "payments"]) {
        expect(
          state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?", table).one().n,
        ).toBe(1);
      }
      const stageColumns = state.storage.sql
        .exec<{ name: string }>("PRAGMA table_info(payment_stages)")
        .toArray()
        .map((c) => c.name);
      expect(stageColumns).toContain("days_before_departure");
    });
  });

  it("adds the customer tables when upgrading from version 6", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      for (const table of ["payments", "payment_stages", "traveller_checklist", "travellers", "bookings"]) {
        state.storage.sql.exec(`DROP TABLE IF EXISTS ${table}`);
      }
      state.storage.sql.exec("UPDATE schema_version SET version = 6");
      expect(runMigrations(state.storage, MIGRATIONS.slice(0, 6))).toBe(6);
      expect(runMigrations(state.storage)).toBe(7);
      expect(
        state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'bookings'").one().n,
      ).toBe(1);
    });
  });
});