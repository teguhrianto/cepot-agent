import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { BrandPatch, BrandStore } from "../brand/store";
import type { ContentItemStore } from "../content/store";
import type { BookingStore } from "../customer/store";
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
  /** Customer records (bookings, travellers, checklist, payments) the booking tools read and write. */
  bookings: BookingStore;
  /** True only for the owner; `delete_content` is refused for helpers. */
  isOwner: boolean;
}

// Llama 3.3 sends scalars as strings. z.coerce.boolean() would turn "false" into true, so map the strings by hand.
const looseBoolean = z.preprocess((v) => (v === "true" ? true : v === "false" ? false : v), z.boolean());

// Some models send numeric ids as strings ("12"), so ids are coerced.
const memoryId = z.coerce.number().int().positive().describe("ID memori (angka setelah tanda #)");
const contentId = z.coerce.number().int().positive().describe("ID konten (angka)");
const bookingId = z.coerce.number().int().positive().describe("ID booking (angka)");
const travellerId = z.coerce.number().int().positive().describe("ID traveller (angka)");
const checklistId = z.coerce.number().int().positive().describe("ID item checklist (angka)");
const money = z.coerce.number().min(0).describe("Jumlah uang (angka)");
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Tanggal (YYYY-MM-DD)");

const contentFormat = z.enum(["carousel", "video", "single"]);
const contentAngle = z.enum(["storytelling", "soft-sell", "hard-sell"]);
const contentStatus = z.enum(["idea", "draft", "scheduled", "posted"]);
const bookingStatus = z.enum(["active", "done", "cancelled"]);
const checklistStatus = z.enum(["missing", "received", "expires"]);

/** The answer for a missing memory, and for another user's private one (Ruling G). Also used by the turn runner. */
export const notFound = (id: number) => ({ ok: false as const, error: `Memori #${id} tidak ditemukan` });

/** The answer for a content id that does not exist. */
const contentNotFound = (id: number) => ({ ok: false as const, error: `Konten #${id} tidak ditemukan` });

/** The answer for a booking id that does not exist. */
const bookingNotFound = (id: number) => ({ ok: false as const, error: `Booking #${id} tidak ditemukan` });

/** The answer for a traveller id that does not exist. */
const travellerNotFound = (id: number) => ({ ok: false as const, error: `Traveller #${id} tidak ditemukan` });

/** The answer for a checklist item id that does not exist. */
const checklistNotFound = (id: number) => ({ ok: false as const, error: `Checklist #${id} tidak ditemukan` });

/** Whether a traveller id exists in any booking, and its booking id. */
function findTraveller(bookings: BookingStore, id: number): { bookingId: number } | null {
  for (const summary of bookings.list({})) {
    const detail = bookings.get(summary.booking.id);
    if (detail?.travellers.some((t) => t.id === id)) return { bookingId: summary.booking.id };
  }
  return null;
}

