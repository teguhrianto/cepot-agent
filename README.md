<p align="center">
  <img src="assets/cepot-icon.png" alt="Cèpot Agent" width="140">
</p>

<h1 align="center">Cèpot Agent</h1>

<p align="center"><strong>Your own AI agent on Telegram.<br>No server. No subscription. $0.</strong></p>

<p align="center">
  <img src="https://github.com/teguhrianto/cepot-agent/actions/workflows/ci.yml/badge.svg" alt="CI">
  <img src="https://img.shields.io/badge/licence-MIT-green" alt="Licence: MIT">
  <img src="https://img.shields.io/badge/runs%20on-Cloudflare%20free%20plan-orange" alt="Runs on Cloudflare's free plan">
</p>

Cepot remembers you, asks before it guesses, and keeps working inside the free limits of Cloudflare and free AI models. You deploy it to **your own** Cloudflare account in a few minutes. No VPS to rent, no SaaS holding your data, no card required to try it.

> 🚧 **Early but real.** The core agent works today (below), with packs, brand onboarding and content tools. Customer tracking, web research and voice are next on the [roadmap](docs/superpowers/specs/2026-12-02-cepot-design.md).

## Why you might care

- **Every AI agent wants a server.** Self-hosted agents assume a machine running 24/7: a monthly bill, updates, security, downtime. Cepot is a Cloudflare Worker. It sleeps when you're not talking to it and costs nothing.
- **AI subscriptions pile up.** A chat plan, a content tool, a CRM. Cepot runs on free models and gives you the one thing the plans keep locked away: an assistant that *remembers your business*.
- **Chatbots forget you.** Every conversation starts from zero. Cepot keeps facts and preferences across days, searches your past chats, and forgets only when you approve.
- **Your data stays yours.** Everything lives in your Cloudflare account. It's open source (MIT), so nobody can change the price on you.
- **It lives where you already are.** Telegram, on your phone. Nothing new to install for the person using it.

Built first for a solo consultant in Indonesia who runs her business from her phone. Made to be reshaped into an assistant for anyone.

## What it feels like

```
You     Make content about Raudhah
Cepot   ❓ "Raudhah" can refer to a few things. What kind of content do you want?
        [Raudhah at the Prophet's Mosque]  [Raudhah in Mecca]
You     (taps the first one)
Cepot   ❓ What format?
        [Video script] [Instagram caption] [Short article] [X thread]

You     what did I say about the Turkey package earlier?
Cepot   You said the Umrah + Turkey package is affordable, and that the Turkey part
        covers history. Want to add duration, price or what sets you apart?
```

It asks with buttons instead of guessing, answers from your real history instead of inventing, and asks before it deletes anything.

## What's different under the hood

Plenty of Telegram bots call a model and echo the answer. Cepot is built around the hard parts of running an agent for free:

- **Measured, not guessed.** We deployed a probe on a real Workers Free account and wrote down what actually happens: the 50-requests-per-wake-up cap is shared by everything the queue runs, a Durable Object isn't held to the 10 ms CPU limit, free models vanish upstream without warning. See the [spike results](docs/spike/2026-12-m0-results.md).
- **A router that survives free models.** Each role has an ordered list. If a model is busy, rate-limited or out of quota, Cepot tells those apart and moves to the next, ending on Workers AI. Every call is counted per provider per day, and `/usage` shows it.
- **It never spends your money by accident.** Paid models are refused unless you set `ALLOW_PAID_MODELS=true`. Only the owner can change models.
- **Exactly one reply per message.** Replies resume where they stopped, bursts of messages are spread across wake-ups instead of dropped, and a failing model gives you one clear message with a short code, not silence or a retry storm.
- **Conversations that can pause.** A turn is saved after every step. It can wait for a button press, survive a restart, and resume with your answer. A button works once, and only for the person it was asked of.
- **Memory that respects boundaries.** Facts are versioned, searchable, and scoped to the workspace or to one person. Nobody can edit another person's private notes, not even through the model.
- **Tested where it runs.** 554 tests in the Workers runtime, with a review after every task.

Don't want free models? Bring your own key: Claude, OpenAI, Gemini or any OpenAI-compatible endpoint is a config change, not a code change.

