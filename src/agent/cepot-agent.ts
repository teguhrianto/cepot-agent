import { Agent } from "agents";
import { BrandStore } from "../brand/store";
import { parseConfig, type CepotConfig } from "../config";
import { ContentItemStore } from "../content/store";
import { BookingStore } from "../customer/store";
import { runMigrations } from "../db/migrations";
import { HistoryStore } from "../history/store";
import { MemoryStore } from "../memory/store";
import { AllModelsFailedError, findBudgetExhausted } from "../models/errors";
import { DEFAULT_PROFILE, isProfile, type ProfileId } from "../models/profiles";
import { classifyRole, type RoleModels } from "../models/specs";
import { UsageStore } from "../models/usage";
import { isPackName, loadPack, type PackName } from "../packs/registry";
import type { Pack } from "../packs/types";
import { SubrequestBudget } from "../runtime/budget";
import { TelegramApiError, type InlineButton } from "../telegram/client";
import { splitMessage } from "../telegram/format";
import { toTelegramHtml } from "../telegram/markdown";
import type { ParsedUpdate } from "../telegram/types";
import { notFound } from "./tools";
import { handleCommand, roleModelsFor, type CommandContext, type CommandResult } from "./commands";
import { getCopy, type Copy } from "./copy";
import { createDeps, type AgentDeps } from "./deps";
import { InteractionStore, type Interaction } from "./interactions";
import { answerOnboarding, OnboardingStore } from "./onboarding";
import { TURN_START_RESERVE, TurnRunner, type RunOutcome } from "./runner";
import { SUMMARY_TRIGGER, summarizeChat } from "./summarizer";

const DAY_MS = 86_400_000;
const PROCESSED_UPDATE_RETENTION_MS = 7 * DAY_MS;
const WIB_OFFSET_MS = 7 * 3_600_000;
/**
 * Seconds before deferred work continues. A scheduled job runs in a later alarm invocation (the SDK
 * picks the due jobs when an alarm starts), and every alarm starts with a fresh subrequest budget.
 */
export const DEFER_SECONDS = 2;

/** The update a turn answers, and who sent it where. */
export interface TurnRef {
  updateId: number;
  chatId: number;
  fromId: number;
}

/**
 * The payload of a scheduled `continueTurn`. `text` is there when the update may have no run yet
 * (deferred before it started, or a command whose reply couldn't be sent), so it can be started.
 * Without it, the update's saved run is continued.
 */
export interface ContinuePayload extends TurnRef {
  text?: string;
}

type ButtonUpdate = Extract<ParsedUpdate, { kind: "button" }>;

/**
 * What is left to do after a press resolved its interaction: edit the message, then resume the
 * paused turn with `run.output`. Everything is decided before this is saved, so it can be redone.
 */
export interface SettlePayload {
  pressUpdateId: number;
  chatId: number;
  fromId: number;
  messageId: number | null;
  html: string;
  run?: { updateId: number; toolCallId: string; toolName: string; output: unknown };
}

/** One instance per deployment ("main"). Holds all state in its SQLite storage. */
export class CepotAgent extends Agent<Env> {
  /** Assigned by tests; otherwise built from env on first use. */
  deps?: AgentDeps;

  /** Outbound subrequests spent in the current invocation; reset at each alarm, where queued work runs. */
  readonly budget = new SubrequestBudget();

