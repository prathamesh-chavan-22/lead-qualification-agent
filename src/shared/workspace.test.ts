import { describe, expect, it } from "vitest";
import {
	calendarForLead,
	isAllowedAgent,
	LEGACY_CALENDAR,
	leadBelongsTo,
	leadSessionName,
} from "./workspace";
import { parseBudget } from "../react-app/format";

const ws = "0b7c4a3e-1f2d-4c5b-9a8e-7d6c5b4a3f2e";
const other = "9f8e7d6c-5b4a-4f3e-8d2c-1b0a9f8e7d6c";

describe("workspace isolation", () => {
	it("routes a lead to its own workspace calendar", () => {
		expect(calendarForLead(leadSessionName(ws, "abc"))).toBe(`desk-${ws}`);
	});

	it("keeps pre-workspace sessions on the legacy desk", () => {
		expect(calendarForLead("1c2d3e4f-0000-4000-8000-000000000000")).toBe(LEGACY_CALENDAR);
	});

	it("rejects a forged workspace prefix", () => {
		expect(calendarForLead("northside_abc")).toBe(LEGACY_CALENDAR);
		expect(calendarForLead("../desk_abc")).toBe(LEGACY_CALENDAR);
	});

	it("only lets a browser open its own leads", () => {
		expect(leadBelongsTo(leadSessionName(ws, "abc"), ws)).toBe(true);
		expect(leadBelongsTo(leadSessionName(other, "abc"), ws)).toBe(false);
	});
});

describe("parseBudget", () => {
	it.each([
		["550,000", 550_000],
		["$550k", 550_000],
		["1.2M", 1_200_000],
		["1.2 million", 1_200_000],
		["$$550,000", 550_000],
		["no budget", undefined],
	])("%s", (input, expected) => {
		expect(parseBudget(input)).toBe(expected);
	});
});

describe("server-side agent gate", () => {
	it("allows only workspace-scoped names", () => {
		expect(isAllowedAgent("office-calendar", `desk-${ws}`)).toBe(true);
		expect(isAllowedAgent("lead-agent", leadSessionName(ws, other))).toBe(true);
		expect(isAllowedAgent("office-calendar", "northside")).toBe(false);
		expect(isAllowedAgent("lead-agent", "anything")).toBe(false);
		expect(isAllowedAgent("lead-agent", leadSessionName("-".repeat(36), other))).toBe(false);
		expect(isAllowedAgent("other-agent", `desk-${ws}`)).toBe(false);
	});
});

describe("parseBudget ranges", () => {
	it.each([
		["500-600k", 500_000],
		["1-1.5M", 1_000_000],
		["$450k to $500k", 450_000],
	])("%s", (input, expected) => {
		expect(parseBudget(input)).toBe(expected);
	});
});
