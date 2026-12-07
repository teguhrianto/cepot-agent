import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { CepotAgent, ContinuePayload } from "../src/agent/cepot-agent";
import { COPY } from "../src/agent/copy";
import { BrandStore } from "../src/brand/store";
import { BookingStore } from "../src/customer/store";
import { MIGRATIONS, runMigrations } from "../src/db/migrations";
import { MemoryStore } from "../src/memory/store";
import { PROFILES } from "../src/models/profiles";
import { formatModelSpec, parseModelSpec } from "../src/models/specs";
import { loadPack } from "../src/packs/registry";
import { TelegramApiError } from "../src/telegram/client";
import type { ParsedUpdate } from "../src/telegram/types";
import { count, fakeTelegram, NOW, OWNER, received, textUpdate, useFakes, type Sent } from "./helpers/agent";

const DAY = 86_400_000;

let n = 0;
const stub = () => env.CEPOT.getByName(`agent-test-${n++}`);

/** Two paragraphs of 3000 characters: two Telegram messages. */
const LONG_REPLY = "A".repeat(3000) + "\n" + "B".repeat(3000);

describe("migrations", () => {
  it("are idempotent and create processed_updates", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      expect(runMigrations(state.storage)).toBe(7);
      expect(runMigrations(state.storage)).toBe(7);
      expect(count(state, "SELECT COUNT(*) AS n FROM processed_updates")).toBe(0);
    });
  });

  it("roll back a migration that fails halfway, leaving the version unchanged", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const broken = [...MIGRATIONS, "CREATE TABLE half_done (x); CREATE TABLE processed_updates (y);"];
      expect(() => runMigrations(state.storage, broken)).toThrow();
      expect(count(state, "SELECT version AS n FROM schema_version")).toBe(MIGRATIONS.length);
      expect(count(state, "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'half_done'")).toBe(0);
    });
  });
});

