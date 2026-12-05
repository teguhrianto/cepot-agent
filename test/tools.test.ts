import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { z } from "zod";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { buildTools, PAUSING_TOOLS } from "../src/agent/tools";
import { BrandStore } from "../src/brand/store";
import { ContentItemStore } from "../src/content/store";
import { HistoryStore } from "../src/history/store";
import { MemoryStore } from "../src/memory/store";
import { loadPack } from "../src/packs/registry";

let n = 0;
const stub = () => env.CEPOT.getByName(`tools-test-${n++}`);
const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);
const CHAT = 100;
const USER = 7;

type Tools = ReturnType<typeof buildTools>;

function withTools(
  fn: (tools: Tools, memory: MemoryStore, sql: SqlStorage, content: ContentItemStore) => Promise<void>,
  updateId?: number,
  isOwner = true,
): Promise<void> {
  return runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
    const sql = state.storage.sql;
    const memory = new MemoryStore(sql, () => NOW);
    const history = new HistoryStore(sql);
    const brand = new BrandStore(sql, () => NOW);
    const content = new ContentItemStore(sql, () => NOW);
    const pack = loadPack("umroh-consultant");
    await fn(
      buildTools({ chatId: CHAT, fromId: USER, memory, history, updateId, pack, brand, content, isOwner }),
      memory,
      sql,
      content,
    );
  });
}

// The AI SDK passes (input, options); tests need only these two options.
async function run(tools: Tools, name: string, input: unknown): Promise<unknown> {
  const execute = tools[name]?.execute as ((i: unknown, o: unknown) => unknown) | undefined;
  if (!execute) throw new Error(`${name} has no execute`);
  return execute(input, { toolCallId: "call-1", messages: [], context: undefined });
}

const schemaOf = (tools: Tools, name: string) => tools[name]!.inputSchema as unknown as z.ZodType;

