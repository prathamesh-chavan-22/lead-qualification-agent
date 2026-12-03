import { describe, expect, it } from "vitest";
import {
	collectEvidence,
	groundedPatch,
	openAnswersFromEvidence,
	ownershipFromEvidence,
	scrubInferredFields,
} from "./ground";
import { stripToolLeakage } from "../shared/sanitize";

describe("ownershipFromEvidence", () => {
	it("does not infer no from silence", () => {
		expect(
			ownershipFromEvidence({
				allUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				latestUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				lastAsk: "",
			}),
		).toBeUndefined();
	});

	it("records an explicit yes to the ownership question", () => {
		expect(
			ownershipFromEvidence({
				allUser: "Yes",
				latestUser: "Yes",
				lastAsk: "Do you already own the home you'd be listing?",
			}),
		).toBe(true);
	});

	it("records an explicit no to the ownership question", () => {
		expect(
			ownershipFromEvidence({
				allUser: "No",
				latestUser: "No",
				lastAsk: "Do you already own the home you'd be listing?",
			}),
		).toBe(false);
	});
});

describe("groundedPatch", () => {
	it("drops guessed ownsProperty and financing", () => {
		const patch = groundedPatch(
			{
				intent: "buy",
				ownsProperty: false,
				financing: "unknown",
				budgetUsd: 500_000,
			},
			{
				allUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				latestUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				lastAsk: "",
			},
		);
		expect(patch.ownsProperty).toBeUndefined();
		expect(patch.financing).toBeUndefined();
		expect(patch.budgetUsd).toBeUndefined();
		expect(patch.intent).toBe("buy");
	});

	it("keeps budget when they stated a number", () => {
		const patch = groundedPatch(
			{ budgetUsd: 500_000 },
			{
				allUser: "Budget is about $500k",
				latestUser: "Budget is about $500k",
				lastAsk: "",
			},
		);
		expect(patch.budgetUsd).toBe(500_000);
	});
});

describe("scrubInferredFields", () => {
	it("clears a fabricated ownsProperty: false", () => {
		const next = scrubInferredFields(
			{ intent: "buy", ownsProperty: false, name: "Sam" },
			{
				allUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				latestUser: "Hi Maya — I'm Sam, looking to buy around East Austin.",
				lastAsk: "",
			},
		);
		expect(next.name).toBe("Sam");
		expect(next.ownsProperty).toBeUndefined();
	});
});

describe("stripToolLeakage", () => {
	it("removes calendar placeholder copy", () => {
		const text = stripToolLeakage(
			"Here are times. Available slots: (placeholder – actual slots will be listed when queried)\n- Tue",
		);
		expect(text.toLowerCase()).not.toContain("placeholder");
		expect(text.toLowerCase()).not.toContain("when queried");
	});
});

describe("open answers (client: 'any' / 'no budget' must land on the ticket)", () => {
	const turn = (ask: string, reply: string) => ({
		allUser: reply,
		latestUser: reply,
		lastAsk: ask,
	});

	it("records 'any' as an open budget when it answers the budget question", () => {
		expect(openAnswersFromEvidence(turn("What's your budget for the home?", "any"))).toEqual({
			budget: true,
		});
	});

	it("records 'no budget' without needing a question", () => {
		expect(openAnswersFromEvidence(turn("", "Honestly no budget, show me what's good")).budget).toBe(
			true,
		);
	});

	it("records 'any' as an open area after the neighborhood question", () => {
		expect(
			openAnswersFromEvidence(turn("Which Austin neighborhood or area are you focused on?", "Any")),
		).toEqual({ area: true });
	});

	it("records 'whenever' as an open timeline after the timeline question", () => {
		expect(
			openAnswersFromEvidence(turn("What's your timeline, in months?", "whenever really")),
		).toEqual({ timeline: true });
	});

	it("ignores a bare 'any' that answers an unrelated question", () => {
		expect(openAnswersFromEvidence(turn("Do you already own the home?", "any"))).toEqual({});
	});

	it("does not treat a casual 'call me whenever' as an open timeline", () => {
		expect(openAnswersFromEvidence(turn("", "Sam here, call me whenever")).timeline).toBeUndefined();
	});

	it("keeps open answers from earlier turns via the turn history", () => {
		const evidence = collectEvidence([
			{ role: "assistant", parts: [{ type: "text", text: "What's your budget for the home?" }] },
			{ role: "user", parts: [{ type: "text", text: "any" }] },
			{ role: "assistant", parts: [{ type: "text", text: "What's your name?" }] },
			{ role: "user", parts: [{ type: "text", text: "Sam" }] },
		]);
		expect(openAnswersFromEvidence(evidence).budget).toBe(true);
	});

	it("scrubInferredFields sets open flags from evidence and clears model-made ones", () => {
		const set = scrubInferredFields({ intent: "buy" }, turn("What's your budget?", "no budget"));
		expect(set.budgetOpen).toBe(true);
		const cleared = scrubInferredFields(
			{ intent: "buy", budgetOpen: true, areaOpen: true },
			turn("", "Looking to buy in Mueller"),
		);
		expect(cleared.budgetOpen).toBeUndefined();
		expect(cleared.areaOpen).toBeUndefined();
	});

	it("drops a $0 budget the model invents from 'no budget'", () => {
		expect(groundedPatch({ budgetUsd: 0 }, turn("", "no budget")).budgetUsd).toBeUndefined();
	});
});

