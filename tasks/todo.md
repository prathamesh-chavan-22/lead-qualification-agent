# Northside demo: save "any" / "no budget" answers on the ticket

Client feedback: when a lead answers "any" or "no budget", the answer is lost.
The ticket stays blank and Maya asks the same question again.

## Root cause (verified in code)

1. **The schema can only hold exact values.** `LeadProfile.budgetUsd` and `timelineMonths` are numbers
   (`src/shared/types.ts`). "No budget", "flexible" and "whenever" have no place to go, so the model
   either skips the save or makes up a number.
2. **The grounding step drops these answers.** `groundedPatch` (`src/worker/ground.ts`) keeps a budget
   only if `hasBudgetLanguage` matches (`$`, `k`, "budget"...), and a timeline only if
   `hasTimelineLanguage` matches (digits + months, "asap"). "any", "whenever" and "flexible" match
   neither. A neighborhood of "any" passes `mentioned()`, but `inServiceArea("any")` returns `null`,
   so `nextAsk` keeps asking "Is that in the Austin metro?"
3. **Blank means "not asked yet".** `nextAsk` and `evaluateQualification` treat `undefined` as missing.
   An answered-but-open field has no state of its own, so the loop never moves on.
4. **The prompt pushes the model away from it.** "Never guess ... budget, or timeline" plus
   "Blank means unasked" means the model correctly refuses to invent a number, and then has nothing to save.

## Plan

### 1. Model: let an answer be "open" (shared/types.ts)
- [ ] Add `FieldAnswer = "open"` flags to the profile, keeping the numeric fields as they are:
      `budgetOpen?: boolean`, `timelineOpen?: boolean`, `areaOpen?: boolean`
      (each means "they answered: any / no preference / no set budget").
- [ ] Add `budgetNote?`, `timelineNote?` and `areaNote?` strings to keep the lead's exact words (for example "no budget", "any") for the ticket.

### 2. Grounding: detect these answers deterministically (worker/ground.ts)
- [ ] Add `openAnswerFromEvidence(evidence)`: match the latest user turn against
      `any|anything|anywhere|whatever|no preference|flexible|open|not sure|no budget|no set budget|no limit|whenever|no rush`.
- [ ] Use `lastAsk` to decide which field the answer belongs to, the same way `ownershipFromEvidence` and
      `metroFromEvidence` already use `yesNo` (budget ask → budget, timeline ask → timeline, area ask → area).
- [ ] Explicit phrases count no matter what the last question was: "no budget" → budget, "anywhere in Austin" → area.
- [ ] Set these fields only in grounding, never from the model alone. `scrubInferredFields` removes them when there is no evidence.
- [ ] In `writeStatedProfile` (or `onChatMessage`), apply the open flags from evidence even when the model
      did not call `saveLeadProfile`. This fixes the case where the model says nothing.

### 3. Qualification: count an open answer as answered (worker/qualify.ts)
- [ ] `nextAsk`: skip budget/timeline/area when its `*Open` flag is set. `areaOpen` also skips the metro check (any area = Austin metro).
- [ ] `evaluateQualification`: an open field no longer goes into `missing`.
- [ ] **Decision needed (see below):** how "no budget" affects the $250k buyer floor.

### 4. Prompt and tool schema (worker/lead-agent.ts)
- [ ] Add `budgetOpen`, `timelineOpen` and `areaOpen` to the `profilePatch` zod schema, with descriptions:
      "Set true when they said any / no budget / flexible. Do not invent a number."
- [ ] Add to the system prompt: "Any, no preference or no budget is an answer. Save it as open and move on. Do not ask again."
- [ ] `compactProfile`: show `budget: open ("no budget")` so the model sees the field is filled.

### 5. Ticket UI (react-app/App.tsx, Desk.tsx)
- [ ] Ticket rows show **Open, "no budget"**, **Any area** and **Flexible** instead of "—".
- [ ] The Desk lead summary shows the same text (add the flags to `LeadSummary` / `syncDesk` if they are shown there).
- [ ] Intake form: the budget/timeline inputs accept "any" / "no budget" and set the open flag instead of producing `NaN` → undefined.

### 6. Tests (verification)
- [ ] `ground.test.ts`: "any" after a budget ask → `budgetOpen`. "no budget" with no ask → `budgetOpen`.
      "any" after a neighborhood ask → `areaOpen`. "any" with no related ask → nothing.
      "I have no idea" stays financing `unknown` and does not set budget.
