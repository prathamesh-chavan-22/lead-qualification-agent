import { AIChatAgent } from "@cloudflare/ai-chat";
import type { OnChatMessageOptions } from "@cloudflare/ai-chat";
import { callable, getAgentByName } from "agents";
import {
	convertToModelMessages,
	createUIMessageStream,
	createUIMessageStreamResponse,
	stepCountIs,
	streamText,
	tool,
} from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
import { emptyLeadState, type LeadProfile, type LeadState } from "../shared/types";
import { formatAustinRange } from "../shared/datetime";
import { stripToolLeakage } from "../shared/sanitize";
import { evaluateQualification, nextAsk } from "./qualify";
import { collectEvidence, groundedPatch, scrubInferredFields } from "./ground";
import { AGENT_ALERT_REASONS, asksForHuman, pickDeskModel } from "./route";
import { calendarForLead } from "../shared/workspace";

const IDLE_NUDGE_SECONDS = 90;
/** Tool steps allowed per turn before the model must answer in words. */
const MAX_TOOL_STEPS = 3;

const SYSTEM_PROMPT = `You are Maya, intake coordinator for Northside Realty in Austin. You talk like a person at a desk, not a web form.

Pacing is the product:
- Ask exactly ONE question per reply. Never two. Never a numbered list of questions.
- React to what they just said in one short beat, then ask the next thing.
- Keep the reply to 1–3 sentences plus that single question.
- Do not recap every field you already have unless they ask.
- Do not say "a few questions" or "quick checklist."
- Do not show inner reasoning, tool names, or JSON. Speak only as Maya.

Workflow:
1. saveLeadProfile as soon as you learn a field.
2. evaluateQualification after each save.
3. Never invent calendar times. Copy only the times listed under "Board" or returned by listAvailableSlots.
4. Never write placeholders, template notes, or the words "when queried". If the board is empty, say the week is full.
5. Book only when evaluateQualification returns qualified.
6. If unqualified, call flagUnqualified and stop.
7. They can also lock a time from the showing ticket; if status is booked, just confirm.
8. Never promise emails, texts or calendar invites; nothing is sent automatically. After booking, say they can download the calendar file (.ics) from the ticket.

File discipline:
- saveLeadProfile only for fields they just stated. Omit everything else.
- Never guess ownsProperty, inMetro, financing, budget, or timeline.
- Do not send false/unknown to "fill in" a blank. Blank means unasked.

Service area: Austin metro neighborhoods (East Austin, Hyde Park, Mueller, South Congress, Round Rock, Pflugerville, Cedar Park, and nearby). If the area is unfamiliar, ask whether it is Austin metro — do not guess out-of-area unless they name another city.
No rentals or commercial. Buyers: ≤6 months and ≥$250k. Sellers: own the home, in-area, ≤12 months.
Pre-approval is optional; cash is fine. Save financing only when they mention it.
"Any", "anywhere", "whenever", "no budget" or "no preference" is a real answer. The desk records it on the ticket as open. Acknowledge it and move to the next question; never ask that field again and never turn it into a number.

Markdown: **bold** names, areas, budgets, and booked times. Use a bullet list only for calendar slots. Never wrap the whole reply in a code fence. Finish every sentence.`;

const profilePatch = z.object({
	name: z.string().optional(),
	email: z.string().optional(),
	phone: z.string().optional(),
	intent: z.enum(["buy", "sell", "rent", "other"]).optional(),
	timelineMonths: z.number().optional(),
	neighborhood: z.string().optional(),
	budgetUsd: z.number().optional(),
	financing: z.enum(["preapproved", "cash", "unknown", "none"]).optional(),
	ownsProperty: z
		.boolean()
		.optional()
		.describe("Only if they said they own or do not own the home. Omit if unasked."),
	inMetro: z
		.boolean()
		.optional()
		.describe("Only if they confirmed whether the area is Austin metro. Omit if unasked."),
	refusedContact: z.boolean().optional(),
	notes: z.string().optional(),
});

