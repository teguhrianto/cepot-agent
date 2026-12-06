import type { CepotConfig } from "../config";
import type { HistoryStore } from "../history/store";
import type { MemoryScope, MemoryStore } from "../memory/store";
import {
  formatModelSpec,
  isFreeModel,
  loadRoleModels,
  parseModelSpec,
  type ModelSpec,
  type Role,
  type RoleModels,
} from "../models/specs";
import type { UsageStore } from "../models/usage";
import { DEFAULT_PROFILE, isProfile, PROFILE_NAMES, PROFILES, type ProfileId } from "../models/profiles";
import { BRAND_FIELDS, type Pack } from "../packs/types";
import { isPackName, PACK_NAMES, type PackName } from "../packs/names";
import type { InlineButton } from "../telegram/client";
import type { BrandStore } from "../brand/store";
import type { ContentItemStore } from "../content/store";
import type { BookingStore } from "../customer/store";
import type { Copy } from "./copy";
import type { Interaction } from "./interactions";
import {
  answerOnboarding,
  BRAND_FIELD_LABELS,
  cancelOnboarding,
  type OnboardingStore,
  skipOnboarding,
  startOnboarding,
} from "./onboarding";

/**
 * What to send for a slash command. `null` means the text is not a command.
 * When `interaction` is set, the caller creates it (InteractionStore.create), sends `html`, and builds the
 * buttons from the new interaction id; `buttons` is never set for those results.
 */
export type CommandResult = {
  html: string;
  buttons?: InlineButton[][];
  interaction?: Omit<Interaction, "id" | "createdAt" | "resolvedAt" | "resolution" | "messageId">;
  /** Set by `/packs <name>`: the caller switches the active pack before delivering `html`. */
  switchPack?: PackName;
  /** Set by `/profile <name>`: the caller switches the active profile before delivering `html`. */
  profile?: ProfileId;
} | null;

export interface CommandContext {
  chatId: number;
  fromId: number;
  isOwner: boolean;
  memory: MemoryStore;
  history: HistoryStore;
  usage: UsageStore;
  settings: SqlStorage;
  config: CepotConfig;
  copy: Copy;
  pack: Pack;
  brand: BrandStore;
  content: ContentItemStore;
  bookings: BookingStore;
  onboarding: OnboardingStore;
  now: () => number;
}

const ROLES: readonly Role[] = ["chat", "writing", "background"];
const MODELS_KEY = "models";
const PROFILE_KEY = "profile";

/** Handles a slash command in code, with no model call. */
export function handleCommand(text: string, ctx: CommandContext): CommandResult {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const [head = "", ...rest] = trimmed.split(/\s+/);
  const name = head.slice(1).split("@")[0]!.toLowerCase(); // "/cmd@BotName" -> "cmd"
  const args = rest.join(" ");

  switch (name) {
    case "start":
      return startCommand(ctx);
    case "help":
      return { html: ctx.copy.help };
    case "brand":
      return brandCommand(ctx);
    case "lewati":
    case "skip":
      return skipCommand(ctx);
    case "batal":
    case "cancel":
      return cancelCommand(ctx);
    case "memory":
      return memoryCommand(ctx);
    case "forget":
      return forgetCommand(args, ctx);
    case "usage":
      return usageCommand(ctx);
    case "calendar":
      return calendarCommand(ctx);
    case "bookings":
      return bookingsCommand(ctx);
    case "model":
      return modelCommand(args, ctx);
    case "packs":
      return packsCommand(args, ctx);
    case "profile":
      return profileCommand(args, ctx);
    case "reset":
      return {
        html: ctx.copy.confirmReset,
        interaction: approval(ctx, { action: "reset_chat" }),
      };
    default:
      return { html: ctx.copy.unknownCommand };
  }
}

/** `/start`: first-run onboarding, or a welcome-back when the brand already exists. */
function startCommand(ctx: CommandContext): CommandResult {
  if (ctx.brand.isEmpty()) return startOnboarding({ pack: ctx.pack, onboarding: ctx.onboarding, copy: ctx.copy });
  return { html: ctx.copy.welcomeBack };
}

/** `/brand`: the profile, one line per non-empty field, or a note that it is empty. */
function brandCommand(ctx: CommandContext): CommandResult {
  const profile = ctx.brand.get();
  const lines = BRAND_FIELDS.filter((key) => profile[key].trim() !== "").map((key) =>
    ctx.copy.brandLine(BRAND_FIELD_LABELS[key], profile[key]),
  );
  if (lines.length === 0) return { html: ctx.copy.brandEmpty };
  return { html: [ctx.copy.brandHeader, ...lines].join("\n") };
}

