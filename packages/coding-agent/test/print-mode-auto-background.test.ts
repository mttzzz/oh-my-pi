import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");

/**
 * Runs `omp -p` against a scripted OpenAI-compatible server: the first request answers with one
 * foreground `bash` call that outlives the auto-background threshold, every later one with text.
 * With `warmShell` a quick `bash` call (`true`, `timeout: 10`) goes first: the first shell command of a fresh
 * process can take over a second on a busy core, which would eat the slow call's 1.3 s deadline.
 * Returns the slow call's bash tool result the model received.
 */
async function runSlowBashCall(
	settings: object,
	extraArgs: string[],
	timeoutSeconds = 1.3,
	warmShell = false,
): Promise<{ exitCode: number; toolResult: string | undefined }> {
	using tempDir = TempDir.createSync("omp-print-auto-bg-");
	let toolResult: string | undefined;
	const chunk = (delta: object, finish: string | null) =>
		`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { messages } = (await request.json()) as { messages: Array<{ role: string; content: unknown }> };
			const tools = messages.filter(message => message.role === "tool");
			const slowResult = tools[warmShell ? 1 : 0];
			let body: string;
			if (slowResult) {
				toolResult ??=
					typeof slowResult.content === "string" ? slowResult.content : JSON.stringify(slowResult.content);
				body = chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop");
			} else {
				const quick = warmShell && tools.length === 0;
				const call = {
					index: 0,
					id: quick ? "call_0" : "call_1",
					type: "function",
					function: {
						name: "bash",
						arguments: JSON.stringify(
							quick
								? { command: "true", timeout: 10 }
								: { command: "sleep 0.6 && echo slow-finished", timeout: timeoutSeconds },
						),
					},
				};
				body = chunk({ role: "assistant", tool_calls: [call] }, null) + chunk({}, "tool_calls");
			}
			return new Response(`${body}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	});
	try {
		const agentDir = tempDir.join("home", ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: `${server.url.origin}/v1`,
						api: "openai-completions",
						auth: "none",
						models: [
							{ id: "m", name: "M", reasoning: false, input: ["text"], contextWindow: 131072, maxTokens: 1024 },
						],
					},
				},
			}),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({
				modelRoles: { default: "fake/m" },
				retry: { enabled: false },
				compaction: { enabled: false },
				...settings,
			}),
		);
		const proc = Bun.spawn(
			[process.execPath, cliEntry, "--no-title", "--no-lsp", "--no-extensions", "-p", ...extraArgs, "run it"],
			{
				cwd: tempDir.path(),
				env: {
					PATH: process.env.PATH,
					HOME: tempDir.join("home"),
					USERPROFILE: tempDir.join("home"),
					TMPDIR: process.env.TMPDIR,
					NO_COLOR: "1",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			},
		);
		const exitCode = await proc.exited;
		return { exitCode, toolResult };
	} finally {
		server.stop(true);
	}
}

describe("print mode bash auto-background", () => {
	test("keeps a slow foreground call in the foreground when async.printWake is off", async () => {
		const { exitCode, toolResult } = await runSlowBashCall({ async: { printWake: false } }, [], 10);
		expect(exitCode).toBe(0);
		expect(toolResult).toContain("slow-finished");
		expect(toolResult).not.toContain("backgrounded");
	}, 60_000);

	// The default timeout leaves the call a 300 ms window and its 600 ms command outlives it: print mode backgrounds
	// it, as the cases below show, unless the setting stops it, and `--wait-async` does not undo that. The warm-up
	// call keeps the fresh process's slow first shell start out of the 1.3 s deadline.
	test.each([
		{ name: "", extraArgs: [] },
		{ name: " with --wait-async", extraArgs: ["--wait-async", "--max-time", "30s"] },
	])(
		"keeps a slow foreground call in the foreground when async.timedPromotion is off$name",
		async ({ extraArgs }) => {
			const { exitCode, toolResult } = await runSlowBashCall(
				{ async: { timedPromotion: false } },
				[...extraArgs],
				undefined,
				true,
			);
			expect(exitCode).toBe(0);
			expect(toolResult).toContain("slow-finished");
			expect(toolResult).not.toContain("backgrounded");
		},
		60_000,
	);

	// Print mode waits for the job result, so it backgrounds by default; --wait-async overrides printWake: false.
	test.each([
		{ name: "by default", settings: {}, extraArgs: [] },
		{
			name: "with --wait-async over async.printWake: false",
			settings: { async: { printWake: false } },
			extraArgs: ["--wait-async"],
		},
	])(
		"auto-backgrounds $name",
		async ({ settings, extraArgs }) => {
			const { exitCode, toolResult } = await runSlowBashCall(settings, [...extraArgs, "--max-time", "30s"]);
			expect(exitCode).toBe(0);
			expect(toolResult).toContain("[backgrounded as sleep");
		},
		60_000,
	);
});
