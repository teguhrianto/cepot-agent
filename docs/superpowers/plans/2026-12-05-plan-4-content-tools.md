# Plan 4 — Content Tools & Calendar Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a content pipeline — save ideas and drafts, list/update/schedule/mark-posted/delete them, a `/calendar` of this week's scheduled content, and draft inline buttons — so the pack's content skills produce stored, schedulable content.

**Architecture:** A new `content_items` table (migration v6) with a `ContentItemStore`, six content tools in the existing `buildTools`, a `/calendar` command, and draft buttons wired through the existing interaction/pending-interaction infra. The core stays business-type agnostic; the umroh pack's skills already shape the writing. No Google OAuth (the calendar is internal; the read-only iCalendar feed is M7).

**Tech Stack:** TypeScript, Cloudflare Workers + Durable Objects (SQLite `SqlStorage`), Vercel AI SDK v7, Vitest (Workers runtime).

**Spec:** `docs/superpowers/specs/2026-12-02-cepot-design.md` §5.5 (packs/skills), §5.6 (commands/buttons), §5.8 (calendar is internal; iCalendar is M7), and the content rows of §6 (milestones) / §7 (data + tools tables).

## Global Constraints

- Exact versions as in `package.json`; Node ≥ 22.12.
- The core stays business-type agnostic: no `umroh`/`jamaah`/`paket`/`pembayaran`/`keberangkatan` wording in `src/`. A test pins this for the general prompt.
- Copy is bilingual; `CEPOT_LANGUAGE` (default `en`) selects UI/command text; replies follow the user's language.
- Command/onboarding text is HTML built in `copy.ts` with `escapeHtml()`; model replies are Markdown.
- Secrets and Telegram file URLs never reach a model, log, or reply.
- `delete_content` is owner-only. Migrations are additive.
- Content dates are `YYYY-MM-DD` in the pack's timezone; "this week" is Monday–Sunday.

## Review Focus

- A draft message is sent → its buttons appear, and "Simpan ke kalender" schedules the right content id (not another item). (Task 4.)
- `/calendar` with no scheduled content → a clear empty message, not a blank reply. (Task 3.)
- `delete_content` by a helper → refused (owner-only); by the owner → removed. (Task 2.)
- A content item scheduled, then `mark_posted` → it leaves `/calendar` and shows as posted in `list_content`. (Task 2/3.)
- `save_idea` with a missing format/angle → a clear error, nothing stored. (Task 2.)

---

### Task 1: `content_items` table and `ContentItemStore`

**Files:**
- Modify: `src/db/migrations.ts` (add migration v6)
- Create: `src/content/types.ts`, `src/content/store.ts`
- Test: `test/content-store.test.ts`, `test/migrations.test.ts`

**Interfaces:**
- Produces: `type ContentFormat = "carousel" | "video" | "single"`; `type ContentAngle = "storytelling" | "soft-sell" | "hard-sell"`; `type ContentStatus = "idea" | "draft" | "scheduled" | "posted"`; `interface ContentItem { id: number; chatId: number; format: ContentFormat; angle: ContentAngle; pillar: string; draft: string; status: ContentStatus; scheduledDate: string | null; createdAt: number; updatedAt: number }`; `class ContentItemStore { insert(input: NewContentItem): number; get(id): ContentItem | null; list(opts: { chatId: number; status?: ContentStatus; from?: string; to?: string }): ContentItem[]; update(id, patch: ContentPatch): void; remove(id): void; markPosted(id): void; schedule(id, date: string): void }`.
- Migration v6: `content_items(id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, format TEXT NOT NULL, angle TEXT NOT NULL, pillar TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'idea', scheduled_date TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`.

- [ ] **Step 1: Write the failing tests** — insert/get/list (filter by status and date range), update, schedule+markPosted transitions, remove; migration version is 6.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- content-store migrations`.

- [ ] **Step 3: Implement** the migration and store (camelCase in TS, snake_case columns; `updated_at` set on every write).

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: content_items table and store`.

---

### Task 2: Content tools

**Files:**
- Modify: `src/agent/tools.ts` (ToolContext gains `content: ContentItemStore`; six tools)
- Modify: `src/agent/cepot-agent.ts` (construct `ContentItemStore`, pass to tools)
- Test: `test/tools.test.ts`

**Interfaces:**
- Consumes: `ContentItemStore` (Task 1).
- Produces: tools `save_idea({format, angle, pillar?, draft}) → {ok:true,id}`, `list_content({status?, from?, to?}) → {ok:true,items}`, `update_content({id, format?, angle?, pillar?, draft?}) → {ok:true}`, `schedule_content({id, date}) → {ok:true}`, `mark_posted({id}) → {ok:true}`, `delete_content({id}) → {ok:true}` (owner-only → `{ok:false,error}` for helpers). Numbers via `z.coerce.number()`. Missing id → `{ok:false,error}`.

