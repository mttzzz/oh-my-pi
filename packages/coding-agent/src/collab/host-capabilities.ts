/**
 * Optional guest capabilities of a collab host (see `CollabCapability` in the wire grammar). A guest asks for
 * them in `hello.capabilities`; the host grants what this guest may use and names the grant in
 * `welcome.capabilities`, so guests and hosts that predate a capability never see its frames.
 *
 * - `control`: `control` requests list and switch the models and thinking levels and list commands, through
 *   the same session methods RPC mode's commands call. Needs the write token.
 */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AgentSession } from "../session/agent-session";
import { buildAvailableSlashCommands } from "../slash-commands/available-commands";
import {
	type CollabCapability,
	type CollabControlOp,
	type CollabControlResult,
	type CollabFrame,
	type CollabModelInfo,
} from "./protocol";

const CAPABILITIES: Record<CollabCapability, true> = {
	control: true,
};

function isCapability(value: unknown): value is CollabCapability {
	return typeof value === "string" && Object.hasOwn(CAPABILITIES, value);
}

/** The guest record the host keeps per relay peer. */
export interface CapabilityPeer {
	readonly canWrite: boolean;
	readonly capabilities: ReadonlySet<CollabCapability>;
}

/** What capability handlers need from their {@link CollabHost}. */
export interface CapabilityHost {
	/** Only the session is read, so a room hosted from any frontend can supply it. */
	readonly ctx: { readonly session: AgentSession };
	/** Whether guests may change the session yet; false while the host is still starting up. */
	actionsReady(): boolean;
	peer(peerId: number): CapabilityPeer | undefined;
	send(frame: CollabFrame, toPeer: number): void;
}

/** The capabilities a guest asked for in `hello` that this host grants it. */
export function grantCapabilities(requested: unknown, canWrite: boolean): ReadonlySet<CollabCapability> {
	const granted = new Set<CollabCapability>();
	if (!Array.isArray(requested)) return granted;
	for (const cap of requested) {
		if (!isCapability(cap)) continue;
		if (cap === "control" && !canWrite) continue;
		granted.add(cap);
	}
	return granted;
}

function modelInfo(model: Model): CollabModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		contextWindow: model.contextWindow ?? undefined,
	};
}

type ControlOp<K extends CollabControlOp["kind"]> = Extract<CollabControlOp, { kind: K }>;
type ControlResult<K extends CollabControlOp["kind"]> = Extract<CollabControlResult, { kind: K }>;
type ControlHandler<K extends CollabControlOp["kind"]> = (
	op: ControlOp<K>,
	session: AgentSession,
) => ControlResult<K> | Promise<ControlResult<K>>;

interface ControlEntry<K extends CollabControlOp["kind"]> {
	/** Mutating entries wait for the host to finish starting. */
	mutates?: true;
	run: ControlHandler<K>;
}

/**
 * Every `control` op this host runs. Keyed by the op union, so an op added to the wire grammar does not compile
 * until it is listed here.
 */
const CONTROL_OPS: { [K in CollabControlOp["kind"]]: ControlEntry<K> } = {
	"list-models": {
		run: async (_op, session) => {
			await session.modelRegistry.awaitBackgroundRefresh();
			const current = session.model;
			return {
				kind: "list-models",
				models: session.getAvailableModels().map(modelInfo),
				...(current ? { current: { provider: current.provider, id: current.id } } : {}),
			};
		},
	},
	"list-thinking-levels": {
		run: (_op, session) => {
			// The selectors omp's own `/effort` picker offers and marks (`showThinkingSelector`): `auto` among them,
			// those above the session's effort ceiling left out, the configured one current (`auto` while it is on).
			const configured = session.configuredThinkingLevel();
			return {
				kind: "list-thinking-levels",
				levels: session.getAvailableEffortSelectors(),
				...(configured ? { current: configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured } : {}),
			};
		},
	},
	"set-model": {
		mutates: true,
		run: async (op, session) => {
			// A model missing from the catalog may still arrive with background discovery, as RPC's set_model waits.
			let model = session
				.getAvailableModels()
				.find(model => model.provider === op.provider && model.id === op.modelId);
			if (!model) {
				await session.modelRegistry.awaitBackgroundRefresh();
				model = session
					.getAvailableModels()
					.find(model => model.provider === op.provider && model.id === op.modelId);
			}
			if (!model) throw new Error(`Model not found: ${op.provider}/${op.modelId}`);
			await session.setModel(model);
			return { kind: "set-model", model: modelInfo(model) };
		},
	},
	"set-thinking-level": {
		mutates: true,
		run: (op, session) => {
			// Only the selectors `/effort` offers: under the session's effort ceiling, `auto` included.
			const level = session.getAvailableEffortSelectors().find(available => available === op.level);
			if (!level) throw new Error(`Thinking level not available for the current model: ${op.level}`);
			session.setThinkingLevel(level);
			return { kind: "set-thinking-level", level };
		},
	},
	"list-commands": {
		run: async (_op, session) => ({
			kind: "list-commands",
			commands: await buildAvailableSlashCommands(session, { readOnly: true }),
		}),
	},
};

/** The `control` op kinds this host runs: the `controlOps` of a welcome that grants `control`. */
export const CONTROL_OP_KINDS = Object.keys(CONTROL_OPS) as CollabControlOp["kind"][];

function isControlOpKind(kind: unknown): kind is CollabControlOp["kind"] {
	return typeof kind === "string" && Object.hasOwn(CONTROL_OPS, kind);
}

export class CollabHostCapabilities {
	readonly #host: CapabilityHost;

	constructor(host: CapabilityHost) {
		this.#host = host;
	}

	/** A control request: answered with `control-reply` once the session method settled. */
	control(frame: Extract<CollabFrame, { t: "control" }>, fromPeer: number): void {
		const { reqId, op } = frame;
		if (typeof reqId !== "number") return;
		const peer = this.#host.peer(fromPeer);
		const reply = (result: { ok: true; result: CollabControlResult } | { ok: false; error: string }) => {
			// A delayed op must not reach a replacement guest after its peer left or a recreated room reused the id.
			if (this.#host.peer(fromPeer) !== peer) return;
			this.#host.send({ t: "control-reply", reqId, ...result }, fromPeer);
		};
		if (!peer?.canWrite) return reply({ ok: false, error: "control is disabled on a read-only link" });
		if (!peer.capabilities.has("control"))
			return reply({ ok: false, error: "control was not granted to this guest" });
		if (typeof op !== "object" || op === null) return reply({ ok: false, error: "control op must be an object" });
		if (!isControlOpKind(op.kind)) {
			return reply({ ok: false, error: `unknown control op: ${JSON.stringify(op.kind)}` });
		}
		// The table is keyed by kind, so the entry at `op.kind` accepts this op and names its result kind.
		const entry = CONTROL_OPS[op.kind] as ControlEntry<CollabControlOp["kind"]>;
		if (entry.mutates && !this.#host.actionsReady()) {
			return reply({ ok: false, error: `${op.kind} is unavailable until the host finishes starting up` });
		}
		Promise.resolve()
			.then(() => entry.run(op, this.#host.ctx.session))
			.then(
				result => reply({ ok: true, result }),
				(error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
			);
	}
}
