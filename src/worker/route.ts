import type { LeadStatus } from "../shared/types";

/**
 * Default for every turn. Eval (Dec 2026, 4 scripted chats): 0 silent turns, ~6s/turn, ~$0.005 per chat.
 * Gemma 4 26B went silent on 7/17 turns; gpt-oss-20b leaked tool JSON; Llama 4 Scout garbled text.
 */
export const DESK_MODEL = "@cf/openai/gpt-oss-120b";
/**
 * Hard conversations. Same as DESK_MODEL for now; the account is on Workers Paid, so a stronger
 * model (e.g. DeepSeek V4.1 Flash) can go here once it passes the eval. The routing still drives
 * agent alerts and logs.
 */
export const ESCALATION_MODEL = "@cf/openai/gpt-oss-120b";

/** A long intake that still isn't qualified is probably stuck in a loop. */
// A full happy-path intake is ~8 replies, so only well past that counts as stuck.
export const STUCK_AFTER_USER_TURNS = 12;
const LONG_MESSAGE_CHARS = 400;

export type RouteSignals = {
	latestUser: string;
	userTurns: number;
	status: LeadStatus;
	calendarError?: string;
	/** Reason recorded on an earlier turn; once escalated, the session stays escalated. */
	escalationReason?: string;
};

export type Route = { model: string; reason?: string };

// About the conversation itself, not the market: "HOA rules are confusing" must not match.
const FRUSTRATED =
	/\b(already (told|said|answered|gave)|i just (said|told)|asked (that|this) already|you('re| are) not (listening|getting it)|(i'?m|i am|this is|so|getting) (frustrat\w*|confus\w*))/;
const HUMAN_REQUEST =
	/\b(real person|a human|(speak|talk|chat) (to|with) (an? |a real |a live |your |one of your )?(agent|someone|person|realtor|human|broker)|(can|could) someone call|(please|just) call me|call me back|connect me (with|to)|have (an? )?(agent|someone|realtor) call|(talk|speak)\w* to a bot)/;
/** "Talk with an agent Thursday at 2pm" is a booking, not a handoff. */
const BOOKING_TIME =
	/\b(mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?|sun)(day)?\b|\b\d{1,2}(:\d{2})?\s*(am|pm)\b|\btomorrow\b/;

/** The lead wants a person: Maya hands off instead of continuing the questions. */
export function asksForHuman(text: string): boolean {
	const t = text.toLowerCase();
	return HUMAN_REQUEST.test(t) && !BOOKING_TIME.test(t);
}

/** Reasons worth showing an agent on the ticket; the rest only pick the model. */
export const AGENT_ALERT_REASONS = new Set([
	"asked for a person",
	"frustrated or repeating",
	"buying and selling",
	"complex situation",
]);
const COMPLEX =
	/\b(relocat\w*|divorce|probate|inherit\w*|estate sale|1031|contingen\w*|bridge loan|investment propert\w*|multiple (homes|properties)|duplex|acreage|vacant land)\b/;

/**
 * Deterministic router: routine turns stay on the desk model, harder conversations go to the
 * larger one. Rules only (no extra model call), so the choice is cheap, testable and logged.
 */
export function pickDeskModel(signals: RouteSignals): Route {
	if (signals.escalationReason) {
		return { model: ESCALATION_MODEL, reason: signals.escalationReason };
	}
	const text = signals.latestUser.toLowerCase();
	const reason = (() => {
		if (signals.calendarError) return "calendar error";
		if (asksForHuman(text)) return "asked for a person";
		if (FRUSTRATED.test(text)) return "frustrated or repeating";
		// Word families only: "a seller's market" or "the seller's agent" is not a lead who is selling.
		if (/\b(buy|buying|purchas\w*)\b/.test(text) && /\b(sell|selling)\b/.test(text)) {
			return "buying and selling";
		}
		if (COMPLEX.test(text)) return "complex situation";
		if (text.length > LONG_MESSAGE_CHARS) return "long message";
		if ((text.match(/\?/g) ?? []).length >= 2) return "several questions";
		if (signals.status === "intake" && signals.userTurns >= STUCK_AFTER_USER_TURNS) {
			return "intake not finishing";
		}
		return undefined;
	})();
	return reason ? { model: ESCALATION_MODEL, reason } : { model: DESK_MODEL };
}
