import type { Financing, LeadIntent, LeadProfile } from "../shared/types";

type ChatMessage = {
	role: string;
	parts?: Array<{ type: string; text?: string }>;
};

function lower(value: string): string {
	return value.toLowerCase();
}

function partsText(message: ChatMessage | undefined): string {
	if (!message) return "";
	return (message.parts ?? [])
		.filter((part) => part.type === "text" && part.text)
		.map((part) => part.text as string)
		.join("\n");
}

export type InquiryEvidence = {
	allUser: string;
	latestUser: string;
	lastAsk: string;
	/** Every user reply paired with the assistant line right before it. Defaults to the latest pair. */
	turns?: Array<{ ask: string; reply: string }>;
};

export function collectEvidence(
	messages: ChatMessage[],
	extra: string[] = [],
): InquiryEvidence {
	const users = messages.filter((message) => message.role === "user");
	const fromChat = users.map(partsText);
	const lastAsk = [...messages].reverse().find((message) => message.role === "assistant");
	const turns: Array<{ ask: string; reply: string }> = [];
	let ask = "";
	for (const message of messages) {
		if (message.role === "assistant") ask = partsText(message);
		if (message.role === "user") turns.push({ ask, reply: partsText(message) });
	}
	return {
		allUser: [...fromChat, ...extra.filter(Boolean)].join("\n"),
		latestUser: fromChat.at(-1) ?? "",
		lastAsk: partsText(lastAsk),
		turns,
	};
}

export type OpenAnswers = { budget?: true; timeline?: true; area?: true };

const OPEN_BUDGET =
	/\bno (set |fixed |real |firm |specific |particular )?budget\b|\bbudget('s| is)? (open|flexible|not set)\b|\bno (price )?(limit|cap|ceiling)\b|\bmoney('s| is)? no (object|issue)\b/;
