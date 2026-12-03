export type LeadStatus = "intake" | "qualified" | "booked" | "unqualified";

export type LeadIntent = "buy" | "sell" | "rent" | "other";

export type Financing = "preapproved" | "cash" | "unknown" | "none";

export type LeadProfile = {
	name?: string;
	email?: string;
	phone?: string;
	intent?: LeadIntent;
	timelineMonths?: number;
	neighborhood?: string;
	budgetUsd?: number;
	financing?: Financing;
	ownsProperty?: boolean;
	inMetro?: boolean;
	refusedContact?: boolean;
	notes?: string;
	/** They answered the budget question with "no budget" / "any" / "flexible". Set from evidence only. */
	budgetOpen?: boolean;
	/** They answered the timeline question with "whenever" / "no rush" / "any". Set from evidence only. */
	timelineOpen?: boolean;
	/** They answered the area question with "anywhere" / "any". Set from evidence only. */
	areaOpen?: boolean;
};

export type Booking = {
	slotId: string;
	startsAt: string;
	endsAt: string;
};

export type LeadState = {
	status: LeadStatus;
	profile: LeadProfile;
	missing: string[];
	unqualifiedReason?: string;
	booking?: Booking;
	lastCalendarError?: string;
	idleNudge?: string;
	/** Why this session was moved to the larger model. Sticky until reset. */
	escalationReason?: string;
	/** Why an agent should look at this ticket (a subset of escalation reasons). */
	agentAlert?: string;
	/** The lead asked for a person; an agent should call them back. */
	callbackRequested?: boolean;
};

export type CalendarSlot = {
	id: string;
	startsAt: string;
	endsAt: string;
	booked: boolean;
	leadName?: string;
};

export type LeadSummary = {
	id: string;
	status: LeadStatus;
	name?: string;
	intent?: LeadIntent;
	neighborhood?: string;
	booking?: Booking;
	unqualifiedReason?: string;
	areaOpen?: boolean;
	agentAlert?: string;
	callbackRequested?: boolean;
	updatedAt: string;
};

export type CalendarState = {
	seeded: boolean;
	slots: CalendarSlot[];
	leads: LeadSummary[];
};

export const emptyCalendarState = (): CalendarState => ({
	seeded: false,
	slots: [],
	leads: [],
});

export const emptyLeadState = (): LeadState => ({
	status: "intake",
	profile: {},
	missing: [],
});
