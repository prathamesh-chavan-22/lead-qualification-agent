import { useEffect, useMemo, useRef, useState } from "react";
import { useAgent } from "agents/react";
import { useAgentChat } from "@cloudflare/ai-chat/react";
import { isToolUIPart, type UIMessage } from "ai";
import Markdown from "react-markdown";
import { emptyLeadState, type CalendarState, type LeadState } from "../shared/types";
import { confirmationCopy, consultIcs, formatAustinRange, formatUsd, parseBudget } from "./format";
import { stripToolLeakage } from "../shared/sanitize";
import { Desk } from "./Desk";
import { forgetSession, sessionId, workspaceCalendar } from "./session";
import "./App.css";


function messageText(message: UIMessage): string {
	const raw = message.parts
		.filter((part) => part.type === "text")
		.map((part) => ("text" in part ? part.text : ""))
		.join("");
	return message.role === "assistant" ? stripToolLeakage(raw) : raw;
}

function stabilizeMarkdown(text: string): string {
	let next = text;
	if ((next.match(/```/g) ?? []).length % 2 === 1) next += "\n```";
	const withoutFences = next.replace(/```[\s\S]*?```/g, "");
	if ((withoutFences.match(/\*\*/g) ?? []).length % 2 === 1) next += "**";
	return next;
}

/** One-click demo leads: each shows a broker a different thing the desk does. */
const SCENARIOS = [
	{
		label: "Ready buyer",
		shows: "Qualifies and books in a few turns",
		text: "Hi! We're pre-approved and want to buy in East Austin in the next 3 months, budget around $620k.",
	},
	{
		label: "Open-ended buyer",
		shows: "“Any”, “whenever”, “no budget” still land on the ticket",
		text: "Hi, I want to buy a home. Any area is fine, whenever works, and there's no set budget.",
	},
	{
		label: "Hyde Park seller",
		shows: "Seller path: ownership and timeline",
		text: "I own a bungalow in Hyde Park and I'm thinking about listing it in the next 6 months.",
	},
	{
		label: "Houston renter",
		shows: "Filtered politely, never booked",
		text: "Looking to rent an apartment in Houston next month.",
	},
	{
		label: "Relocating, buy + sell",
		shows: "Hard case: flagged for an agent",
		text: "We're relocating from Denver. We need to sell our condo in Mueller and buy something bigger in Round Rock. Can you handle both?",
	},
] as const;

/** Form-field words that mean "no preference" for the area. */
const OPEN_AREA_INPUT = /^\s*(any|anywhere|no preference|flexible|open)\b/i;
/** Form-field words that mean "no set budget / timeline". */
const OPEN_FIELD_INPUT =
	/^\s*(any|anytime|whenever|none|no budget|no set budget|no limit|no rush|no timeline|flexible|open|not sure|n\/a|tbd)\b/i;

function TicketValue({ value }: { value: string }) {
	const filled = value !== "—";
	return (
		<dd key={value} className={filled ? "inked" : "blank"}>
			{value}
		</dd>
	);
}

function toolName(part: UIMessage["parts"][number]): string | null {
	if (!isToolUIPart(part)) return null;
	return part.type.replace(/^tool-/, "");
}

const TOOL_COPY: Record<string, string> = {
	saveLeadProfile: "Updating the file",
	evaluateQualification: "Running the desk rules",
	listAvailableSlots: "Checking the showing board",
	bookConsult: "Writing the ticket",
	cancelConsult: "Releasing the hold",
	rescheduleConsult: "Moving the hold",
	flagUnqualified: "Flagging the inquiry",
};

type FormState = {
	name: string;
	email: string;
	phone: string;
	intent: "buy" | "sell" | "";
	neighborhood: string;
	timeline: string;
	budget: string;
	notes: string;
};

const emptyForm = (): FormState => ({
	name: "",
	email: "",
	phone: "",
	intent: "",
	neighborhood: "",
	timeline: "",
	budget: "",
	notes: "",
});

function useDeskPath() {
	const [desk, setDesk] = useState(() => window.location.hash === "#desk");
	useEffect(() => {
		const sync = () => setDesk(window.location.hash === "#desk");
		window.addEventListener("hashchange", sync);
		return () => window.removeEventListener("hashchange", sync);
	}, []);
	function go(path: "/" | "/desk") {
		window.location.assign(path === "/desk" ? "/#desk" : "/");
		setDesk(path === "/desk");
	}
	return { desk, go };
}

function downloadIcs(ics: string, slotId: string) {
	const blob = new Blob([ics], { type: "text/calendar" });
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	link.download = `northside-${slotId}.ics`;
	link.click();
	URL.revokeObjectURL(url);
}

function Intake() {
	const [name] = useState(() => sessionId());
	const [lead, setLead] = useState<LeadState>(emptyLeadState);
	const [form, setForm] = useState<FormState>(emptyForm);
	const [formOpen, setFormOpen] = useState(true);
	// True only after "Hand to Maya" actually sent the form; typing then skipping is not a handoff.
	const [handedOff, setHandedOff] = useState(false);
	const [draft, setDraft] = useState("");
	const [copied, setCopied] = useState(false);
	const [calendar, setCalendar] = useState<CalendarState>({ seeded: false, slots: [], leads: [] });
	const scroller = useRef<HTMLDivElement>(null);
	const seedRef = useRef<Record<string, unknown> | null>(null);

	const agent = useAgent<LeadState>({
		agent: "LeadAgent",
		name,
		onStateUpdate: (state) => setLead(state),
	});

	useAgent<CalendarState>({
		agent: "OfficeCalendar",
		name: workspaceCalendar(),
		onStateUpdate: (state) => setCalendar(state),
	});

	const { messages, sendMessage, status, clearHistory } = useAgentChat({
		agent,
		body: () => (seedRef.current ? { seedProfile: seedRef.current } : {}),
	});

	// A restored chat (reload, or "Open" from the Desk) should not sit next to a blank form.
	// Adjusted during render (React's pattern for state derived from a change), once per chat.
	const hasMessages = messages.length > 0;
	const [hadMessages, setHadMessages] = useState(hasMessages);
	if (hasMessages !== hadMessages) {
		setHadMessages(hasMessages);
		if (hasMessages) setFormOpen(false);
	}

	useEffect(() => {
		const node = scroller.current;
		if (!node) return;
		node.scrollTop = node.scrollHeight;
	}, [messages, status]);

	function profileFromForm() {
		// Only a bare number is months; "1 year" or "60 days" goes to Maya as text so she converts it.
		const timelineMonths = /^\s*\d+\s*$/.test(form.timeline)
			? Number.parseInt(form.timeline, 10)
			: undefined;
		const budgetUsd = parseBudget(form.budget);
		return {
			name: form.name.trim() || undefined,
			email: form.email.trim() || undefined,
			phone: form.phone.trim() || undefined,
			intent: form.intent || undefined,
			neighborhood:
				form.neighborhood.trim() && !OPEN_AREA_INPUT.test(form.neighborhood)
					? form.neighborhood.trim()
					: undefined,
			timelineMonths,
			budgetUsd,
			notes: form.notes.trim() || undefined,
		};
	}

	function buildFormMessage(): string {
		const who = form.name.trim() ? `I'm ${form.name.trim()}, ` : "I'm ";
		const intent =
			form.intent === "buy"
				? "looking to buy"
				: form.intent === "sell"
					? "thinking about selling"
					: "reaching out";
		const areaText = form.neighborhood.trim();
		const area = !areaText ? "" : OPEN_AREA_INPUT.test(areaText) ? " anywhere in Austin" : ` around ${areaText}`;
		// "any" / "no budget" typed in a form field becomes a phrase the desk records as an open answer.
		const timelineText = form.timeline.trim();
		// Anything else ("ASAP", "half a million") goes to Maya as written, never rewritten as open.
		const months = !timelineText
			? ""
			: /^\d+$/.test(timelineText)
				? ` My timeline is about ${timelineText} months.`
				: OPEN_FIELD_INPUT.test(timelineText)
					? " No set timeline."
					: ` My timeline is ${timelineText}.`;
		const budgetText = form.budget.trim();
		const budgetUsd = parseBudget(budgetText);
		const label = form.intent === "sell" ? "Asking" : "Budget";
		const budget = !budgetText
			? ""
			: budgetUsd !== undefined && !/\d\s*(-|to)\s*\$?\d/i.test(budgetText)
				? ` ${label} around ${formatUsd(budgetUsd)}.`
				: OPEN_FIELD_INPUT.test(budgetText)
					? form.intent === "sell"
						? ""
						: " No set budget."
					: ` ${label}: ${budgetText}.`;
		const extra = form.notes.trim() ? ` ${form.notes.trim()}` : "";
		return `Hi Maya — ${who}${intent}${area}.${months}${budget}${extra}`;
	}

	async function onSubmitForm(event: React.FormEvent) {
		event.preventDefault();
		const seed = profileFromForm();
		seedRef.current = seed;
		setFormOpen(false);
		setHandedOff(true);
		await agent.call("applySeed", [seed]);
		await sendMessage({ text: buildFormMessage() });
		seedRef.current = null;
	}

	async function onSendChat(event: React.FormEvent) {
		event.preventDefault();
		const text = draft.trim();
		if (!text) return;
		setDraft("");
		setFormOpen(false);
		await sendMessage({ text });
	}

	async function onClearChat() {
		await agent.call("resetIntake");
		await clearHistory();
		setForm(emptyForm());
		setFormOpen(true);
		setHandedOff(false);
	}

	async function onPickSlot(slotId: string) {
		if (lead.status === "booked") {
			await agent.call("rescheduleFromUi", [slotId]);
			return;
		}
		await agent.call("bookFromUi", [slotId]);
	}

	const openSlots = useMemo(
		() => calendar.slots.filter((slot) => !slot.booked).slice(0, 6),
		[calendar.slots],
	);

	const bookingLabel =
		lead.booking && formatAustinRange(lead.booking.startsAt, lead.booking.endsAt);

	return (
		<main className="layout">
			<section className="panel intake" aria-label="Inquiry form">
				{formOpen ? (
					<form onSubmit={onSubmitForm}>
						<p className="lede">
							Leave what you already know. Maya will pick up in chat — one question at a
							time — and the ticket on the right fills as you talk.
						</p>
						<label>
							Name
							<input
								value={form.name}
								onChange={(e) => setForm({ ...form, name: e.target.value })}
								autoComplete="name"
							/>
						</label>
						<label>
							Email
							<input
								type="email"
								value={form.email}
								onChange={(e) => setForm({ ...form, email: e.target.value })}
								autoComplete="email"
							/>
						</label>
						<label>
							Phone
							<input
								value={form.phone}
								onChange={(e) => setForm({ ...form, phone: e.target.value })}
								autoComplete="tel"
							/>
						</label>
						<fieldset>
							<legend>Intent</legend>
							<div className="choices">
								<label className="choice">
									<input
										type="radio"
										name="intent"
										checked={form.intent === "buy"}
										onChange={() => setForm({ ...form, intent: "buy" })}
									/>
									Buy
								</label>
								<label className="choice">
									<input
										type="radio"
										name="intent"
										checked={form.intent === "sell"}
										onChange={() => setForm({ ...form, intent: "sell" })}
									/>
									Sell
								</label>
							</div>
						</fieldset>
						<label>
							Neighborhood
							<input
								value={form.neighborhood}
								onChange={(e) => setForm({ ...form, neighborhood: e.target.value })}
								placeholder="East Austin, Hyde Park…"
							/>
						</label>
						<div className="pair">
							<label>
								Timeline
								<input
									value={form.timeline}
									onChange={(e) => setForm({ ...form, timeline: e.target.value })}
									placeholder="Months"
								/>
							</label>
							<label>
								{form.intent === "sell" ? "Asking price" : "Budget"}
								<input
									value={form.budget}
									onChange={(e) => setForm({ ...form, budget: e.target.value })}
									placeholder="550,000"
								/>
							</label>
						</div>
						<label>
							Notes
							<textarea
								rows={3}
								value={form.notes}
								onChange={(e) => setForm({ ...form, notes: e.target.value })}
								placeholder="Anything else Maya should know"
							/>
						</label>
						<div className="actions">
							<button type="submit">Hand to Maya</button>
							<button
								type="button"
								className="ghost"
								onClick={() => setFormOpen(false)}
							>
								Skip to chat
							</button>
						</div>
					</form>
				) : (
					<div className="parked">
						{!handedOff ? (
							<>
								<p className="eyebrow">Chatting directly</p>
								<p className="lede">No form needed. Maya asks for what she needs in chat.</p>
								<button type="button" className="ghost" onClick={() => setFormOpen(true)}>
									Use the form instead
								</button>
							</>
						) : (
						<>
						<p className="eyebrow">Handed to Maya</p>
						<ul className="handoff">
							<li>
								<b>Name</b>
								<span>{form.name.trim() || "Walk-in"}</span>
							</li>
							<li>
								<b>Intent</b>
								<span>{form.intent || "Not said yet"}</span>
							</li>
							{form.email.trim() && (
								<li>
									<b>Email</b>
									<span>{form.email.trim()}</span>
								</li>
							)}
							{form.phone.trim() && (
								<li>
									<b>Phone</b>
									<span>{form.phone.trim()}</span>
								</li>
							)}
							{form.neighborhood.trim() && (
								<li>
									<b>Area</b>
									<span>{form.neighborhood.trim()}</span>
								</li>
							)}
							{form.timeline.trim() && (
								<li>
									<b>Timeline</b>
									<span>
										{/^\d+$/.test(form.timeline.trim())
											? `${form.timeline.trim()} months`
											: form.timeline.trim()}
									</span>
								</li>
							)}
							{form.budget.trim() && (
								<li>
									<b>{form.intent === "sell" ? "Asking" : "Budget"}</b>
									<span>
										{parseBudget(form.budget) !== undefined
											? formatUsd(parseBudget(form.budget))
											: form.budget.trim()}
									</span>
								</li>
							)}
							{form.notes.trim() && (
								<li>
									<b>Notes</b>
									<span>{form.notes.trim()}</span>
								</li>
							)}
						</ul>
						<button type="button" className="ghost" onClick={() => setFormOpen(true)}>
							Edit form
						</button>
						</>
						)}
					</div>
				)}
			</section>

			<section className="panel chat" aria-label="Chat with Maya">
				{lead.idleNudge && (
					<p className="nudge" role="status">
						{lead.idleNudge}
					</p>
				)}
				<div className="transcript" ref={scroller}>
					<article className="bubble assistant">
						<p className="who">Maya</p>
						<p className="plain">
							Hi, I'm Maya at the Northside desk. Are you thinking about buying or selling?
						</p>
					</article>
					{messages.length === 0 && (
						<>
							<div className="scenarios" aria-label="Try a lead">
								<p className="eyebrow">Or play a lead · one click</p>
								<ul>
									{SCENARIOS.map((scenario) => (
										<li key={scenario.label}>
											<button
												type="button"
												className="scenario"
												disabled={status === "streaming" || status === "submitted"}
												onClick={() => {
													setFormOpen(false);
													void sendMessage({ text: scenario.text });
												}}
											>
												<b>{scenario.label}</b>
												<span>{scenario.shows}</span>
											</button>
										</li>
									))}
								</ul>
							</div>
						</>
					)}
					{messages.map((message) => {
						const text = messageText(message);
						const tools = message.parts
							.map(toolName)
							.filter((tool): tool is string => Boolean(tool));
						if (!text && tools.length === 0) return null;
						return (
							<article key={message.id} className={`bubble ${message.role}`}>
								<p className="who">{message.role === "user" ? "You" : "Maya"}</p>
								{tools.length > 0 && (
									<ul className="tools">
										{[...new Set(tools)].map((tool) => (
											<li key={tool}>{TOOL_COPY[tool] ?? tool}</li>
										))}
									</ul>
								)}
								{text && message.role === "assistant" ? (
									<div className="md">
										<Markdown>
											{stabilizeMarkdown(text)}
										</Markdown>
									</div>
								) : (
									text && <p className="plain">{text}</p>
								)}
							</article>
						);
					})}
				</div>
				<form className="composer" onSubmit={onSendChat}>
					<input
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
						placeholder="Reply to Maya"
						disabled={status === "streaming" || status === "submitted"}
						aria-label="Chat message"
					/>
					<button type="submit" disabled={status === "streaming" || status === "submitted"}>
						Send
					</button>
				</form>
				<div className="chat-foot">
					{status === "streaming" || status === "submitted" ? (
						<p className="typing" role="status">
							Maya is writing
						</p>
					) : (
						<span />
					)}
					<button type="button" className="text-link" onClick={() => void onClearChat()}>
						Clear chat and ticket
					</button>
				</div>
			</section>

			<aside className="ticket" aria-label="Showing ticket">
				<div className="punch" aria-hidden="true" />
				<p className="eyebrow">Showing ticket</p>
				<p key={lead.status} className={`stamp ${lead.status}`}>
					{lead.status}
				</p>
				<dl>
					<div>
						<dt>Name</dt>
						<TicketValue value={lead.profile.name ?? "—"} />
					</div>
					<div>
						<dt>Reach</dt>
						<TicketValue
							value={
								[lead.profile.email, lead.profile.phone].filter(Boolean).join(" · ") || "—"
							}
						/>
					</div>
					<div>
						<dt>Intent</dt>
						<TicketValue value={lead.profile.intent ?? "—"} />
					</div>
					<div>
						<dt>Area</dt>
						<TicketValue
							value={lead.profile.neighborhood ?? (lead.profile.areaOpen ? "Any — Austin metro" : "—")}
						/>
					</div>
					<div>
						<dt>Timeline</dt>
						<TicketValue
							value={
								lead.profile.timelineMonths !== undefined
									? `${lead.profile.timelineMonths} mo`
									: lead.profile.timelineOpen
										? "Flexible"
										: "—"
							}
						/>
					</div>
					<div>
						<dt>Budget / list</dt>
						<TicketValue
							value={
								lead.profile.budgetUsd === undefined && lead.profile.budgetOpen
									? "Open — confirm on consult"
									: formatUsd(lead.profile.budgetUsd)
							}
						/>
					</div>
					<div>
						<dt>Financing</dt>
						<TicketValue value={lead.profile.financing ?? "—"} />
					</div>
					{(lead.profile.intent === "sell" || lead.profile.ownsProperty !== undefined) && (
						<div>
							<dt>Owns the home</dt>
							<TicketValue
								value={
									lead.profile.ownsProperty === undefined
										? "—"
										: lead.profile.ownsProperty
											? "Yes"
											: "No"
								}
							/>
						</div>
					)}
				</dl>
				{(lead.callbackRequested || lead.agentAlert) && (
					<p className="alert" role="status">
						<b>For the agent:</b>{" "}
						{[
							lead.callbackRequested && "callback requested",
							lead.agentAlert !== "asked for a person" && lead.agentAlert,
						]
							.filter(Boolean)
							.join(" · ")}
					</p>
				)}
				{lead.status === "booked" && lead.booking && bookingLabel && (
					<div className="confirm">
						<p>Locked: {bookingLabel}</p>
						<div className="actions">
							<button
								type="button"
								className="ghost"
								onClick={() => {
									const text = confirmationCopy(bookingLabel, lead.profile.name);
									void navigator.clipboard.writeText(text).then(() => {
										setCopied(true);
										window.setTimeout(() => setCopied(false), 2000);
									});
								}}
							>
								{copied ? "Copied" : "Copy confirmation"}
							</button>
							<button
								type="button"
								className="ghost"
								onClick={() =>
									downloadIcs(
										consultIcs({
											...lead.booking!,
											name: lead.profile.name,
										}),
										lead.booking!.slotId,
									)
								}
							>
								Download .ics
							</button>
							<button type="button" className="ghost" onClick={() => void agent.call("cancelBooking")}>
								Cancel hold
							</button>
						</div>
					</div>
				)}
				{lead.status === "unqualified" && (
					<p className="decline">{lead.unqualifiedReason ?? "Not a fit for this desk."}</p>
				)}
				{lead.lastCalendarError && (
					<p className="decline">{lead.lastCalendarError}</p>
				)}
				<div className="board">
					<p className="eyebrow">
						{lead.status === "qualified"
							? "Click a time to hold it"
							: lead.status === "booked"
								? "Click another time to move it"
								: "Open on the board"}
					</p>
					<ul>
						{openSlots.map((slot) => {
							const canPick = lead.status === "qualified" || lead.status === "booked";
							const label = formatAustinRange(slot.startsAt, slot.endsAt);
							return (
								<li key={slot.id}>
									{canPick ? (
										<button
											type="button"
											className="slot"
											onClick={() => void onPickSlot(slot.id)}
										>
											{label}
										</button>
									) : (
										<span>{label}</span>
									)}
								</li>
							);
						})}
					</ul>
				</div>
			</aside>
		</main>
	);
}

export default function App() {
	const { desk, go } = useDeskPath();

	return (
		<div className="desk">
			<header className="mast">
				<div>
					<p className="eyebrow">Northside Realty · Austin desk</p>
					<h1>{desk ? "Pipeline" : "Walk-in intake"}</h1>
				</div>
				<div className="mast-actions">
					<button type="button" className="ghost" onClick={() => go(desk ? "/" : "/desk")}>
						{desk ? "Intake" : "Desk"}
					</button>
					{!desk && (
						<button
							type="button"
							className="ghost"
							onClick={() => {
								forgetSession();
								window.location.href = "/";
							}}
						>
							New inquiry
						</button>
					)}
				</div>
			</header>
			{desk ? <Desk /> : <Intake />}
		</div>
	);
}