- [ ] `qualify.test.ts`: an open budget/timeline/area is never in `missing` and `nextAsk` moves past it. The floor rule follows the decision below.
- [ ] Manual check on the live demo with the client's script: buyer → "any" area → "whenever" → "no budget" → name/email.
      The ticket shows all three, Maya never asks the same question twice, and the result is booked or flagged as decided.
- [ ] `npm test`, `tsc`, lint, deploy.

## Open decision (blocks step 3)
A buyer with "no budget" cannot be checked against the $250k floor. Options:
- **A (recommended):** qualify the lead and show a **"Budget: open — confirm on consult"** warning on the ticket. Best for a demo: the conversation finishes, and the agent sees the gap.
- B: ask once more for a rough range ("Even a ballpark? Over or under $250k?"), then use A if they still say open.
- C: count it as missing and do not book. This is how it works today, and it is what the client complained about.

## Review (2026-12-01)
Decision: **Option A**. An open budget qualifies the lead, and the ticket shows "Open — confirm on consult".

Built:
- `budgetOpen` / `timelineOpen` / `areaOpen` on `LeadProfile`, set **only from evidence** by
  `openAnswersFromEvidence` (ground.ts), applied inside `scrubInferredFields`. The model cannot set them,
  so no zod schema change was needed. The checker reads the full turn history, so an answer from earlier in the chat still counts.
- A `budgetUsd: 0` from the model is dropped, so "no budget" can't be stored as a $0 buyer.
- qualify.ts: an open field counts as answered. An open area skips the metro check, but named out-of-area cities and the
  $250k floor (when a number is given) still apply.
- Ticket shows "Any — Austin metro", "Flexible" and "Open — confirm on consult". Form fields accept words.
- **Model routing** (new `route.ts`): Gemma for routine turns. Moves to `@cf/openai/gpt-oss-120b` on: calendar
  error, frustration or a request for a human, buying and selling together, a complex situation (relocation, probate, 1031...), a message over 400 chars,
  2+ questions, or 8+ turns still in intake. Sticky per session (`escalationReason`), logged as `route`.

Verified: 41/41 vitest, `tsc -b`, eslint, `vite build`, `wrangler deploy --dry-run`.
Not yet verified: a live chat on the deployed demo, including gpt-oss-120b with the forced
`listAvailableSlots` tool choice. Run the client's script after deploy.

---

# Round 2: client appeal (agy review, items #6, #2, #1, #4)

- [x] #6 Private desk per visitor: `src/shared/workspace.ts` + `src/react-app/session.ts`. Each browser gets a
      workspace UUID (localStorage). The calendar DO is `desk-<uuid>` and lead sessions are `<uuid>_<uuid>`. LeadAgent finds its
      calendar from its own name. The Desk only opens this workspace's leads. `/api/calendar` needs `?workspace=`.
      Old sessions fall back to the legacy `northside` desk.
- [x] #2 First-minute bugs: "Austin" and the suburbs count as in-area. "1.2M" and "million" budgets work (`parseBudget`). No more "$$".
      No more "I'm there". "1 year" and "60 days" timelines work (no more "1 year months"). The ticket shows email and phone. "Skip to chat" no longer says "Handed to Maya".
- [x] #1 Maya greeting plus 5 one-click scenarios (ready buyer, open-ended buyer, seller, renter, relocation buy+sell).
- [x] #4 Human handoff: "asked for a person" is its own routing reason. `callbackRequested` is saved and Maya hands off
      (asks only for contact). The ticket shows an "Agent alert" and the Desk shows a "call back" / "agent alert" pill.
- Verified: 52/52 vitest, tsc, eslint, vite build. Waiting on the live test of round 1 before deploying round 2.
- Open: the legacy shared `northside` desk still holds earlier visitors' leads (names/emails). Clearing it is a data
  deletion, so the user decides.

## Round 2b: agy review fixes (2026-12-01)
agy (sandboxed, no file changes) reviewed the round-2 diff. Every finding below was checked against the code and fixed:
- [x] Server-side gate (`isAllowedAgent`, index.ts): `/agents/*` only accepts `desk-<uuid>` and `<uuid>_<uuid>`, so the legacy
      `northside` desk is unreachable (its data is kept, not deleted). Strict UUID check.
