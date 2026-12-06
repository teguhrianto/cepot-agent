import type {
  AssistantModelMessage,
  JSONValue,
  ModelMessage,
  ToolModelMessage,
  ToolResultPart,
  UserModelMessage,
} from "ai";
import { z } from "zod";
import type { BrandStore } from "../brand/store";
import type { ContentItemStore } from "../content/store";
import type { BookingStore } from "../customer/store";
import type { HistoryStore } from "../history/store";
import type { Language } from "../language";
import type { MemoryStore } from "../memory/store";
import { AllModelsFailedError, findBudgetExhausted } from "../models/errors";
import type { GenerateResult, ModelRouter } from "../models/router";
import { classifyRole, type Role } from "../models/specs";
import type { Pack } from "../packs/types";
import type { SubrequestBudget } from "../runtime/budget";
import type { InlineButton, TelegramClient } from "../telegram/client";
import { buildContext } from "./context";
import { getCopy, type Copy } from "./copy";
import type { Interaction, InteractionStore } from "./interactions";
import { buildTools, notFound, PAUSING_TOOLS } from "./tools";

/** Most model steps one turn may take, across pauses and deferrals. */
export const MAX_STEPS = 6;
/** Subrequests a new turn needs before it starts. The agent checks this before calling `start`. */
export const TURN_START_RESERVE = 10;
/** Subrequests one model step needs: up to 3 model attempts plus up to 4 Telegram sends. */
export const STEP_RESERVE = 7;

export type RunOutcome =
  | { kind: "reply"; markdown: string }
  | { kind: "paused"; interactionId: number }
  | { kind: "deferred" }
  | { kind: "failed"; errorCode: string; allQuota: boolean };

export interface TurnRunnerDeps {
  sql: SqlStorage;
  router: ModelRouter;
  budget: SubrequestBudget;
  telegram: TelegramClient;
  memory: MemoryStore;
  history: HistoryStore;
  interactions: InteractionStore;
  /** The active pack: its persona and skills shape the prompt and back `use_skill`. */
  pack: Pack;
  /** The brand profile read before every turn and written by the brand tools. */
  brand: BrandStore;
  /** Saved content ideas and drafts the content tools read and write. */
  content: ContentItemStore;
  /** Customer records the booking tools read and write. */
  bookings: BookingStore;
  /** The owner's Telegram id; `delete_content` is refused for anyone else. */
  ownerId: number;
  now: () => number;
  /** Today's date as YYYY-MM-DD, for the system prompt. */
  today: () => string;
  /** The language of the bot's own messages. */
  language: Language;
}

type RunStatus = "running" | "waiting" | "deferred" | "done" | "failed";

/** One turn as saved in `turn_runs`. `messages` is the whole prompt so far, without the system prompt. */
interface Run {
  updateId: number;
  chatId: number;
  fromId: number;
  messages: ModelMessage[];
  steps: number;
  status: RunStatus;
  errorCode: string | null;
  /** For a failed run: every model was out of quota. */
  allQuota: boolean;
  /** The role this turn routes to; recomputed from the user text when a saved run is resumed. */
  role?: Role;
}

type RunRow = {
  update_id: number;
  chat_id: number;
  from_id: number;
  messages_json: string;
  steps: number;
  status: string;
  error_code: string | null;
  all_quota: number;
};

interface ToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/** How to pause on one pausing tool call: the interaction to create and the message with buttons to send. */
interface PausePlan {
  call: ToolCall;
  kind: Interaction["kind"];
  payload: unknown;
  html: string;
  buttons: (interactionId: number) => InlineButton[][];
}

// Results the runner gives tool calls itself. The model reads them, so they are not in COPY.
const ONE_AT_A_TIME = "Satu pertanyaan atau konfirmasi dalam satu waktu";
const NOT_RUN = "Alat tidak dijalankan";
const INVALID_INPUT = "Input alat tidak valid";
const STEP_LIMIT_REACHED = "Batas langkah tercapai";
const toolError = (error: string) => ({ ok: false as const, error });

// The AI SDK has already validated these inputs against the tool schemas (an invalid call gets an
// error result and is never open). These checks only narrow the types.
const askUserInput = z.object({ question: z.string().min(1), options: z.array(z.string().min(1)).min(2).max(4) });
const forgetInput = z.object({ id: z.coerce.number().int().positive() });

/**
 * Runs a turn as single model steps and saves the conversation in `turn_runs` after every step,
 * so a turn can pause for a button press, defer to a fresh invocation, and resume later.
 *
 * Before every model call, every tool call in the saved messages has a result (the AI SDK rejects
 * the prompt otherwise). Executable tools get theirs from the AI SDK inside the step. Pausing tools
 * (`ask_user`, `forget`) have no `execute`: the runner pauses on the first valid one and answers
 * every other open call itself.
 *
 * The runner never schedules anything: on `deferred` the caller re-runs the turn with `resume`.
 */
