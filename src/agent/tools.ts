import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { BrandPatch, BrandStore } from "../brand/store";
import type { ContentItemStore } from "../content/store";
import type { HistoryStore } from "../history/store";
import type { MemoryScope, MemoryStore } from "../memory/store";
import type { Pack } from "../packs/types";

/** Tools without `execute`: the turn runner pauses on them to show buttons to the user. */
export const PAUSING_TOOLS = new Set(["ask_user", "forget"]);

export interface ToolContext {
  chatId: number;
  fromId: number;
  memory: MemoryStore;
  history: HistoryStore;
  /** The update being answered; its own stored message is left out of search_history. */
  updateId?: number;
  /** The active pack: its skills back `use_skill`. */
  pack: Pack;
  /** The single-row brand profile the brand tools read and write. */
  brand: BrandStore;
  /** Saved content ideas and drafts the content tools read and write. */
  content: ContentItemStore;
  /** True only for the owner; `delete_content` is refused for helpers. */
  isOwner: boolean;
}

// Llama 3.3 sends scalars as strings. z.coerce.boolean() would turn "false" into true, so map the strings by hand.
const looseBoolean = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean());

// Some models send numeric ids as strings ("12"), so ids are coerced.
const memoryId = z.coerce.number().int().positive().describe("ID memori (angka setelah tanda #)");
const contentId = z.coerce.number().int().positive().describe("ID konten (angka)");

const contentFormat = z.enum(["carousel", "video", "single"]);
const contentAngle = z.enum(["storytelling", "soft-sell", "hard-sell"]);
const contentStatus = z.enum(["idea", "draft", "scheduled", "posted"]);

/** The answer for a missing memory, and for another user's private one (Ruling G). Also used by the turn runner. */
export const notFound = (id: number) => ({ ok: false as const, error: `Memori #${id} tidak ditemukan` });

/** The answer for a content id that does not exist. */
const contentNotFound = (id: number) => ({ ok: false as const, error: `Konten #${id} tidak ditemukan` });