function compactProfile(profile: LeadProfile): string {
	const rows = [
		["name", profile.name],
		["email", profile.email],
		["phone", profile.phone],
		["intent", profile.intent],
		["neighborhood", profile.neighborhood],
		["inMetro", profile.inMetro === undefined ? undefined : String(profile.inMetro)],
		["areaOpen", profile.areaOpen ? "any area (answered)" : undefined],
		["timelineMonths", profile.timelineMonths?.toString() ?? (profile.timelineOpen ? "open (answered)" : undefined)],
		["budgetUsd", profile.budgetUsd?.toString() ?? (profile.budgetOpen ? "open, no set budget (answered)" : undefined)],
		["financing", profile.financing],
		["ownsProperty", profile.ownsProperty === undefined ? undefined : String(profile.ownsProperty)],
	].filter(([, value]) => value);
	if (rows.length === 0) return "(empty — start with buy vs sell)";
	return rows.map(([key, value]) => `${key}: ${value}`).join("; ");
}

function logDesk(event: string, detail: Record<string, unknown>) {
	console.log(JSON.stringify({ desk: "northside", event, ...detail }));
}

export class LeadAgent extends AIChatAgent<Env, LeadState> {
	initialState: LeadState = emptyLeadState();

	/** This lead's workspace calendar (per-visitor demo isolation). */
	private calendar() {
		return getAgentByName(this.env.OfficeCalendar, calendarForLead(this.name));
	}

	private mergeProfile(patch: LeadProfile): LeadProfile {
		return {
			...this.state.profile,
			...Object.fromEntries(
				Object.entries(patch).filter(([, value]) => value !== undefined && value !== ""),
			),
		};
	}

	private async persist(next: LeadState) {
		this.setState(next);
		await this.syncDesk();
	}

	private async syncDesk() {
		try {
			const calendar = await this.calendar();
			const blank =
				this.state.status === "intake" &&
				!this.state.booking &&
				Object.keys(this.state.profile).length === 0;
			if (blank) {
				// A cleared or untouched ticket is not an inquiry; keep it off the Desk.
				await calendar.removeLead({ id: this.name });
				return;
			}
			await calendar.upsertLead({
				id: this.name,
				status: this.state.status,
				name: this.state.profile.name,
				intent: this.state.profile.intent,
				neighborhood: this.state.profile.neighborhood,
				areaOpen: this.state.profile.areaOpen,
				booking: this.state.booking,
				unqualifiedReason: this.state.unqualifiedReason,
				agentAlert: this.state.agentAlert,
				callbackRequested: this.state.callbackRequested,
				updatedAt: new Date().toISOString(),
			});
		} catch (error) {
			logDesk("sync_desk_failed", { error: String(error) });
		}
	}

	private async cancelIdleNudge() {
		const schedules = await this.listSchedules();
		for (const item of schedules) {
			if (item.callback === "nudgeIfIdle") {
				await this.cancelSchedule(item.id);
			}
		}
	}

	private async armIdleNudge() {
		await this.cancelIdleNudge();
		if (this.state.status !== "intake" && this.state.status !== "qualified") return;
		await this.schedule(IDLE_NUDGE_SECONDS, "nudgeIfIdle", {});
	}

	async nudgeIfIdle() {
		if (this.state.status !== "intake" && this.state.status !== "qualified") return;
		if (this.state.callbackRequested) return;
		await this.persist({
			...this.state,
			idleNudge: "Still at the desk if you want to finish this ticket.",
		});
		logDesk("idle_nudge", { lead: this.name, status: this.state.status });
	}

	private evidenceText() {
		return collectEvidence(this.messages, [
			this.state.profile.notes ?? "",
			this.state.profile.name ?? "",
			this.state.profile.email ?? "",
			this.state.profile.phone ?? "",
			this.state.profile.neighborhood ?? "",
		]);
	}

	private async writeStatedProfile(patch: LeadProfile) {
		const evidence = this.evidenceText();
		const profile = scrubInferredFields(this.mergeProfile(groundedPatch(patch, evidence)), evidence);
		await this.writeProfile(profile);
	}

	private async fetchOpenBoard(): Promise<Array<{ slotId: string; label: string }>> {
		try {
			const calendar = await this.calendar();
			const slots = await calendar.listSlots();
			return slots
				.filter((slot) => !slot.booked)
				.slice(0, 8)
				.map((slot) => ({
					slotId: slot.id,
					label: formatAustinRange(slot.startsAt, slot.endsAt),
				}));
		} catch (error) {
			logDesk("board_failed", { error: String(error) });
			return [];
		}
	}

