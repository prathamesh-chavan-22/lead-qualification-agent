# Northside Realty — Lead Qualification Agent

Live demo: **https://northsiderealty.supernovae.me**

An inbound intake desk for a fictional Austin residential brokerage. A website visitor drops an inquiry — through a short form, a chat message, or both — and **Maya**, the intake coordinator, works the ticket in real time: she asks one question at a time, writes the file as facts arrive, runs deterministic qualification rules, and either puts the lead on the showing board or flags it as unqualified with a reason.

Built on Cloudflare Workers with two Durable Objects: one per conversation, one shared office calendar.

---

## What it does

| | |
| --- | --- |
| **Conversational intake** | One question per turn, no forms-in-chat. The next question is picked deterministically (`nextAsk`), not left to the model. |
| **Live ticket** | The lead file (name, intent, area, timeline, budget, financing) fills in beside the chat as Maya learns each field. |
| **Deterministic qualification** | Buy/sell only, Austin metro only, buyers ≤ 6 months and ≥ $250k, sellers own the home and ≤ 12 months. Rules live in code, not in the prompt. |
| **Real booking** | 45-minute consults on a shared calendar — weekdays, 9:00–16:00 CT, rolling five business days. Book, reschedule, cancel, from chat or by clicking the board. |
| **Concurrency-safe** | The calendar is a single Durable Object, so two visitors racing for the same slot produce one booking and one honest refusal. |
| **Anti-hallucination grounding** | Every field the model tries to save is checked against what the visitor actually typed before it is written. |
| **Handoff artifacts** | Copyable confirmation text and a downloadable `.ics` for the booked consult. |
| **Idle nudge** | If a ticket goes quiet for 90 seconds, a scheduled callback fires and Maya checks back in. |
| **Desk view** | A pipeline of your inquiries and held slots, updating live over WebSocket. Each browser gets its own private desk. |

---

## Try it