/** Whether a checklist item id exists in any booking. */
function checklistExists(bookings: BookingStore, id: number): boolean {
  for (const summary of bookings.list({})) {
    const detail = bookings.get(summary.booking.id);
    if (detail?.travellers.some((t) => t.checklist.some((c) => c.id === id))) return true;
  }
  return false;
}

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

    add_booking: tool({
      description:
        "Catat booking baru seorang pelanggan. Hanya nama panggilan, jangan data identitas. Daftar traveller beserta " +
        "nama panggilan dan hubungannya. dpAmount adalah jumlah DP yang dibayar saat booking (opsional). " +
        "Checklist dokumen dan jadwal pembayaran diisi otomatis dari paket aktif. Setelah berhasil, tunjukkan id-nya.",
      inputSchema: z.object({
        nickname: z.string().min(1).max(100).describe("Nama panggilan pelanggan"),
        package: z.string().min(1).max(200).describe("Nama paket"),
        agreedTotal: money.describe("Total biaya yang disepakati"),
        departureDate: dateStr.nullable().describe("Tanggal keberangkatan (YYYY-MM-DD) atau kosong"),
        status: bookingStatus.optional().describe("Status booking; kosong = active"),
        notes: z.string().max(500).optional().describe("Catatan tambahan"),
        dpAmount: money.optional().describe("Jumlah DP yang dibayar saat booking"),
        travellers: z
          .array(
            z.object({
              nickname: z.string().min(1).max(100).describe("Nama panggilan traveller"),
              relation: z.string().max(100).optional().describe("Hubungan dengan pelanggan"),
              notes: z.string().max(500).optional().describe("Catatan traveller"),
            }),
          )
          .optional()
          .describe("Daftar traveller yang ikut"),
      }),
      execute: async ({ nickname, package: pkg, agreedTotal, departureDate, status, notes, dpAmount, travellers }) => {
        const id = ctx.bookings.addBooking({
          nickname,
          package: pkg,
          agreedTotal,
          departureDate,
          status,
          notes,
          dpAmount,
          travellers,
        });
        return { ok: true as const, id };
      },
    }),

    update_booking: tool({
      description:
        "Ubah data booking yang sudah ada. Isi hanya field yang berubah; yang kosong dibiarkan. Cari id-nya dengan " +
        "list_bookings dulu. Mengubah tanggal keberangkatan menghitung ulang jadwal pembayaran yang belum ditimpa. " +
        "stageDueDates adalah tanggal manual per tahap (mis. {\"pelunasan\": \"2027-01-01\"}).",
      inputSchema: z.object({
        id: bookingId,
        nickname: z.string().min(1).max(100).optional().describe("Nama panggilan baru"),
        package: z.string().min(1).max(200).optional().describe("Nama paket baru"),
        agreedTotal: money.optional().describe("Total biaya baru"),
        departureDate: dateStr.nullable().optional().describe("Tanggal keberangkatan baru (YYYY-MM-DD) atau kosong"),
        status: bookingStatus.optional().describe("Status baru"),
        notes: z.string().max(500).optional().describe("Catatan baru"),
        stageDueDates: z.record(z.string(), dateStr).optional().describe("Tanggal manual per kunci tahap pembayaran"),
      }),
      execute: async ({ id, nickname, package: pkg, agreedTotal, departureDate, status, notes, stageDueDates }) => {
        if (!ctx.bookings.get(id)) return bookingNotFound(id);
        const patch: Parameters<BookingStore["updateBooking"]>[1] = {};
        if (nickname !== undefined) patch.nickname = nickname;
        if (pkg !== undefined) patch.package = pkg;
        if (agreedTotal !== undefined) patch.agreedTotal = agreedTotal;
        if (departureDate !== undefined) patch.departureDate = departureDate;
        if (status !== undefined) patch.status = status;
        if (notes !== undefined) patch.notes = notes;
        if (stageDueDates !== undefined) patch.stageDueDates = stageDueDates;
        ctx.bookings.updateBooking(id, patch);
        return { ok: true as const };
      },
    }),

    add_traveller: tool({
      description:
        "Tambahkan seorang traveller ke booking yang sudah ada. Hanya nama panggilan. Checklist dokumen traveller " +
        "diisi otomatis dari paket. Cari id booking dengan list_bookings dulu. Setelah berhasil, tunjukkan id-nya.",
      inputSchema: z.object({
        bookingId,
        nickname: z.string().min(1).max(100).describe("Nama panggilan traveller"),
        relation: z.string().max(100).optional().describe("Hubungan dengan pelanggan"),
        notes: z.string().max(500).optional().describe("Catatan traveller"),
      }),
      execute: async ({ bookingId: bid, nickname, relation, notes }) => {
        if (!ctx.bookings.get(bid)) return bookingNotFound(bid);
        const id = ctx.bookings.addTraveller(bid, { nickname, relation, notes });
        return { ok: true as const, id };
      },
    }),

    update_traveller: tool({
      description:
        "Ubah data traveller yang sudah ada. Isi hanya field yang berubah. Cari id-nya lewat booking_detail dulu.",
      inputSchema: z.object({
        id: travellerId,
        nickname: z.string().min(1).max(100).optional().describe("Nama panggilan baru"),
        relation: z.string().max(100).optional().describe("Hubungan baru"),
        notes: z.string().max(500).optional().describe("Catatan baru"),
      }),
      execute: async ({ id, nickname, relation, notes }) => {
        if (!findTraveller(ctx.bookings, id)) return travellerNotFound(id);
        const patch: Parameters<BookingStore["updateTraveller"]>[1] = {};
        if (nickname !== undefined) patch.nickname = nickname;
        if (relation !== undefined) patch.relation = relation;
        if (notes !== undefined) patch.notes = notes;
        ctx.bookings.updateTraveller(id, patch);
        return { ok: true as const };
      },
    }),

    set_checklist_item: tool({
      description:
        "Tandai status satu item checklist dokumen traveller (missing, received, atau expires) dan tanggal berlakunya " +
        "bila perlu. Cari id-nya lewat booking_detail dulu.",
      inputSchema: z.object({
        id: checklistId,
        status: checklistStatus.describe("Status dokumen"),
        dueDate: dateStr.optional().describe("Tanggal berlaku (YYYY-MM-DD), opsional"),
      }),
      execute: async ({ id, status, dueDate }) => {
        if (!checklistExists(ctx.bookings, id)) return checklistNotFound(id);
        ctx.bookings.setChecklistItem(id, status, dueDate);
        return { ok: true as const };
      },
    }),

    record_payment: tool({
      description:
        "Catat satu pembayaran dari pelanggan untuk booking tertentu. Setelah pembayaran, lunas menjadi true bila " +
        "total pembayaran mencapai total yang disepakati. Cari id booking dengan list_bookings dulu.",
      inputSchema: z.object({
        bookingId,
        amount: money.describe("Jumlah pembayaran"),
        datePaid: dateStr.describe("Tanggal bayar (YYYY-MM-DD)"),
        note: z.string().max(500).optional().describe("Catatan pembayaran"),
      }),
      execute: async ({ bookingId: bid, amount, datePaid, note }) => {
        if (!ctx.bookings.get(bid)) return bookingNotFound(bid);
        const id = ctx.bookings.recordPayment(bid, { amount, datePaid, note });
        return { ok: true as const, id, lunas: ctx.bookings.isLunas(bid) };
      },
    }),

    list_bookings: tool({
      description:
        "Daftar booking pelanggan. Saring dengan not_lunas (belum lunas), documents_missing (ada dokumen kurang), " +
        "stage_due_within (ada jadwal pembayaran jatuh tempo dalam N hari), departing_within (berangkat dalam N hari), " +
        "atau status. Pakai sebelum memperbarui, menambah traveller, atau menghapus untuk mendapatkan id-nya.",
      inputSchema: z.object({
        status: bookingStatus.optional().describe("Saring berdasarkan status"),
        not_lunas: looseBoolean.optional().describe("true = hanya yang belum lunas"),
        documents_missing: looseBoolean.optional().describe("true = hanya yang masih ada dokumen kurang"),
        stage_due_within: z.coerce.number().int().min(0).optional().describe("Ada jadwal pembayaran jatuh tempo dalam N hari"),
        departing_within: z.coerce.number().int().min(0).optional().describe("Berangkat dalam N hari"),
      }),
      execute: async ({ status, not_lunas, documents_missing, stage_due_within, departing_within }) => ({
        ok: true as const,
        items: ctx.bookings.list({
          status,
          notLunas: not_lunas,
          documentsMissing: documents_missing,
          stageDueWithinDays: stage_due_within,
          departingWithinDays: departing_within,
        }),
      }),
    }),

    booking_detail: tool({
      description:
        "Baca detail lengkap satu booking: data booking, traveller beserta checklist dokumen, jadwal pembayaran, dan " +
        "daftar pembayaran. Cari id-nya dengan list_bookings dulu.",
      inputSchema: z.object({ id: bookingId }),
      execute: async ({ id }) => {
        const detail = ctx.bookings.get(id);
        if (!detail) return bookingNotFound(id);
        return { ok: true as const, detail };
      },
    }),

    delete_booking: tool({
      description:
        "Hapus satu booking beserta traveller, checklist, jadwal pembayaran, dan pembayarannya. Hanya pemilik yang " +
        "boleh; bagi helper akan ditolak. Cari id-nya dengan list_bookings dulu.",
      inputSchema: z.object({ id: bookingId }),
      execute: async ({ id }) => {
        if (!ctx.isOwner) return { ok: false as const, error: "Hapus booking hanya untuk pemilik" };
        if (!ctx.bookings.get(id)) return bookingNotFound(id);
        ctx.bookings.deleteBooking(id);
        return { ok: true as const };
      },
    }),

    remove_traveller: tool({
      description:
        "Hapus satu traveller beserta checklist dokumennya. Hanya pemilik yang boleh; bagi helper akan ditolak. " +
        "Cari id-nya lewat booking_detail dulu.",
      inputSchema: z.object({ id: travellerId }),
      execute: async ({ id }) => {
        if (!ctx.isOwner) return { ok: false as const, error: "Hapus traveller hanya untuk pemilik" };
        if (!findTraveller(ctx.bookings, id)) return travellerNotFound(id);
        ctx.bookings.removeTraveller(id);
        return { ok: true as const };
      },
    }),
  };
}