	private async writeProfile(profile: LeadProfile) {
		if (this.state.status === "booked") {
			await this.persist({ ...this.state, profile, idleNudge: undefined });
			return;
		}
		const verdict = evaluateQualification(profile);
		logDesk("qualify", {
			lead: this.name,
			status: verdict.status,
			missing: verdict.missing,
			reason: verdict.reason,
		});
		if (verdict.status === "qualified") {
			await this.persist({
				...this.state,
				profile,
				status: "qualified",
				missing: [],
				unqualifiedReason: undefined,
				idleNudge: undefined,
			});
			return;
		}
		if (verdict.status === "unqualified") {
			await this.persist({
				...this.state,
				profile,
				status: "unqualified",
				missing: [],
				unqualifiedReason: verdict.reason,
				idleNudge: undefined,
			});
			return;
		}
		await this.persist({
			...this.state,
			profile,
			status: "intake",
			missing: verdict.missing,
			unqualifiedReason: undefined,
			idleNudge: undefined,
		});
	}

	private async seedFromBody(body: Record<string, unknown> | undefined) {
		if (!body?.seedProfile || typeof body.seedProfile !== "object") return;
		const parsed = profilePatch.safeParse(body.seedProfile);
		if (!parsed.success) return;
		await this.writeProfile(this.mergeProfile(parsed.data));
	}

	/** The next intake question for tool results; none while a callback is pending (no more intake). */
	private toolNextAsk(): string | undefined {
		return this.state.callbackRequested ? undefined : nextAsk(this.state.profile);
	}

	private turnInstructions(handoff: boolean): string {
		const ask = nextAsk(this.state.profile);
		if (handoff) {
			const reach = this.state.profile.email || this.state.profile.phone;
			if (!reach) {
				return "They asked for a person. Say an agent will call them back shortly and ask ONLY for the best phone or email. No other questions.";
			}
			return "An agent is calling them back (contact is on file). Confirm that briefly and answer anything they ask. Do not ask intake questions or offer times unless they ask to book.";
		}
		if (this.state.status === "booked") {
			return "Ticket is booked. Confirm the time. Do not ask qualifying questions.";
		}
		if (this.state.status === "unqualified") {
			return "Lead is unqualified. Be kind, explain, do not book.";
		}
		if (this.state.idleNudge) {
			return "They went quiet. One short check-in, then ask only the next missing field.";
		}
		if (this.state.status === "qualified" || !ask) {
			return "File is complete and the desk rules say QUALIFIED. Open answers (any area, no budget, flexible timeline) are complete answers: never ask for more detail on them or say you need a clearer budget or timeline. If they picked a time, call bookConsult with its slotId. Otherwise call listAvailableSlots, then offer 3–5 Board times using those exact labels. Never invent times or write placeholder copy.";
		}
		return `Ask ONLY this (paraphrase, do not add others): ${ask}`;
	}

	private async bookQualifiedSlot(slotId: string) {
		if (this.state.status === "booked" && this.state.booking) {
			if (this.state.booking.slotId === slotId) {
				return { ok: true as const, alreadyBooked: true, booking: this.state.booking };
			}
			return this.rescheduleQualifiedSlot(slotId);
		}
		if (this.state.status !== "qualified") {
			const reason = "Lead is not qualified yet.";
			await this.persist({ ...this.state, lastCalendarError: reason });
			return { ok: false as const, reason };
		}
		const name = this.state.profile.name ?? "Inbound lead";
		const calendar = await this.calendar();
		const booked = await calendar.bookSlot({ slotId, leadName: name });
		if (!booked.ok) {
			logDesk("book_failed", { lead: this.name, slotId, reason: booked.reason });
			await this.persist({ ...this.state, lastCalendarError: booked.reason });
			return booked;
		}
		await this.persist({
			...this.state,
			status: "booked",
			lastCalendarError: undefined,
			idleNudge: undefined,
			booking: {
				slotId: booked.slot.id,
				startsAt: booked.slot.startsAt,
				endsAt: booked.slot.endsAt,
			},
		});
		await this.cancelIdleNudge();
		logDesk("booked", { lead: this.name, slotId: booked.slot.id });
		return { ok: true as const, booking: this.state.booking };
	}