  /** Updates this isolate is working on right now (see `exclusive`). */
  private readonly busy = new Set<number>();
  private inFlightAlarms = 0;
  private config?: CepotConfig;
  /** The active pack, loaded once and passed to the runner and commands. Mutable: `/packs` switches it. */
  private pack: Pack;
  /** The active routing profile, loaded once. Mutable: `/profile` switches it. */
  private profile: ProfileId;
  private readonly memory: MemoryStore;
  private readonly history: HistoryStore;
  private readonly interactions: InteractionStore;
  private readonly usage: UsageStore;
  private readonly brand: BrandStore;
  private readonly content: ContentItemStore;
  private readonly bookings: BookingStore;
  private readonly onboarding: OnboardingStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    runMigrations(ctx.storage);
    const sql = ctx.storage.sql;
    const now = () => this.d.now();
    this.memory = new MemoryStore(sql, now);
    this.history = new HistoryStore(sql);
    this.interactions = new InteractionStore(sql, now);
    this.usage = new UsageStore(sql, now);
    this.brand = new BrandStore(sql, now);
    this.content = new ContentItemStore(sql, now);
    this.onboarding = new OnboardingStore(sql);
    // A stored pack (set by `/packs`) is authoritative across restarts; otherwise adopt the configured one.
    const storedPack = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'pack'").toArray()[0]?.value;
    const initial: PackName = isPackName(storedPack ?? "") ? (storedPack as PackName) : this.cfg.pack;
    this.pack = loadPack(initial);
    this.syncPack(initial);
    // Customer records seed their checklist and stages from the active pack.
    this.bookings = new BookingStore(sql, this.pack, now);
    // A stored profile (set by `/profile`) is authoritative across restarts; otherwise the default.
    const storedProfile = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'profile'").toArray()[0]?.value;
    this.profile = isProfile(storedProfile) ? storedProfile : DEFAULT_PROFILE;
  }

  private get d(): AgentDeps {
    return (this.deps ??= createDeps(this.env, this.budget, this.ctx.storage.sql, () => this.resolveRoles()));
  }

  private get cfg(): CepotConfig {
    return (this.config ??= parseConfig(this.env as unknown as Record<string, unknown>));
  }

  private get copy(): Copy {
    return getCopy(this.cfg.language);
  }

  /**
   * Adopt `pack` as the active pack. When a different pack was stored, chat history and summaries are
   * cleared (long-term memories and the brand profile survive). An equal or missing stored value leaves
   * history untouched, so a first run after upgrading keeps its history. Always upserts the new value.
   */
  syncPack(pack: PackName): void {
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ value: string }>("SELECT value FROM settings WHERE key = 'pack'").toArray()[0];
    if (row && row.value === pack) return;
    if (row) {
      this.history.clearAll();
      console.log(`cepot: pack switched from ${row.value} to ${pack}; chat history cleared`);
    }
    sql.exec(
      "INSERT INTO settings (key, value) VALUES ('pack', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      pack,
    );
  }

  /** Switch the active pack at runtime (`/packs <name>`). No-op for the current pack; otherwise reloads and clears history. */
  switchPack(pack: PackName): void {
    if (pack === this.pack.meta.name) return;
    this.pack = loadPack(pack);
    this.bookings.setPack(this.pack);
    this.syncPack(pack);
  }

  /** The role lists in effect now: a per-role `/model` override if present, else the active profile's order. */
  resolveRoles(): RoleModels {
    return roleModelsFor(this.ctx.storage.sql, this.cfg, this.profile).roles;
  }

  /** Switch the active routing profile at runtime (`/profile <name>`). Persists it; the next model step uses it. */
  applyProfile(id: ProfileId): void {
    this.profile = id;
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES ('profile', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      id,
    );
  }

  /**
   * Overlapping alarm invocations share this isolate and its budget, so only the first of several
   * concurrent alarms resets it; a later one would wipe the spend of work still running. `finally`
   * always runs in the isolate, and an isolate's death resets the field, so the worst case is
   * over-counting, which only causes extra deferrals.
   */
  async alarm(): Promise<void> {
    if (this.inFlightAlarms++ === 0) this.budget.reset();
    try {
      return await super.alarm();
    } finally {
      this.inFlightAlarms--;
    }
  }

  async onStart(): Promise<void> {
    await this.scheduleEvery(DAY_MS / 1000, "cleanup");
  }

  /** Called by the Worker for every allowed update. Skips updates already seen. */
  async receiveUpdate(update: ParsedUpdate): Promise<"queued" | "duplicate"> {
    const inserted = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO processed_updates (update_id, received_at) VALUES (?, ?)",
      update.updateId,
      this.d.now(),
    ).rowsWritten;
    if (inserted === 0) return "duplicate";
    await this.queue(update.kind === "button" ? "handleButton" : "handleTurn", update);
    return "queued";
  }

  /**
   * Queued turn for a new message: an open question or approval in the chat is superseded, then a
   * command is answered in code, or the model runs the turn step by step. Every step is idempotent
   * (stored messages, the saved run, sent parts), so a retry picks up where an attempt stopped.
   * A Telegram 429 or a spent budget schedules `continueTurn`; other errors are thrown so the SDK
   * queue retries.
   */
  async handleTurn(update: ParsedUpdate): Promise<void> {
    // Button presses are queued as `handleButton` by receiveUpdate.
    if (update.kind === "ignored" || update.kind === "button") return;
    const { updateId, chatId, fromId } = update;
    const turn: ContinuePayload = { updateId, chatId, fromId, text: update.kind === "text" ? update.text : undefined };
    const onBusy = () =>
      update.kind === "unsupported"
        ? this.schedule(DEFER_SECONDS, "handleTurn", update)
        : this.schedule(DEFER_SECONDS, "continueTurn", turn);
    await this.exclusive(updateId, onBusy, async () => {
      if (this.isReplied(updateId)) return;
      if (update.kind === "unsupported") {
        // Not a turn: an open question stays answerable. A retry comes back here.
        await this.orLater(
          updateId,
          async () => {
            await this.sendTracked(update, this.copy.unsupported);
            this.markReplied(updateId);
          },
          (seconds) => this.schedule(seconds, "handleTurn", update),
        );
        return;
      }
      this.interactions.supersedeOpen(chatId);
      await this.orLater(updateId, () => this.runTurn(turn), (seconds) => this.schedule(seconds, "continueTurn", turn));
    });
  }

  /**
   * Scheduled: continues a turn in a fresh invocation. Starts it when it never started, continues its
   * saved run otherwise, and finishes a send that stopped part-way.
   */
  async continueTurn(p: ContinuePayload): Promise<void> {
    await this.exclusive(p.updateId, () => this.schedule(DEFER_SECONDS, "continueTurn", p), async () => {
      if (this.isReplied(p.updateId)) return;
      await this.orLater(p.updateId, () => this.runTurn(p), (seconds) => this.schedule(seconds, "continueTurn", p));
    });
  }

  /**
   * Queued button press (`ap:<id>:y|n` approves or declines, `q:<id>:<index>` answers a question).
   * The spinner is cleared first. A stale, foreign or tampered press only gets a message. A valid one
   * resolves its interaction exactly once, does the action (no subrequests, so it is atomic with the
   * resolve), then saves a durable `settlePress` follow-up before trying it inline: the interaction
   * can't be pressed again, so the edit and the resume must survive a budget refusal or a crash.
   */
  async handleButton(update: ButtonUpdate): Promise<void> {
    if (update.data.startsWith("draft:")) return this.handleDraftButton(update);
    const parsed = parseCallbackData(update.data);
    const pre = parsed ? this.interactions.get(parsed.id) : null;
    const onBusy = () => this.schedule(DEFER_SECONDS, "handleButton", update);
    await this.exclusive(pre?.runUpdateId ?? update.updateId, onBusy, async () => {
      if (this.isReplied(update.updateId)) return;
      await this.answerQuietly(update.callbackQueryId);
      if (!parsed) return;
      const i = this.interactions.get(parsed.id);
      // Resolved by a press (this one before a retry, or an earlier tap): a double tap says nothing more.
      if (i?.resolution?.startsWith("press:")) return;
      const choice = i && i.resolvedAt === null ? this.validate(i, parsed, update) : null;
      if (!i || !choice) return this.replyToPress(update, this.copy.buttonStale);
      if (update.fromId !== i.fromId) return this.replyToPress(update, this.copy.buttonNotYours);

      if (!this.interactions.resolve(i.id, `press:${update.updateId}:${parsed.arg}`)) return;
      const done = this.act(i, choice);
      const settle: SettlePayload = {
        pressUpdateId: update.updateId,
        chatId: i.chatId,
        fromId: i.fromId,
        messageId: i.messageId ?? update.messageId,
        html: done.html,
        run:
          i.runUpdateId !== null && i.toolCallId !== null
            ? { updateId: i.runUpdateId, toolCallId: i.toolCallId, toolName: i.kind === "approval" ? "forget" : "ask_user", output: done.output }
            : undefined,
      };
      const job = await this.schedule(DEFER_SECONDS, "settlePress", settle);
      await this.runSettle(settle);
      await this.cancelSchedule(job.id);
      this.markReplied(update.updateId);
    });
  }

  /** Scheduled by handleButton, and again whenever a step of it was refused. Safe to run more than once. */
  async settlePress(p: SettlePayload): Promise<void> {
    await this.exclusive(p.run?.updateId ?? p.pressUpdateId, () => this.schedule(DEFER_SECONDS, "settlePress", p), () => this.runSettle(p));
  }

  /**
   * Edits the message, then resumes the paused turn. A refused edit schedules the whole follow-up
   * again (the resume comes after it). A refused resume continues through `continueTurn`, which
   * works from the saved run.
   */
  private async runSettle(p: SettlePayload): Promise<void> {
    if (p.messageId !== null) {
      let again = false;
      await this.orLater(
        p.pressUpdateId,
        () => this.editQuietly(p.chatId, p.messageId!, p.html),
        async (seconds) => {
          again = true;
          await this.schedule(seconds, "settlePress", p);
        },
      );
      if (again) return;
    }
    if (!p.run) return;
    const ref: TurnRef = { updateId: p.run.updateId, chatId: p.chatId, fromId: p.fromId };
    if (this.isReplied(ref.updateId)) return;
    await this.orLater(
      ref.updateId,
      async () => {
        const output = { toolCallId: p.run!.toolCallId, toolName: p.run!.toolName, output: p.run!.output };
        await this.deliverOutcome(ref, await this.runner().resume(ref.updateId, output));
      },
      (seconds) => this.schedule(seconds, "continueTurn", ref),
    );
  }

  /** What the press asks for, or null when the interaction doesn't fit it (treated as stale). */
  private validate(i: Interaction, parsed: CallbackData, update: ButtonUpdate): Choice | null {
    if (i.chatId !== update.chatId || this.d.now() - i.createdAt > DAY_MS || !this.interactions.verifyHash(i)) return null;
    const payload = i.payload as { tool?: unknown; input?: { id?: unknown; options?: unknown }; action?: unknown; memoryText?: unknown };
    if (parsed.kind === "ap" && i.kind === "approval" && (parsed.arg === "y" || parsed.arg === "n")) {
      const approve = parsed.arg === "y";
      if (isResetChat(payload)) return { type: "reset", approve };
      const id = payload.input?.id;
      if (payload.tool === "forget" && typeof id === "number" && Number.isInteger(id)) return { type: "forget", approve, id };
      return null;
    }
    if (parsed.kind === "q" && i.kind === "question") {
      const options = payload.input?.options;
      const question = (payload.input as { question?: unknown } | undefined)?.question;
      const index = Number(parsed.arg);
      const option = Array.isArray(options) && /^\d+$/.test(parsed.arg) ? options[index] : undefined;
      if (typeof option === "string" && typeof question === "string") return { type: "answer", option, question };
    }
    return null;
  }

  /** Performs the action. Only database work, so it can't be split from the resolve. Returns the new message text and the tool result. */
  private act(i: Interaction, c: Choice): { html: string; output: unknown } {
    switch (c.type) {
      case "answer":
        return { html: this.copy.chosen(c.question, c.option), output: c.option };
      case "reset":
        if (!c.approve) return { html: this.copy.cancelled, output: DECLINED };
        this.history.clear(i.chatId);
        return { html: this.copy.resetDone, output: { ok: true } };
      case "forget": {
        if (!c.approve) return { html: this.copy.cancelled, output: DECLINED };
        // Ruling G again: the memory may have changed since the approval was shown.
        const memory = this.memory.get(c.id);
        if (!memory || (memory.scope !== "workspace" && memory.scope !== `user:${i.fromId}`) || !this.memory.forget(c.id)) {
          return { html: this.copy.memoryNotFound(c.id), output: notFound(c.id) };
        }
        return { html: this.copy.forgotten(memory.text), output: { ok: true } };
      }
    }
  }

  /** A draft button press: schedule (capture a date next), or re-run the last turn with an instruction. */
  private async handleDraftButton(update: ButtonUpdate): Promise<void> {
    const m = /^draft:(\d+):(schedule|rewrite|softer)$/.exec(update.data);
    if (!m) return;
    const id = Number(m[1]);
    const action = m[2]!;
    const onBusy = () => this.schedule(DEFER_SECONDS, "handleButton", update);
    await this.exclusive(update.updateId, onBusy, async () => {
      if (this.isReplied(update.updateId)) return;
      await this.answerQuietly(update.callbackQueryId);
      if (action === "schedule") {
        if (this.content.get(id) === null) {
          this.clearPendingDate(update.chatId);
          await this.sendTracked(update, this.copy.nothingToRewrite);
          this.markReplied(update.updateId);
          return;
        }
        this.setPendingDate(update.chatId, id);
        await this.sendTracked(update, this.copy.scheduleAsk(id));
        this.markReplied(update.updateId);
        return;
      }
      const last = this.lastUserText(update.chatId);
      if (last === null) {
        await this.sendTracked(update, this.copy.nothingToRewrite);
        this.markReplied(update.updateId);
        return;
      }
      const instruction = action === "softer" ? this.copy.softerInstruction : this.copy.rewriteInstruction;
      const outcome = await this.runner().start({
        updateId: update.updateId,
        chatId: update.chatId,
        fromId: update.fromId,
        text: `${last}\n\n${instruction}`,
        role: classifyRole(last),
      });
      await this.deliverOutcome(update, outcome);
    });
  }

  /** The id a `save_idea` tool result in this turn created, or null. */
  private contentIdFromRun(updateId: number): number | null {
    const row = this.ctx.storage.sql
      .exec<{ messages_json: string }>("SELECT messages_json FROM turn_runs WHERE update_id = ?", updateId)
      .toArray()[0];
    if (!row) return null;
    let messages: Array<{ role?: string; content?: unknown }>;
    try {
      messages = JSON.parse(row.messages_json) as typeof messages;
    } catch {
      return null;
    }
    for (const message of messages) {
      const content = Array.isArray(message.content) ? message.content : [];
      for (const part of content) {
        const p = part as { toolName?: string; output?: unknown };
        if (p.toolName !== "save_idea") continue;
        let out = p.output as { ok?: boolean; id?: unknown; value?: unknown } | string | undefined;
        if (typeof out === "string") {
          try {
            out = JSON.parse(out) as typeof out;
          } catch {
            continue;
          }
        }
        if (out && typeof out === "object") {
          if (out.ok === true && typeof out.id === "number") return out.id;
          const value = out.value as { ok?: boolean; id?: unknown } | undefined;
          if (value && value.ok === true && typeof value.id === "number") return value.id;
        }
      }
    }
    return null;
  }

  /** The draft buttons for a turn that saved a content item, or undefined. */
  private draftButtons(updateId: number): InlineButton[][] | undefined {
    const id = this.contentIdFromRun(updateId);
    if (id === null) return undefined;
    return [
      [
        { text: this.copy.draftSchedule, data: `draft:${id}:schedule` },
        { text: this.copy.draftRewrite, data: `draft:${id}:rewrite` },
        { text: this.copy.draftSofter, data: `draft:${id}:softer` },
      ],
    ];
  }

  private pendingDate(chatId: number): number | null {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", `pending_date:${chatId}`)
      .toArray()[0];
    return row ? Number(row.value) : null;
  }

  private setPendingDate(chatId: number, id: number): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      `pending_date:${chatId}`,
      String(id),
    );
  }

  private clearPendingDate(chatId: number): void {
    this.ctx.storage.sql.exec("DELETE FROM settings WHERE key = ?", `pending_date:${chatId}`);
  }

  private lastUserText(chatId: number): string | null {
    const row = this.ctx.storage.sql
      .exec<{ text: string }>("SELECT text FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1", chatId)
      .toArray()[0];
    return row ? row.text : null;
  }

  private async replyToPress(update: ButtonUpdate, html: string): Promise<void> {
    await this.orLater(
      update.updateId,
      async () => {
        await this.sendTracked(update, html);
        this.markReplied(update.updateId);
      },
      (seconds) => this.schedule(seconds, "handleButton", update),
    );
  }

  /** Cosmetic (the spinner): a refusal or a too-late query id must not cost the press. */
  private async answerQuietly(callbackQueryId: string): Promise<void> {
    try {
      await this.d.telegram.answerCallbackQuery(callbackQueryId);
    } catch (err) {
      if (!(err instanceof TelegramApiError) && !findBudgetExhausted(err)) throw err;
      console.warn("cepot: answerCallbackQuery skipped:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * The edit is cosmetic: whatever goes wrong (400 unchanged or gone, 403, 5xx, a network failure), the
   * resume must still happen. Only a 429 or a spent budget propagates, to be deferred.
   */
  private async editQuietly(chatId: number, messageId: number, html: string): Promise<void> {
    try {
      await this.d.telegram.editMessageText(chatId, messageId, html);
    } catch (err) {
      if (findBudgetExhausted(err)) throw err;
      if (err instanceof TelegramApiError && err.retryAfter !== undefined) throw err;
      // No message text: it could carry request details.
      console.warn(`cepot: editMessageText skipped (${err instanceof TelegramApiError ? err.status : "error"})`);
    }
  }

  /**
   * Queued after a reply once the chat has more than SUMMARY_TRIGGER unsummarized messages. A failed
   * model run is retried at the next trigger; a spent budget reschedules it. Never touches the reply.
   */
  async summarize(p: { chatId: number }): Promise<void> {
    if (!this.budget.canAfford(3)) {
      await this.schedule(DEFER_SECONDS, "summarize", p);
      return;
    }
    try {
      await summarizeChat(p.chatId, { history: this.history, router: this.d.router, now: this.d.now });
    } catch (err) {
      if (findBudgetExhausted(err)) {
        await this.schedule(DEFER_SECONDS, "summarize", p);
        return;
      }
      if (err instanceof AllModelsFailedError) {
        console.error(`cepot: summary for chat ${p.chatId} failed: every model failed; retrying at the next trigger`);
        return;
      }
      throw err;
    }
  }

  /** Daily: forget update IDs older than 7 days (Telegram never retries that late). */
  async cleanup(): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM processed_updates WHERE received_at < ?",
      this.d.now() - PROCESSED_UPDATE_RETENTION_MS,
    );
    const cutoff = this.d.now() - PROCESSED_UPDATE_RETENTION_MS;
    this.ctx.storage.sql.exec("DELETE FROM turn_runs WHERE status IN ('done', 'failed') AND updated_at < ?", cutoff);
    this.ctx.storage.sql.exec("DELETE FROM pending_interactions WHERE resolved_at IS NOT NULL AND resolved_at < ?", cutoff);
  }

  /** A command, or the model turn: started when the update has no run yet, otherwise continued. */
  private async runTurn(p: ContinuePayload): Promise<void> {
    if (p.text !== undefined) {
      const command = handleCommand(p.text, this.commandContext(p));
      if (command) {
        if (command.switchPack) this.switchPack(command.switchPack);
        if (command.profile) this.applyProfile(command.profile);
        return this.deliverCommand(p, command);
      }
      // A pending "save to calendar" captures the next text as the schedule date.
      const pendingId = this.pendingDate(p.chatId);
      if (pendingId !== null) {
        const date = p.text.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date))) {
          this.content.schedule(pendingId, date);
          this.clearPendingDate(p.chatId);
          return this.deliverCommand(p, { html: this.copy.scheduledOn(pendingId, date) });
        }
        return this.deliverCommand(p, { html: this.copy.scheduleAsk(pendingId) });
      }
      // Not a command: an active onboarding answers in code, before the model, and is not stored in history.
      if (this.onboarding.get() !== null) {
        const result = answerOnboarding(p.text, {
          pack: this.pack,
          onboarding: this.onboarding,
          brand: this.brand,
          settings: this.ctx.storage.sql,
          now: () => this.d.now(),
          copy: this.copy,
        });
        return this.deliverCommand(p, { html: result.html });
      }
    }

    let outcome: RunOutcome;
    if (this.hasRun(p.updateId)) {
      outcome = await this.runner().resume(p.updateId);
    } else if (p.text === undefined) {
      // Unreachable: only runs that exist are continued without their text. Throw, so the SDK's retry or drop is loud.
      throw new Error(`cepot: update ${p.updateId} has no turn run to continue`);
    } else {
      this.storeMessage(p.chatId, "user", p.text, p.updateId);
      if (!this.budget.canAfford(TURN_START_RESERVE)) return this.defer(p);
      // Cosmetic: a failed typing indicator must not cost the reply.
      await this.d.telegram.sendChatAction(p.chatId, "typing").catch(() => {});
      outcome = await this.runner().start({
        updateId: p.updateId,
        chatId: p.chatId,
        fromId: p.fromId,
        text: p.text,
        role: classifyRole(p.text),
      });
    }
    await this.deliverOutcome(p, outcome);
  }

  /**
   * Sends what a run came to. Shared by new messages, continuations and button presses.
   * - reply: stores the reply once (Markdown as text, the sent HTML as html), sends it, marks the
   *   update replied, then queues the rolling summary if the chat needs one.
   * - paused: the question or approval is already on screen; the button press continues the turn.
   * - deferred: the run continues in a fresh invocation.
   * - failed: one quota or busy message with the error code; the update is marked replied, so
   *   nothing retries it.
   */
  private async deliverOutcome(ctx: TurnRef, outcome: RunOutcome): Promise<void> {
    switch (outcome.kind) {
      case "paused":
        return;
      case "deferred":
        return this.defer({ updateId: ctx.updateId, chatId: ctx.chatId, fromId: ctx.fromId });
      case "failed": {
        console.error(`cepot: update ${ctx.updateId} answered with a failure message [${outcome.errorCode}]`);
        const html = outcome.allQuota ? this.copy.quotaExhausted(outcome.errorCode) : this.copy.modelsBusy(outcome.errorCode);
        await this.sendTracked(ctx, html);
        this.markReplied(ctx.updateId);
        return;
      }
      case "reply": {
        const buttons = this.draftButtons(ctx.updateId);
        await this.sendTracked(ctx, this.storeReply(ctx, outcome.markdown), buttons);
        this.markReplied(ctx.updateId);
        if (this.history.unsummarizedCount(ctx.chatId) > SUMMARY_TRIGGER) {
          // A stable id: a burst of replies queues one summary per chat, not one each.
          await this.queue("summarize", { chatId: ctx.chatId }, { id: `summarize:${ctx.chatId}` });
        }
        return;
      }
    }
  }

  /** Sends a command's reply. An approval gets a new interaction and Ya/Batal buttons that carry its id. */
  private async deliverCommand(ctx: TurnRef, result: NonNullable<CommandResult>): Promise<void> {
    let buttons = result.buttons;
    let interactionId: number | null = null;
    if (result.interaction) {
      const interaction = this.interactions.create(result.interaction);
      interactionId = interaction.id;
      const approve = isResetChat(result.interaction.payload) ? this.copy.approveReset : this.copy.approveForget;
      buttons = [
        [
          { text: approve, data: `ap:${interaction.id}:y` },
          { text: this.copy.cancel, data: `ap:${interaction.id}:n` },
        ],
      ];
    }
    const messageId = (await this.sendTracked(ctx, result.html, buttons)).at(-1);
    if (interactionId !== null && messageId !== undefined) this.interactions.setMessageId(interactionId, messageId);
    this.markReplied(ctx.updateId);
  }

  /**
   * The reply's HTML. The first attempt stores it with the assistant message; later attempts re-send
   * exactly what was stored. The OpenRouter quota warning is checked (which marks the day warned)
   * only on that first attempt, so it is sent once.
   */
  private storeReply(ctx: TurnRef, markdown: string): string {
    const stored = this.ctx.storage.sql
      .exec<{ html: string | null }>("SELECT html FROM messages WHERE update_id = ? AND role = 'assistant'", ctx.updateId)
      .toArray()[0];
    if (stored?.html != null) return stored.html;
    let html = toTelegramHtml(markdown);
    if (this.usage.shouldWarnOpenRouter(this.cfg.openRouterDailyCap)) html += `\n\n${this.copy.quotaWarning}`;
    this.storeMessage(ctx.chatId, "assistant", markdown, ctx.updateId, html);
    return html;
  }

  /**
   * Sends `html` in Telegram-sized parts and counts the parts sent, so a retry resumes after the
   * last part that went out. Buttons go on the last part. Resolves the last part's message ids.
   */
  private async sendTracked(ctx: TurnRef, html: string, buttons?: InlineButton[][]): Promise<number[]> {
    const sql = this.ctx.storage.sql;
    const progress = sql
      .exec<{ sent_chunks: number }>("SELECT sent_chunks FROM processed_updates WHERE update_id = ?", ctx.updateId)
      .toArray()[0];
    const chunks = splitMessage(html);
    let ids: number[] = [];
    for (let i = Number(progress?.sent_chunks ?? 0); i < chunks.length; i++) {
      ids = await this.d.telegram.sendMessage(ctx.chatId, chunks[i]!, i === chunks.length - 1 ? buttons : undefined);
      sql.exec("UPDATE processed_updates SET sent_chunks = ? WHERE update_id = ?", i + 1, ctx.updateId);
    }
    return ids;
  }

  private async defer(p: ContinuePayload): Promise<void> {
    console.log(`cepot: update ${p.updateId} deferred to a fresh invocation in ${DEFER_SECONDS}s (subrequest budget)`);
    await this.schedule(DEFER_SECONDS, "continueTurn", p);
  }

  /**
   * Runs `work`. When Telegram asks to wait (429) or this invocation is out of subrequests, `later`
   * schedules a fresh attempt instead. Any other error propagates, so the SDK queue retries it (a few
   * times, then drops the job).
   */
  private async orLater(
    updateId: number,
    work: () => Promise<void>,
    later: (seconds: number) => Promise<unknown>,
  ): Promise<void> {
    try {
      await work();
    } catch (err) {
      let seconds: number;
      let why: string;
      if (err instanceof TelegramApiError && err.retryAfter !== undefined) {
        seconds = err.retryAfter + 1;
        why = "Telegram retry_after";
      } else if (findBudgetExhausted(err)) {
        seconds = DEFER_SECONDS;
        why = "subrequest budget";
      } else {
        throw err;
      }
      console.log(`cepot: update ${updateId} continues in a fresh invocation in ${seconds}s (${why})`);
      await later(seconds);
    }
  }

  /**
   * Runs `work` for an update unless this isolate is already working on it. The SDK runs queued and
   * scheduled jobs one at a time, but overlapping alarm invocations can dispatch a second job for the
   * same update while the first awaits a model or Telegram. The second stops here; the first finishes
   * the turn or schedules its own continuation. Skipping (not waiting) means a stuck update can never
   * hold up the jobs behind it.
   *
   * The SDK counts the skipped job as done and deletes it, which would also drop the first run's own
   * safety net (its retry is lost if it then fails with a plain error, or the isolate resets). So the
   * skipped run leaves a durable follow-up (`onBusy`). The follow-up ends the chain by itself: it is a
   * no-op once the update is replied, it only resumes a saved run (and sends nothing for a paused
   * one), and it schedules another follow-up only while the update is still busy here.
   */
  private async exclusive(updateId: number, onBusy: () => Promise<unknown>, work: () => Promise<void>): Promise<void> {
    if (this.busy.has(updateId)) {
      console.warn(`cepot: update ${updateId} is already being handled; leaving a follow-up for the overlapping run`);
      await onBusy();
      return;
    }
    this.busy.add(updateId);
    try {
      await work();
    } finally {
      this.busy.delete(updateId);
    }
  }

  private runner(): TurnRunner {
    return new TurnRunner({
      sql: this.ctx.storage.sql,
      router: this.d.router,
      budget: this.budget,
      telegram: this.d.telegram,
      memory: this.memory,
      history: this.history,
      interactions: this.interactions,
      pack: this.pack,
      brand: this.brand,
      content: this.content,
      bookings: this.bookings,
      ownerId: this.cfg.ownerId,
      now: () => this.d.now(),
      // The person's calendar day, in WIB.
      today: () => new Date(this.d.now() + WIB_OFFSET_MS).toISOString().slice(0, 10),
      language: this.cfg.language,
    });
  }

  private commandContext(t: TurnRef): CommandContext {
    return {
      chatId: t.chatId,
      fromId: t.fromId,
      isOwner: t.fromId === this.cfg.ownerId,
      memory: this.memory,
      history: this.history,
      usage: this.usage,
      settings: this.ctx.storage.sql,
      config: this.cfg,
      copy: this.copy,
      pack: this.pack,
      brand: this.brand,
      content: this.content,
      bookings: this.bookings,
      onboarding: this.onboarding,
      now: () => this.d.now(),
    };
  }

  private isReplied(updateId: number): boolean {
    const row = this.ctx.storage.sql
      .exec<{ replied_at: number | null }>("SELECT replied_at FROM processed_updates WHERE update_id = ?", updateId)
      .toArray()[0];
    return row?.replied_at != null;
  }

  private markReplied(updateId: number): void {
    this.ctx.storage.sql.exec("UPDATE processed_updates SET replied_at = ? WHERE update_id = ?", this.d.now(), updateId);
  }

  private hasRun(updateId: number): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM turn_runs WHERE update_id = ?", updateId).toArray().length > 0;
  }

  /** `text` is plain text as seen (the model's Markdown for replies); `html` is kept for assistant replies only. */
  private storeMessage(
    chatId: number,
    role: "user" | "assistant",
    text: string,
    updateId: number,
    html: string | null = null,
  ): void {
    // UNIQUE (update_id, role): a retried turn never stores the same message twice.
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO messages (chat_id, role, text, html, update_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      chatId,
      role,
      text,
      html,
      updateId,
      this.d.now(),
    );
  }
}

const DECLINED = { ok: false, reason: "dibatalkan pengguna" };

interface CallbackData {
  kind: "ap" | "q";
  id: number;
  arg: string;
}

type Choice =
  | { type: "answer"; option: string; question: string }
  | { type: "reset"; approve: boolean }
  | { type: "forget"; approve: boolean; id: number };

/** `ap:<id>:y|n` or `q:<id>:<index>`; anything else is null. */
function parseCallbackData(data: string): CallbackData | null {
  const m = /^(ap|q):(\d+):(\w+)$/.exec(data);
  return m ? { kind: m[1] as "ap" | "q", id: Number(m[2]), arg: m[3]! } : null;
}

function isResetChat(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && (payload as { action?: unknown }).action === "reset_chat";
}
