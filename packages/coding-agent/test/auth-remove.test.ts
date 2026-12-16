import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import Auth from "@oh-my-pi/pi-coding-agent/commands/auth";
import { runUsageCommand } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";
import { memoryAuthStorage, oauthCredential as oauth, useUsageEnv } from "./helpers/tcodingagen35-usage";

const RAW_CAUSE =
	'oauth refresh failed: HTTP 400 {"error":"invalid_grant","error_description":"account_on_hold","refresh":"refresh-leaked-token"}';
const SECRETS = /access-|refresh-leaked-token|sk-secret-key|account_on_hold/;
const config: CliConfig = { bin: "omp", version: "test", commands: new Map() };
const REMOVE_QUESTION = (id: number, name: string) =>
	`Remove #${id} ${name} from omp? It leaves rotation in every running omp; adding it back needs a new login. [y/N] `;

interface Ids {
	team: number;
	personal: number;
	solo: number;
	held: number;
	key: number;
	codex: number;
}

type FakeStdin = PassThrough & { isTTY?: boolean; isRaw?: boolean; setRawMode?: (mode: boolean) => void };

describe("omp auth remove", () => {
	let authStorage: AuthStorage;
	let ids: Ids;
	let stdout: string;
	let stderr: string;
	let undo: Array<() => void>;
	let waiters: Array<{ text: string; resolve: () => void }>;

	const activeIds = () => authStorage.credentials.list().map(row => row.id);
	const disabledCause = async (id: number) =>
		(await authStorage.credentials.listDisabled()).find(row => row.id === id)?.cause;
	const plain = () => stripVTControlCharacters(stdout);

	function useTerminal(tty: boolean): FakeStdin {
		const stdin = new PassThrough() as FakeStdin;
		if (tty) {
			stdin.isTTY = true;
			stdin.isRaw = false;
			stdin.setRawMode = (mode: boolean) => {
				stdin.isRaw = mode;
			};
		}
		const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
		const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process, "stdin", { value: stdin, configurable: true, enumerable: true, writable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
		undo.push(() => {
			if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
			else Reflect.deleteProperty(process, "stdin");
			if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
			else Reflect.deleteProperty(process.stdout, "isTTY");
		});
		return stdin;
	}

	function waitForOutput(text: string): Promise<void> {
		if (stdout.includes(text)) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		waiters.push({ text, resolve });
		return promise;
	}

	/** Runs `omp auth remove ...` through the real command parser. */
	async function remove(...argv: string[]): Promise<void> {
		stdout = "";
		stderr = "";
		process.exitCode = 0;
		await new Auth(["remove", ...argv], config).run();
	}

	async function seed(): Promise<{ storage: AuthStorage; ids: Ids }> {
		const storage = memoryAuthStorage();
		await storage.credentials.set("anthropic", [
			oauth("access-team", { email: "dev@example.com", orgId: "org-team", orgName: "Team" }),
			oauth("access-personal", { email: "dev@example.com", orgId: "org-personal", orgName: "Personal" }),
			oauth("access-solo", { email: "solo@example.com", orgId: "org-solo", orgName: "Solo" }),
			oauth("access-held", { email: "held@example.com", orgId: "org-held", orgName: "Held" }),
		]);
		await storage.credentials.set(
			"openai-codex",
			oauth("access-codex", { email: "codex@example.com", orgId: "org-codex" }),
		);
		await storage.credentials.set("openrouter", { type: "api_key", key: "sk-secret-key" });
		const byOrg = (orgId: string) =>
			storage.credentials
				.list("anthropic")
				.find(row => row.credential.type === "oauth" && row.credential.orgId === orgId)?.id;
		const team = byOrg("org-team");
		const personal = byOrg("org-personal");
		const solo = byOrg("org-solo");
		const held = byOrg("org-held");
		const codex = storage.credentials.list("openai-codex")[0]?.id;
		const key = storage.credentials.list("openrouter")[0]?.id;
		if (
			team === undefined ||
			personal === undefined ||
			solo === undefined ||
			held === undefined ||
			codex === undefined ||
			key === undefined
		) {
			throw new Error("Expected seeded credentials");
		}
		expect(await storage.credentials.disable(held, RAW_CAUSE)).toBe(true);
		expect(await storage.credentials.disable(codex, RAW_CAUSE)).toBe(true);
		return { storage, ids: { team, personal, solo, held, key, codex } };
	}

	beforeEach(async () => {
		const seeded = await seed();
		authStorage = seeded.storage;
		ids = seeded.ids;
		useUsageEnv(authStorage);
		vi.spyOn(authStorage, "close").mockImplementation(() => {});
		stdout = "";
		stderr = "";
		undo = [];
		waiters = [];
		process.exitCode = 0;
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			stdout += String(chunk);
			const pending = waiters;
			waiters = [];
			for (const waiter of pending) {
				if (stdout.includes(waiter.text)) waiter.resolve();
				else waiters.push(waiter);
			}
			return true;
		});
		vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
			stderr += String(chunk);
			return true;
		});
		useTerminal(false);
	});

	afterEach(() => {
		expect(`stdout=${stdout}\nstderr=${stderr}`).not.toMatch(SECRETS);
		for (const restore of undo.reverse()) restore();
		process.exitCode = 0;
		vi.restoreAllMocks();
		authStorage.close();
	});

	it("removes by the credentialId or email inventory rows give, soft-deleting like /logout and leaving siblings", async () => {
		stdout = "";
		await runUsageCommand({ action: "accounts", json: true });
		const inventory = JSON.parse(stdout) as {
			accounts: Array<{
				credentialId: number;
				email?: string;
				identityKey?: string | null;
				disabled?: { cause: string };
			}>;
		};
		const soloRow = inventory.accounts.find(row => row.email === "solo@example.com");
		expect(soloRow?.credentialId).toBe(ids.solo);
		expect(soloRow?.identityKey).toBe("email:solo@example.com|org:org-solo");
		expect(inventory.accounts.find(row => row.email === "held@example.com")?.disabled?.cause).toBe(
			"oauth_refresh_failed",
		);

		await remove("solo@example.com", "--yes");
		expect(stdout).toBe(`Removed #${ids.solo} solo@example.com\n`);
		expect(stderr).toBe("");
		expect(process.exitCode).toBe(0);
		expect(activeIds()).toEqual([ids.team, ids.personal, ids.key]);
		expect(await disabledCause(ids.solo)).toBe("deleted by user");

		await remove(String(ids.personal), "--yes");
		expect(stdout).toBe(`Removed #${ids.personal} dev@example.com\n`);
		await remove(`#${ids.key}`, "--yes");
		expect(stdout).toBe(`Removed #${ids.key} OpenRouter API key\n`);
		expect(activeIds()).toEqual([ids.team]);
	});

	it("removes an account omp itself disabled by id or email, leaving other tombstones alone", async () => {
		const before = activeIds();
		await remove(String(ids.held), "--yes");
		expect(stdout).toBe(`Removed #${ids.held} held@example.com\n`);
		expect(stderr).toBe("");
		expect(process.exitCode).toBe(0);
		expect(await disabledCause(ids.held)).toBe("deleted by user");
		expect(await disabledCause(ids.codex)).toBe(RAW_CAUSE);
		expect(activeIds()).toEqual(before);

		await remove("codex@example.com", "--yes");
		expect(stdout).toBe(`Removed #${ids.codex} codex@example.com\n`);
		expect(await disabledCause(ids.codex)).toBe("deleted by user");

		// Unknown once removed, by id and by email; its tombstone stays `deleted by user`.
		for (const [selector, message] of [
			[String(ids.held), `No stored account has id ${ids.held}. Stored accounts:`],
			["held@example.com", "No stored account has the email held@example.com. Stored accounts:"],
		] as const) {
			await remove(selector, "--yes");
			expect(stderr).toContain(message);
			expect(stdout).toBe("");
			expect(process.exitCode).toBe(1);
		}
		expect(await disabledCause(ids.held)).toBe("deleted by user");
	});

	it("refuses ambiguous, unknown and provider selectors, listing candidates without changing anything", async () => {
		const active = activeIds();
		const tombstones = await authStorage.credentials.listDisabled();
		const cases: Array<[string, RegExp, number[]]> = [
			["dev@example.com", /dev@example\.com names 2 accounts/, [ids.team, ids.personal]],
			[
				"999999",
				/No stored account has id 999999\. Stored accounts:/,
				[ids.team, ids.personal, ids.solo, ids.key, ids.held, ids.codex],
			],
			["nobody@example.com", /No stored account has the email nobody@example\.com\. Stored accounts:/, [ids.key]],
			[
				"anthropic",
				/anthropic names a provider; remove deletes exactly one account/,
				[ids.team, ids.personal, ids.solo, ids.held],
			],
			["nonsense", /No stored account matches nonsense\. Stored accounts:/, [ids.team]],
		];
		for (const [selector, message, listed] of cases) {
			await remove(selector, "--yes");
			expect(stderr).toMatch(message);
			for (const id of listed) expect(stderr).toContain(`#${id} `);
			expect(stdout).toBe("");
			expect(process.exitCode).toBe(1);
		}
		await remove("anthropic", "--yes");
		expect(stderr).not.toContain(`#${ids.key} `);
		expect(activeIds()).toEqual(active);
		expect(await authStorage.credentials.listDisabled()).toEqual(tombstones);

		await expect(new Auth(["remove"], config).run()).rejects.toThrow(
			/Missing account\. Usage: omp auth remove <id\|email> \[--yes\]/,
		);
		await expect(new Auth(["remove", "--yes"], config).run()).rejects.toThrow(/Missing account/);
		await expect(new Auth(["remove", "1", "2"], config).run()).rejects.toThrow(/Unexpected argument "2"/);
		await expect(new Auth(["export", "--yes"], config).run()).rejects.toThrow(
			/--yes does not apply to `omp auth export`/,
		);
	});

	it("needs --yes when there is no terminal, and stdin alone being a terminal is not enough", async () => {
		await remove(String(ids.solo));
		expect(stderr).toContain(`Not removing #${ids.solo} solo@example.com`);
		expect(stderr).toContain("--yes");
		expect(stdout).toBe("");
		expect(process.exitCode).toBe(1);
		expect(activeIds()).toContain(ids.solo);

		const stdin = useTerminal(true);
		Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
		await remove(String(ids.solo));
		expect(stderr).toContain("--yes");
		expect(stdout).toBe("");
		expect(stdin.listenerCount("data")).toBe(0);
		expect(activeIds()).toContain(ids.solo);
	});

	it("asks on a terminal and removes only after a yes; --yes skips the question", async () => {
		const stdin = useTerminal(true);
		const active = activeIds();
		for (const answer of ["n\n", "\n", "maybe\n", "\x03"]) {
			const done = remove(String(ids.solo));
			await waitForOutput(REMOVE_QUESTION(ids.solo, "solo@example.com"));
			stdin.write(answer);
			await done;
			expect(stderr).toContain(`Cancelled: #${ids.solo} solo@example.com was not removed.`);
			expect(stdout.endsWith("\n")).toBe(true);
			expect(process.exitCode).toBe(1);
			expect(activeIds()).toEqual(active);
		}
		expect(stdin.isRaw).toBe(false);

		const confirmed = remove(String(ids.solo));
		await waitForOutput(REMOVE_QUESTION(ids.solo, "solo@example.com"));
		expect(plain()).toContain("leaves rotation in every running omp");
		stdin.write("YES\n");
		await confirmed;
		expect(stdout).toContain(`Removed #${ids.solo} solo@example.com`);
		expect(process.exitCode).toBe(0);
		expect(await disabledCause(ids.solo)).toBe("deleted by user");

		const yesStdin = useTerminal(true);
		await remove(String(ids.personal), "--yes");
		expect(stdout).toBe(`Removed #${ids.personal} dev@example.com\n`);
		expect(yesStdin.listenerCount("data")).toBe(0);
	});

	it("shows only the controlled disabled reason when confirming a tombstone", async () => {
		const stdin = useTerminal(true);
		const done = remove(String(ids.held));
		await waitForOutput("[y/N] ");
		const prompt = plain();
		expect(prompt).toContain(`Remove #${ids.held} held@example.com from omp?`);
		expect(prompt).toContain("already out of rotation");
		expect(prompt).toContain("oauth_refresh_failed");
		expect(prompt).toContain("adding it back needs a new login");
		stdin.write("y\n");
		await done;
		expect(stdout).toContain(`Removed #${ids.held} held@example.com`);
		expect(process.exitCode).toBe(0);
		expect(await disabledCause(ids.held)).toBe("deleted by user");
	});

	it("reports a gone or unsupported store when removeById answers false", async () => {
		const removeById = vi
			.spyOn(authStorage.credentials, "removeById")
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(false);
		await remove(String(ids.held), "--yes");
		expect(stderr).toContain(`#${ids.held} held@example.com`);
		expect(stderr).toMatch(/\bgone\b/);
		expect(stderr).toContain("cannot remove disabled accounts");
		expect(stdout).toBe("");
		expect(process.exitCode).toBe(1);
		expect(await disabledCause(ids.held)).toBe(RAW_CAUSE);

		await remove(String(ids.solo), "--yes");
		expect(stderr).toContain("another omp removed it first");
		expect(stderr).not.toContain("cannot remove disabled accounts");
		expect(process.exitCode).toBe(1);
		expect(activeIds()).toContain(ids.solo);
		expect(removeById).toHaveBeenCalledTimes(2);
	});
});
