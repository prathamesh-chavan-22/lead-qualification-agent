export { formatAustinRange } from "../shared/datetime";

function unitScale(unit: string | undefined): number {
	const u = (unit ?? "").toLowerCase();
	if (u === "k" || u === "thousand") return 1_000;
	return u ? 1_000_000 : 1;
}

/**
 * "550,000", "$550k", "1.2M", "1.2 million" → dollars. A range ("500-600k", "1 to 1.5M") gives its
 * low end, with the shared unit applied to both sides. Undefined when there is no number.
 */
export function parseBudget(text: string): number | undefined {
	const clean = text.replace(/,/g, "");
	const unit = "(k|thousand|mm|m|million)?";
	const range = clean.match(
		new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${unit}\\s*(?:-|–|to)\\s*\\$?(\\d+(?:\\.\\d+)?)\\s*${unit}\\b`, "i"),
	);
	const match = range ?? clean.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${unit}\\b`, "i"));
	if (!match) return undefined;
	const value = Number.parseFloat(match[1]);
	const scale = unitScale(range ? (match[2] ?? match[4]) : match[2]);
	return Number.isFinite(value) ? Math.round(value * scale) : undefined;
}

export function formatUsd(value: number | undefined): string {
	if (value === undefined) return "—";
	return new Intl.NumberFormat("en-US", {
		style: "currency",
		currency: "USD",
		maximumFractionDigits: 0,
	}).format(value);
}

function icsStamp(iso: string): string {
	return new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function consultIcs(input: {
	slotId: string;
	startsAt: string;
	endsAt: string;
	name?: string;
}): string {
	const who = input.name || "Inbound lead";
	return [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Northside Realty//Intake//EN",
		"CALSCALE:GREGORIAN",
		"METHOD:PUBLISH",
		"BEGIN:VEVENT",
		`UID:${input.slotId}@northside-realty`,
		`DTSTAMP:${icsStamp(new Date().toISOString())}`,
		`DTSTART:${icsStamp(input.startsAt)}`,
		`DTEND:${icsStamp(input.endsAt)}`,
		"SUMMARY:Northside Realty consult",
		`DESCRIPTION:Consult with ${who.replace(/,/g, " ")}`,
		"LOCATION:Northside Realty, Austin",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	].join("\r\n");
}

export function confirmationCopy(label: string, name?: string): string {
	const who = name || "there";
	return `Hi ${who} — you're on the Northside Realty board for ${label}. Reply to this thread if you need to move it.`;
}
