# M4a — Customer Records Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add customer records — bookings with travellers, a per-traveller document checklist, payment stages and payments — plus the tools and `/bookings`, so the owner can track each customer's documents, payments and departure.

**Architecture:** New tables (migration v7) with a `BookingStore` that seeds checklist items and payment stages from the active pack's templates; booking tools in `buildTools`; a `/bookings` command. Lunas = sum of payments ≥ agreed total. The core stays business-type agnostic; the pack supplies the checklist/stages. Customers never talk to Cepot (records are owner-only data).

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects (SQLite `SqlStorage`), Vercel AI SDK v7, Vitest (Workers runtime).

**Spec:** `docs/superpowers/specs/2026-12-02-cepot-design.md` §5.5 (pack templates), §5.6 (`/bookings`), §6 (M4), §7 (data + tools tables). Split: M4b (tasks, reminders, morning brief) is a follow-up.

## Global Constraints

- Exact versions; Node ≥ 22.12.
- Nicknames only — no full names, ID numbers, phone numbers, addresses; documents tracked by status.
- Customer facts come only from tools; never invented.
- `delete_booking` and `remove_traveller` are owner-only.
- Migrations additive; copy bilingual via `escapeHtml`; no secret leak.
- Payment stage due dates recalculate when departure changes, unless the owner overrode that stage's date.

## Review Focus

- A booking with travellers seeds the checklist (per traveller) and stages (DP at booking, final = departure − 30) from the pack. (Task 1.)
- Changing the departure date recalculates the final-payment due date; an overridden stage keeps its manual date. (Task 1/2.)
- Lunas flips true only when payments sum ≥ agreed total. (Task 2.)
- `list_bookings` filters (not lunas, documents missing, stage due within N, departing within N) return the right rows. (Task 2.)
- A helper's `delete_booking`/`remove_traveller` is refused; the owner's succeeds. (Task 2.)

---

### Task 1: Migrations v7 and `BookingStore`

**Files:**
- Modify: `src/db/migrations.ts` (migration v7)
- Create: `src/customer/types.ts`, `src/customer/store.ts`
- Test: `test/customer-store.test.ts`, `test/migrations.test.ts`

**Interfaces:**
- Types: `BookingStatus = "active" | "done" | "cancelled"`; `ChecklistStatus = "missing" | "received" | "expires"`; `Booking`, `Traveller`, `ChecklistItem`, `PaymentStage`, `Payment`, `BookingDetail`.
- `class BookingStore { addBooking(input): number; get(id): BookingDetail | null; list(filter): BookingSummary[]; updateBooking(id, patch): void; addTraveller(bookingId, input): number; updateTraveller(id, patch): void; removeTraveller(id): void; setChecklistItem(id, status, dueDate?): void; recordPayment(bookingId, input): number; deleteBooking(id): void; isLunas(id): boolean }`.
- Migration v7 tables: `bookings`, `travellers`, `traveller_checklist`, `payment_stages`, `payments` (columns per spec §7). `addBooking` seeds `traveller_checklist` from `pack.checklist` and `payment_stages` from `pack.paymentStages` (DP `at_booking`; final `departure − daysBeforeDeparture`).

- [ ] **Step 1: Write failing tests** — addBooking seeds checklist+stages; get returns detail; updateBooking departure recalculates final stage (unless overridden); recordPayment + isLunas; list filters; remove/delete; migration version 7.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- customer-store migrations`.

- [ ] **Step 3: Implement** migration + store (camelCase↔snake_case; `updated_at` on writes).

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: customer records store (bookings, travellers, checklist, payments)`.

---

### Task 2: Booking tools

**Files:**
- Modify: `src/agent/tools.ts` (ToolContext gains `bookings: BookingStore`, `pack`; tools), `src/agent/cepot-agent.ts` (construct store)
- Test: `test/tools.test.ts`

**Interfaces:**
- Tools: `add_booking`, `update_booking`, `add_traveller`, `update_traveller`, `set_checklist_item`, `record_payment`, `list_bookings` (filters), `booking_detail`, `delete_booking` (owner-only), `remove_traveller` (owner-only). Numbers via `z.coerce.number()`; not-found → `{ok:false,error}`.

- [ ] **Step 1: Write failing tests** — each tool success + not-found; owner-only delete/remove; lunas boundary.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- tools`.

- [ ] **Step 3: Implement** the tools + wire the store.

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: booking tools`.

---

### Task 3: `/bookings` command

**Files:**
- Modify: `src/agent/commands.ts` (`bookingsCommand`, `case "bookings"`), `src/agent/copy.ts` (copy both dicts + help)
- Test: `test/commands.test.ts`

**Interfaces:**
- `/bookings` lists active bookings: nickname, package, departure, lunas status, missing-document count. Empty → `bookingsEmpty`.

- [ ] **Step 1: Write failing tests** — active bookings listed with lunas + missing docs; empty → `bookingsEmpty`; English copy.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- commands`.

- [ ] **Step 3: Implement** command + copy + help.

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: /bookings command`.

---

### Task 4: README and acceptance

**Files:**
- Modify: `README.md`; Create: `docs/spike/2026-12-m4a-acceptance.md`

- [ ] **Step 1: README** — move customer records into **Today**; note M4b (reminders/brief) under Next.
- [ ] **Step 2: Acceptance checklist** — the five Review Focus checks.
- [ ] **Step 3: Commit** — `docs: m4a README and acceptance`.

---

## Self-Review

- **Spec coverage:** store (T1), tools (T2), `/bookings` (T3), docs (T4). Tasks/reminders/morning brief are M4b.
- **Type consistency:** `BookingStore`/`BookingDetail`/`ChecklistStatus` used consistently; tool names match spec.
- **Review Focus:** each maps to a test in T1–T3.
- **Proportion:** signatures + assertions, no transcripts.