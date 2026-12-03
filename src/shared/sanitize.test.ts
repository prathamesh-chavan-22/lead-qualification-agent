import { describe, expect, it } from "vitest";
import { stripToolLeakage } from "./sanitize";

describe("stripToolLeakage", () => {
	it("drops internal slot ids copied from the board", () => {
		expect(stripToolLeakage("Open times:\n- Thu, Dec 3 · 10:00 AM–10:45 AM CT [2026-12-03-1000]\nWhich works?")).toBe(
			"Open times:\n- Thu, Dec 3 · 10:00 AM–10:45 AM CT\nWhich works?",
		);
	});

	it("keeps ordinary bracketed text", () => {
		expect(stripToolLeakage("Budget [approx] 500k")).toBe("Budget [approx] 500k");
	});
});