Open the [live demo](https://northsiderealty.supernovae.me) and run these four paths.

**1. Qualified → booked.** Fill the form: *buy*, *East Austin*, your name and email. In chat, mention a 3-month timeline and a ~$500k budget. Once the ticket reads **qualified**, Maya offers real board times — pick one, or click a slot on the board yourself. Copy the confirmation or download the `.ics`.

**2. Unqualified.** New inquiry, chat: *"I need a cheap rental in Houston."* Flagged as unqualified with a reason. No booking offered.

**3. Double-book.** Start a second inquiry in another tab, qualify it, and click a slot the first one already took. The ticket shows the calendar's refusal — the Durable Object serialized the writes.

**4. Desk.** Open **Desk** in the header to watch tickets and holds land live.

Edge case worth trying: an unfamiliar area like *"Manor"* is **not** auto-rejected. Maya asks whether it's Austin metro, because guessing wrong on an unknown place is worse than asking.

---

## Run locally

```bash
npm install
npm run dev          # http://localhost:5173
```

Workers AI runs remotely (`"ai": { "remote": true }` in `wrangler.json`), so local dev needs a logged-in Wrangler session:

```bash
npx wrangler login
```

Other scripts:

```bash
npm test             # vitest — qualification rules + grounding
npm run lint         # eslint
npm run check        # tsc + tests + build + deploy dry-run
npm run deploy       # wrangler deploy
npm run cf-typegen   # regenerate worker-configuration.d.ts from wrangler.json
```

Requires Node 20+ (developed on 22) and a Cloudflare account with Workers AI.

---

## Architecture

```
Browser (React 19 + Vite)
  ├─ Intake  ── useAgentChat ──┐
  └─ Desk    ── useAgent ──┐   │        WebSocket
                           │   │
                    Hono on Cloudflare Workers
                           │   │
        ┌──────────────────┘   └──────────────────┐
        │                                          │
  OfficeCalendar (DO, "desk-<workspace>")   LeadAgent (DO, "<workspace>_<session>")
  · rolling 5-weekday slot board            · AIChatAgent conversation
  · book / release / reschedule             · tool loop over Workers AI
  · office holds                            · lead file + status
  · lead index for the Desk                 · 90s idle-nudge schedule
```

**`LeadAgent`** (`src/worker/lead-agent.ts`) extends `AIChatAgent`. One instance per browser session, keyed by a `sessionStorage` UUID. It holds the conversation, the lead profile, and the booking, and exposes tools to the model: `saveLeadProfile`, `evaluateQualification`, `listAvailableSlots`, `bookConsult`, `rescheduleConsult`, `cancelConsult`, `flagUnqualified`. `@callable()` methods (`bookFromUi`, `cancelBooking`, `resetIntake`, …) let the UI drive the same state directly, so clicking a slot and asking for it in chat go through one code path.

**`OfficeCalendar`** (`src/worker/calendar.ts`) is one Durable Object per visitor workspace (`desk-<uuid>`; the workspace UUID lives in the browser's localStorage, see `src/shared/workspace.ts`). The worker only routes workspace-scoped agent names, so visitors never see each other's inquiries. It generates a rolling five-business-day board of 45-minute slots in `America/Chicago`, preserves existing bookings as the window rolls forward, seeds a few office holds so the board doesn't look empty, and serializes every booking. It also keeps a 50-entry lead index that powers the Desk.

**Qualification** (`src/worker/qualify.ts`) is pure, deterministic, and tested. `evaluateQualification` returns `qualified | needs_info | unqualified`; `nextAsk` returns the single next question. The model narrates these decisions — it does not make them.

**Grounding** (`src/worker/ground.ts`) is the interesting part. Small models happily fill in `ownsProperty: false` or `inMetro: true` for fields nobody asked about, and a fabricated `false` silently disqualifies a real lead. So every tool patch passes through `groundedPatch`, which keeps a field only if the visitor's own text supports it, and `scrubInferredFields`, which deletes inferred booleans on every turn. Blank means unasked, never "no".

**Output sanitizing** (`src/shared/sanitize.ts`) strips `<think>` blocks, tool-call markup, and placeholder copy like *"actual slots will be listed when queried"* before rendering.

---

## Project layout

```
src/
├─ worker/
│  ├─ index.ts        Hono app, agents middleware, /api/calendar
│  ├─ lead-agent.ts   LeadAgent — conversation, tools, booking
│  ├─ calendar.ts     OfficeCalendar — slots, holds, lead index
│  ├─ qualify.ts      deterministic rules + next-question logic
│  ├─ ground.ts       evidence checks against model output
│  └─ *.test.ts       vitest coverage for both
├─ shared/
│  ├─ types.ts        LeadState, CalendarState, wire types
│  ├─ datetime.ts     Austin-time slot formatting
│  └─ sanitize.ts     tool-leak stripping
└─ react-app/
   ├─ App.tsx         intake form, chat, ticket, showing board
   ├─ Desk.tsx        live pipeline + held slots
   └─ format.ts       currency, .ics, confirmation copy
```

---

## Configuration

Qualification thresholds and the service area are constants in `src/worker/qualify.ts`:

```ts
MIN_BUYER_BUDGET_USD      = 250_000
MAX_BUYER_TIMELINE_MONTHS = 6
MAX_SELLER_TIMELINE_MONTHS = 12
SERVICE_NEIGHBORHOODS     = [...]   // Austin metro pockets
```

Calendar shape lives in `src/worker/calendar.ts` (`SLOT_MINUTES`, `START_HOUR`, `LAST_START_HOUR`). Models live in `src/worker/route.ts`: `DESK_MODEL` (gpt-oss-120b) for every turn and `ESCALATION_MODEL` for hard conversations, chosen by deterministic rules (`pickDeskModel`); both are gpt-oss-120b for now. Set the `MODEL_OVERRIDE` var to pin one model for evals. Each turn logs a `usage` event (tokens, ms).

Retargeting this to another vertical is mostly editing those constants and the system prompt.

## Stack

React 19 · Vite 7 · Hono · Cloudflare Workers · Durable Objects (SQLite-backed) · Workers AI · Vercel AI SDK v7 · Zod · Vitest · TypeScript