export class TurnRunner {
  private readonly copy: Copy;

  constructor(private readonly deps: TurnRunnerDeps) {
    this.copy = getCopy(this.deps.language);
  }

  /** Starts the turn for an update. For an update that already has a run, continues that run instead. */
  async start(u: { updateId: number; chatId: number; fromId: number; text: string; role?: Role }): Promise<RunOutcome> {
    const existing = this.load(u.updateId);
    if (existing) return this.proceed(existing);

    const { messages } = buildContext(
      {
        chatId: u.chatId,
        fromId: u.fromId,
        userText: u.text,
        today: this.deps.today(),
        language: this.deps.language,
        excludeUpdateId: u.updateId,
      },
      this.deps,
    );
    const run: Run = {
      updateId: u.updateId,
      chatId: u.chatId,
      fromId: u.fromId,
      messages,
      steps: 0,
      status: "running",
      errorCode: null,
      allQuota: false,
      role: u.role,
    };
    this.save(run);
    return this.loop(run);
  }

  /**
   * Continues a waiting or deferred run. `toolResult` answers the call the run paused on; a result
   * for a call that isn't open (a double tap, a stale button) is ignored. A done or failed run
   * returns its outcome again without calling the model.
   * @throws Error when the update has no run.
   */
  async resume(
    updateId: number,
    toolResult?: { toolCallId: string; toolName: string; output: unknown },
  ): Promise<RunOutcome> {
    const run = this.load(updateId);
    if (!run) throw new Error(`No turn run for update ${updateId}`);
    if (toolResult && run.status !== "done" && run.status !== "failed") {
      const open = openToolCalls(run.messages).some(
        (c) => c.toolCallId === toolResult.toolCallId && c.toolName === toolResult.toolName,
      );
      if (open) {
        addToolResults(run.messages, [toolResultPart(toolResult, toolResult.output)]);
        run.status = "running";
        this.save(run);
      }
    }
    return this.proceed(run);
  }

  private proceed(run: Run): Promise<RunOutcome> {
    if (run.status === "done") return Promise.resolve({ kind: "reply", markdown: replyText(run, this.copy) });
    if (run.status === "failed") {
      return Promise.resolve({ kind: "failed", errorCode: run.errorCode ?? newErrorCode(), allQuota: run.allQuota });
    }
    return this.loop(run);
  }

  private async loop(run: Run): Promise<RunOutcome> {
    const { router, budget, memory, history, pack, brand, content, bookings, ownerId } = this.deps;
    const tools = buildTools({
      chatId: run.chatId,
      fromId: run.fromId,
      memory,
      history,
      updateId: run.updateId,
      pack,
      brand,
      content,
      bookings,
      isOwner: run.fromId === ownerId,
    });

    for (;;) {
      const pause = this.settleOpenCalls(run);
      if (pause) return this.pause(run, pause);
      if (run.steps >= MAX_STEPS) return this.finish(run);
      if (!budget.canAfford(STEP_RESERVE)) return this.defer(run);

      let step: GenerateResult;
      // A saved run resumed in a fresh invocation has no role, so it is recomputed from the turn's text.
      const role = run.role ?? classifyRole(userText(run.messages));
      try {
        // The system prompt is rebuilt each step, so memories saved earlier in the turn are in it.
        ({ result: step } = await router.generate(role, { system: this.system(run), messages: run.messages, tools }));
      } catch (err) {
        if (findBudgetExhausted(err)) return this.defer(run);
        if (err instanceof AllModelsFailedError) return this.fail(run, err);
        throw err;
      }

      // One step per call, so these are this step's assistant message and the results of the tools it ran.
      run.messages.push(...step.responseMessages);
      run.steps += 1;
      if (step.toolCalls.length === 0) return this.finish(run);
      this.save(run);
    }
  }

  /**
   * Gives every open tool call a result except the one the turn pauses on, which it returns.
   * Only the first valid pausing call pauses. A `forget` for a memory that is missing or outside
   * the caller's scopes (Ruling G) is answered "not found" and never pauses. At MAX_STEPS nothing
   * pauses (Ruling H): no step is left to act on the answer, so no question or approval is shown.
   */
  private settleOpenCalls(run: Run): PausePlan | null {
    let pause: PausePlan | null = null;
    const answers: ToolResultPart[] = [];
    for (const call of openToolCalls(run.messages)) {
      const plan = !PAUSING_TOOLS.has(call.toolName)
        ? // An executable tool's call is open only when the AI SDK didn't run it (e.g. finish reason "length").
          { result: toolError(NOT_RUN) }
        : run.steps >= MAX_STEPS
          ? { result: toolError(STEP_LIMIT_REACHED) }
          : this.planPause(run, call);
      if ("result" in plan) answers.push(toolResultPart(call, plan.result));
      else if (pause) answers.push(toolResultPart(call, toolError(ONE_AT_A_TIME)));
      else pause = plan;
    }
    if (answers.length > 0) {
      addToolResults(run.messages, answers);
      this.save(run);
    }
    return pause;
  }

