import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { ModelMessage } from "ai";
import { describe, it, expect } from "vitest";
import type { CepotAgent } from "../src/agent/cepot-agent";
import { COPY } from "../src/agent/copy";
import { InteractionStore } from "../src/agent/interactions";
import { MAX_STEPS, TurnRunner } from "../src/agent/runner";
import { BrandStore } from "../src/brand/store";
import { ContentItemStore } from "../src/content/store";
import { BookingStore } from "../src/customer/store";
import { HistoryStore } from "../src/history/store";
import { MemoryStore } from "../src/memory/store";
import { ModelRouter } from "../src/models/router";
import { parseModelSpec } from "../src/models/specs";
import { UsageStore } from "../src/models/usage";
import { loadPack } from "../src/packs/registry";
import { BudgetExhaustedError, SubrequestBudget } from "../src/runtime/budget";
import type { InlineButton, TelegramClient } from "../src/telegram/client";
import { scriptedModel, type ScriptedStep } from "./helpers/fake-model";

let n = 0;
const stub = () => env.CEPOT.getByName(`runner-test-${n++}`);

const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);
const TODAY = "2026-12-03";
const CHAT = 100;
const USER = 7;
const SPEC = parseModelSpec("workers-ai/@cf/scripted");
const ONE_AT_A_TIME = "Satu pertanyaan atau konfirmasi dalam satu waktu";

interface Sent {
  chatId: number;
  html: string;
  buttons?: InlineButton[][];
}

function fakeTelegram() {
  const sent: Sent[] = [];
  const telegram: TelegramClient = {
    async sendMessage(chatId, html, buttons) {
      sent.push({ chatId, html, buttons });
      return [1000 + sent.length];
    },
    async answerCallbackQuery() {},
    async editMessageText() {},
    async sendChatAction() {},
    async setWebhook() {},
  };
  return { telegram, sent };
}

type RunRow = { status: string; steps: number; error_code: string | null; messages_json: string };

function harness(state: DurableObjectState, script: ScriptedStep[], budget = new SubrequestBudget()) {
  const sql = state.storage.sql;
  const model = scriptedModel(script);
  const memory = new MemoryStore(sql, () => NOW);
  const history = new HistoryStore(sql);
  const interactions = new InteractionStore(sql, () => NOW);
  const brand = new BrandStore(sql, () => NOW);
  const content = new ContentItemStore(sql, () => NOW);
  const pack = loadPack("general");
  const bookings = new BookingStore(sql, pack, () => NOW);
  const { telegram, sent } = fakeTelegram();
  const roles = { chat: [SPEC], writing: [SPEC], background: [SPEC] };
  const router = new ModelRouter({ factory: () => model, roles, budget, usage: new UsageStore(sql, () => NOW) });
  const runner = new TurnRunner({
    sql,
    router,
    budget,
    telegram,
    memory,
    history,
    interactions,
    brand,
    content,
    bookings,
    ownerId: USER,
    pack,
    now: () => NOW,
    today: () => TODAY,
    language: "id",
  });
  const row = (updateId: number) =>
    sql
      .exec<RunRow>("SELECT status, steps, error_code, messages_json FROM turn_runs WHERE update_id = ?", updateId)
      .toArray()[0];
  const saved = (updateId: number) => JSON.parse(row(updateId)!.messages_json) as ModelMessage[];
  const calls = () => model.doGenerateCalls.length;
  return { runner, model, memory, interactions, sent, sql, budget, row, saved, calls };
}

const turn = (updateId: number, text = "halo") => ({ updateId, chatId: CHAT, fromId: USER, text });

/** Ids of tool calls in `messages` that have no tool result, in call order. */
function unanswered(messages: ModelMessage[]): string[] {
  const calls: string[] = [];
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const p of m.content) if (p.type === "tool-call") calls.push(p.toolCallId);
    }
    if (m.role === "tool") {
      for (const p of m.content) if (p.type === "tool-result") answered.add(p.toolCallId);
    }
  }
  return calls.filter((id) => !answered.has(id));
}

