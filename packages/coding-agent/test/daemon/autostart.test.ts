// `daemon.autostart` off: this process connects to a daemon that already runs, and never starts, restarts or leaves
// anything for one. Every test works in a private daemon dir (see test/fixtures/daemon-harness.ts).
import { afterEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as natives from "@oh-my-pi/pi-natives";
import { IpcServer } from "@oh-my-pi/pi-natives";
import { bindEffects } from "../../src/config/registry";
import { Settings } from "../../src/config/settings";
import { closeDaemonClient, DaemonNotRunningError, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonDbPath, daemonEndpoint, daemonStartFailurePath, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "../../src/daemon/protocol";
import { listRegisteredServicePids } from "../../src/launch/services";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

setDefaultTimeout(60_000);

/** Well under the client's 10s start timeout: refusing to start must not wait it out. */
const REJECT_BOUND_MS = 3_000;

afterEach(async () => {
	vi.restoreAllMocks();
	await closeDaemonClient();
});

/**
 * `daemon.autostart` is process-wide: the newest settings instance bound to effects drives it. Binds `enabled` for
 * `run`; the global settings take it back afterwards. They are initialized first because the bash executor
 * initializes them on first use, and they would then drive the flag over the instance bound here.
 */
async function withAutostart<T>(enabled: boolean, run: () => Promise<T>): Promise<T> {
	await Settings.init();
	const release = bindEffects(Settings.isolated({ "daemon.autostart": enabled }));
	try {
		return await run();
	} finally {
		release();
	}
}

/** A stand-in daemon of an older build that counts the restarts its clients ask for. */
async function olderDaemon() {
	const upgrades: string[] = [];
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		let welcomed = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					connection.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build: "0.0.1+1", startedAt: 1 },
							caps: {},
						}),
					);
					return;
				}
				const request = JSON.parse(line) as { id: string; op: string };
				if (request.op === "upgrade") upgrades.push(request.id);
				const result = request.op === "upgrade" ? { reexec: false, reason: "not-newer" } : { pid: process.pid };
				connection.send(JSON.stringify({ id: request.id, ok: true, result }));
			},
			() => {},
		);
	});
	return { upgrades, close: () => server.close() };
}

const textOf = (result: { content: readonly { type: string; text?: string }[] }) =>
	result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");

describe("daemon client with daemon.autostart off", () => {
	it("rejects at once for a daemon that is not running, starting nothing and creating nothing", async () => {
		await using harness = await IsolatedDaemon.create();
		const spawn = vi.spyOn(natives, "spawnBreakaway").mockReturnValue(0);
		await withAutostart(false, async () => {
			const startedAt = Date.now();
			await expect(daemonClient()).rejects.toBeInstanceOf(DaemonNotRunningError);
			await expect(daemonClient("startup-only")).rejects.toThrow("daemon.autostart is off");
			expect(Date.now() - startedAt).toBeLessThan(REJECT_BOUND_MS);
		});
		expect(spawn).not.toHaveBeenCalled();
		expect(daemonLockHeld()).toBe(false);
		expect(await fs.readdir(harness.dir)).toEqual([]);
	});

	it("rejects at once when a daemon that exited left its token, writing nothing more", async () => {
		await using harness = await IsolatedDaemon.create();
		const spawn = vi.spyOn(natives, "spawnBreakaway").mockReturnValue(0);
		await fs.writeFile(daemonTokenPath(), "token-of-an-exited-daemon", { mode: 0o600 });
		await withAutostart(false, async () => {
			const startedAt = Date.now();
			await expect(daemonClient()).rejects.toBeInstanceOf(DaemonNotRunningError);
			expect(Date.now() - startedAt).toBeLessThan(REJECT_BOUND_MS);
		});
		expect(spawn).not.toHaveBeenCalled();
		// No launch claim, no start failure record: nothing prepared a start.
		expect(await fs.readdir(harness.dir)).toEqual(["token"]);
	});

	it("connects to a daemon that is already running", async () => {
		await using _harness = await IsolatedDaemon.running();
		await closeDaemonClient();
		const spawn = vi.spyOn(natives, "spawnBreakaway");
		await withAutostart(false, async () => {
			const client = await daemonClient();
			expect((await client.request({ op: "ping" })).pid).toBe(client.welcome.daemon.pid);
		});
		expect(spawn).not.toHaveBeenCalled();
	});

	it("leaves an older running daemon as it is, where by default a client asks it to restart", async () => {
		await using _harness = await IsolatedDaemon.create();
		await fs.writeFile(daemonTokenPath(), "token", { mode: 0o600 });
		const older = await olderDaemon();
		try {
			const capability = { kind: "autostart-probe", version: 1 };
			await withAutostart(false, async () => {
				const client = await daemonClient();
				expect(client.welcome.daemon.build).toBe("0.0.1+1");
				// A capability probe asks for a handoff only to complete a daemon that lacks the capability.
				expect(await probeDaemon({ capability })).toBeUndefined();
			});
			expect(older.upgrades).toEqual([]);

			await closeDaemonClient();
			await withAutostart(true, async () => {
				expect(await probeDaemon({ capability })).toBeUndefined();
			});
			expect(older.upgrades).toHaveLength(1);
		} finally {
			await closeDaemonClient();
			await older.close();
		}
	});

	it("lists no services, so leftover cleanup need not skip its work, when no daemon runs", async () => {
		await using harness = await IsolatedDaemon.create();
		await withAutostart(false, async () => {
			expect(await listRegisteredServicePids(AbortSignal.timeout(REJECT_BOUND_MS))).toEqual([]);
		});
		expect(await fs.readdir(harness.dir)).toEqual([]);
	});
});

describe("a bash call without a daemon", () => {
	async function runEcho(settings: Record<string, unknown>): Promise<string> {
		await using kit = new LeanSessionKit("omp-daemon-autostart-");
		const session = await kit.start({ settings: Settings.isolated(settings), toolNames: ["bash"] });
		const bash = session.getToolByName("bash");
		if (!bash) throw new Error("bash tool missing");
		return textOf(await bash.execute("echo-call", { command: "echo ran-in-the-shell" }));
	}

	it("returns its output when daemon.autostart is off, with no daemon started and nothing left in the run dir", async () => {
		await using harness = await IsolatedDaemon.create();
		const spawn = vi.spyOn(natives, "spawnBreakaway").mockReturnValue(0);
		// As the global settings of a process hold the flag for the whole life of its sessions.
		const output = await withAutostart(false, () => runEcho({ "daemon.autostart": false }));
		expect(output).toContain("ran-in-the-shell");
		expect(spawn).not.toHaveBeenCalled();
		expect(daemonLockHeld()).toBe(false);
		expect(await fs.readdir(harness.dir)).toEqual([]);
	});

	it("starts the daemon for the same call by default, and still returns its output when that fails", async () => {
		await using _harness = await IsolatedDaemon.create();
		// A store that is not a database fails every start before the daemon listens (see client.test.ts).
		await Bun.write(daemonDbPath(), "not a sqlite database, not a sqlite database, not a sqlite database");
		expect(await withAutostart(true, () => runEcho({ "daemon.autostart": true }))).toContain("ran-in-the-shell");
		// Only a spawned daemon records that it failed to start.
		expect(await Bun.file(daemonStartFailurePath()).exists()).toBe(true);
		await waitFor(() => !daemonLockHeld(), "failed daemon exit", 10_000);
	});
});