	private async rescheduleQualifiedSlot(slotId: string) {
		if (this.state.status !== "booked" || !this.state.booking) {
			return { ok: false as const, reason: "Nothing is on the calendar to move." };
		}
		const name = this.state.profile.name ?? "Inbound lead";
		const calendar = await this.calendar();
		const moved = await calendar.rescheduleSlot({
			fromSlotId: this.state.booking.slotId,
			toSlotId: slotId,
			leadName: name,
		});
		if (!moved.ok) {
			logDesk("reschedule_failed", { lead: this.name, slotId, reason: moved.reason });
			await this.persist({ ...this.state, lastCalendarError: moved.reason });
			return moved;
		}
		await this.persist({
			...this.state,
			lastCalendarError: undefined,
			booking: {
				slotId: moved.slot.id,
				startsAt: moved.slot.startsAt,
				endsAt: moved.slot.endsAt,
			},
		});
		logDesk("rescheduled", { lead: this.name, slotId: moved.slot.id });
		return { ok: true as const, booking: this.state.booking };
	}

	@callable()
	async applySeed(patch: LeadProfile) {
		const parsed = profilePatch.safeParse(patch);
		if (!parsed.success) return { ok: false as const, reason: "Invalid profile fields." };
		await this.writeProfile(this.mergeProfile(parsed.data));
		await this.armIdleNudge();
		return { ok: true as const, status: this.state.status, profile: this.state.profile };
	}

	@callable()
	async bookFromUi(slotId: string) {
		return this.bookQualifiedSlot(slotId);
	}

	@callable()
	async rescheduleFromUi(slotId: string) {
		return this.rescheduleQualifiedSlot(slotId);
	}

	@callable()
	async cancelBooking() {
		if (!this.state.booking) {
			return { ok: false as const, reason: "No consult is on hold." };
		}
		const calendar = await this.calendar();
		const released = await calendar.releaseSlot({ slotId: this.state.booking.slotId });
		if (!released.ok) {
			await this.persist({ ...this.state, lastCalendarError: released.reason });
			return released;
		}
		const profile = this.state.profile;
		const verdict = evaluateQualification(profile);
		await this.persist({
			...this.state,
			status: verdict.status === "qualified" ? "qualified" : "intake",
			booking: undefined,
			lastCalendarError: undefined,
			unqualifiedReason: undefined,
			missing: verdict.status === "needs_info" ? verdict.missing : [],
		});
		logDesk("cancelled", { lead: this.name });
		return { ok: true as const, status: this.state.status };
	}

	@callable()
	async resetIntake() {
		if (this.state.booking) {
			const calendar = await this.calendar();
			await calendar.releaseSlot({ slotId: this.state.booking.slotId });
		}
		await this.cancelIdleNudge();
		await this.persist(emptyLeadState());
		logDesk("reset", { lead: this.name });
		return { ok: true as const };
	}

