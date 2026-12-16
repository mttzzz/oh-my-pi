/**
 * Report commands: the read-only forms of builtin slash commands whose text a collab guest holding `control` may
 * ask for (the `command-text` op). The host runs the command's text handler, the one RPC mode runs for a typed
 * command, against the live session and answers what it printed. Nothing opens on the host terminal and nothing in
 * the session changes.
 *
 * Arguments decide as much as the name: `/memory view` reports and `/memory clear` wipes, `/advisor status` reports
 * and a bare `/advisor` toggles. Whatever {@link REPORT_ARGUMENTS} does not list, an unknown spelling included, is
 * refused, so a mutating form a command gains later stays out of reach until it is listed on purpose.
 */
import type { AgentSession } from "../session/agent-session";
import { lookupBuiltinSlashCommand } from "../slash-commands/builtin-registry";
import { parseSlashCommand } from "../slash-commands/helpers/parse";
import type { ParsedSlashCommand, SlashCommandSpec } from "../slash-commands/types";

/**
 * The argument text each report command takes, by canonical name. It is matched whole and lowercased, as the handlers
 * read their verbs (`parseSlashCommand` has trimmed it). A number the handler may still find out of range
 * (`/perf 0`, `/changelog last 0`) passes: the handler's usage text comes back as the failure.
 */
const REPORT_ARGUMENTS: Readonly<Record<string, RegExp>> = {
	changelog: /^(?:full|last(?:\s+\d+)?)?$/,
	tools: /^$/,
	context: /^$/,
	usage: /^(?:show)?$/,
	session: /^(?:info)?$/,
	jobs: /^(?:full)?$/,
	perf: /^\d*$/,
	memory: /^(?:view|stats|diagnose|queue)?$/,
	advisor: /^status$/,
};

/** The builtin `parsed` invokes when that is one of its read-only forms and it has a text handler. */
export function reportCommandFor(parsed: ParsedSlashCommand): SlashCommandSpec | undefined {
	const command = lookupBuiltinSlashCommand(parsed.name);
	if (!command?.handle) return undefined;
	return REPORT_ARGUMENTS[command.name]?.test(parsed.args.toLowerCase()) ? command : undefined;
}

/**
 * Run the report command `text` against `session` and return the lines it printed, joined by `\n`. Throws
 * `not a report command: /<name>` for any other input, and the command's own message when it reports a failure (a
 * usage error), so a guest tells a report from a rejection.
 *
 * The handler gets the facts of a text host and nothing else: no `report` (it prints through `output`), no
 * `signal`, no command scheduling and no change notifications, since a report changes nothing to announce.
 */
export async function runReportCommand(text: string, session: AgentSession): Promise<string> {
	const parsed = parseSlashCommand(text);
	const command = parsed && reportCommandFor(parsed);
	if (!parsed || !command?.handle) throw new Error(`not a report command: ${parsed ? `/${parsed.name}` : text}`);
	const lines: string[] = [];
	const collect = (line: string): void => {
		lines.push(line);
	};
	const result = await command.handle(parsed, {
		session,
		sessionManager: session.sessionManager,
		settings: session.settings,
		cwd: session.sessionManager.getCwd(),
		output: collect,
		warn: collect,
		refreshCommands: () => {},
		reloadPlugins: async () => {},
	});
	const printed = lines.join("\n");
	if (result && "failed" in result && result.failed) throw new Error(printed);
	return printed;
}