## Where it is

| | |
|---|---|
| ✅ **Today** | Chat with free-model fallback, long-term memory, history search and a rolling summary, option and approval buttons, `/memory` `/forget` `/usage` `/model` `/calendar` `/bookings` `/reset`, a free-only guard, one-command setup, **Packs** (bundled `general` and `umroh-consultant`), brand onboarding with `/start` and `/brand`, pack switching that keeps memory and brand, **routing profiles** (A/B) with automatic failover across free providers, **content tools** (save ideas and drafts, schedule, `/calendar`), and **customer records** (bookings, travellers, checklists, payment stages, payments) |
| 🔜 **Next** | **Reminders and a morning brief** (M4b). **Voice**: notes in and voice-overs out |
| 🧭 **Later** | Web research with sources, a landing page |

## Packs

A pack is a bundled persona: its system prompt, brand-onboarding questions and skills. Two ship in the repo:

- `packs/general` (default) — a general assistant.
- `packs/umroh-consultant` — an Umrah consultant that can load content skills such as `carousel-writer` through `use_skill`.

Pick one at setup (or set the `CEPOT_PACK` secret) and redeploy to change it. Packs are bundled at deploy time, so a pack is whatever is in the repo when you deploy. Switching packs clears chat history and the rolling summary but keeps long-term memory and the brand profile.

## Language

`CEPOT_LANGUAGE` (`en` default, or `id`) sets the language of Cepot's own messages — help, onboarding and confirmations. Replies follow the language the person writes in, whatever `CEPOT_LANGUAGE` is set to.

## The honest fine print

Free means limits. Last checked: 2026-12-05 — verify the current numbers before relying on them.

| Service | Free allowance | What happens at the limit |
|---|---|---|
| Google AI Studio (Gemini) | Flash: 5 RPM / 20 RPD; Flash-Lite: 15 RPM / 500 RPD (250k TPM each); per **project** | Cepot moves to the next model |
| Groq | 10 RPM / 100 RPD per model from 14 Dec 2026 (was 30 / 1,000); 8k TPM / 200k TPD; per **organization** | Cepot moves to the next model |
| NVIDIA NIM (build.nvidia.com) | ~40 RPM (not published); **trial only, no production use** | Cepot moves to the next model |
| OpenRouter `:free` models | about 50 requests a day (1,000 after a one-time $10 purchase) | Cepot moves to the next model |
| Cloudflare Workers AI | 10,000 "neurons" a day | Cepot says so and resumes after the daily reset |
| Cloudflare Workers + Durable Objects | 100,000 requests a day, 100,000 database writes a day | Requests fail; on the Free plan you are not billed |

- **Gemini free trains on your content.** Google uses free-tier content to improve its products; keep personal or brand data off it.
- **Groq tightens on 14 Dec 2026.** Per-model free limits drop to 10 RPM / 100 RPD (from 30 / 1,000), with 8k TPM / 200k TPD.
- **NVIDIA NIM is trial only.** No production use, and prompts are recorded to improve products; it isn't offered in some countries.
- **Quality varies.** Free models differ a lot in how well they call tools and write Indonesian, and some are unavailable for hours. Cepot falls back, but some days answers will be plainer or slower.
- **Free-model providers may log or learn from prompts.** Don't put anything in Cepot you wouldn't send to them. Keep customer details to nicknames.
- **Cloudflare didn't ask for a card** when we deployed to a fresh Workers Free account, but we've tested one account. Check yours.
- **Ways to raise limits cost money, and are always opt-in:** your own paid model key, OpenRouter credit, or Cloudflare's paid plan. Cepot never switches to them by itself.

## Quick start (developers)

You need:

- **Node.js 22.12 or newer.** With nvm, run `nvm use` in this folder; it reads `.nvmrc`.
- **A free Cloudflare account.**
- **A Telegram account.**

Then:

0. **New Cloudflare account?** Open the Cloudflare dashboard → **Workers & Pages** once and choose your `workers.dev` subdomain. Setup can't do this step for you.
1. **Create a bot.** On Telegram, message [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token it gives you.
2. **Find your user ID.** Message [@userinfobot](https://t.me/userinfobot) and note the number it replies with.
3. **Press Start.** Open your new bot from your own account and press **Start**. Telegram only lets bots message people who did this.
4. **Install and log in:**
   ```bash
   npm install
   npx wrangler login
   ```
5. **Run setup:**
   ```bash
   npm run setup
   ```
   It asks for the bot token, your user ID, optional helper IDs, a pack (`general` or `umroh-consultant`, Enter for `general`), a language (`en` or `id`, Enter for `en`), and optional keys — [OpenRouter](https://openrouter.ai), Gemini, Groq and NVIDIA (press Enter to skip any; the free Workers AI models work without them). Then it:
   - deploys the Worker to your account
   - uploads the secrets
   - registers the Telegram webhook
   - sends you "Cepot is installed ✅"

### Who gets a reply

Only the owner and the helpers you list get replies, and only in private chats. Everyone else is ignored.

### Commands

| Command | What it does |
|---|---|
| `/start` | Start brand onboarding (when the profile is empty) |
| `/help` | Show the command list |
| `/brand` | Show the saved brand profile |
| `/lewati` `/skip` | Skip the current onboarding question |
| `/batal` `/cancel` | Cancel onboarding |
| `/memory` | List saved long-term memories |
| `/forget <id>` | Forget one memory (asks for approval first) |
| `/usage` | Show today's calls and tokens per provider and model |
| `/calendar` | Show content scheduled this week |
| `/bookings` | Show active bookings with payment and document status |
| `/model` | Show or change the model order |
| `/profile` | Show or switch the routing profile (A/B) |
| `/reset` | Clear this chat's history (asks for approval first) |

Only the owner can change models or profiles. For example:

```
/model chat openrouter/some/model:free, workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast
/model reset      # restore the defaults
```

### Providers and settings

Set any of these with `npx wrangler secret put <NAME>`. Everything except the Telegram and owner values is optional. See `.dev.vars.example`.

| Name | Purpose |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from @BotFather (required) |
| `TELEGRAM_WEBHOOK_SECRET` | Webhook secret (required) |
| `WEBHOOK_PATH_SECRET` | Webhook path secret (required) |
| `OWNER_TELEGRAM_ID` | Owner's Telegram user ID (required) |
| `HELPER_TELEGRAM_IDS` | Comma-separated helper user IDs |
| `OPENROUTER_API_KEY` | OpenRouter (free `:free` models) |
| `GEMINI_API_KEY` | Google AI Studio / Gemini |
| `GROQ_API_KEY` | Groq |
| `NVIDIA_NIM_API_KEY` | NVIDIA NIM (trial only) |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Paid providers |
| `OPENAI_COMPATIBLE_BASE_URL` (+ `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_FREE`) | Any OpenAI-compatible endpoint |
| `ALLOW_PAID_MODELS` | `true` to allow paid providers (default: off) |
| `OPENROUTER_DAILY_CAP` | Daily OpenRouter cap (default 50; 1000 after a $10+ purchase) |
| `CEPOT_PACK` | Bundled pack: `general` or `umroh-consultant` (default `general`) |
| `CEPOT_LANGUAGE` | Language of the bot's own messages: `en` or `id` (default `en`) |

## Why "Cepot"?

Si Cepot is the loyal, funny servant-advisor of Sundanese *wayang golek*: the one who tells his masters the truth with a joke, and is always there when needed. That's the assistant we wanted.

## Contributing and development

Read the [design](docs/superpowers/specs/2026-12-02-cepot-design.md) and the [plans](docs/superpowers/plans/) first; they explain why things are built this way. Issues and ideas are welcome.

```bash
npm test           # Vitest inside the Workers runtime
npm run typecheck
npm run types      # regenerate worker-configuration.d.ts after changing wrangler.jsonc
```

Cepot stands on the Cloudflare Agents SDK and the Vercel AI SDK, and its design borrows ideas from open-source agents including [talorys](https://github.com/rociiu/talorys) and [veeclaw](https://github.com/vboctor/veeclaw) (both MIT). See `THIRD_PARTY_NOTICES.md`.

Licence: MIT.