/** Every tool result in `messages`, in order, as [toolCallId, output]. */
function results(messages: ModelMessage[]): [string, unknown][] {
  return messages.flatMap((m) =>
    m.role === "tool"
      ? m.content.flatMap((p) => (p.type === "tool-result" ? [[p.toolCallId, p.output] as [string, unknown]] : []))
      : [],
  );
}

const ASK = { question: "Konten untuk Instagram mau format apa?", options: ["Carousel", "Reels", "Story"] };

describe("TurnRunner", () => {
  it("answers a text-only step with a reply in one step", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ text: "Halo juga!" }]);
      expect(await h.runner.start(turn(1, "halo"))).toEqual({ kind: "reply", markdown: "Halo juga!" });
      expect(h.row(1)).toMatchObject({ status: "done", steps: 1, error_code: null });
      expect(h.calls()).toBe(1);
      // The system prompt is built by buildContext and the user text is the last message.
      const prompt = h.model.doGenerateCalls[0]!.prompt;
      expect(prompt[0]).toMatchObject({ role: "system" });
      expect(JSON.stringify(prompt[0])).toContain(TODAY);
      expect(prompt.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "halo" }] });
      expect(h.sent).toEqual([]);
    });
  });

  it("runs an executable tool, then replies on the next step", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [
        { toolCalls: [{ name: "remember", input: { text: "Toko buka jam 9" } }] },
        { text: "Sudah saya catat." },
      ]);
      expect(await h.runner.start(turn(2, "ingat toko buka jam 9"))).toEqual({
        kind: "reply",
        markdown: "Sudah saya catat.",
      });
      expect(h.memory.list(["workspace"]).map((m) => m.text)).toEqual(["Toko buka jam 9"]);
      expect(h.row(2)).toMatchObject({ status: "done", steps: 2 });
      expect(unanswered(h.saved(2))).toEqual([]);
    });
  });

  it("pauses on ask_user with one option button per row", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "ask_user", input: ASK }] }]);
      const outcome = await h.runner.start(turn(3, "buatkan konten"));
      expect(outcome.kind).toBe("paused");
      const id = (outcome as { interactionId: number }).interactionId;

      expect(h.sent).toHaveLength(1);
      const msg = h.sent[0]!;
      expect(msg.chatId).toBe(CHAT);
      expect(msg.html).toContain(ASK.question);
      expect(msg.buttons).toEqual([
        [{ text: "Carousel", data: `q:${id}:0` }],
        [{ text: "Reels", data: `q:${id}:1` }],
        [{ text: "Story", data: `q:${id}:2` }],
      ]);

      const i = h.interactions.get(id)!;
      expect(i).toMatchObject({
        kind: "question",
        chatId: CHAT,
        fromId: USER,
        runUpdateId: 3,
        toolCallId: "call-1-1",
        payload: { tool: "ask_user", input: ASK },
        messageId: 1001,
        resolvedAt: null,
      });
      expect(h.interactions.verifyHash(i)).toBe(true);
      expect(h.row(3)).toMatchObject({ status: "waiting", steps: 1 });
      // Only the paused call is waiting for its result.
      expect(unanswered(h.saved(3))).toEqual(["call-1-1"]);
    });
  });

  it("escapes HTML in the question", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "ask_user", input: { question: "A <b> & C?", options: ["x", "y"] } }] }]);
      await h.runner.start(turn(4));
      expect(h.sent[0]!.html).toContain("A &lt;b&gt; &amp; C?");
      expect(h.sent[0]!.html).not.toContain("<b> &");
    });
  });

  it("asks for approval before forget, with Ya/Batal buttons and the memory text", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const m = new MemoryStore(state.storage.sql, () => NOW).remember(`user:${USER}`, "preference", "Suka kopi <tanpa> gula");
      // The model sends the id as a string; the tool schema coerces it.
      const h = harness(state, [{ toolCalls: [{ name: "forget", input: { id: String(m.id) } }] }]);
      const outcome = await h.runner.start(turn(5, "lupakan soal kopi"));
      expect(outcome.kind).toBe("paused");
      const id = (outcome as { interactionId: number }).interactionId;

      expect(h.sent).toHaveLength(1);
      expect(h.sent[0]!.html).toContain("Suka kopi &lt;tanpa&gt; gula");
      expect(h.sent[0]!.buttons).toEqual([
        [
          { text: COPY.approveForget, data: `ap:${id}:y` },
          { text: COPY.cancel, data: `ap:${id}:n` },
        ],
      ]);
      expect(h.interactions.get(id)).toMatchObject({
        kind: "approval",
        runUpdateId: 5,
        toolCallId: "call-1-1",
        payload: { tool: "forget", input: { id: m.id }, memoryText: "Suka kopi <tanpa> gula" },
      });
      expect(h.row(5)).toMatchObject({ status: "waiting" });
      // Nothing is deleted until the button is pressed.
      expect(h.memory.get(m.id)).not.toBeNull();
    });
  });

  it("does not pause on forget for another user's memory (Ruling G); the turn continues", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const sql = state.storage.sql;
      const other = new MemoryStore(sql, () => NOW).remember("user:999", "preference", "rahasia orang lain");
      const h = harness(state, [
        { toolCalls: [{ name: "forget", input: { id: other.id } }] },
        { text: "Memori itu tidak ada." },
      ]);
      expect(await h.runner.start(turn(6, "hapus memori"))).toEqual({ kind: "reply", markdown: "Memori itu tidak ada." });
      expect(h.sent).toEqual([]);
      expect(sql.exec("SELECT COUNT(*) AS n FROM pending_interactions").one().n).toBe(0);
      expect(results(h.saved(6))).toEqual([
        ["call-1-1", { type: "json", value: { ok: false, error: `Memori #${other.id} tidak ditemukan` } }],
      ]);
      expect(h.memory.get(other.id)?.text).toBe("rahasia orang lain");
      expect(h.row(6)).toMatchObject({ status: "done", steps: 2 });
    });
  });

  it("does not pause on forget for a missing memory", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "forget", input: { id: 4242 } }] }, { text: "Tidak ada." }]);
      expect(await h.runner.start(turn(7))).toEqual({ kind: "reply", markdown: "Tidak ada." });
      expect(h.sent).toEqual([]);
      expect(results(h.saved(7))[0]![1]).toEqual({
        type: "json",
        value: { ok: false, error: "Memori #4242 tidak ditemukan" },
      });
    });
  });

  it("resumes a paused ask_user with the answer and replies", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "ask_user", input: ASK }] }, { text: "Oke, carousel 5 slide." }]);
      const paused = (await h.runner.start(turn(8, "buatkan konten"))) as { kind: "paused"; interactionId: number };
      const toolCallId = h.interactions.get(paused.interactionId)!.toolCallId!;

      const outcome = await h.runner.resume(8, { toolCallId, toolName: "ask_user", output: "Carousel" });
      expect(outcome).toEqual({ kind: "reply", markdown: "Oke, carousel 5 slide." });
      expect(h.row(8)).toMatchObject({ status: "done", steps: 2 });

      // The second model call saw the answer as the tool result.
      const prompt = h.model.doGenerateCalls[1]!.prompt;
      expect(prompt.at(-1)).toMatchObject({
        role: "tool",
        content: [{ type: "tool-result", toolCallId, toolName: "ask_user", output: { type: "text", value: "Carousel" } }],
      });
      expect(unanswered(h.saved(8))).toEqual([]);
    });
  });

  it("resumes an approved forget with a JSON result", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const sql = state.storage.sql;
      const m = new MemoryStore(sql, () => NOW).remember("workspace", "fact", "harga lama");
      const h = harness(state, [{ toolCalls: [{ name: "forget", input: { id: m.id } }] }, { text: "Sudah dihapus." }]);
      const paused = (await h.runner.start(turn(9))) as { interactionId: number };
      const toolCallId = h.interactions.get(paused.interactionId)!.toolCallId!;
      expect(await h.runner.resume(9, { toolCallId, toolName: "forget", output: { ok: true } })).toEqual({
        kind: "reply",
        markdown: "Sudah dihapus.",
      });
      expect(results(h.saved(9))).toEqual([[toolCallId, { type: "json", value: { ok: true } }]]);
    });
  });

  it("is idempotent: a repeated start or resume never sends twice or calls the model again", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "ask_user", input: ASK }] }, { text: "Siap." }]);
      const first = (await h.runner.start(turn(10))) as { kind: "paused"; interactionId: number };

      // Still waiting: same interaction, no second message, no model call.
      expect(await h.runner.start(turn(10))).toEqual(first);
      expect(await h.runner.resume(10)).toEqual(first);
      // A result for a call that isn't open is ignored.
      expect(await h.runner.resume(10, { toolCallId: "nope", toolName: "ask_user", output: "x" })).toEqual(first);
      expect(h.sent).toHaveLength(1);
      expect(h.calls()).toBe(1);

      const toolCallId = h.interactions.get(first.interactionId)!.toolCallId!;
      const reply = { kind: "reply", markdown: "Siap." };
      expect(await h.runner.resume(10, { toolCallId, toolName: "ask_user", output: "Reels" })).toEqual(reply);
      // Done: a double tap or a repeated start returns the reply without another model call or a second result.
      expect(await h.runner.resume(10, { toolCallId, toolName: "ask_user", output: "Story" })).toEqual(reply);
      expect(await h.runner.start(turn(10))).toEqual(reply);
      expect(h.calls()).toBe(2);
      expect(results(h.saved(10))).toHaveLength(1);
      expect(h.sent).toHaveLength(1);
    });
  });

  it("defers without calling the model when the budget is below the step reserve, then continues", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const budget = new SubrequestBudget();
      budget.take(budget.remaining() - 5); // 5 left
      const h = harness(state, [{ text: "Halo!" }], budget);
      expect(await h.runner.start(turn(11))).toEqual({ kind: "deferred" });
      expect(h.calls()).toBe(0);
      expect(h.row(11)).toMatchObject({ status: "deferred", steps: 0 });
      expect(h.saved(11).at(-1)).toEqual({ role: "user", content: "halo" });

      budget.reset(); // a fresh invocation
      expect(await h.runner.resume(11)).toEqual({ kind: "reply", markdown: "Halo!" });
      expect(h.row(11)).toMatchObject({ status: "done", steps: 1 });
    });
  });

  it("defers, never fails, when the router throws BudgetExhaustedError, and keeps the steps so far", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [
        { toolCalls: [{ name: "remember", input: { text: "Paket hemat 25 juta" } }] },
        new BudgetExhaustedError(),
        { text: "Tercatat." },
      ]);
      expect(await h.runner.start(turn(12))).toEqual({ kind: "deferred" });
      expect(h.row(12)).toMatchObject({ status: "deferred", steps: 1, error_code: null });
      expect(unanswered(h.saved(12))).toEqual([]);
      expect(await h.runner.resume(12)).toEqual({ kind: "reply", markdown: "Tercatat." });
      expect(h.row(12)).toMatchObject({ status: "done", steps: 2 });
      expect(h.memory.list(["workspace"])).toHaveLength(1);
    });
  });

  it("fails with a 6-character error code when every model is out of quota", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [new Error("4006: you have used up your daily free allocation of 10,000 neurons")]);
      const outcome = await h.runner.start(turn(13));
      expect(outcome).toMatchObject({ kind: "failed", allQuota: true });
      const code = (outcome as { errorCode: string }).errorCode;
      expect(code).toMatch(/^[0-9a-z]{6}$/);
      expect(h.row(13)).toMatchObject({ status: "failed", error_code: code });
      // A failed run is final: loading it again returns the same code without another model call.
      // The quota copy survives a reload (a retried failure notice must not say "busy").
      expect(await h.runner.start(turn(13))).toMatchObject({ kind: "failed", errorCode: code, allQuota: true });
      expect(await h.runner.resume(13)).toMatchObject({ kind: "failed", errorCode: code, allQuota: true });
      expect(h.calls()).toBe(1);
    });
  });

  it("reports allQuota false when the models are only busy", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [new Error("Rate limit exceeded")]);
      expect(await h.runner.start(turn(14))).toMatchObject({ kind: "failed", allQuota: false });
      expect(await h.runner.resume(14)).toMatchObject({ kind: "failed", allQuota: false });
    });
  });

  it("continues after a call to an unknown tool", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "foo", input: { a: 1 } }] }, { text: "Maaf, saya coba cara lain." }]);
      expect(await h.runner.start(turn(15))).toEqual({ kind: "reply", markdown: "Maaf, saya coba cara lain." });
      expect(h.sent).toEqual([]);
      // The AI SDK answered the unknown call with an error result.
      const [[id, output]] = results(h.saved(15)) as [[string, { type: string }]];
      expect(id).toBe("call-1-1");
      expect(output.type).toMatch(/^error-/);
    });
  });

  it("does not pause on an ask_user call with invalid input", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [
        { toolCalls: [{ name: "ask_user", input: { question: "Yang mana?", options: ["satu"] } }] },
        { text: "Saya tanya ulang nanti." },
      ]);
      expect(await h.runner.start(turn(16))).toEqual({ kind: "reply", markdown: "Saya tanya ulang nanti." });
      expect(h.sent).toEqual([]);
      expect(unanswered(h.saved(16))).toEqual([]);
    });
  });

  it(`stops after ${MAX_STEPS} steps and replies`, async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const loop: ScriptedStep[] = Array.from({ length: 7 }, () => ({
        toolCalls: [{ name: "search_memory", input: { query: "kopi" } }],
      }));
      const h = harness(state, loop);
      expect(await h.runner.start(turn(17))).toEqual({ kind: "reply", markdown: COPY.tooManySteps });
      expect(h.calls()).toBe(MAX_STEPS);
      expect(h.row(17)).toMatchObject({ status: "done", steps: MAX_STEPS });
    });
  });

  describe(`at step ${MAX_STEPS} (Ruling H)`, () => {
    const STEP_LIMIT = { type: "json", value: { ok: false, error: "Batas langkah tercapai" } };
    /** MAX_STEPS - 1 executable steps, then `last` as the final allowed step. */
    const upTo = (last: ScriptedStep): ScriptedStep[] => [
      ...Array.from({ length: MAX_STEPS - 1 }, () => ({ toolCalls: [{ name: "search_memory", input: { query: "kopi" } }] })),
      last,
    ];
    const finalCall = `call-${MAX_STEPS}-1`;

    it("never pauses on forget: no approval, no buttons, the memory is kept", async () => {
      await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
        const sql = state.storage.sql;
        const m = new MemoryStore(sql, () => NOW).remember("workspace", "fact", "harga lama");
        const h = harness(state, upTo({ toolCalls: [{ name: "forget", input: { id: m.id } }] }));
        expect(await h.runner.start(turn(20))).toEqual({ kind: "reply", markdown: COPY.tooManySteps });
        expect(h.calls()).toBe(MAX_STEPS);
        expect(sql.exec("SELECT COUNT(*) AS n FROM pending_interactions").one().n).toBe(0);
        expect(h.sent).toEqual([]);
        expect(h.memory.get(m.id)?.text).toBe("harga lama");
        expect(h.row(20)).toMatchObject({ status: "done", steps: MAX_STEPS });
        const saved = h.saved(20);
        expect(Object.fromEntries(results(saved))[finalCall]).toEqual(STEP_LIMIT);
        expect(unanswered(saved)).toEqual([]);
      });
    });

    it("never pauses on ask_user: no question is sent", async () => {
      await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
        const sql = state.storage.sql;
        const h = harness(state, upTo({ toolCalls: [{ name: "ask_user", input: ASK }] }));
        expect(await h.runner.start(turn(21))).toEqual({ kind: "reply", markdown: COPY.tooManySteps });
        expect(h.calls()).toBe(MAX_STEPS);
        expect(sql.exec("SELECT COUNT(*) AS n FROM pending_interactions").one().n).toBe(0);
        expect(h.sent).toEqual([]);
        expect(h.row(21)).toMatchObject({ status: "done", steps: MAX_STEPS });
        const saved = h.saved(21);
        expect(Object.fromEntries(results(saved))[finalCall]).toEqual(STEP_LIMIT);
        expect(unanswered(saved)).toEqual([]);
      });
    });

    it("replies tooManySteps, not the final step's text, when that step made tool calls", async () => {
      await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
        const h = harness(
          state,
          upTo({ text: "Saya cek dulu…", toolCalls: [{ name: "search_memory", input: { query: "harga" } }] }),
        );
        expect(await h.runner.start(turn(22))).toEqual({ kind: "reply", markdown: COPY.tooManySteps });
        expect(h.row(22)).toMatchObject({ status: "done", steps: MAX_STEPS });
        // Loading the done run again gives the same reply.
        expect(await h.runner.start(turn(22))).toEqual({ kind: "reply", markdown: COPY.tooManySteps });
        expect(unanswered(h.saved(22))).toEqual([]);
      });
    });

    it("still replies with the text when the final step is a plain answer", async () => {
      await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
        const h = harness(state, upTo({ text: "Ketemu: harga 25 juta." }));
        expect(await h.runner.start(turn(23))).toEqual({ kind: "reply", markdown: "Ketemu: harga 25 juta." });
        expect(h.calls()).toBe(MAX_STEPS);
      });
    });
  });

  it("with several pausing calls in one step, pauses on the first valid one and answers the rest", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const sql = state.storage.sql;
      const store = new MemoryStore(sql, () => NOW);
      const others = store.remember("user:999", "fact", "punya orang lain");
      const mine = store.remember("workspace", "fact", "jam buka 9");
      const h = harness(state, [
        {
          toolCalls: [
            { name: "remember", input: { text: "suka carousel" } }, // call-1-1: runs inside the step
            { name: "forget", input: { id: others.id } }, // call-1-2: out of scope, "not found"
            { name: "ask_user", input: ASK }, // call-1-3: the first valid pausing call
            { name: "forget", input: { id: mine.id } }, // call-1-4: valid, but one at a time
          ],
        },
        { text: "Baik." },
      ]);
      const outcome = await h.runner.start(turn(18));
      expect(outcome.kind).toBe("paused");
      const i = h.interactions.get((outcome as { interactionId: number }).interactionId)!;
      expect(i).toMatchObject({ kind: "question", toolCallId: "call-1-3" });
      expect(h.sent).toHaveLength(1);
      expect(sql.exec("SELECT COUNT(*) AS n FROM pending_interactions").one().n).toBe(1);

      // Saved: every call but the paused one has its result, in call order.
      const saved = h.saved(18);
      expect(unanswered(saved)).toEqual(["call-1-3"]);
      expect(results(saved).map(([id]) => id)).toEqual(["call-1-1", "call-1-2", "call-1-4"]);
      expect(Object.fromEntries(results(saved))).toMatchObject({
        "call-1-2": { type: "json", value: { ok: false, error: `Memori #${others.id} tidak ditemukan` } },
        "call-1-4": { type: "json", value: { ok: false, error: ONE_AT_A_TIME } },
      });

      expect(await h.runner.resume(18, { toolCallId: "call-1-3", toolName: "ask_user", output: "Reels" })).toEqual({
        kind: "reply",
        markdown: "Baik.",
      });
      // The next model call had a result for every call, ordered like the calls.
      const toolMessage = h.model.doGenerateCalls[1]!.prompt.at(-1)!;
      expect(toolMessage.role).toBe("tool");
      expect((toolMessage.content as { toolCallId: string }[]).map((p) => p.toolCallId)).toEqual([
        "call-1-1",
        "call-1-2",
        "call-1-3",
        "call-1-4",
      ]);
      expect(unanswered(h.saved(18))).toEqual([]);
      expect(store.get(mine.id)).not.toBeNull();
    });
  });

  it("keeps callback data within Telegram's 64 bytes", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const h = harness(state, [{ toolCalls: [{ name: "ask_user", input: { question: "?", options: ["a", "b", "c", "d"] } }] }]);
      await h.runner.start(turn(19));
      const data = h.sent[0]!.buttons!.flat().map((b) => b.data);
      expect(data).toHaveLength(4);
      for (const d of data) {
        expect(d).toMatch(/^q:\d+:[0-3]$/);
        expect(new TextEncoder().encode(d).length).toBeLessThanOrEqual(64);
      }
    });
  });
});

