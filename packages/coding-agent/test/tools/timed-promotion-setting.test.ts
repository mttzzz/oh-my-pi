import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { StallGuard } from "@oh-my-pi/pi-coding-agent/session/stalled-waiters";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

// A call's foreground window is its timeout minus a second, so `timeout: 1.3` gives it 300 ms and the 600 ms bash
// command and eval cell outlive it. The window is a real timer racing a real shell: fake timers cannot stand in.
const SLOW_MS = 600;
const TIMEOUT_SECONDS = 1.3;

const textOf = (result: { content: readonly { type: string; text?: string }[] }) =>
	result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");

afterEach(() => {
	vi.restoreAllMocks();
});

async function runSlowCalls(settings: Record<string, unknown>, options: Partial<CreateAgentSessionOptions> = {}) {
	// Only the JS backend is replaced: its cell takes as long as the command and ends with a known output.
	vi.spyOn(evalIndex.jsBackend, "execute").mockImplementation((async () => {
		await Bun.sleep(SLOW_MS);
		return {
			output: "cell-finished\n",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			totalLines: 1,
			totalBytes: 14,
			outputLines: 1,
			outputBytes: 14,
			displayOutputs: [],
		};
	}) as never);
	await using kit = new LeanSessionKit("omp-timed-promotion-");
	const session = await kit.start({ settings: Settings.isolated(settings), toolNames: ["bash", "eval"], ...options });
	const bash = session.getToolByName("bash");
	const evalTool = session.getToolByName("eval");
	if (!bash || !evalTool) throw new Error("bash or eval tool missing");
	const [bashResult, evalResult] = await Promise.all([
		bash.execute("slow-bash", { command: `sleep ${SLOW_MS / 1000} && echo bash-finished`, timeout: TIMEOUT_SECONDS }),
		evalTool.execute("slow-eval", { language: "js", code: "await work()", timeout: TIMEOUT_SECONDS }),
	]);
	const promoted = ({ details }: { details?: unknown }) =>
		typeof details === "object" && details !== null && "async" in details && details.async !== undefined;
	return {
		calls: [
			{ text: textOf(bashResult), promoted: promoted(bashResult) },
			{ text: textOf(evalResult), promoted: promoted(evalResult) },
		],
		jobs: session.asyncJobManager?.getAllJobs().length ?? 0,
		// What a subagent of this session inherits.
		inherited: session.timedPromotion,
	};
}

describe("async.timedPromotion", () => {
	it.each([
		{ name: "by default", settings: {}, options: {}, promoted: true },
		{ name: "with the setting off", settings: { "async.timedPromotion": false }, options: {}, promoted: false },
		{
			name: "with async.printWake off in a print run, the setting being on",
			settings: { "async.printWake": false },
			options: { printMode: true },
			promoted: false,
		},
		{
			// A subagent takes the root's policy through this option, which beats the setting.
			name: "with an explicit option on over the setting being off",
			settings: { "async.timedPromotion": false },
			options: { timedPromotion: true },
			promoted: true,
		},
	])("a bash call and an eval cell that outlive their foreground window $name: promoted=$promoted", async c => {
		const run = await runSlowCalls(c.settings, c.options);
		expect(run.inherited).toBe(c.promoted);
		for (const call of run.calls) {
			expect(call.promoted).toBe(c.promoted);
			if (c.promoted) expect(call.text).toContain("[backgrounded as ");
			else expect(call.text).not.toContain("backgrounded");
		}
		if (c.promoted) return;
		// Each call returns its own output in its own tool result, and no job is left behind.
		expect(run.calls[0].text).toContain("bash-finished");
		expect(run.calls[1].text).toContain("cell-finished");
		expect(run.jobs).toBe(0);
	});
});

describe("the stalled-waiters notice", () => {
	const waiter = { id: "worker", via: [], since: 0, key: "worker-asks-for-the-next-message" };

	it("promises a job ID for a slow command only while timed promotion is on", () => {
		expect(new StallGuard().take([waiter], true)).toContain("foreground window");
		const off = new StallGuard().take([waiter], false);
		expect(off).not.toContain("foreground window");
		// Explicit backgrounding is unaffected.
		expect(off).toContain("`cmd &`");
	});
});
