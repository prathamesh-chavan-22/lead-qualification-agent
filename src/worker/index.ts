import { getAgentByName } from "agents";
import { Hono } from "hono";
import { agentsMiddleware } from "hono-agents";
import { OfficeCalendar } from "./calendar";
import { LeadAgent } from "./lead-agent";
import { calendarName, isAllowedAgent, isWorkspaceId } from "../shared/workspace";

export { LeadAgent, OfficeCalendar };

const app = new Hono<{ Bindings: Env }>();

// Only per-visitor workspace agents are reachable; the shared legacy desk and stray names get a 404.
app.use("/agents/*", async (c, next) => {
	const [, , agent = "", rawName = ""] = new URL(c.req.url).pathname.split("/");
	let name = rawName;
	try {
		name = decodeURIComponent(rawName);
	} catch {
		return c.text("Not found", 404);
	}
	if (!isAllowedAgent(agent, name)) return c.text("Not found", 404);
	return next();
});

app.use("*", agentsMiddleware());

// Read-only board for one demo workspace; there is no endpoint for the old shared desk.
app.get("/api/calendar", async (c) => {
	const workspace = c.req.query("workspace");
	if (!isWorkspaceId(workspace)) return c.json({ error: "workspace required" }, 400);
	const calendar = await getAgentByName(c.env.OfficeCalendar, calendarName(workspace));
	const slots = await calendar.listSlots();
	const leads = await calendar.listLeads();
	return c.json({ slots, leads });
});

export default app;
