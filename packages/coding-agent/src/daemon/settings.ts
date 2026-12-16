/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { effect, register } from "../config/registry";

export const cfgDaemonAutostart = register({
	id: "daemon.autostart",
	type: "boolean",
	default: true,
	ui: {
		tab: "tools",
		group: "Execution",
		label: "Start Daemon on Demand",
		description:
			"Start the per-user daemon the first time something needs it (shared MCP and language servers, file-change tracking for bash, services, disassembler databases); it keeps running after omp exits. Off: this process never starts it or restarts it into a newer build and creates nothing under its runtime directory. It uses a daemon that is already running and otherwise works without one: MCP and language servers run inside this process, bash does not track the files its programs write, and what only the daemon can do (named bash services, disassembler tools, the shared browser) reports that no daemon runs. For hosts that run one turn per process",
	},
});

let autostart = true;

/**
 * Whether this process may start (or restart) the per-user daemon. Process-wide: it follows
 * `daemon.autostart` of the settings instance that drives process-wide effects (the global
 * instance of `omp`, or the newest top-level session's), and stays on while none does.
 */
export function daemonAutostartEnabled(): boolean {
	return autostart;
}

effect(cfgDaemonAutostart, enabled => {
	autostart = enabled;
});