/** `/packs`: list the packs, or `/packs <name>` to switch (owner only). */
function packsCommand(args: string, ctx: CommandContext): CommandResult {
  const name = args.trim().toLowerCase();
  if (name === "") {
    const current = ctx.pack.meta.name;
    const lines = PACK_NAMES.map((pack) => ctx.copy.packLine(pack, pack === current));
    return { html: [ctx.copy.packsHeader, ...lines, ctx.copy.packUsage].join("\n") };
  }
  if (!ctx.isOwner) return { html: ctx.copy.packOwnerOnly };
  if (!isPackName(name)) return { html: ctx.copy.packUnknown(name) };
  if (name === ctx.pack.meta.name) return { html: ctx.copy.packAlready(name) };
  return { html: ctx.copy.packSwitched(name), switchPack: name };
}

/** `/profile`: list the profiles, or `/profile <name>` to switch (owner only). */
function profileCommand(args: string, ctx: CommandContext): CommandResult {
  const name = args.trim().toLowerCase();
  const current = currentProfile(ctx.settings);
  if (name === "") {
    const lines = PROFILE_NAMES.map((p) => ctx.copy.profileLine(p, p === current));
    return { html: [ctx.copy.profilesHeader, ...lines, ctx.copy.profileUsage].join("\n") };
  }
  if (!ctx.isOwner) return { html: ctx.copy.profileOwnerOnly };
  if (!isProfile(name)) return { html: ctx.copy.profileUnknown(name) };
  if (name === current) return { html: ctx.copy.profileAlready(name) };
  return { html: ctx.copy.profileSwitched(name), profile: name };
}

/** `/lewati` or `/skip`: advance without an answer. Skipping the last question finishes and saves earlier answers. */
function skipCommand(ctx: CommandContext): CommandResult {
  const state = ctx.onboarding.get();
  if (!state) return { html: ctx.copy.nothingToSkip };
  const isLast = state.step >= ctx.pack.onboarding.questions.length - 1;
  if (isLast) return answerOnboarding("", ctx);
  return skipOnboarding({ pack: ctx.pack, onboarding: ctx.onboarding, copy: ctx.copy });
}

/** `/batal` or `/cancel`: stop onboarding. */
function cancelCommand(ctx: CommandContext): CommandResult {
  if (!ctx.onboarding.get()) return { html: ctx.copy.nothingToCancel };
  return cancelOnboarding({ onboarding: ctx.onboarding, copy: ctx.copy });
}

function approval(ctx: CommandContext, payload: unknown) {
  return {
    kind: "approval" as const,
    chatId: ctx.chatId,
    fromId: ctx.fromId,
    runUpdateId: null,
    toolCallId: null,
    payload,
  };
}

function visibleScopes(fromId: number): MemoryScope[] {
  return ["workspace", `user:${fromId}`];
}

function memoryCommand(ctx: CommandContext): CommandResult {
  const memories = ctx.memory.list(visibleScopes(ctx.fromId), 30);
  if (memories.length === 0) return { html: ctx.copy.memoryEmpty };
  return { html: [ctx.copy.memoryHeader, ...memories.map((m) => ctx.copy.memoryLine(m.id, m.text))].join("\n") };
}

function forgetCommand(args: string, ctx: CommandContext): CommandResult {
  if (!/^\d{1,15}$/.test(args)) return { html: ctx.copy.forgetUsage };
  const id = Number(args);
  const memory = ctx.memory.get(id);
  // Someone else's memory looks exactly like a missing one.
  if (!memory || !visibleScopes(ctx.fromId).includes(memory.scope)) return { html: ctx.copy.memoryNotFound(id) };
  return {
    html: ctx.copy.confirmForget(id, memory.text),
    interaction: approval(ctx, { tool: "forget", input: { id }, memoryText: memory.text }),
  };
}

function usageCommand(ctx: CommandContext): CommandResult {
  const rows = ctx.usage.today();
  const models = ctx.usage.todayModels();
  if (rows.length === 0 && models.length === 0) return { html: ctx.copy.usageEmpty };
  const lines = rows.map((r) =>
    ctx.copy.usageLine(r.provider, r.calls, r.failures, r.provider === "openrouter" ? ctx.config.openRouterDailyCap : undefined),
  );
  if (models.length > 0) {
    lines.push("", ctx.copy.usageModelsHeader);
    lines.push(...models.map((m) => ctx.copy.usageModelLine(m.provider, m.model, m.calls, m.tokens)));
  }
  return { html: [ctx.copy.usageHeader, ...lines].join("\n") };
}

/** Monday..Sunday (YYYY-MM-DD) of the week containing `now`, in `timeZone`. */
function weekBounds(now: number, timeZone: string): { from: string; to: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(now));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  const base = Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")));
  const monday = base - ((weekday + 6) % 7) * 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  return { from: iso(monday), to: iso(monday + 6 * 86_400_000) };
}

function calendarCommand(ctx: CommandContext): CommandResult {
  const { from, to } = weekBounds(ctx.now(), ctx.pack.meta.timezone);
  const items = ctx.content.list({ chatId: ctx.chatId, status: "scheduled", from, to });
  if (items.length === 0) return { html: ctx.copy.calendarEmpty };
  const lines = items.map((it) => ctx.copy.calendarLine(it.scheduledDate!, it.format, it.pillar, it.draft));
  return { html: [ctx.copy.calendarHeader, ...lines].join("\n") };
}

