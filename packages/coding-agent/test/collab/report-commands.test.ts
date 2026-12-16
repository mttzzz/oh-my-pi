/**
 * Contract: only the read-only forms of the report builtins are commands a collab guest may run. What the same
 * commands do to the session (toggle the advisor, kill a job, wipe memory, delete the session), TUI-only commands
 * and every other command stay refused, however the text is spelled.
 */
import { describe, expect, it } from "bun:test";
import { reportCommandFor } from "@oh-my-pi/pi-coding-agent/collab/report-commands";
import { parseSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/parse";

/** The builtin `text` runs as a report command, or `undefined` when it is refused. */
function reportedAs(text: string): string | undefined {
	const parsed = parseSlashCommand(text);
	return parsed ? reportCommandFor(parsed)?.name : undefined;
}

describe("report commands", () => {
	it.each([
		["/changelog", "changelog"],
		["/changelog full", "changelog"],
		["/changelog last", "changelog"],
		["/changelog last 2", "changelog"],
		// The terminal reads `:` as the separator too.
		["/changelog:last 2", "changelog"],
		["/tools", "tools"],
		["/context", "context"],
		["/usage", "usage"],
		["/usage show", "usage"],
		["/session", "session"],
		["/session info", "session"],
		["/jobs", "jobs"],
		// The handlers lowercase their verbs.
		["/jobs FULL", "jobs"],
		["/perf", "perf"],
		["/perf 14", "perf"],
		["/memory", "memory"],
		["/memory view", "memory"],
		["/memory stats", "memory"],
		["/memory diagnose", "memory"],
		["/memory queue", "memory"],
		["/advisor status", "advisor"],
	])("%s is a report of /%s", (text, name) => {
		expect(reportedAs(text)).toBe(name);
	});

	it.each([
		// Other commands: mutating, TUI-only, unknown, or spelled differently from the builtin's name.
		"/compact",
		"/extensions",
		"/hotkeys",
		"/not-a-command",
		"/Hotkeys",
		// A report command's forms that change something.
		"/memory clear",
		"/memory sync",
		"/memory mm refresh",
		"/advisor",
		"/advisor on",
		"/advisor dump",
		"/jobs kill all",
		"/usage reset",
		"/usage reset anthropic/active",
		"/session delete",
		"/session pin",
		// Words after a report form: a handler may read only the first one.
		"/memory view clear",
		"/session info delete",
		"/changelog full extra",
		"/perf 7 clear",
		"/tools extra",
		// Arguments no form takes.
		"/perf abc",
		"/changelog last x",
		// No command at all.
		"changelog",
		"/",
		"",
	])("%j is refused", text => {
		expect(reportedAs(text)).toBeUndefined();
	});
});