	async onChatMessage(_onFinish?: unknown, options?: OnChatMessageOptions) {
		await this.seedFromBody(options?.body);
		await this.writeProfile(scrubInferredFields(this.state.profile, this.evidenceText()));
		// The idle clock starts after Maya answers, not while the lead is waiting on her.
		await this.cancelIdleNudge();
		const evidence = this.evidenceText();
		const route = pickDeskModel({
			latestUser: evidence.latestUser,
			userTurns: evidence.turns?.length ?? 0,
			status: this.state.status,
			calendarError: this.state.lastCalendarError,
			escalationReason: this.state.escalationReason,
		});
		// Once they ask for a person, the handoff holds for the rest of the chat.
		const callbackRequested = this.state.callbackRequested || asksForHuman(evidence.latestUser);
		const handoff = Boolean(callbackRequested);
		// Model choice reasons stay internal; only the ones an agent should act on reach the ticket.
		const agentAlert =
			route.reason && AGENT_ALERT_REASONS.has(route.reason) ? route.reason : this.state.agentAlert;
		if (
			route.reason !== this.state.escalationReason ||
			callbackRequested !== Boolean(this.state.callbackRequested) ||
			agentAlert !== this.state.agentAlert
		) {
			await this.persist({
				...this.state,
				escalationReason: route.reason,
				agentAlert,
				callbackRequested: callbackRequested || undefined,
			});
		}
		if (handoff) await this.cancelIdleNudge();
		// MODEL_OVERRIDE (a wrangler var) pins every turn to one model, for side-by-side evals.
		const model = (this.env as Env & { MODEL_OVERRIDE?: string }).MODEL_OVERRIDE || route.model;
		const startedAt = Date.now();
		logDesk("route", { lead: this.name, model, reason: route.reason });
		const board = await this.fetchOpenBoard();
		const boardBlock =
			board.length > 0
				? `Board (copy these labels verbatim after the file is qualified; use slotId only in bookConsult):\n${board
						.map((slot) => `- ${slot.label} [${slot.slotId}]`)
						.join("\n")}`
				: "Board: no open 45-minute holds this week. If qualified, say the board is full. Do not invent times or placeholders.";
		let listedSlots = false;

		const result = streamText({
			model: createWorkersAI({ binding: this.env.AI })(model),
			onFinish: ({ totalUsage, steps }) => {
				logDesk("usage", {
					lead: this.name,
					model,
					inputTokens: totalUsage.inputTokens,
					outputTokens: totalUsage.outputTokens,
					steps: steps.length,
					ms: Date.now() - startedAt,
				});
			},
			maxOutputTokens: 1024,
			system: `${SYSTEM_PROMPT}

Ticket so far: ${compactProfile(this.state.profile)}
Status: ${this.state.status}
${this.state.lastCalendarError ? `Calendar: ${this.state.lastCalendarError}` : ""}
${boardBlock}
${this.turnInstructions(handoff)}`,
			messages: await convertToModelMessages(this.messages),
			stopWhen: stepCountIs(6),
			prepareStep: ({ stepNumber }) => {
				// After a few tool steps, make the model talk: tool-only turns read as Maya going silent.
				if (stepNumber >= MAX_TOOL_STEPS) {
					return { toolChoice: "none" as const };
				}
				if (this.state.status === "qualified" && !listedSlots && !handoff) {
					return {
						toolChoice: { type: "tool" as const, toolName: "listAvailableSlots" },
						activeTools: [
							"listAvailableSlots",
							"bookConsult",
							"rescheduleConsult",
							"cancelConsult",
							"saveLeadProfile",
						],
					};
				}
				return {};
			},
			tools: {
				saveLeadProfile: tool({
					description:
						"Save fields the person just stated. Omit any field they did not say. Never guess.",
					inputSchema: profilePatch,
					execute: async (patch) => {
						await this.writeStatedProfile(patch);
						return {
							ok: true,
							profile: this.state.profile,
							nextAsk: this.toolNextAsk(),
							status: this.state.status,
						};
					},
				}),
				evaluateQualification: tool({
					description:
						"Run deterministic qualification rules. Call after saving new profile fields.",
					inputSchema: z.object({}),
					execute: async () => {
						await this.writeProfile(
							scrubInferredFields(this.state.profile, this.evidenceText()),
						);
						const verdict = evaluateQualification(this.state.profile);
						return {
							...verdict,
							nextAsk: this.toolNextAsk(),
							note:
								this.state.status === "booked"
									? "Already booked."
									: this.state.callbackRequested
										? "An agent is calling them back. Do not ask intake questions."
										: this.toolNextAsk()
										? "Still collecting. Ask only nextAsk."
										: undefined,
						};
					},
				}),
				listAvailableSlots: tool({
					description:
						"List open 45-minute consult slots. Always call this before offering times. Returns labeled Austin times — copy them. Never invent placeholders.",
					inputSchema: z.object({}),
					execute: async () => {
						const slots = await this.fetchOpenBoard();
						listedSlots = true;
						if (slots.length === 0) {
							return {
								ok: false,
								slots: [],
								reason: "No open 45-minute holds this week.",
								speak: "The board is full this week. Do not invent times.",
							};
						}
						return {
							ok: true,
							slots,
							speak: "Offer these exact labels as a short bullet list.",
						};
					},
				}),
				bookConsult: tool({
					description: "Book a consult slot. Only works when the lead is qualified.",
					inputSchema: z.object({
						slotId: z.string(),
					}),
					execute: async ({ slotId }) => this.bookQualifiedSlot(slotId),
				}),
				cancelConsult: tool({
					description: "Release the held consult slot.",
					inputSchema: z.object({}),
					execute: async () => this.cancelBooking(),
				}),
				rescheduleConsult: tool({
					description: "Move the held consult to another open slot.",
					inputSchema: z.object({ slotId: z.string() }),
					execute: async ({ slotId }) => this.rescheduleQualifiedSlot(slotId),
				}),
				flagUnqualified: tool({
					description: "Mark the inquiry as unqualified and record the reason.",
					inputSchema: z.object({
						reason: z.string(),
					}),
					execute: async ({ reason }) => {
						if (this.state.status === "booked") {
							return { ok: false, reason: "This lead already has a booked consult." };
						}
						// The desk rules decide qualification; the model cannot turn away a lead they accept
						// (it used to reject "no budget" / "not sure" buyers on its own).
						const verdict = evaluateQualification(this.state.profile);
						if (verdict.status !== "unqualified") {
							logDesk("flag_refused", { lead: this.name, reason, status: verdict.status });
							return {
								ok: false,
								status: verdict.status,
								note: "Desk rules do not disqualify this lead. Open or unsure answers are fine. Do not turn them away; ask only nextAsk.",
								nextAsk: this.toolNextAsk(),
							};
						}
						await this.persist({
							...this.state,
							status: "unqualified",
							unqualifiedReason: verdict.reason ?? reason,
							missing: [],
							idleNudge: undefined,
						});
						await this.cancelIdleNudge();
						logDesk("unqualified", { lead: this.name, reason });
						return { ok: true, status: "unqualified", reason };
					},
				}),
			},
		});

		const stream = createUIMessageStream({
			execute: async ({ writer }) => {
				let spoke = "";
				for await (const chunk of result.toUIMessageStream({ sendFinish: false })) {
					if (chunk.type === "text-delta") spoke += chunk.delta;
					writer.write(chunk);
				}
				// Every turn ends with words from Maya, even if the model stopped on a tool call.
				if (!stripToolLeakage(spoke)) {
					const id = crypto.randomUUID();
					const text = await this.fallbackReply();
					writer.write({ type: "text-start", id });
					writer.write({ type: "text-delta", id, delta: text });
					writer.write({ type: "text-end", id });
					logDesk("fallback_reply", { lead: this.name, model, status: this.state.status });
				}
				writer.write({ type: "finish" });
				await this.armIdleNudge();
			},
			onError: (error) => {
				logDesk("stream_failed", { lead: this.name, model, error: String(error) });
				return "Sorry, the desk hiccuped. Could you say that again?";
			},
		});
		return createUIMessageStreamResponse({ stream });
	}

	/** Deterministic reply from the ticket, used when the model produced no text this turn. */
	private async fallbackReply(): Promise<string> {
		const { status, profile, booking, unqualifiedReason, callbackRequested } = this.state;
		if (status === "booked" && booking) {
			return `You're on the board for **${formatAustinRange(booking.startsAt, booking.endsAt)}**. See you then!`;
		}
		if (status === "unqualified") {
			return `Thanks for reaching out. ${unqualifiedReason ?? "This one is outside what our desk handles."} I'm sorry we can't help with it.`;
		}
		if (callbackRequested) {
			return profile.email || profile.phone
				? "Thanks. An agent will call you back shortly."
				: "An agent will call you back shortly. What's the best phone or email to reach you?";
		}
		if (status === "qualified") {
			const board = await this.fetchOpenBoard();
			if (board.length === 0) return "You're all set on my end, but the board is full this week. An agent will reach out with times.";
			return `You're all set on my end. Here are open times:\n${board
				.slice(0, 4)
				.map((slot) => `- **${slot.label}**`)
				.join("\n")}\n\nWhich works for you?`;
		}
		return `Got it. ${nextAsk(profile) ?? "Anything else I should know?"}`;
	}
}