/** `/bookings`: the active bookings, one line each, or a note that there are none. */
function bookingsCommand(ctx: CommandContext): CommandResult {
  const active = ctx.bookings.list({ status: "active" });
  if (active.length === 0) return { html: ctx.copy.bookingsEmpty };
  const lines = active.map((s) =>
    ctx.copy.bookingsLine(s.booking.nickname, s.booking.package, s.booking.departureDate, s.lunas, s.missingDocuments),
  );
  return { html: [ctx.copy.bookingsHeader, ...lines].join("\n") };
}

function storedModels(settings: SqlStorage): string | null {
  const row = settings.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", MODELS_KEY).toArray()[0];
  return row ? row.value : null;
}

function roleModelsIn(settings: SqlStorage, config: CepotConfig) {
  return loadRoleModels(storedModels(settings), {
    allowPaid: config.allowPaidModels,
    openaiCompatibleFree: config.providerKeys.openaiCompatible?.free ?? false,
    googleFree: config.providerKeys.googleFree,
  });
}

/** The role lists in effect now: the `/model` override in settings, else the defaults, paid models dropped unless allowed. */
export function currentRoleModels(settings: SqlStorage, config: CepotConfig): RoleModels {
  return roleModelsIn(settings, config).roles;
}

/** The stored profile id, or DEFAULT_PROFILE when it is missing or not a known id. */
export function currentProfile(settings: SqlStorage): ProfileId {
  const value = settings.exec<{ value: string }>("SELECT value FROM settings WHERE key = ?", PROFILE_KEY).toArray()[0]?.value;
  return isProfile(value) ? value : DEFAULT_PROFILE;
}

/**
 * The role lists for `profile`: a per-role `/model` override if present, else that profile's order,
 * with paid models dropped unless allowed. Workers AI stays the last resort for every role.
 */
export function roleModelsFor(settings: SqlStorage, config: CepotConfig, profile: ProfileId) {
  return loadRoleModels(storedModels(settings), {
    allowPaid: config.allowPaidModels,
    openaiCompatibleFree: config.providerKeys.openaiCompatible?.free ?? false,
    googleFree: config.providerKeys.googleFree,
    defaults: PROFILES[profile],
  });
}

function modelCommand(args: string, ctx: CommandContext): CommandResult {
  if (args === "") return showModels(ctx);
  if (!ctx.isOwner) return { html: ctx.copy.ownerOnly };

  const [first = "", ...restParts] = args.split(/\s+/);
  if (first.toLowerCase() === "reset" && restParts.length === 0) {
    ctx.settings.exec("DELETE FROM settings WHERE key = ?", MODELS_KEY);
    return { html: ctx.copy.modelReset };
  }

  const role = first.toLowerCase() as Role;
  // Specs are separated by commas and/or spaces; a spec itself never contains either.
  const rawSpecs = restParts.join(" ").split(/[\s,]+/).filter((s) => s !== "");
  if (!ROLES.includes(role) || rawSpecs.length === 0) return { html: ctx.copy.modelUsage };

  // loadRoleModels skips bad specs silently, so every spec is checked here before anything is saved.
  const parsed: ModelSpec[] = [];
  for (const raw of rawSpecs) {
    try {
      parsed.push(parseModelSpec(raw));
    } catch {
      return { html: ctx.copy.modelInvalid(raw) };
    }
  }
  const openaiCompatibleFree = ctx.config.providerKeys.openaiCompatible?.free ?? false;
  if (!ctx.config.allowPaidModels) {
    const paid = parsed.find(
      (m) => !isFreeModel(m, { openaiCompatibleFree, googleFree: ctx.config.providerKeys.googleFree }),
    );
    if (paid) return { html: ctx.copy.modelPaidRefused(formatModelSpec(paid)) };
  }

  const existing = readOverrides(storedModels(ctx.settings));
  const specs = parsed.map(formatModelSpec);
  ctx.settings.exec(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    MODELS_KEY,
    JSON.stringify({ ...existing, [role]: specs }),
  );
  return { html: ctx.copy.modelSaved(role, specs) };
}

/** The stored override object, or {} when it is missing or not a JSON object. */
function readOverrides(stored: string | null): Record<string, unknown> {
  if (stored === null) return {};
  try {
    const v: unknown = JSON.parse(stored);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function showModels(ctx: CommandContext): CommandResult {
  const { roles, dropped } = roleModelsFor(ctx.settings, ctx.config, currentProfile(ctx.settings));
  const lines = [ctx.copy.modelHeader, ...ROLES.map((r) => ctx.copy.modelRoleLine(r, roles[r].map(formatModelSpec)))];
  if (dropped.length > 0) lines.push(ctx.copy.modelDropped(dropped.map(formatModelSpec)));
  lines.push("", ctx.copy.modelUsage);
  return { html: lines.join("\n") };
}