describe("review fixes (agy)", () => {
	const chat = (...lines: Array<[string, string]>) =>
		collectEvidence(
			lines.flatMap(([ask, reply]) => [
				{ role: "assistant", parts: [{ type: "text", text: ask }] },
				{ role: "user", parts: [{ type: "text", text: reply }] },
			]),
		);

	it("keeps a 'Yes' to the metro question on later turns (no infinite loop)", () => {
		const evidence = chat(
			["Is that in the Austin metro? Round Rock, Pflugerville, and Cedar Park count.", "Yes"],
			["What's your timeline, in months?", "3 months"],
		);
		const kept = scrubInferredFields({ neighborhood: "Manor", inMetro: true }, evidence);
		expect(kept.inMetro).toBe(true);
	});

	it("keeps a 'Yes' to the ownership question on later turns", () => {
		const evidence = chat(
			["Do you already own the home you'd be listing?", "Yes"],
			["What's your name?", "Alex"],
		);
		expect(ownershipFromEvidence(evidence)).toBe(true);
	});

	it("does not mark the scenario's 'whenever works' as unanswered", () => {
		const open = openAnswersFromEvidence(
			chat(["", "Hi, I want to buy a home. Any area is fine, whenever works, and there's no set budget."]),
		);
		expect(open).toEqual({ budget: true, timeline: true, area: true });
	});

	it("reads the actual question, not Maya's reaction to the last answer", () => {
		const open = openAnswersFromEvidence(
			chat(["Got it, a $500k budget is very doable. Which Austin neighborhood are you focused on?", "Any"]),
		);
		expect(open).toEqual({ area: true });
	});

	it("does not treat 'anywhere from $500k' as an open area", () => {
		expect(openAnswersFromEvidence(chat(["", "Budget is anywhere from $500k to $600k"])).area).toBeUndefined();
	});

	it("keeps renters who are buying as buyers", () => {
		const patch = groundedPatch(
			{ intent: "buy" },
			{ allUser: "I'm currently renting and looking into buying my first home", latestUser: "", lastAsk: "" },
		);
		expect(patch.intent).toBe("buy");
	});

	it("keeps a bare number that answers the budget question", () => {
		expect(groundedPatch({ budgetUsd: 550_000 }, chat(["What's your budget?", "550,000"])).budgetUsd).toBe(
			550_000,
		);
	});

	it.each(["next month", "in a few months", "three months", "by August"])(
		"keeps the timeline '%s'",
		(reply) => {
			expect(groundedPatch({ timelineMonths: 2 }, chat(["What's your timeline?", reply])).timelineMonths).toBe(2);
		},
	);
});

describe("live-test fixes", () => {
	const chat = (...lines: Array<[string, string]>) =>
		collectEvidence(
			lines.flatMap(([ask, reply]) => [
				{ role: "assistant", parts: [{ type: "text", text: ask }] },
				{ role: "user", parts: [{ type: "text", text: reply }] },
			]),
		);

	it("strips Gemma's leaked reasoning and channel markers", () => {
		const leaked =
			"Thinking Process: The user said buy. I've called saveLeadProfile with intent: 'buy'. Response: Nice to meet you…<channel|>Nice to meet you. Which Austin neighborhood or area are you focused on?";
		expect(stripToolLeakage(leaked)).toBe(
			"Nice to meet you. Which Austin neighborhood or area are you focused on?",
		);
		expect(stripToolLeakage("Thinking Process: plan\nResponse: Hello there.")).toBe("Hello there.");
		expect(stripToolLeakage("Which area are you interested in?.........")).toBe(
			"Which area are you interested in?.",
		);
	});

	it("fills name, email and phone from the lead's words when the model skipped saving", () => {
		const filled = scrubInferredFields(
			{ intent: "buy" },
			chat(
				["What's your name?", "Sam Test"],
				["What's the best email or phone for the calendar hold?", "sam.test@example.com or 512-555-0199"],
			),
		);
		expect(filled).toMatchObject({
			name: "Sam Test",
			email: "sam.test@example.com",
			phone: "512-555-0199",
		});
	});

	it("does not take a sentence as a name", () => {
		const filled = scrubInferredFields({}, chat(["What's your name?", "why do you need that, I just want times"]));
		expect(filled.name).toBeUndefined();
	});

	it("records 'not sure' to the financing question so Maya stops asking", () => {
		const filled = scrubInferredFields(
			{ intent: "buy" },
			chat(["Are you cash, pre-approved, or still figuring out financing?", "not sure"]),
		);
		expect(filled.financing).toBe("unknown");
	});

	it("drops 'any' saved as a neighborhood when the area is open", () => {
		const filled = scrubInferredFields(
			{ intent: "buy", neighborhood: "any" },
			chat(["Which Austin neighborhood or area are you focused on?", "any"]),
		);
		expect(filled.areaOpen).toBe(true);
		expect(filled.neighborhood).toBeUndefined();
	});

	it("never overwrites a field already on file", () => {
		const filled = scrubInferredFields({ name: "Alex" }, chat(["What's your name?", "Sam"]));
		expect(filled.name).toBe("Alex");
	});
});