  private planPause(run: Run, call: ToolCall): PausePlan | { result: unknown } {
    switch (call.toolName) {
      case "ask_user": {
        const input = askUserInput.safeParse(call.input);
        if (!input.success) return { result: toolError(INVALID_INPUT) };
        const { question, options } = input.data;
        return {
          call,
          kind: "question",
          payload: { tool: "ask_user", input: { question, options } },
          html: this.copy.question(question),
          buttons: (id) => options.map((text, index) => [{ text, data: `q:${id}:${index}` }]),
        };
      }
      case "forget": {
        const input = forgetInput.safeParse(call.input);
        if (!input.success) return { result: toolError(INVALID_INPUT) };
        const { id } = input.data;
        const memory = this.deps.memory.get(id);
        // Ruling G: another user's private memory looks exactly like a missing one.
        if (!memory || (memory.scope !== "workspace" && memory.scope !== `user:${run.fromId}`)) {
          return { result: notFound(id) };
        }
        return {
          call,
          kind: "approval",
          payload: { tool: "forget", input: { id }, memoryText: memory.text },
          html: this.copy.confirmForget(id, memory.text),
          buttons: (iid) => [
            [
              { text: this.copy.approveForget, data: `ap:${iid}:y` },
              { text: this.copy.cancel, data: `ap:${iid}:n` },
            ],
          ],
        };
      }
      default:
        return { result: toolError(NOT_RUN) };
    }
  }

  /** Shows the question or approval with buttons and leaves the run waiting for the press. */
  private async pause(run: Run, plan: PausePlan): Promise<RunOutcome> {
    const { interactions, telegram, budget } = this.deps;
    // An earlier attempt may have created it already (the send failed, or the invocation ended).
    const interaction =
      interactions.findOpen(run.updateId, plan.call.toolCallId) ??
      interactions.create({
        kind: plan.kind,
        chatId: run.chatId,
        fromId: run.fromId,
        runUpdateId: run.updateId,
        toolCallId: plan.call.toolCallId,
        payload: plan.payload,
      });
    if (interaction.messageId === null) {
      // Covered by STEP_RESERVE; if it isn't there, send it from the next invocation instead.
      if (!budget.canAfford(1)) return this.defer(run);
      const ids = await telegram.sendMessage(run.chatId, plan.html, plan.buttons(interaction.id));
      const last = ids.at(-1);
      if (last !== undefined) interactions.setMessageId(interaction.id, last);
    }
    run.status = "waiting";
    this.save(run);
    return { kind: "paused", interactionId: interaction.id };
  }

  private finish(run: Run): RunOutcome {
    run.status = "done";
    this.save(run);
    return { kind: "reply", markdown: replyText(run, this.copy) };
  }

  private defer(run: Run): RunOutcome {
    run.status = "deferred";
    this.save(run);
    return { kind: "deferred" };
  }

  private fail(run: Run, err: AllModelsFailedError): RunOutcome {
    const errorCode = newErrorCode();
    run.status = "failed";
    run.errorCode = errorCode;
    run.allQuota = err.allQuota;
    this.save(run);
    // The message names each model and its failure kind only, never an upstream body.
    console.error(`turn ${run.updateId} failed [${errorCode}]: ${err.message}`);
    return { kind: "failed", errorCode, allQuota: err.allQuota };
  }

  private system(run: Run): string {
    const input = {
      chatId: run.chatId,
      fromId: run.fromId,
      userText: userText(run.messages),
      today: this.deps.today(),
      language: this.deps.language,
      excludeUpdateId: run.updateId,
    };
    return buildContext(input, this.deps).system;
  }

  private load(updateId: number): Run | null {
    const row = this.deps.sql
      .exec<RunRow>(
        "SELECT update_id, chat_id, from_id, messages_json, steps, status, error_code, all_quota FROM turn_runs WHERE update_id = ?",
        updateId,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      updateId: Number(row.update_id),
      chatId: Number(row.chat_id),
      fromId: Number(row.from_id),
      messages: JSON.parse(row.messages_json) as ModelMessage[],
      steps: Number(row.steps),
      status: row.status as RunStatus,
      errorCode: row.error_code,
      allQuota: Number(row.all_quota) === 1,
    };
  }

