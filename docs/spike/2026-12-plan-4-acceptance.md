# Plan 4 (Content Tools & Calendar) — Acceptance Checklist

Status: implemented (Tasks 1–3, 5). Draft inline buttons deferred to a follow-up (interaction model extension).

## Checks

1. **Content tools round-trip** — "simpan ide: carousel storytelling tentang Raudhah" → `save_idea` returns an id; `list_content` shows it with status `idea`.
2. **Schedule + calendar** — `schedule_content(id, 2026-12-07)` → `/calendar` shows it only when the date is in the current Monday–Sunday week (pack timezone); an item next week does not appear.
3. **Mark posted** — `mark_posted(id)` → the item leaves `/calendar` and shows `posted` in `list_content`.
4. **Owner-only delete** — a helper's `delete_content` is refused; the owner's removes it.
5. **Empty calendar** — `/calendar` with nothing scheduled returns `calendarEmpty`, not a blank reply.
6. **General pack is neutral** — the `general` pack system prompt contains no `umroh`/`jamaah`/`paket`/`pembayaran`/`keberangkatan` wording (pinned by a test).

## Deferred

- Draft inline buttons (📅 Simpan ke kalender / ✍️ Tulis ulang / 🌿 Lebih soft) — follow-up; requires extending the interaction/press model beyond approval/question.

## Result

| # | Check | Result |
|---|---|---|
| 1 | Content tools round-trip | |
| 2 | Schedule + calendar | |
| 3 | Mark posted | |
| 4 | Owner-only delete | |
| 5 | Empty calendar | |
| 6 | General pack neutral | |