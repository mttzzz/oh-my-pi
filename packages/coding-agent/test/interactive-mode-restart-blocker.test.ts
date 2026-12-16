/**
 * Contract: `InteractiveMode.restartBlocker()` names the first thing a restart would cut off or
 * lose (a running turn, command, job, subagent, dialog, overlay, plan review, draft or
 * attachment, unsaved history, browser tab, live service, terminal handoff, or an eval kernel
 * within `update.restartEvalIdleSeconds`), and undefined when a restart costs nothing.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as jsContexts from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import * as pythonExecutor from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { cfgUpdateRestartEvalIdleSeconds } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { AsyncJobTree } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { getTabsMapForTest, type TabSession } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-supervisor";
import { jsx } from "@oh-my-pi/pi-tui";
import { useModeHarness } from "./helpers/tcodingagen19";

const EVAL_GRACE_S = 300;

describe("InteractiveMode restart blocker", () => {
	const h = useModeHarness({ startTerminal: true });
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
	});

	/** The blocker while `apply` holds its condition, and undefined once the returned undo ran. */
	async function blockedWhile(
		apply: () => (() => void | Promise<void>) | Promise<() => void | Promise<void>>,
	): Promise<string | undefined> {
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.mode.restartBlocker()).toBeUndefined();
		const undo = await apply();
		const during = h.mode.restartBlocker();
		await undo();
		expect(h.mode.restartBlocker()).toBeUndefined();
		return during;
	}

	it("is undefined while the interactive session is idle", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		expect(h.mode.restartBlocker()).toBeUndefined();
	});

	it("holds for a running turn, compaction, retry, running command or session transition", async () => {
		const cases: Array<[keyof typeof h.session, string]> = [
			["isStreaming", "a turn is running or queued"],
			["isRunActive", "a turn is running or queued"],
			["isCompacting", "the context is being compacted"],
			["isRetrying", "a request is being retried"],
			["isBashRunning", "a command is running"],
			["isEvalRunning", "a command is running"],
			["isSessionTransitioning", "a command is running"],
		];
		for (const [key, reason] of cases) {
			expect(
				await blockedWhile(() => {
					Object.defineProperty(h.session, key, { configurable: true, get: () => true });
					return () => void Reflect.deleteProperty(h.session, key);
				}),
			).toBe(reason);
		}
	});

	it("holds for a background job, a live service or a running subagent", async () => {
		const job = {
			id: "job-1",
			type: "bash",
			status: "running",
			label: "dev server",
			startTime: 1,
		} satisfies AsyncJobTree["running"][number];
		expect(
			await blockedWhile(() => {
				const spy = vi
					.spyOn(h.session, "getAsyncJobTree")
					.mockReturnValue({ running: [job], recent: [], agents: [] });
				return () => spy.mockRestore();
			}),
		).toBe("background jobs are running");
		expect(
			await blockedWhile(() => {
				const spy = vi.spyOn(h.session, "restartHoldingService").mockReturnValue("a service is running");
				return () => spy.mockRestore();
			}),
		).toBe("a service is running");
		const registry = AgentRegistry.global();
		const session = { runStartedAt: 1 } as unknown as AgentSessionHandle;
		expect(
			await blockedWhile(() => {
				registry.register({ id: "1-Worker", displayName: "Worker", kind: "sub", session, status: "running" });
				return () => void registry.unregister("1-Worker");
			}),
		).toBe("subagents are running");
	});

	it("holds for an open dialog, overlay or plan review", async () => {
		const answer = new AbortController();
		expect(
			await blockedWhile(() => {
				const pending = h.mode.showHookConfirm("Run it?", "The agent asks.", { signal: answer.signal });
				return async () => {
					answer.abort();
					await pending;
				};
			}),
		).toBe("a dialog is open");
		expect(
			await blockedWhile(() => {
				const overlay = h.mode.shell.overlays.show(() =>
					jsx("col", { children: [jsx("text", { text: "panel" })] }),
				);
				return () => overlay.close();
			}),
		).toBe("a dialog is open");
		expect(
			await blockedWhile(() => {
				void h.mode.showPlanReview("# Plan\n\nReady.", "Plan review", [{ id: "approve", label: "Approve" }]);
				return () => h.mode.showPinnedError("Cancelled");
			}),
		).toBe("a plan awaits review");
	});

	it("holds for a non-empty prompt, attachment or unsaved conversation", async () => {
		expect(
			await blockedWhile(() => {
				h.mode.composer.setText("half a sentence");
				return () => h.mode.composer.setText("");
			}),
		).toBe("the prompt is not empty");
		const image = { type: "image", data: "AAAA", mimeType: "image/png" } as const;
		expect(
			await blockedWhile(() => {
				h.mode.composer.setRichText([{ type: "image", n: 1 }], [image]);
				return () => h.mode.composer.setRichText("");
			}),
		).toBe("the prompt is not empty");
		expect(
			await blockedWhile(() => {
				h.session.agent.appendMessage({ role: "user", content: "hello", timestamp: 1 });
				return () => h.session.agent.replaceMessages([]);
			}),
		).toBe("the session is not saved");
	});

	it("holds while the terminal is handed to another program", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		let during: string | undefined;
		await h.mode.suspend(async () => {
			during = h.mode.restartBlocker();
		});
		expect(during).toBe("the terminal belongs to another program");
		expect(h.mode.restartBlocker()).toBeUndefined();
	});

	it("holds for a browser tab the session opened", async () => {
		const tabs = getTabsMapForTest();
		const owner = h.session.getEvalKernelOwnerId();
		expect(
			await blockedWhile(() => {
				tabs.set("restart-blocker-mine", {
					name: "restart-blocker-mine",
					ownerSessionId: owner,
				} as unknown as TabSession);
				return () => void tabs.delete("restart-blocker-mine");
			}),
		).toBe("a browser tab is open");
		expect(
			await blockedWhile(() => {
				tabs.set("restart-blocker-other", {
					name: "restart-blocker-other",
					ownerSessionId: "another-session",
				} as unknown as TabSession);
				return () => void tabs.delete("restart-blocker-other");
			}),
		).toBeUndefined();
	});

	it("holds for live eval kernels only within update.restartEvalIdleSeconds", async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
		const owner = h.session.getEvalKernelOwnerId();
		const python = vi
			.spyOn(pythonExecutor, "livePythonKernelsOwnedBy")
			.mockImplementation(ownerId => (ownerId === owner ? [{} as PythonKernel] : []));
		const js = vi.spyOn(jsContexts, "hasVmContextOwnedBy").mockImplementation(ownerId => ownerId === owner);
		await h.session.trackEvalExecution(Promise.resolve(), new AbortController());
		expect(cfgUpdateRestartEvalIdleSeconds.get(h.session.settings)).toBe(0);
		expect(h.mode.restartBlocker()).toBeUndefined();
		cfgUpdateRestartEvalIdleSeconds.override(h.session.settings, EVAL_GRACE_S);
		expect(h.mode.restartBlocker()).toBe("a Python kernel is alive");
		python.mockImplementation(() => []);
		expect(h.mode.restartBlocker()).toBe("a JS context is alive");
		js.mockRestore();
		python.mockRestore();
	});
});