const OPEN_TIMELINE =
	/\bno (rush|hurry)\b|\bno (set |fixed |real |specific |particular )?(timeline|timeframe|deadline)\b|\btimeline('s| is)? (open|flexible)\b|\bwhenever (works|is fine|really)\b|\bany ?time is fine\b/;
// "anywhere from $500k" or "moving anywhere in 3 months" is not an area answer, so bare "anywhere" is excluded.
const OPEN_AREA =
	/\banywhere (in|around) (austin|town|the (city|metro|area))\b|\banywhere is fine\b|\bany (neighbou?rhood|area|part of (austin|town))\b|\bno (area|neighbou?rhood|location) preference\b|\b(area|neighbou?rhood|location) (is )?(open|flexible)\b/;
/** A short reply that only means "no preference"; only counts as an answer to the question just asked. */
const GENERIC_OPEN =
	/^\s*(any|anything|anywhere|whatever|whenever|none|no preference|flexible|open|not sure|no idea|i don'?t know|doesn'?t matter|don'?t care|not picky|up to you|any of (them|those))\b[\s\w',.!-]{0,40}$/;

type Turn = { ask: string; reply: string };

function turnsOf(evidence: InquiryEvidence): Turn[] {
	return evidence.turns ?? [{ ask: evidence.lastAsk, reply: evidence.latestUser }];
}

/**
 * The question Maya actually asked: the last sentence with a "?". Her reply often reacts to the
 * previous answer first ("A $500k budget works. Which neighborhood?"), which must not count.
 */
function questionOf(ask: string): string {
	const questions = lower(ask).match(/[^.!?\n]*\?/g);
	return questions?.at(-1) ?? lower(ask);
}

/** Latest yes/no reply to a question matching `topic`, across the whole chat. */
function yesNoTo(evidence: InquiryEvidence, topic: RegExp): boolean | undefined {
	let answer: boolean | undefined;
	for (const { ask, reply } of turnsOf(evidence)) {
		if (!topic.test(questionOf(ask))) continue;
		const value = yesNo(reply);
		if (value !== undefined) answer = value;
	}
	return answer;
}

/** Detects answered-but-open fields ("any", "no budget", "whenever"). Deterministic; never from the model. */
export function openAnswersFromEvidence(evidence: InquiryEvidence): OpenAnswers {
	const open: OpenAnswers = {};
	for (const { ask, reply } of turnsOf(evidence)) {
		const text = lower(reply);
		if (OPEN_BUDGET.test(text)) open.budget = true;
		if (OPEN_TIMELINE.test(text)) open.timeline = true;
		if (OPEN_AREA.test(text)) open.area = true;
		if (!GENERIC_OPEN.test(text)) continue;
		const q = questionOf(ask);
		if (/\b(budget|price range|spend|afford)\b/.test(q)) open.budget = true;
		else if (/\b(timeline|months|how soon|when)\b/.test(q)) open.timeline = true;
		else if (/\b(neighbou?rhood|area|part of town|where)\b/.test(q)) open.area = true;
	}
	return open;
}

export function collectUserEvidence(messages: ChatMessage[], extra: string[] = []): string {
	const evidence = collectEvidence(messages, extra);
	return [evidence.allUser, evidence.lastAsk].join("\n");
}

function yesNo(text: string): boolean | undefined {
	const t = lower(text).trim();
	if (!t) return undefined;
	if (/^(yes|yeah|yep|y|correct|i do|we do|that's right)\b/.test(t)) return true;
	if (/^(no|nope|n|not yet|i don't|we don't|i do not)\b/.test(t)) return false;
	return undefined;
}

export function ownershipFromEvidence(evidence: InquiryEvidence | string): boolean | undefined {
	const pack = typeof evidence === "string" ? { allUser: evidence, latestUser: evidence, lastAsk: "" } : evidence;
	const text = lower(pack.allUser);
	const owns =
		/\b(i|we)\s+(do\s+)?own\b/.test(text) ||
		/\b(i'm|i am|we're|we are)\s+the owner\b/.test(text) ||
		/\blisting\s+(my|our)\b/.test(text) ||
		/\balready own\b/.test(text) ||
		/\byes[,.]?\s+(i|we)\s+own\b/.test(text);
	const notOwn =
		/\bdon'?t own\b/.test(text) ||
		/\bdo not own\b/.test(text) ||
		/\bnot the owner\b/.test(text) ||
		/\bno[,.]?\s+(i|we)\s+(don'?t|do not)\b/.test(text) ||
		/\bstill rent/.test(text) ||
		/\bi('m| am) renting\b/.test(text);
	if (owns && !notOwn) return true;
	if (notOwn && !owns) return false;
	// A "Yes" to the ownership question counts on every later turn, not just the next one.
	return yesNoTo(pack, /\bown|listing\b/);
}

function metroFromEvidence(evidence: InquiryEvidence): boolean | undefined {
	const text = lower(evidence.allUser);
	if (/\bnot (in )?(the )?austin( metro)?\b/.test(text) || /\boutside (the )?metro\b/.test(text)) {
		return false;
	}
	if (/\bin the austin metro\b/.test(text) || /\bit'?s in austin\b/.test(text)) return true;
	return yesNoTo(evidence, /\b(austin metro|in austin|round rock|pflugerville|cedar park)\b/);
}

function financingFromEvidence(evidence: InquiryEvidence): Financing | undefined {
	const text = lower(evidence.allUser);
	if (/\bcash\b/.test(text)) return "cash";
	if (/\bpre[-\s]?approv/.test(text)) return "preapproved";
	if (/\b(not sure|still figuring|don'?t know|no idea|unknown)\b/.test(text)) return "unknown";
	if (/\b(no (loan|financing|mortgage)|unqualified for (a )?loan)\b/.test(text)) return "none";
	return undefined;
}

function intentFromEvidence(evidence: InquiryEvidence): LeadIntent | undefined {
	const text = lower(evidence.allUser);
	// Word families, so "renting now, buying my first home" is a buyer, not a rental.
	const buys = /\b(buy|buying|buyer|purchas\w*)\b/.test(text);
	const sells = /\b(sell|selling)\b/.test(text);
	if (/\brent(al|ing)?\b/.test(text) && !buys && !sells) return "rent";
	if (/\blisting\b/.test(text) && !buys) return "sell";
	if (sells && !buys) return "sell";
	if (buys) return "buy";
	return undefined;
}

function hasContactRefusal(evidence: InquiryEvidence): boolean {
	const text = lower(evidence.allUser);
	return (
		/\b(won'?t|will not|not going to|refuse|rather not)\b/.test(text) &&
		/\b(email|phone|number|contact|name)\b/.test(text)
	);
}

function mentionedNumber(evidence: string, value: number): boolean {
	const compact = evidence.replace(/,/g, "");
	if (compact.includes(String(value))) return true;
	if (value >= 1000 && compact.toLowerCase().includes(`${Math.round(value / 1000)}k`)) return true;
	return false;
}

function hasTimelineLanguage(evidence: string): boolean {
	const count = "\\d+|a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a few|a couple( of)?|few|couple( of)?";
	const unit = "(month|mo|week|wk|year|yr|day)s?";
	const months =
		"january|february|march|april|may|june|july|august|september|october|november|december";
	return new RegExp(
		`\\b((${count})[\\s-]*${unit}|next (week|month|year|spring|summer|fall|winter)|by (${months}|spring|summer|fall|winter|the end of the year)|asap|this (month|year)|right away|immediately)\\b`,
		"i",
	).test(evidence);
}

function hasBudgetLanguage(evidence: string): boolean {
	return /\$|\b\d+(\.\d+)?\s*(k|m|mm)\b|\b(thousand|million|budget|price range|up to)\b/i.test(evidence);
}

function mentioned(evidence: string, value: string): boolean {
	const needle = value.trim().toLowerCase();
	if (needle.length < 2) return false;
	return lower(evidence).includes(needle);
}

function phoneInEvidence(evidence: string, phone: string): boolean {
	const digits = phone.replace(/\D/g, "");
	if (digits.length < 7) return mentioned(evidence, phone);
	return evidence.replace(/\D/g, "").includes(digits);
}

export function groundedPatch(patch: LeadProfile, evidence: InquiryEvidence | string): LeadProfile {
	const pack =
		typeof evidence === "string"
			? { allUser: evidence, latestUser: evidence, lastAsk: "" }
			: evidence;
	const next: LeadProfile = {};
	const owns = ownershipFromEvidence(pack);
	const metro = metroFromEvidence(pack);
	const financing = financingFromEvidence(pack);
	const intent = intentFromEvidence(pack);
	const hay = pack.allUser;

	if (patch.name && mentioned(hay, patch.name)) next.name = patch.name;
	if (patch.email && mentioned(hay, patch.email)) next.email = patch.email;
	if (patch.phone && phoneInEvidence(hay, patch.phone)) next.phone = patch.phone;

	if (patch.intent && intent === patch.intent) next.intent = patch.intent;
	else if (intent && patch.intent) next.intent = intent;

	if (patch.neighborhood && mentioned(hay, patch.neighborhood)) {
		next.neighborhood = patch.neighborhood;
	}

	if (patch.timelineMonths !== undefined && hasTimelineLanguage(hay)) {
		next.timelineMonths = patch.timelineMonths;
	}

	// budgetUsd 0 is the model's way of writing "no budget"; that is an open answer, not a $0 buyer.
	if (
		patch.budgetUsd !== undefined &&
		patch.budgetUsd > 0 &&
		// A bare "550,000" answering the budget question has no budget words but is still stated.
		(hasBudgetLanguage(hay) || mentionedNumber(hay, patch.budgetUsd))
	) {
		next.budgetUsd = patch.budgetUsd;
	}

	if (patch.financing && patch.financing === financing) next.financing = patch.financing;
	else if (financing && patch.financing) next.financing = financing;

	if (patch.ownsProperty !== undefined && owns === patch.ownsProperty) {
		next.ownsProperty = patch.ownsProperty;
	} else if (owns !== undefined && patch.ownsProperty !== undefined) {
		next.ownsProperty = owns;
	}

	if (patch.inMetro !== undefined && metro === patch.inMetro) next.inMetro = patch.inMetro;
	else if (metro !== undefined && patch.inMetro !== undefined) next.inMetro = metro;

	if (patch.refusedContact && hasContactRefusal(pack)) next.refusedContact = true;
	if (patch.notes && mentioned(hay, patch.notes.slice(0, 24))) next.notes = patch.notes;

	return next;
}

export function scrubInferredFields(
	profile: LeadProfile,
	evidence: InquiryEvidence | string,
): LeadProfile {
	const pack =
		typeof evidence === "string"
			? { allUser: evidence, latestUser: evidence, lastAsk: "" }
			: evidence;
	const next = { ...profile };
	if (ownershipFromEvidence(pack) === undefined) delete next.ownsProperty;
	if (metroFromEvidence(pack) === undefined) delete next.inMetro;
	if (financingFromEvidence(pack) === undefined) delete next.financing;
	if (!hasContactRefusal(pack)) delete next.refusedContact;
	// Open answers come only from evidence: set them when the lead said so, clear anything else.
	const open = openAnswersFromEvidence(pack);
	if (open.budget) next.budgetOpen = true;
	else delete next.budgetOpen;
	if (open.timeline) next.timelineOpen = true;
	else delete next.timelineOpen;
	if (open.area) next.areaOpen = true;
	else delete next.areaOpen;
	// "any" / "Austin" saved as a place name is the open answer, not a neighborhood.
	if (next.areaOpen && next.neighborhood && GENERIC_AREA.test(next.neighborhood)) {
		delete next.neighborhood;
	}
	return fillStatedFields(next, pack);
}

const GENERIC_AREA = /^\s*(any|anywhere|any area|anywhere in austin|austin|austin metro|the austin area)\s*$/i;
const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/;
const PHONE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/;

/** Reply to "what's your name?": "Sam Test", "I'm Sam", "it's Alex Kim". Not a sentence. */
function nameFromEvidence(evidence: InquiryEvidence): string | undefined {
	let name: string | undefined;
	for (const { ask, reply } of turnsOf(evidence)) {
		if (!/\bname\b/.test(questionOf(ask))) continue;
		const candidate = reply
			.trim()
			.replace(/^(hi|hey|hello)[,!.\s]+/i, "")
			.replace(/^(i'?m|i am|my name is|it'?s|this is|name'?s)\s+/i, "")
			.replace(/[.!]+$/, "")
			.trim();
		if (/^[A-Za-z][A-Za-z'’-]*( [A-Za-z][A-Za-z'’-]*){0,3}$/.test(candidate)) name = candidate;
	}
	return name;
}

/** Answer to the financing question, including "not sure" (which is an answer: unknown). */
function financingAnswer(evidence: InquiryEvidence): Financing | undefined {
	let answer: Financing | undefined;
	for (const { ask, reply } of turnsOf(evidence)) {
		if (!/\b(financ\w*|pre-?approv\w*|cash|mortgage|loan)\b/.test(questionOf(ask))) continue;
		const text = lower(reply);
		if (/\bcash\b/.test(text)) answer = "cash";
		else if (/\bpre[-\s]?approv/.test(text)) answer = "preapproved";
		else if (/\b(no (loan|financing|mortgage))\b/.test(text)) answer = "none";
		else if (GENERIC_OPEN.test(text) || /\b(not sure|still figuring|don'?t know|no idea)\b/.test(text)) {
			answer = "unknown";
		}
	}
	return answer;
}

/**
 * Fields the lead plainly stated, captured from their own words so the ticket fills even on a turn
 * where the model forgot to call saveLeadProfile. Never overwrites what is already on file.
 */
function fillStatedFields(profile: LeadProfile, evidence: InquiryEvidence): LeadProfile {
	const next = { ...profile };
	const said = turnsOf(evidence)
		.map((turn) => turn.reply)
		.join("\n");
	next.email ??= said.match(EMAIL)?.[0];
	next.phone ??= said.replace(EMAIL, " ").match(PHONE)?.[0];
	next.name ??= nameFromEvidence(evidence);
	next.intent ??= intentFromEvidence(evidence);
	next.financing ??= financingAnswer(evidence);
	for (const key of Object.keys(next) as Array<keyof LeadProfile>) {
		if (next[key] === undefined) delete next[key];
	}
	return next;
}
