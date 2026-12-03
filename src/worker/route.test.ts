import { describe, expect, it } from "vitest";
import { asksForHuman, DESK_MODEL, ESCALATION_MODEL, pickDeskModel } from "./route";

const base = { latestUser: "Looking to buy in Mueller", userTurns: 2, status: "intake" as const };

describe("pickDeskModel", () => {
	it("keeps routine turns on the desk model", () => {
		expect(pickDeskModel(base)).toEqual({ model: DESK_MODEL });
		expect(pickDeskModel({ ...base, latestUser: "no budget" }).model).toBe(DESK_MODEL);
	});

	it.each([
		["I already told you that", "frustrated or repeating"],
		["Can I speak to a real person?", "asked for a person"],
		["Just have an agent call me back", "asked for a person"],
		["We need to sell our place and buy something bigger", "buying and selling"],
		["We're relocating from Denver for work", "complex situation"],
		["When can we meet? And do you charge a fee?", "several questions"],
	])("escalates %j", (latestUser, reason) => {
		expect(pickDeskModel({ ...base, latestUser })).toEqual({ model: ESCALATION_MODEL, reason });
	});

	it("escalates a long message, a calendar error and a stuck intake", () => {
		expect(pickDeskModel({ ...base, latestUser: "x ".repeat(250) }).reason).toBe("long message");
		expect(pickDeskModel({ ...base, calendarError: "Slot taken" }).reason).toBe("calendar error");
		expect(pickDeskModel({ ...base, userTurns: 12 }).reason).toBe("intake not finishing");
		expect(pickDeskModel({ ...base, userTurns: 12, status: "qualified" }).model).toBe(DESK_MODEL);
	});

	it("stays escalated once escalated", () => {
		expect(pickDeskModel({ ...base, escalationReason: "calendar error" })).toEqual({
			model: ESCALATION_MODEL,
			reason: "calendar error",
		});
	});

	it("does not escalate on everyday words", () => {
		expect(pickDeskModel({ ...base, latestUser: "A lot of light would be nice, landed on Hyde Park" }).model).toBe(
			DESK_MODEL,
		);
	});
});

describe("review fixes (agy)", () => {
	it("catches 'frustrated' and 'frustrating'", () => {
		expect(pickDeskModel({ ...base, latestUser: "I'm frustrated" }).reason).toBe("frustrated or repeating");
		expect(pickDeskModel({ ...base, latestUser: "this is frustrating" }).reason).toBe(
			"frustrated or repeating",
		);
	});

	it("does not flag market talk as frustration or buy+sell", () => {
		expect(pickDeskModel({ ...base, latestUser: "HOA rules are confusing" }).model).toBe(DESK_MODEL);
		expect(pickDeskModel({ ...base, latestUser: "Looking to buy in a seller's market" }).model).toBe(DESK_MODEL);
	});

	it.each(["can someone call me?", "connect me with an agent", "speak with a real agent", "talk to a live agent"])(
		"hands off on %j",
		(text) => {
			expect(asksForHuman(text)).toBe(true);
		},
	);

	it("treats 'talk with an agent Thursday at 2pm' as booking, not handoff", () => {
		expect(asksForHuman("I'd love to talk with an agent on Thursday at 2pm")).toBe(false);
	});

	it("does not call a normal 8-turn intake stuck", () => {
		expect(pickDeskModel({ ...base, userTurns: 8 }).model).toBe(DESK_MODEL);
	});
});