  private save(run: Run): void {
    this.deps.sql.exec(
      `INSERT INTO turn_runs (update_id, chat_id, from_id, messages_json, steps, status, error_code, all_quota, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (update_id) DO UPDATE SET
         messages_json = excluded.messages_json, steps = excluded.steps, status = excluded.status,
         error_code = excluded.error_code, all_quota = excluded.all_quota, updated_at = excluded.updated_at`,
      run.updateId,
      run.chatId,
      run.fromId,
      JSON.stringify(run.messages),
      run.steps,
      run.status,
      run.errorCode,
      run.allQuota ? 1 : 0,
      this.deps.now(),
    );
  }
}

/** Tool calls without a tool result, in call order. Mirrors the AI SDK's own check before a model call. */
function openToolCalls(messages: ModelMessage[]): ToolCall[] {
  const calls: ToolCall[] = [];
  const answered = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && typeof m.content !== "string") {
      for (const p of m.content) {
        if (p.type === "tool-call" && !p.providerExecuted) {
          calls.push({ toolCallId: p.toolCallId, toolName: p.toolName, input: p.input });
        }
      }
    } else if (m.role === "tool") {
      for (const p of m.content) if (p.type === "tool-result") answered.add(p.toolCallId);
    }
  }
  return calls.filter((c) => !answered.has(c.toolCallId));
}

/** A tool result encoded the way the AI SDK encodes an executed tool's output: strings as text, the rest as JSON. */
function toolResultPart(call: { toolCallId: string; toolName: string }, output: unknown): ToolResultPart {
  return {
    type: "tool-result",
    toolCallId: call.toolCallId,
    toolName: call.toolName,
    output: typeof output === "string" ? { type: "text", value: output } : { type: "json", value: toJsonValue(output) },
  };
}

function toJsonValue(value: unknown): JSONValue {
  const json = value === undefined ? undefined : JSON.stringify(value);
  return json === undefined ? null : (JSON.parse(json) as JSONValue);
}

/**
 * Adds results for the newest assistant message's calls: into the tool message that follows it
 * (the AI SDK's results for executed tools) or a new one. The results stay in call order, as the
 * AI SDK keeps them, since some providers pair calls and results by position.
 */
function addToolResults(messages: ModelMessage[], parts: ToolResultPart[]): void {
  const tail = messages.at(-1);
  const tool: ToolModelMessage = tail?.role === "tool" ? tail : { role: "tool", content: [] };
  if (tool !== tail) messages.push(tool);
  tool.content.push(...parts);

  const order = new Map<string, number>();
  const assistant = messages.findLast((m): m is AssistantModelMessage => m.role === "assistant");
  if (assistant && typeof assistant.content !== "string") {
    for (const p of assistant.content) if (p.type === "tool-call") order.set(p.toolCallId, order.size);
  }
  const rank = (p: ToolModelMessage["content"][number]) =>
    p.type === "tool-result" ? (order.get(p.toolCallId) ?? order.size) : order.size;
  tool.content.sort((a, b) => rank(a) - rank(b));
}

/** The text parts of a user or assistant message, joined. */
function textOf(m: UserModelMessage | AssistantModelMessage): string {
  return typeof m.content === "string" ? m.content : m.content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

/** The current turn's user text: the last user message (tool results are role "tool", never "user"). */
function userText(messages: ModelMessage[]): string {
  const user = messages.findLast((m): m is UserModelMessage => m.role === "user");
  return user ? textOf(user) : "";
}

/**
 * The reply for a finished run: the text of this turn's last assistant message (after the user
 * message, so never a history message). If that message made tool calls, the turn ran out of
 * steps (Ruling H): its text is filler such as "Saya cek dulu…", so the reply is `tooManySteps`.
 * It also made tool calls when the final step returned nothing at all, which is an empty answer.
 */
function replyText(run: Run, copy: Copy): string {
  const turn = run.messages.slice(run.messages.findLastIndex((m) => m.role === "user") + 1);
  const last = turn.findLast((m): m is AssistantModelMessage => m.role === "assistant");
  const madeToolCalls =
    last !== undefined && typeof last.content !== "string" && last.content.some((p) => p.type === "tool-call");
  if (!last || madeToolCalls) return run.steps >= MAX_STEPS ? copy.tooManySteps : copy.emptyReply;
  const text = textOf(last);
  return text.trim() !== "" ? text : copy.emptyReply;
}

/** 6 random base36 characters for the person to quote; the same code is in the log line. */
function newErrorCode(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(6)), (v) => (v % 36).toString(36)).join("");
}