- [x] "Whenever works" scenario and `questionOf()` (uses Maya's actual question, not her reaction). Bare "anywhere" no longer means any area.
- [x] **Pre-existing**: a "Yes" to the metro or ownership question was wiped the next turn (infinite re-ask). Now read across all turns.
- [x] **Pre-existing**: "renting now, buying my first home" was flagged as a rental. Intent now uses word families.
- [x] A bare "550,000" is kept as budget. Timelines like "next month", "three months" and "by August" are kept.
- [x] Handoff persists after the contact is given. No forced slot listing or idle nudge after a handoff. "Talk with an agent Thursday 2pm" counts as a booking.
- [x] `agentAlert` is separate from the internal model-routing reason (no "several questions" or "intake not finishing" on the ticket). Stuck threshold raised to 12 turns.
- [x] FRUSTRATED regex fixed ("frustrated" never matched). More ways of asking for a person are caught. A "seller's market" no longer counts as buy+sell.
- [x] Form: budget ranges, and "ASAP" / "half a million" are passed through as written instead of becoming "no set". "Handed to Maya" only shows after a real submit.
      The greeting stays above the chat. A restored chat collapses the form. Scenario button font fixed.
- [x] Desk shows "Any" for open areas. "Clear chat" removes the blank Walk-in row (`removeLead`). README updated.
- Verified: 75/75 vitest, tsc, eslint, vite build, wrangler dry-run. LF line endings restored (my edit script had written CRLF).
- Deploy waits for the round-1 live test (the new gate would 404 its old-format sessions).

## Round 3: live-test fixes (deployed 670a294f, 2026-12-01)
Round-1 live test FAILED: silent turns (tool-only replies), a Gemma reasoning leak ("Thinking Process… <channel|>"),
"......." junk, financing re-asked, the "any" area saved as a place name, and the idle nudge firing while the lead waited for Maya.
- [x] Every turn ends with text: the stream is wrapped with `createUIMessageStream`, and a deterministic `fallbackReply()` from the ticket
      is sent when the model said nothing. Tool steps are capped at 3 (`toolChoice: "none"` after that). stopWhen is 6.
- [x] `stripToolLeakage` drops Gemma's channel blocks, "Thinking Process: … Response:" and dot runs.
- [x] `fillStatedFields`: name (reply to the name question), email, phone, intent and financing ("not sure" → unknown) come from the lead's
      words when the model skips saving. On-file values are never overwritten. A generic neighborhood ("any", "Austin") is dropped when the area is open.
- [x] The idle nudge is armed after the reply finishes.
- Verified: 81/81 vitest, tsc, eslint, build. Live: the legacy desk returns 404 even for a WebSocket upgrade, a valid workspace returns 101, and `/api/calendar` without a workspace returns 400.
- Live retest running (same tester), with `wrangler tail` capturing route/fallback logs.

## Round 4: model evaluation (2026-12-01)
- [x] Added `MODEL_OVERRIDE` var (pins one model) and per-turn `usage` log (tokens, steps, ms)
- [x] Ran 4 scripted chats (open buyer→book, Hyde Park seller→book, Houston renter, callback) per model on local wrangler dev (wrangler@4.170; project's 4.88 lacks `startActiveSpan`)
- [x] Picked gpt-oss-120b as DESK_MODEL; tightened the "qualified" turn instruction (it had refused an open-budget buyer)
- [ ] Re-verify the open buyer books on gpt-oss-120b after the daily neuron quota resets (00:00 UTC)

| model | silent turns | avg s/turn | $/1k chats | notes |
|---|---|---|---|---|
| gemma-4-26b | 7/17 | 18.2 | 2.57 | correct tickets thanks to fallback |
| gpt-oss-120b | 0/17 | 6.2 | 5.46 | natural replies; refused open budget (fixed in prompt) |
| gpt-oss-20b | 1/17 | 10.6 | 2.37 | leaked raw tool-call JSON, replied "{}" |
| llama-4-scout | 0/17 | 2.6 | 2.61 | duplicated every word, saved almost nothing |
| deepseek-v4.1-flash | — | — | — | Workers Paid only |

Free plan: 10k neurons/day ≈ 20 chats/day on gpt-oss-120b (≈ 40 on Gemma). The eval exhausted today's quota.

## Round 5 (2026-12-03)
- [x] Live retest of open buyer on gpt-oss-120b: ticket + booking correct, but the model called flagUnqualified after "not sure" and told the buyer "we can't move forward"
- [x] Fix: flagUnqualified is refused unless the deterministic rules also say unqualified (logs `flag_refused`)
- [x] Gemini/Gemma fallback built, then removed: account moved to Workers Paid, so the daily neuron cap no longer applies
- [x] Deployed; live retest of all 4 chats on gpt-oss-120b: open buyer books (no rejection), seller books, renter turned away, callback flagged
- [x] Fixes from live retest: no promises of emails/invites (points to .ics), slot ids like [2026-12-03-1000] stripped from replies, no intake questions in tool results while a callback is pending
- [ ] Optional: eval a stronger ESCALATION_MODEL now that paid-only models are available
