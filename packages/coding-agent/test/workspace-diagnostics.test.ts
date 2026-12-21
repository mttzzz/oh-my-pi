import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	combineDiagnosticsOutputs,
	combineProjectDescriptions,
	detectProjectTypes,
	interpretEmptyDiagnosticsResult,
	runWorkspaceDiagnostics,
} from "../src/lsp/workspace-diagnostics";

const command = ["tsc", "--noEmit"];

async function writeExecutable(file: string): Promise<void> {
	await Bun.write(file, "#!/bin/sh\nexit 0\n");
	await fs.chmod(file, 0o755);
}

test.each([
	[17, null, "the checker exited with code 17 without reporting anything, so the workspace was not verified"],
	[137, "SIGKILL", "the checker was killed by SIGKILL without reporting anything, so the workspace was not verified"],
	[0, null, "No issues found"],
] as const)("interprets a silent checker exiting %d with signal %s", (code, signal, message) => {
	const expected = code === 0 ? message : `Failed to run tsc --noEmit: ${message}`;
	expect(interpretEmptyDiagnosticsResult(code, signal, command)).toBe(expected);
});

test.each([
	[
		"polyglot root (#8385)",
		["Cargo.toml", "tsconfig.json", "go.mod", "pyproject.toml"],
		["rust", "typescript", "go", "python"],
	],
	["single toolchain", ["tsconfig.json"], ["typescript"]],
	["overlapping Go markers", ["go.work", "go.mod"], ["go"]],
	["overlapping Python markers", ["pyproject.toml", "pyrightconfig.json"], ["python"]],
	["no markers", [], ["unknown"]],
] as const)("detects toolchains in %s", async (_name, markers, types) => {
	await using root = await TempDir.create("omp-workspace-diagnostics-");
	for (const marker of markers) await Bun.write(root.join(marker), "");
	const detected = await detectProjectTypes(root.path(), undefined, { PATH: root.path() });
	expect(detected.map(entry => entry.type)).toEqual([...types]);
	for (const entry of detected) {
		if (entry.type === "unknown") expect(entry.command).toBeUndefined();
		else if (entry.type === "typescript") expect(entry.description).toBe("TypeScript (tsc --noEmit)");
		else if (entry.type === "go" && markers[0] === "go.work")
			expect(entry.description).toBe("Go workspace (go build)");
		else expect(entry.command?.length ?? 0).toBeGreaterThan(0);
	}
});

test("attributes diagnostics to each checker when the root is polyglot", () => {
	const rust = { type: "rust", description: "Rust (cargo check)", output: "No issues found" } as const;
	const ts = {
		type: "typescript",
		description: "TypeScript (tsc --noEmit)",
		output: "src/a.ts(1,1): error TS2304",
	} as const;
	expect(combineProjectDescriptions([rust, ts])).toBe("Rust (cargo check) + TypeScript (tsc --noEmit)");
	expect(combineDiagnosticsOutputs([rust])).toBe("No issues found");
	expect(combineDiagnosticsOutputs([rust, ts])).toBe(
		"=== Rust (cargo check) ===\nNo issues found\n\n=== TypeScript (tsc --noEmit) ===\nsrc/a.ts(1,1): error TS2304",
	);
});

async function typescriptEntry(root: string, PATH: string) {
	const detected = await detectProjectTypes(root, undefined, { PATH });
	const entry = detected.find(candidate => candidate.type === "typescript");
	if (!entry) throw new Error("typescript project not detected");
	return entry;
}

/** A TypeScript project; `local` also installs `node_modules/.bin/tsc`. */
async function writeTypescriptProject(root: TempDir, local: boolean): Promise<void> {
	await Bun.write(root.join("tsconfig.json"), "{}");
	await Bun.write(root.join("package.json"), "{}");
	if (local) await writeExecutable(root.join("node_modules", ".bin", "tsc"));
}

test("workspace checker prefers the project's own tsc even when bun and a global tsc are on PATH", async () => {
	await using root = await TempDir.create("omp-workspace-tsc-local-");
	await using pathBin = await TempDir.create("omp-workspace-tsc-path-");
	await writeTypescriptProject(root, true);
	await writeExecutable(pathBin.join("bun"));
	await writeExecutable(pathBin.join("tsc"));

	const entry = await typescriptEntry(root.path(), pathBin.path());
	expect(entry.command).toEqual([root.join("node_modules", ".bin", "tsc"), "--noEmit"]);
	expect(entry.description).toBe("TypeScript (tsc --noEmit)");
	expect(entry.skipped).toBeUndefined();
});

test("workspace checker falls back to `bun check` without the project's own tsc", async () => {
	await using root = await TempDir.create("omp-workspace-bun-");
	await using pathBin = await TempDir.create("omp-workspace-path-");
	await writeTypescriptProject(root, false);
	await writeExecutable(pathBin.join("bun"));
	await writeExecutable(pathBin.join("tsc"));

	const entry = await typescriptEntry(root.path(), pathBin.path());
	expect(entry.command).toEqual([pathBin.join("bun"), "check", "--no-script", "--no-pretty"]);
	expect(entry.description).toBe("TypeScript (bun check)");
});

test("workspace checker uses the tsc on PATH when there is neither a local tsc nor bun", async () => {
	await using root = await TempDir.create("omp-workspace-tsc-path-");
	await using pathBin = await TempDir.create("omp-workspace-path-");
	await writeTypescriptProject(root, false);
	await writeExecutable(pathBin.join("tsc"));

	const entry = await typescriptEntry(root.path(), pathBin.path());
	expect(entry.command).toEqual([pathBin.join("tsc"), "--noEmit"]);
	expect(entry.description).toBe("TypeScript (tsc --noEmit)");
});

test("workspace diagnostics skip the TypeScript check without spawning anything when nothing can check it", async () => {
	await using root = await TempDir.create("omp-workspace-tsc-none-");
	await using emptyBin = await TempDir.create("omp-workspace-tsc-empty-");
	await writeTypescriptProject(root, false);

	const spawn = spyOn(Bun, "spawn");
	try {
		const result = await runWorkspaceDiagnostics(root.path(), undefined, { PATH: emptyBin.path() });
		expect(spawn).not.toHaveBeenCalled();
		expect(result.projectTypes[0]?.command).toBeUndefined();
		expect(result.output).toContain("TypeScript check skipped: no tsc or bun found");
		expect(result.output).not.toContain("npx");
		expect(result.projectType.description).toBe("TypeScript (tsc --noEmit)");
	} finally {
		spawn.mockRestore();
	}
});