describe("tools", () => {
  it("exposes the fifteen tools and marks the pausing ones", () =>
    withTools(async (tools) => {
      expect(Object.keys(tools).sort()).toEqual(
        [
          "ask_user",
          "delete_content",
          "forget",
          "get_brand_profile",
          "list_content",
          "mark_posted",
          "remember",
          "save_idea",
          "schedule_content",
          "search_history",
          "search_memory",
          "update_brand_profile",
          "update_content",
          "update_memory",
          "use_skill",
        ].sort(),
      );
      expect([...PAUSING_TOOLS].sort()).toEqual(["ask_user", "forget"]);
    }));

  it("forget and ask_user have no execute; the others do", () =>
    withTools(async (tools) => {
      expect(tools.forget!.execute).toBeUndefined();
      expect(tools.ask_user!.execute).toBeUndefined();
      for (const name of [
        "remember",
        "update_memory",
        "search_memory",
        "search_history",
        "use_skill",
        "get_brand_profile",
        "update_brand_profile",
        "save_idea",
        "list_content",
        "update_content",
        "schedule_content",
        "mark_posted",
        "delete_content",
      ]) {
        expect(typeof tools[name]!.execute).toBe("function");
      }
    }));

  it("remember stores a workspace fact by default", () =>
    withTools(async (tools, memory) => {
      const res = (await run(tools, "remember", { text: "Toko buka jam 9" })) as { ok: boolean; id: number };
      expect(res.ok).toBe(true);
      expect(memory.get(res.id)).toMatchObject({ scope: "workspace", kind: "fact", text: "Toko buka jam 9" });
    }));

  it("remember with forMe stores in the user's scope with the given kind", () =>
    withTools(async (tools, memory) => {
      const res = (await run(tools, "remember", { text: "Pakai bahasa santai", kind: "preference", forMe: true })) as {
        id: number;
      };
      expect(memory.get(res.id)).toMatchObject({ scope: `user:${USER}`, kind: "preference" });
    }));

  it("update_memory accepts a string id", () =>
    withTools(async (tools, memory) => {
      const m = memory.remember("workspace", "fact", "lama");
      const parsed = schemaOf(tools, "update_memory").safeParse({ id: String(m.id), text: "baru" });
      expect(parsed.success).toBe(true);
      const res = (await run(tools, "update_memory", parsed.data)) as { ok: boolean; id: number };
      expect(res.ok).toBe(true);
      expect(memory.get(res.id)?.text).toBe("baru");
      expect(memory.get(m.id)).toBeNull();
    }));

  it("update_memory on a missing id returns the not-found error", () =>
    withTools(async (tools) => {
      expect(await run(tools, "update_memory", { id: 4242, text: "x" })).toEqual({
        ok: false,
        error: "Memori #4242 tidak ditemukan",
      });
    }));

  it("update_memory cannot touch another user's memory (Ruling G)", () =>
    withTools(async (tools, memory) => {
      const other = memory.remember("user:999", "preference", "rahasia orang lain");
      expect(await run(tools, "update_memory", { id: other.id, text: "dibajak" })).toEqual({
        ok: false,
        error: `Memori #${other.id} tidak ditemukan`,
      });
      expect(memory.get(other.id)?.text).toBe("rahasia orang lain");
      // the caller's own user scope is allowed
      const mine = memory.remember(`user:${USER}`, "fact", "punyaku");
      expect(((await run(tools, "update_memory", { id: mine.id, text: "punyaku baru" })) as { ok: boolean }).ok).toBe(
        true,
      );
    }));

  it("search_memory returns workspace and own memories but never another user's", () =>
    withTools(async (tools, memory) => {
      memory.remember("workspace", "fact", "harga kopi susu 20 ribu");
      memory.remember(`user:${USER}`, "preference", "kopi tanpa gula");
      memory.remember("user:999", "preference", "kopi rahasia orang lain");
      const res = (await run(tools, "search_memory", { query: "kopi" })) as { memories: { text: string }[] };
      expect(res.memories.map((m) => m.text).sort()).toEqual(["harga kopi susu 20 ribu", "kopi tanpa gula"]);
    }));

  it("search_history returns matches from this chat only", () =>
    withTools(async (tools, _memory, sql) => {
      const add = (chat: number, text: string) =>
        sql.exec(
          "INSERT INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (?, 'user', ?, NULL, NULL, ?)",
          chat,
          text,
          NOW,
        );
      add(CHAT, "pesan kopi arabika dua kilo");
      add(CHAT, "halo apa kabar");
      add(555, "kopi chat lain");
      const res = (await run(tools, "search_history", { query: "kopi" })) as {
        messages: { role: string; text: string }[];
      };
      expect(res.messages).toHaveLength(1);
      expect(res.messages[0]).toMatchObject({ role: "user", text: "pesan kopi arabika dua kilo" });
    }));

  it("search_history leaves out the message of the current update", () =>
    withTools(async (tools, _memory, sql) => {
      const add = (text: string, updateId: number) =>
        sql.exec(
          "INSERT INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (?, 'user', ?, NULL, ?, ?)",
          CHAT,
          text,
          updateId,
          NOW,
        );
      add("paket Turki kemarin", 41);
      add("paket Turki lagi?", 42);
      const res = (await run(tools, "search_history", { query: "paket Turki" })) as { messages: { text: string }[] };
      expect(res.messages.map((m) => m.text)).toEqual(["paket Turki kemarin"]);
    }, 42));

  describe("remember forMe schema", () => {
    it("accepts booleans and the strings true/false, never turning \"false\" into true", () =>
      withTools(async (tools) => {
        const s = schemaOf(tools, "remember");
        const forMe = (v: unknown) => {
          const r = s.safeParse({ text: "x", forMe: v });
          return r.success ? (r.data as { forMe?: boolean }).forMe : "invalid";
        };
        expect(forMe(true)).toBe(true);
        expect(forMe(false)).toBe(false);
        expect(forMe("true")).toBe(true);
        expect(forMe("false")).toBe(false);
        expect(forMe(undefined)).toBeUndefined();
        expect(forMe("maybe")).toBe("invalid");
      }));
  });

  describe("ask_user schema", () => {
    const q = "Maksudnya yang mana?";
    it("accepts 2 to 4 options", () =>
      withTools(async (tools) => {
        const s = schemaOf(tools, "ask_user");
        expect(s.safeParse({ question: q, options: ["a", "b"] }).success).toBe(true);
        expect(s.safeParse({ question: q, options: ["a", "b", "c", "d"] }).success).toBe(true);
      }));
    it("rejects 1 option and 5 options", () =>
      withTools(async (tools) => {
        const s = schemaOf(tools, "ask_user");
        expect(s.safeParse({ question: q, options: ["a"] }).success).toBe(false);
        expect(s.safeParse({ question: q, options: ["a", "b", "c", "d", "e"] }).success).toBe(false);
      }));
    it("rejects an overlong question or option", () =>
      withTools(async (tools) => {
        const s = schemaOf(tools, "ask_user");
        expect(s.safeParse({ question: "x".repeat(301), options: ["a", "b"] }).success).toBe(false);
        expect(s.safeParse({ question: q, options: ["a", "x".repeat(41)] }).success).toBe(false);
      }));
  });

  it("forget accepts a string id", () =>
    withTools(async (tools) => {
      expect(schemaOf(tools, "forget").safeParse({ id: "12" })).toMatchObject({ success: true, data: { id: 12 } });
    }));

  it("use_skill trims and lowercases the name and returns the skill body", () =>
    withTools(async (tools) => {
      const res = (await run(tools, "use_skill", { name: "  Content-Ideas " })) as { name: string; instructions: string };
      expect(res.name).toBe("content-ideas");
      expect(res.instructions).toContain("## Tujuan");
    }));

  it("use_skill on an unknown name lists the available skills", () =>
    withTools(async (tools) => {
      const res = (await run(tools, "use_skill", { name: "nope" })) as { ok: boolean; error: string; skills: string[] };
      expect(res.ok).toBe(false);
      expect(res.error).toContain("content-ideas");
      expect(res.skills).toContain("content-ideas");
    }));

  it("update_brand_profile returns the changed patch and persists; get_brand_profile reads it", () =>
    withTools(async (tools) => {
      const res = (await run(tools, "update_brand_profile", { story: "S", audience: "A" })) as {
        ok: boolean;
        changed: Record<string, string>;
        profile: { story: string; audience: string };
      };
      expect(res.ok).toBe(true);
      expect(res.changed).toEqual({ story: "S", audience: "A" });
      expect(res.profile).toMatchObject({ story: "S", audience: "A" });

      const got = (await run(tools, "get_brand_profile", {})) as { profile: { story: string; audience: string } };
      expect(got.profile).toMatchObject({ story: "S", audience: "A" });
    }));

  describe("content tools", () => {
    it("save_idea stores an idea and returns its id", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const res = (await run(tools, "save_idea", { format: "carousel", angle: "storytelling", pillar: "Produk", draft: "Tiga alasan" })) as {
          ok: boolean;
          id: number;
        };
        expect(res.ok).toBe(true);
        expect(content.get(res.id)).toMatchObject({
          chatId: CHAT,
          format: "carousel",
          angle: "storytelling",
          pillar: "Produk",
          draft: "Tiga alasan",
          status: "idea",
        });
      }));

    it("save_idea without a format errors and stores nothing", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const res = (await run(tools, "save_idea", { angle: "storytelling" })) as { ok: boolean; error: string };
        expect(res.ok).toBe(false);
        expect(res.error).toBeTruthy();
        expect(content.list({ chatId: CHAT })).toHaveLength(0);
      }));

    it("list_content returns the chat's items and filters by status", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const a = content.insert({ chatId: CHAT, format: "single", angle: "soft-sell", status: "idea" });
        content.insert({ chatId: CHAT, format: "video", angle: "hard-sell", status: "posted" });
        content.insert({ chatId: 999, format: "single", angle: "soft-sell", status: "idea" });
        const all = (await run(tools, "list_content", {})) as { ok: boolean; items: { id: number }[] };
        expect(all.ok).toBe(true);
        expect(all.items.map((i) => i.id)).toEqual([a, a + 1]);
        const ideas = (await run(tools, "list_content", { status: "idea" })) as { items: { id: number }[] };
        expect(ideas.items.map((i) => i.id)).toEqual([a]);
      }));

    it("update_content patches fields; a missing id errors", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const id = content.insert({ chatId: CHAT, format: "single", angle: "soft-sell", draft: "awal" });
        const res = (await run(tools, "update_content", { id, draft: "baru", pillar: "Testimoni" })) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(content.get(id)).toMatchObject({ draft: "baru", pillar: "Testimoni", format: "single" });
        expect(await run(tools, "update_content", { id: 4242, draft: "x" })).toEqual({
          ok: false,
          error: "Konten #4242 tidak ditemukan",
        });
      }));

    it("schedule_content sets the date; a missing id errors", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const id = content.insert({ chatId: CHAT, format: "carousel", angle: "storytelling" });
        const res = (await run(tools, "schedule_content", { id, date: "2026-12-12" })) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(content.get(id)).toMatchObject({ status: "scheduled", scheduledDate: "2026-12-12" });
        expect(await run(tools, "schedule_content", { id: 4242, date: "2026-12-12" })).toEqual({
          ok: false,
          error: "Konten #4242 tidak ditemukan",
        });
      }));

    it("mark_posted moves an item to posted; a missing id errors", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const id = content.insert({ chatId: CHAT, format: "carousel", angle: "storytelling", status: "scheduled", scheduledDate: "2026-12-12" });
        const res = (await run(tools, "mark_posted", { id })) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(content.get(id)).toMatchObject({ status: "posted" });
        expect(await run(tools, "mark_posted", { id: 4242 })).toEqual({
          ok: false,
          error: "Konten #4242 tidak ditemukan",
        });
      }));

    it("content ids accept a string", () =>
      withTools(async (tools) => {
        expect(schemaOf(tools, "delete_content").safeParse({ id: "12" })).toMatchObject({ success: true, data: { id: 12 } });
      }));

    it("delete_content removes an item for the owner", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const id = content.insert({ chatId: CHAT, format: "single", angle: "soft-sell" });
        const res = (await run(tools, "delete_content", { id })) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(content.get(id)).toBeNull();
      }, undefined, true));

    it("delete_content is refused for a helper", () =>
      withTools(async (tools, _memory, _sql, content) => {
        const id = content.insert({ chatId: CHAT, format: "single", angle: "soft-sell" });
        const res = (await run(tools, "delete_content", { id })) as { ok: boolean; error: string };
        expect(res.ok).toBe(false);
        expect(res.error).toBeTruthy();
        expect(content.get(id)).not.toBeNull();
      }, undefined, false));

    it("delete_content on a missing id errors", () =>
      withTools(async (tools) => {
        expect(await run(tools, "delete_content", { id: 4242 })).toEqual({
          ok: false,
          error: "Konten #4242 tidak ditemukan",
        });
      }, undefined, true));
  });
});