export function buildTools(ctx: ToolContext): ToolSet {
  // The only scopes this caller may see or change; the store itself looks memories up by id alone.
  const scopes: MemoryScope[] = ["workspace", `user:${ctx.fromId}`];

  return {
    remember: tool({
      description:
        "Simpan satu fakta atau preferensi yang berguna untuk percakapan berikutnya (misalnya jam buka toko, harga, " +
        "kebiasaan pemilik). Pakai hanya untuk hal yang baru dan tahan lama, bukan obrolan sesaat. " +
        "Cek dulu dengan search_memory agar tidak menyimpan hal yang sama dua kali. " +
        "Default disimpan untuk seluruh workspace; set forMe=true jika hanya tentang pengguna yang sedang bicara.",
      inputSchema: z.object({
        text: z.string().min(1).max(500).describe("Isi memori, satu kalimat singkat dan jelas"),
        kind: z.enum(["fact", "preference"]).default("fact").describe("fact = fakta; preference = selera atau cara kerja yang disukai"),
        forMe: looseBoolean.optional().describe("true = hanya untuk pengguna ini; kosong = untuk seluruh workspace"),
      }),
      execute: async ({ text, kind, forMe }) => {
        const scope: MemoryScope = forMe ? `user:${ctx.fromId}` : "workspace";
        const m = ctx.memory.remember(scope, kind ?? "fact", text);
        return { ok: true, id: m.id, scope: m.scope, kind: m.kind };
      },
    }),

    update_memory: tool({
      description:
        "Ubah isi memori yang sudah ada ketika informasinya berubah atau salah (misalnya harga baru). " +
        "Cari ID-nya dengan search_memory dulu. Jangan membuat memori baru untuk hal yang sama.",
      inputSchema: z.object({
        id: memoryId,
        text: z.string().min(1).max(500).describe("Isi memori yang baru, menggantikan yang lama"),
      }),
      execute: async ({ id, text }) => {
        const existing = ctx.memory.get(id);
        // Another user's private memory looks exactly like a missing one.
        if (!existing || !scopes.includes(existing.scope)) return notFound(id);
        const updated = ctx.memory.update(id, text);
        if (!updated) return notFound(id);
        return { ok: true, id: updated.id, scope: updated.scope, kind: updated.kind };
      },
    }),

    search_memory: tool({
      description:
        "Cari di memori jangka panjang (fakta dan preferensi yang pernah disimpan). Pakai sebelum menjawab hal yang " +
        "mungkin sudah pernah dicatat, dan sebelum remember, update_memory atau forget untuk mendapatkan ID-nya.",
      inputSchema: z.object({
        query: z.string().min(1).max(200).describe("Kata kunci yang dicari"),
      }),
      execute: async ({ query }) => ({
        memories: ctx.memory.search(query, scopes).map((m) => ({ id: m.id, scope: m.scope, kind: m.kind, text: m.text })),
      }),
    }),

    search_history: tool({
      description:
        "Cari di riwayat percakapan chat ini, termasuk pesan lama yang sudah tidak ada di konteks. Pakai ketika " +
        "pengguna merujuk sesuatu yang pernah dibicarakan ('yang tadi', 'minggu lalu') dan kamu tidak melihatnya.",
      inputSchema: z.object({
        query: z.string().min(1).max(200).describe("Kata kunci yang dicari"),
      }),
      execute: async ({ query }) => ({
        messages: ctx.history.search(ctx.chatId, query, 5, ctx.updateId).map((m) => ({
          role: m.role,
          text: m.text.length > 500 ? `${m.text.slice(0, 500)}…` : m.text,
          at: new Date(m.createdAt).toISOString(),
        })),
      }),
    }),

    // No execute: the runner pauses and asks the user to approve with buttons.
    forget: tool({
      description:
        "Hapus satu memori. Pengguna akan diminta menyetujui lewat tombol sebelum benar-benar dihapus, jadi cukup " +
        "panggil ketika pengguna meminta melupakan sesuatu. Cari ID-nya dengan search_memory dulu.",
      inputSchema: z.object({ id: memoryId }),
    }),

    // No execute: the runner pauses and shows the options as buttons.
    ask_user: tool({
      description:
        "Tanyakan sesuatu ke pengguna dengan pilihan tombol. Pakai ketika permintaan ambigu atau ada beberapa " +
        "kemungkinan yang masuk akal dan salah tebak akan merepotkan. Jangan dipakai untuk hal yang bisa kamu " +
        "putuskan sendiri. Beri 2 sampai 4 pilihan yang singkat.",
      inputSchema: z.object({
        question: z.string().min(1).max(300).describe("Pertanyaan singkat untuk pengguna"),
        options: z.array(z.string().min(1).max(40)).min(2).max(4).describe("Pilihan jawaban, masing-masing maks 40 karakter"),
      }),
    }),

    use_skill: tool({
      description:
        "Muat instruksi lengkap sebuah skill sebelum menulis konten dengan format yang disediakannya (misalnya " +
        "carousel atau naskah video). Nama skill tidak peka huruf besar/kecil dan spasi diabaikan. Kalau nama " +
        "tidak dikenal, hasilnya memuat daftar skill yang tersedia.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("Nama skill, misalnya content-ideas"),
      }),
      execute: async ({ name }) => {
        const key = name.trim().toLowerCase();
        const skill = ctx.pack.skills.find((s) => s.name.trim().toLowerCase() === key);
        if (!skill) {
          const skills = ctx.pack.skills.map((s) => s.name);
          return { ok: false as const, error: `Skill "${name}" tidak ditemukan. Skill tersedia: ${skills.join(", ")}`, skills };
        }
        return { name: skill.name, instructions: skill.body };
      },
    }),

    get_brand_profile: tool({
      description:
        "Baca profil brand yang tersimpan (cerita, gaya bicara, audiens, penawaran, pilar konten, kata yang " +
        "dipakai dan dihindari). Pakai sebelum menulis konten agar sesuai brand. Tidak butuh masukan.",
      inputSchema: z.object({}),
      execute: async () => ({ profile: ctx.brand.get() }),
    }),

    update_brand_profile: tool({
      description:
        "Simpan perubahan profil brand. Isi hanya field yang berubah; field yang kosong dibiarkan apa adanya. " +
        "Setelah berhasil, tunjukkan perubahan yang tersimpan ke pengguna. Hanya nama panggilan, jangan data identitas.",
      inputSchema: z.object({
        story: z.string().max(2000).optional().describe("Cerita atau latar belakang brand"),
        voice: z.string().max(2000).optional().describe("Gaya bicara yang diinginkan"),
        audience: z.string().max(2000).optional().describe("Audiens yang dituju"),
        offers: z.string().max(2000).optional().describe("Penawaran utama"),
        pillars: z.string().max(2000).optional().describe("Pilar konten"),
        wordsUse: z.string().max(2000).optional().describe("Kata yang dipakai"),
        wordsAvoid: z.string().max(2000).optional().describe("Kata yang dihindari"),
      }),
      execute: async (patch) => {
        const changed: BrandPatch = {};
        for (const key of ["story", "voice", "audience", "offers", "pillars", "wordsUse", "wordsAvoid"] as const) {
          const value = patch[key];
          if (typeof value === "string" && value.trim() !== "") changed[key] = value;
        }
        const profile = ctx.brand.update(changed);
        return { ok: true as const, changed, profile };
      },
    }),

    save_idea: tool({
      description:
        "Simpan satu ide atau draf konten. PANGGIL TOOL INI SEGERA saat pengguna meminta menyimpan/mencatat ide atau draf " +
        "(mis. 'simpan ide', 'catat', 'save') — jangan hanya mengobrol, bertanya, atau menawarkan pilihan dulu. Ambil format " +
        "(carousel, video, atau single) dan angle (storytelling, soft-sell, atau hard-sell) dari pesan pengguna. WAJIB isi " +
        "draft dengan isi ide atau judul yang mau diposting (topik/inti ide), jangan kosong. pillar adalah pilar konten " +
        "(mis. Produk, Testimoni, Cerita jamaah) — bukan angle. Tanya hanya jika format atau angle benar-benar tidak disebut. " +
        "Setelah tersimpan, tunjukkan id-nya.",
      inputSchema: z.object({
        format: contentFormat.describe("Format konten"),
        angle: contentAngle.describe("Pendekatan penulisan"),
        pillar: z.string().max(200).optional().describe("Pilar konten (mis. Produk, Testimoni, Cerita jamaah) — bukan angle"),
        draft: z.string().max(5000).describe("Isi ide atau judul yang mau diposting (wajib)"),
      }),
      execute: async ({ format, angle, pillar, draft }) => {
        // The schema requires both, but a direct call may still omit them: store nothing then.
        if (!format || !angle || !draft) return { ok: false as const, error: "Format, angle, dan draft (isi ide) wajib diisi" };
        const id = ctx.content.insert({ chatId: ctx.chatId, format, angle, pillar, draft });
        return { ok: true as const, id };
      },
    }),

    list_content: tool({
      description:
        "Daftar konten yang tersimpan di chat ini, terbaru dulu tidak — urut dari yang lama. Saring dengan status " +
        "(idea, draft, scheduled, posted) atau rentang tanggal terjadwal (from/to, YYYY-MM-DD). Pakai sebelum " +
        "memperbarui, menjadwalkan, atau menghapus untuk mendapatkan id-nya.",
      inputSchema: z.object({
        status: contentStatus.optional().describe("Saring berdasarkan status"),
        from: z.string().max(10).optional().describe("Tanggal terjadwal awal (YYYY-MM-DD)"),
        to: z.string().max(10).optional().describe("Tanggal terjadwal akhir (YYYY-MM-DD)"),
      }),
      execute: async ({ status, from, to }) => ({
        ok: true as const,
        items: ctx.content.list({ chatId: ctx.chatId, status, from, to }),
      }),
    }),

    update_content: tool({
      description:
        "Ubah konten yang sudah tersimpan. Isi hanya field yang berubah; yang kosong dibiarkan. Cari id-nya dengan " +
        "list_content dulu. Setelah berhasil, tunjukkan perubahan ke pengguna.",
      inputSchema: z.object({
        id: contentId,
        format: contentFormat.optional().describe("Format baru"),
        angle: contentAngle.optional().describe("Angle baru"),
        pillar: z.string().max(200).optional().describe("Pilar baru"),
        draft: z.string().max(5000).optional().describe("Draf baru"),
      }),
      execute: async ({ id, format, angle, pillar, draft }) => {
        if (!ctx.content.get(id)) return contentNotFound(id);
        const patch: { format?: typeof format; angle?: typeof angle; pillar?: string; draft?: string } = {};
        if (format !== undefined) patch.format = format;
        if (angle !== undefined) patch.angle = angle;
        if (pillar !== undefined) patch.pillar = pillar;
        if (draft !== undefined) patch.draft = draft;
        ctx.content.update(id, patch);
        return { ok: true as const };
      },
    }),

    schedule_content: tool({
      description:
        "Jadwalkan konten ke tanggal tertentu (YYYY-MM-DD) di kalender internal. Setelah dijadwalkan, konten " +
        "muncul di /calendar minggu itu. Cari id-nya dengan list_content dulu.",
      inputSchema: z.object({
        id: contentId,
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Tanggal terjadwal (YYYY-MM-DD)"),
      }),
      execute: async ({ id, date }) => {
        if (!ctx.content.get(id)) return contentNotFound(id);
        ctx.content.schedule(id, date);
        return { ok: true as const };
      },
    }),

    mark_posted: tool({
      description:
        "Tandai konten yang sudah tayang sebagai posted. Konten yang sudah dijadwalkan jadi keluar dari /calendar " +
        "tetapi tetap tersimpan. Cari id-nya dengan list_content dulu.",
      inputSchema: z.object({ id: contentId }),
      execute: async ({ id }) => {
        if (!ctx.content.get(id)) return contentNotFound(id);
        ctx.content.markPosted(id);
        return { ok: true as const };
      },
    }),

    delete_content: tool({
      description:
        "Hapus satu konten yang tersimpan. Hanya pemilik yang boleh; bagi helper akan ditolak. Cari id-nya dengan " +
        "list_content dulu.",
      inputSchema: z.object({ id: contentId }),
      execute: async ({ id }) => {
        if (!ctx.isOwner) return { ok: false as const, error: "Hapus konten hanya untuk pemilik" };
        if (!ctx.content.get(id)) return contentNotFound(id);
        ctx.content.remove(id);
        return { ok: true as const };
      },
    }),
  };
}
