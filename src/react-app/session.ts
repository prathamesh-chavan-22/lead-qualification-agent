import { calendarName, isWorkspaceId, leadBelongsTo, leadSessionName } from "../shared/workspace";

export const SESSION_KEY = "northside-lead-session";
const WORKSPACE_KEY = "northside-workspace";

let memoryWorkspace: string | undefined;

/** This browser's private demo workspace. Survives reloads; falls back to memory if storage is blocked. */
export function workspaceId(): string {
	try {
		const existing = localStorage.getItem(WORKSPACE_KEY);
		if (isWorkspaceId(existing)) return existing;
		const created = crypto.randomUUID();
		localStorage.setItem(WORKSPACE_KEY, created);
		return created;
	} catch {
		memoryWorkspace ??= crypto.randomUUID();
		return memoryWorkspace;
	}
}

export function workspaceCalendar(): string {
	return calendarName(workspaceId());
}

export function sessionId(): string {
	const workspace = workspaceId();
	try {
		const existing = sessionStorage.getItem(SESSION_KEY);
		if (existing && leadBelongsTo(existing, workspace)) return existing;
		const created = leadSessionName(workspace, crypto.randomUUID());
		sessionStorage.setItem(SESSION_KEY, created);
		return created;
	} catch {
		return leadSessionName(workspace, crypto.randomUUID());
	}
}

/** Reopen a ticket from this workspace's Desk; anything else is ignored. */
export function openSession(id: string) {
	if (!leadBelongsTo(id, workspaceId())) return;
	try {
		sessionStorage.setItem(SESSION_KEY, id);
	} catch {
		// Storage blocked: the intake will just start a fresh session.
	}
}

export function forgetSession() {
	try {
		sessionStorage.removeItem(SESSION_KEY);
	} catch {
		// Nothing stored.
	}
}
