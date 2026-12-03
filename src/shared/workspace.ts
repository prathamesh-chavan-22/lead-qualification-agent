/**
 * Demo isolation: each browser gets its own workspace, so its Desk and calendar board only ever
 * show its own inquiries. A lead session is named `<workspace>_<uuid>`, so the LeadAgent can find
 * its workspace's calendar from its own name with no extra state.
 */
export const LEGACY_CALENDAR = "northside";
const SEPARATOR = "_";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const WORKSPACE_ID = new RegExp(`^${UUID}$`);
const CALENDAR_NAME = new RegExp(`^desk-${UUID}$`);
const LEAD_NAME = new RegExp(`^${UUID}_${UUID}$`);

/**
 * Server-side gate for `/agents/<agent>/<name>`: only workspace-scoped names may connect, so the
 * old shared "northside" desk (and anything else) is unreachable from the browser.
 */
export function isAllowedAgent(agent: string, name: string): boolean {
	if (agent === "office-calendar") return CALENDAR_NAME.test(name);
	if (agent === "lead-agent") return LEAD_NAME.test(name);
	return false;
}

export function isWorkspaceId(value: string | null | undefined): value is string {
	return Boolean(value && WORKSPACE_ID.test(value));
}

export function calendarName(workspace: string): string {
	return `desk-${workspace}`;
}

export function leadSessionName(workspace: string, sessionUuid: string): string {
	return `${workspace}${SEPARATOR}${sessionUuid}`;
}

/** Calendar for a lead session; sessions made before workspaces fall back to the shared desk. */
export function calendarForLead(leadName: string): string {
	const [workspace, rest] = leadName.split(SEPARATOR);
	return rest && isWorkspaceId(workspace) ? calendarName(workspace) : LEGACY_CALENDAR;
}

export function leadBelongsTo(leadName: string, workspace: string): boolean {
	return leadName.startsWith(`${workspace}${SEPARATOR}`);
}