describe("CepotAgent", () => {
  it("queues a new update and reports a repeated one as duplicate", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      useFakes(agent, state, { model: [{ text: "Halo!" }] });
      expect(await agent.receiveUpdate(textUpdate(1))).toBe("queued");
      expect(await agent.receiveUpdate(textUpdate(1))).toBe("duplicate");
    });
  });

  it("replies with the model's answer and stores both messages", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent } = useFakes(agent, state, { model: [{ text: "Halo juga!" }] });
      received(state, 2);
      await agent.handleTurn(textUpdate(2, "a<b"));
      expect(sent).toEqual([{ chatId: OWNER, html: "Halo juga!" }]);
      expect(count(state, "SELECT COUNT(*) AS n FROM messages WHERE update_id = 2")).toBe(2);
      expect(count(state, "SELECT COUNT(*) AS n FROM processed_updates WHERE update_id = 2 AND replied_at = ?", NOW)).toBe(1);
    });
  });

  it("does not reply twice to the same update", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent, calls } = useFakes(agent, state, { model: [{ text: "Sekali saja." }] });
      received(state, 3);
      await agent.handleTurn(textUpdate(3));
      await agent.handleTurn(textUpdate(3));
      expect(sent).toHaveLength(1);
      expect(calls()).toBe(1);
    });
  });

  it("answers unsupported messages politely without storing them or calling a model", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent, calls } = useFakes(agent, state);
      const photo: ParsedUpdate = { kind: "unsupported", updateId: 4, chatId: OWNER, chatType: "private", fromId: OWNER, messageId: 1 };
      received(state, 4);
      await agent.handleTurn(photo);
      expect(sent).toEqual([{ chatId: OWNER, html: COPY.unsupported }]);
      expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(0);
      expect(calls()).toBe(0);
    });
  });

  it("rethrows Telegram errors so the queue retries, without marking the update replied", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      useFakes(agent, state, { model: [{ text: "Halo!" }], telegram: fakeTelegram({ fail: [1] }) });
      received(state, 5);
      await expect(agent.handleTurn(textUpdate(5))).rejects.toBeInstanceOf(TelegramApiError);
      expect(count(state, "SELECT COUNT(*) AS n FROM processed_updates WHERE update_id = 5 AND replied_at IS NULL")).toBe(1);
    });
  });

  it("does not store the user message twice when a failed turn is retried", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent } = useFakes(agent, state, { model: [{ text: "Halo!" }], telegram: fakeTelegram({ fail: [1] }) });
      received(state, 6);
      await agent.handleTurn(textUpdate(6)).catch(() => {});
      await agent.handleTurn(textUpdate(6));
      expect(sent).toHaveLength(1);
      expect(count(state, "SELECT COUNT(*) AS n FROM messages WHERE update_id = 6 AND role = 'user'")).toBe(1);
    });
  });

  it("resumes a multi-part reply after a failed part without re-sending earlier parts", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent } = useFakes(agent, state, { model: [{ text: LONG_REPLY }], telegram: fakeTelegram({ fail: [2] }) });
      received(state, 20);
      await expect(agent.handleTurn(textUpdate(20))).rejects.toBeInstanceOf(TelegramApiError);
      await agent.handleTurn(textUpdate(20));
      expect(sent.map(({ html }) => html[0])).toEqual(["A", "B"]);
    });
  });

  it("calls the model once even when sending is retried", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { calls } = useFakes(agent, state, { model: [{ text: "Halo!" }], telegram: fakeTelegram({ fail: [1] }) });
      received(state, 21);
      await agent.handleTurn(textUpdate(21)).catch(() => {});
      await agent.handleTurn(textUpdate(21));
      expect(calls()).toBe(1);
    });
  });

  it("on a 429 waits retry_after via a scheduled continueTurn instead of failing the turn", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const tg = fakeTelegram({ fail: [1], error: () => new TelegramApiError("sendMessage", 429, "Too Many Requests", 3) });
      const { sent, calls } = useFakes(agent, state, { model: [{ text: "Halo!" }], telegram: tg });
      received(state, 22);
      await agent.handleTurn(textUpdate(22)); // resolves: rescheduled, not thrown
      expect(sent).toHaveLength(0);
      const retry = agent.getSchedules<ContinuePayload>().find((s) => s.callback === "continueTurn");
      expect(retry?.payload).toEqual({ updateId: 22, chatId: OWNER, fromId: OWNER, text: "halo" });
      expect(retry?.time).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 3);
      expect(count(state, "SELECT COUNT(*) AS n FROM processed_updates WHERE update_id = 22 AND replied_at IS NULL")).toBe(1);
      await agent.continueTurn(retry!.payload); // the scheduled retry
      expect(sent).toHaveLength(1);
      expect(calls()).toBe(1);
    });
  });

  it("stores the user's text and the reply's Markdown, and re-sends the stored HTML on a retry", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent } = useFakes(agent, state, {
        model: [{ text: "Paket **Plus** 12 hari" }],
        telegram: fakeTelegram({ fail: [1] }),
      });
      received(state, 24);
      await agent.handleTurn(textUpdate(24, "a<b")).catch(() => {});
      await agent.handleTurn(textUpdate(24, "a<b"));
      const rows = state.storage.sql
        .exec<{ role: string; text: string; html: string | null }>(
          "SELECT role, text, html FROM messages WHERE update_id = 24 ORDER BY role DESC",
        )
        .toArray();
      expect(rows).toEqual([
        { role: "user", text: "a<b", html: null },
        { role: "assistant", text: "Paket **Plus** 12 hari", html: "Paket <b>Plus</b> 12 hari" },
      ]);
      expect(sent).toEqual<Sent[]>([{ chatId: OWNER, html: "Paket <b>Plus</b> 12 hari" }]);
    });
  });

  it("still replies when the typing indicator fails", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const { sent } = useFakes(agent, state, { model: [{ text: "Halo!" }], telegram: fakeTelegram({ typingFails: true }) });
      received(state, 23);
      await agent.handleTurn(textUpdate(23));
      expect(sent).toHaveLength(1);
    });
  });

  it("a queued update is actually delivered to handleTurn by the SDK queue", async () => {
    const agentStub = stub();
    let sent: Sent[] = [];
    await runInDurableObject(agentStub, async (agent: CepotAgent, state) => {
      sent = useFakes(agent, state, { model: [{ text: "Lewat antrean." }] }).sent;
      expect(await agent.receiveUpdate(textUpdate(25, "lewat antrean"))).toBe("queued");
    });
    for (let i = 0; i < 5 && sent.length === 0; i++) await runDurableObjectAlarm(agentStub);
    expect(sent).toEqual([{ chatId: OWNER, html: "Lewat antrean." }]);
  });

  it("cleanup removes processed updates older than 7 days", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      useFakes(agent, state);
      state.storage.sql.exec("INSERT INTO processed_updates (update_id, received_at) VALUES (?, ?), (?, ?)", 7, NOW - 8 * DAY, 8, NOW - DAY);
      await agent.cleanup();
      const ids = state.storage.sql.exec<{ update_id: number }>("SELECT update_id FROM processed_updates").toArray();
      expect(ids.map((r) => r.update_id)).toEqual([8]);
    });
  });

  it("cleanup prunes old done/failed runs and old resolved interactions, never live ones", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      useFakes(agent, state);
      const sql = state.storage.sql;
      const run = (id: number, status: string, at: number) =>
        sql.exec("INSERT INTO turn_runs (update_id, chat_id, from_id, messages_json, status, updated_at) VALUES (?, 1, 1, '[]', ?, ?)", id, status, at);
      run(1, "done", NOW - 8 * DAY);
      run(2, "failed", NOW - 8 * DAY);
      run(3, "done", NOW - DAY);
      run(4, "running", NOW - 30 * DAY);
      run(5, "waiting", NOW - 30 * DAY);
      run(6, "deferred", NOW - 30 * DAY);
      const inter = (resolvedAt: number | null) =>
        sql.exec(
          "INSERT INTO pending_interactions (kind, chat_id, from_id, payload_json, payload_hash, created_at, resolved_at) VALUES ('question', 1, 1, '{}', 'h', ?, ?)",
          NOW - 30 * DAY,
          resolvedAt,
        );
      inter(NOW - 8 * DAY);
      inter(NOW - DAY);
      inter(null);
      await agent.cleanup();
      expect(sql.exec<{ update_id: number }>("SELECT update_id FROM turn_runs ORDER BY update_id").toArray().map((r) => r.update_id)).toEqual([3, 4, 5, 6]);
      expect(sql.exec<{ id: number }>("SELECT id FROM pending_interactions ORDER BY id").toArray().map((r) => r.id)).toEqual([2, 3]);
    });
  });

  it("routes a content turn to the writing model and a plain turn to chat", async () => {
    await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
      const chatSpec = parseModelSpec("workers-ai/@cf/chat");
      const writingSpec = parseModelSpec("workers-ai/@cf/writing");
      const seen: string[] = [];
      useFakes(agent, state, {
        model: [{ text: "Siap." }, { text: "Halo." }],
        roles: { chat: [chatSpec], writing: [writingSpec], background: [chatSpec] },
        onModel: (spec) => seen.push(formatModelSpec(spec)),
      });

      received(state, 60);
      await agent.handleTurn(textUpdate(60, "buatkan naskah carousel"));
      expect(seen).toEqual([formatModelSpec(writingSpec)]);

      received(state, 61);
      await agent.handleTurn(textUpdate(61, "halo"));
      expect(seen).toEqual([formatModelSpec(writingSpec), formatModelSpec(chatSpec)]);
    });
  });

  describe("onboarding", () => {
    const pack = loadPack("general");

    it("/start replies with question 1 and makes no model call", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const { sent, calls } = useFakes(agent, state, { model: [] });
        received(state, 30);
        await agent.handleTurn(textUpdate(30, "/start"));
        expect(calls()).toBe(0);
        expect(sent).toHaveLength(1);
        expect(sent[0]!.html).toContain(pack.onboarding.questions[0]!.prompt);
        expect(count(state, "SELECT COUNT(*) AS n FROM settings WHERE key = 'onboarding'")).toBe(1);
      });
    });

    it("feeds the next answer as question 2, still with no model call", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const { sent, calls } = useFakes(agent, state, { model: [] });
        received(state, 31);
        await agent.handleTurn(textUpdate(31, "/start"));
        received(state, 32);
        await agent.handleTurn(textUpdate(32, "aku konsultan"));
        expect(calls()).toBe(0);
        expect(sent).toHaveLength(2);
        expect(sent[1]!.html).toContain(pack.onboarding.questions[1]!.prompt);
      });
    });

    it("finishes after the last answer, then the next text reaches the model with the brand", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const { model, calls } = useFakes(agent, state, { model: [{ text: "Halo!" }] });
        let id = 40;
        received(state, id);
        await agent.handleTurn(textUpdate(id++, "/start"));
        for (const q of pack.onboarding.questions) {
          received(state, id);
          await agent.handleTurn(textUpdate(id++, `jawaban ${q.key}`));
        }
        expect(count(state, "SELECT COUNT(*) AS n FROM settings WHERE key = 'onboarding'")).toBe(0);

        const before = calls();
        received(state, id);
        await agent.handleTurn(textUpdate(id, "halo lagi"));
        expect(calls()).toBe(before + 1);
        const prompt = JSON.stringify(model.doGenerateCalls.at(-1)!.prompt);
        expect(prompt).toContain("Profil brand:");
        expect(prompt).toContain("jawaban story");
      });
    });

    it("answers a command mid-onboarding without advancing the state", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const { sent, calls } = useFakes(agent, state, { model: [] });
        received(state, 50);
        await agent.handleTurn(textUpdate(50, "/start"));
        received(state, 51);
        await agent.handleTurn(textUpdate(51, "/help"));
        expect(calls()).toBe(0);
        expect(sent.at(-1)!.html).toContain("/memory");
        const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'onboarding'").toArray()[0]!;
        expect(JSON.parse(row.value).step).toBe(0);
      });
    });
  });

  describe("syncPack", () => {
    const storedPack = (state: DurableObjectState) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'pack'").toArray()[0]?.value;

    it("switches packs: clears history and summaries, keeps memory and brand, and only clears on a real change", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        useFakes(agent, state);
        const sql = state.storage.sql;
        const addMsg = (chatId: number, text: string) =>
          sql.exec(
            "INSERT INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (?, 'user', ?, NULL, NULL, ?)",
            chatId,
            text,
            NOW,
          );

        // A fresh agent adopted the configured pack without clearing.
        expect(storedPack(state)).toBe("general");

        addMsg(1, "pesan lama");
        addMsg(2, "chat lain");
        sql.exec("INSERT INTO summaries (chat_id, text, through_message_id, updated_at) VALUES (1, 'ringkasan', 1, ?)", NOW);
        new MemoryStore(sql, () => NOW).remember("workspace", "fact", "ingat aku");
        new BrandStore(sql, () => NOW).update({ story: "cerita lama" });

        agent.syncPack("umroh-consultant");
        expect(storedPack(state)).toBe("umroh-consultant");
        expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(0);
        expect(count(state, "SELECT COUNT(*) AS n FROM summaries")).toBe(0);
        expect(count(state, "SELECT COUNT(*) AS n FROM memories")).toBe(1);
        expect(new BrandStore(sql, () => NOW).get().story).toBe("cerita lama");

        // Re-selecting the same pack is a no-op: newly added history survives.
        addMsg(2, "pesan baru");
        agent.syncPack("umroh-consultant");
        expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(1);
      });
    });

    it("does not clear history when the pack is unchanged", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        useFakes(agent, state);
        const sql = state.storage.sql;
        sql.exec(
          "INSERT INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (1, 'user', 'tetap', NULL, NULL, ?)",
          NOW,
        );
        agent.syncPack("general");
        expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(1);
      });
    });
  });

  describe("applyProfile", () => {
    const storedProfile = (state: DurableObjectState) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'profile'").toArray()[0]?.value;

    it("persists the profile and changes the resolved roles", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        expect(storedProfile(state)).toBeUndefined();
        expect(agent.resolveRoles()).toEqual(PROFILES.intelligence);

        agent.applyProfile("volume");
        expect(storedProfile(state)).toBe("volume");
        expect(agent.resolveRoles()).toEqual(PROFILES.volume);
      });
    });

    it("keeps a per-role /model override above the profile", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        state.storage.sql.exec(
          "INSERT INTO settings (key, value) VALUES ('models', ?)",
          JSON.stringify({ chat: ["workers-ai/@cf/override"] }),
        );
        agent.applyProfile("volume");
        const roles = agent.resolveRoles();
        expect(roles.chat).toEqual([{ provider: "workers-ai", model: "@cf/override" }]);
        expect(roles.writing).toEqual(PROFILES.volume.writing);
      });
    });
  });

  describe("switchPack", () => {
    const storedPack = (state: DurableObjectState) =>
      state.storage.sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'pack'").toArray()[0]?.value;

    it("switches the active pack, clears history, and is a no-op for the current pack", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        useFakes(agent, state);
        const sql = state.storage.sql;
        const addMsg = (text: string) =>
          sql.exec(
            "INSERT INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (1, 'user', ?, NULL, NULL, ?)",
            text,
            NOW,
          );

        expect(storedPack(state)).toBe("general");

        // Switching to the current pack is a no-op: history survives.
        addMsg("tetap");
        agent.switchPack("general");
        expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(1);

        // A real switch clears history and records the new pack.
        agent.switchPack("umroh-consultant");
        expect(storedPack(state)).toBe("umroh-consultant");
        expect(count(state, "SELECT COUNT(*) AS n FROM messages")).toBe(0);
      });
    });

    it("seeds a new booking from the new pack's checklist after a switch", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        useFakes(agent, state);
        const bookings = (agent as unknown as { bookings: BookingStore }).bookings;
        // The general pack has no checklist; the umroh pack does.
        expect(loadPack("general").checklist).toHaveLength(0);
        agent.switchPack("umroh-consultant");
        const id = bookings.addBooking({
          nickname: "B",
          package: "P",
          agreedTotal: 1,
          departureDate: "2027-03-15",
          travellers: [{ nickname: "X" }],
        });
        const traveller = bookings.get(id)!.travellers[0]!;
        expect(traveller.checklist).toHaveLength(loadPack("umroh-consultant").checklist.length);
      });
    });
  });

  describe("draft buttons", () => {
    it("attaches schedule/rewrite/softer buttons after a save_idea turn", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const tg = fakeTelegram();
        useFakes(agent, state, {
          model: [
            { toolCalls: [{ name: "save_idea", input: { format: "carousel", angle: "storytelling", draft: "Raudhah" } }] },
            { text: "✅ Ide disimpan dengan ID 1." },
          ],
          telegram: tg,
        });
        const u = textUpdate(1, "simpan ide: carousel storytelling tentang Raudhah");
        received(state, u.updateId);
        await agent.handleTurn(u);
        const data = tg.sent.at(-1)!.buttons!.flat().map((b) => b.data);
        expect(data).toContain("draft:1:schedule");
        expect(data).toContain("draft:1:rewrite");
        expect(data).toContain("draft:1:softer");
      });
    });

    it("captures the next text as the schedule date after the schedule button", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const tg = fakeTelegram();
        useFakes(agent, state, {
          model: [
            { toolCalls: [{ name: "save_idea", input: { format: "carousel", angle: "storytelling", draft: "Raudhah" } }] },
            { text: "✅ Ide disimpan dengan ID 1." },
          ],
          telegram: tg,
        });
        const u = textUpdate(1, "simpan ide: carousel storytelling tentang Raudhah");
        received(state, u.updateId);
        await agent.handleTurn(u);
        received(state, 2);
        await agent.handleButton({ kind: "button", updateId: 2, chatId: OWNER, chatType: "private", fromId: OWNER, messageId: 1001, callbackQueryId: "cb", data: "draft:1:schedule" });
        const d = textUpdate(3, "2026-12-06");
        received(state, d.updateId);
        await agent.handleTurn(d);
        const row = state.storage.sql
          .exec<{ status: string; scheduled_date: string }>("SELECT status, scheduled_date FROM content_items WHERE id = 1")
          .one();
        expect(row.status).toBe("scheduled");
        expect(row.scheduled_date).toBe("2026-12-06");
      });
    });

    it("is exactly-once on a double press of the schedule button", async () => {
      await runInDurableObject(stub(), async (agent: CepotAgent, state) => {
        const tg = fakeTelegram();
        useFakes(agent, state, {
          model: [
            { toolCalls: [{ name: "save_idea", input: { format: "carousel", angle: "storytelling", draft: "Raudhah" } }] },
            { text: "✅ Ide disimpan dengan ID 1." },
          ],
          telegram: tg,
        });
        const u = textUpdate(1, "simpan ide: carousel storytelling tentang Raudhah");
        received(state, u.updateId);
        await agent.handleTurn(u);
        const press = { kind: "button", updateId: 2, chatId: OWNER, chatType: "private", fromId: OWNER, messageId: 1001, callbackQueryId: "cb", data: "draft:1:schedule" } as const;
        received(state, 2);
        await agent.handleButton(press);
        const afterFirst = tg.sent.length;
        await agent.handleButton(press);
        expect(tg.sent.length).toBe(afterFirst);
      });
    });
  });
});