- [ ] **Step 1: Write the failing tests** — each tool's success + not-found + (delete) owner-only; save_idea missing format → error, nothing stored.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- tools`.

- [ ] **Step 3: Implement** the six tools in `buildTools`, following the existing `get_brand_profile`/`update_brand_profile` pattern; owner-only check via `ctx.isOwner`.

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: content tools (save/list/update/schedule/mark_posted/delete)`.

---

### Task 3: `/calendar` command

**Files:**
- Modify: `src/agent/commands.ts` (add `calendarCommand`, `case "calendar"`)
- Modify: `src/agent/copy.ts` (calendar copy, both dicts; help line)
- Test: `test/commands.test.ts`

**Interfaces:**
- Consumes: `ContentItemStore`, `ctx.pack.meta.timezone`, `ctx.now`.
- Produces: `/calendar` lists items with `status = "scheduled"` and `scheduled_date` within the current Monday–Sunday week (pack timezone), one line each: `date — format · pillar — draft snippet`; empty → `calendarEmpty`.

- [ ] **Step 1: Write the failing tests** — a scheduled item this week appears; one next week does not; empty → `calendarEmpty`; English copy when `language: "en"`.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- commands`.

- [ ] **Step 3: Implement** `calendarCommand` (compute week bounds in the pack timezone) + copy + help.

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: /calendar for this week's scheduled content`.

---

### Task 4: Draft inline buttons

**Files:**
- Modify: `src/agent/cepot-agent.ts` (attach buttons when a turn created a content item; handle button payloads)
- Modify: `src/agent/commands.ts`/`tools.ts` if a small helper is needed
- Modify: `src/agent/copy.ts` (button labels + prompts, both dicts)
- Test: `test/agent.test.ts`

**Interfaces:**
- Consumes: `ContentItemStore`, the existing `pending_interactions` infra, `Interaction`.
- Produces: after a turn whose tool calls include `save_idea`, the sent message carries buttons `📅 Simpan ke kalender` (`schedule:<id>`), `✍️ Tulis ulang` (`rewrite:<id>`), `🌿 Lebih soft` (`softer:<id>`). `schedule:<id>` sets a pending interaction that captures the next user message as a `YYYY-MM-DD` date, then `schedule(id, date)` and confirms. `rewrite:<id>`/`softer:<id>` re-run the last user turn with an added instruction ("Tulis ulang dengan gaya berbeda." / "Buat lebih soft.").

- [ ] **Step 1: Write the failing tests** — a draft turn shows the three buttons with the created id; `schedule:<id>` asks for a date and schedules on the next message; `rewrite`/`softer` re-run; a non-draft turn shows no buttons.

- [ ] **Step 2: Run to verify FAIL** — `npm test -- agent`.

- [ ] **Step 3: Implement** button attachment (detect a `save_idea` call in the turn and its returned id) and the three payload handlers, reusing the pending-interaction pattern.

- [ ] **Step 4: Run to verify PASS** — focused, then `npm test` + `npm run typecheck`.

- [ ] **Step 5: Commit** — `feat: draft buttons (schedule, rewrite, softer)`.

---

### Task 5: README and acceptance

**Files:**
- Modify: `README.md`
- Create: `docs/spike/2026-12-plan-4-acceptance.md`

**Interfaces:** none (docs).

- [ ] **Step 1: Update README** — move content tools + `/calendar` into **Today**; remove them from **Next** (leave customer tracking and voice). Add `/calendar` and the content tools to the feature list.
- [ ] **Step 2: Create the acceptance checklist** — the five Review Focus checks plus "general pack prompt has no umroh wording".
- [ ] **Step 3: Commit** — `docs: plan 4 README and acceptance checklist`.

---

## Self-Review

- **Spec coverage:** table+store (T1), six tools (T2), `/calendar` (T3), draft buttons (T4), docs (T5). Content skills already ship (Plan 3). Customer tracking/bookings/checklists/payments remain M4 (not this plan). iCalendar feed is M7.
- **Type consistency:** `ContentItem`/`ContentStatus`/`ContentItemStore` used consistently; `CommandResult` unchanged; tool names match the spec table.
- **Review Focus:** each line maps to a test in T2–T4.
- **Proportion:** signatures + assertions, no transcripts.
- **No Google OAuth:** the calendar is internal; confirmed by spec §5.8.