describe("InteractionStore", () => {
  const base = {
    kind: "approval" as const,
    chatId: CHAT,
    fromId: USER,
    runUpdateId: null,
    toolCallId: null,
    payload: { tool: "forget", input: { id: 3 } },
  };

  it("creates, reads and records the message id", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const store = new InteractionStore(state.storage.sql, () => NOW);
      const created = store.create(base);
      expect(created).toEqual({ ...base, id: created.id, messageId: null, createdAt: NOW, resolvedAt: null, resolution: null });
      store.setMessageId(created.id, 55);
      expect(store.get(created.id)).toEqual({ ...created, messageId: 55 });
      expect(store.get(created.id + 1)).toBeNull();
    });
  });

  it("resolves once; a second resolve (double tap) returns false", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const store = new InteractionStore(state.storage.sql, () => NOW);
      const i = store.create(base);
      expect(store.resolve(i.id, "approved")).toBe(true);
      expect(store.resolve(i.id, "declined")).toBe(false);
      expect(store.get(i.id)).toMatchObject({ resolvedAt: NOW, resolution: "approved" });
    });
  });

  it("supersedes only the chat's open interactions", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const store = new InteractionStore(state.storage.sql, () => NOW);
      const a = store.create(base);
      const b = store.create({ ...base, kind: "question" });
      const done = store.create(base);
      store.resolve(done.id, "approved");
      const elsewhere = store.create({ ...base, chatId: 555 });
      expect(store.supersedeOpen(CHAT)).toBe(2);
      expect(store.get(a.id)?.resolution).toBe("superseded");
      expect(store.get(b.id)?.resolution).toBe("superseded");
      expect(store.get(done.id)?.resolution).toBe("approved");
      expect(store.get(elsewhere.id)?.resolvedAt).toBeNull();
      expect(store.supersedeOpen(CHAT)).toBe(0);
    });
  });

  it("verifyHash detects a payload changed after creation", async () => {
    await runInDurableObject(stub(), async (_agent: CepotAgent, state) => {
      const sql = state.storage.sql;
      const store = new InteractionStore(sql, () => NOW);
      const i = store.create({ ...base, payload: { tool: "forget", input: { id: 3 }, memoryText: "kopi" } });
      const stored = sql.exec<{ payload_hash: string }>("SELECT payload_hash FROM pending_interactions").one();
      expect(stored.payload_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(store.verifyHash(store.get(i.id)!)).toBe(true);
      // Key order doesn't matter (canonical JSON)...
      expect(store.verifyHash({ ...i, payload: { memoryText: "kopi", input: { id: 3 }, tool: "forget" } })).toBe(true);
      // ...but content does.
      sql.exec("UPDATE pending_interactions SET payload_json = ? WHERE id = ?", '{"input":{"id":4},"tool":"forget"}', i.id);
      expect(store.verifyHash(store.get(i.id)!)).toBe(false);
    });
  });
});
