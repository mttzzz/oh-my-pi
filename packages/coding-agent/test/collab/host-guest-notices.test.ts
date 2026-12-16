/**
 * Contract: a guest sees the warning the host terminal draws when a retry fallback switches the host's model, as the
 * same text. No wire event carries `retry_fallback_applied`, so the host sends that text to guests as a `warning`
 * notice without a source, which a guest draws as the host does. The session never gets the notice: the host
 * terminal would draw the warning a second time. The terminal draws nothing for `retry_fallback_succeeded`, so
 * guests are told nothing for it. A host relay reconnect reaches each guest that joins within a minute of it, once,
 * as a `collab` notice; the reconnect dropped every guest and the room is empty when it happens.
 */
import { afterEach, expect, it, setSystemTime } from "bun:test";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { instrumentRelay, waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	setSystemTime();
	await cleanupCollab();
});

/** The notices a guest was sent besides the room's own (`collab`) and the test's closing one. */
const fallbackNotices = (frames: CollabFrame[]) =>
	frames.flatMap(frame =>
		frame.t === "event" &&
		frame.event.type === "notice" &&
		frame.event.source !== "collab" &&
		frame.event.source !== "test"
			? [frame.event]
			: [],
	);
const welcomed = (frames: CollabFrame[]) => frames.some(frame => frame.t === "welcome");
const closed = (frames: CollabFrame[]) =>
	frames.some(frame => frame.t === "event" && frame.event.type === "notice" && frame.event.source === "test");
const RECONNECTED = "collab: Collab relay reconnected";
/** The notices a guest was sent, as `source: text`. */
const notices = (frames: CollabFrame[]) =>
	frames.flatMap(frame =>
		frame.t === "event" && frame.event.type === "notice" ? [`${frame.event.source}: ${frame.event.message}`] : [],
	);
/** A guest's join notice follows its welcome (and anything the host sends right behind it) on the same queue. */
const joined = (frames: CollabFrame[], name: string) =>
	notices(frames).filter(notice => notice.includes(`${name} joined the collab session`)).length;

it("tells every guest what the host terminal says when a retry fallback switches models, and nothing when it succeeds", async () => {
	installInMemoryRelay();
	const { ctx, seen, emit } = hostFixture();
	const { join } = await startHost(ctx);
	const phone = join("phone");
	const laptop = join("laptop");
	await waitFor(() => welcomed(phone.frames) && welcomed(laptop.frames), "the guests were not welcomed");

	emit({
		type: "retry_fallback_applied",
		from: "anthropic/claude-sonnet-4-5",
		to: "openai/gpt-4o",
		role: "default",
		reason: "Request failed: 503 overloaded\n\u001b[31mtry later\u001b[0m",
	});
	emit({ type: "retry_fallback_succeeded", model: "openai/gpt-4o", role: "default" });
	// A guest gets frames in the order they were sent: once this one is there, anything sent for the events above is.
	ctx.session.emitNotice("info", "end of the fallback events", "test");
	await waitFor(() => closed(phone.frames) && closed(laptop.frames), "a guest did not get the closing notice");

	// The reason is the sanitized one-line preview the terminal draws, not the raw provider text.
	const warning = {
		type: "notice",
		level: "warning",
		message: "Fallback: anthropic/claude-sonnet-4-5 -> openai/gpt-4o\nRequest failed: 503 overloaded try later",
	} as const;
	expect(fallbackNotices(phone.frames)).toStrictEqual([warning]);
	expect(fallbackNotices(laptop.frames)).toStrictEqual([warning]);
	expect(seen.notices.filter(notice => notice.includes("Fallback"))).toEqual([]);
}, 20_000);

it("tells a guest that joins after the relay connection came back, once", async () => {
	const probe = instrumentRelay(installInMemoryRelay(), { throttle: false });
	const { ctx, seen } = hostFixture();
	const { host, join } = await startHost(ctx);

	const early = join("early");
	await waitFor(() => joined(early.frames, "early") === 1, "the first guest was not welcomed");
	expect(notices(early.frames)).not.toContain(RECONNECTED);
	early.socket.close();

	// The relay destroys the room with the host's connection; the host comes back into a fresh, empty one.
	probe.hostSocket().close();
	await waitFor(() => !host.relayConnected, "the host did not see the relay disconnect");
	await waitFor(() => host.relayConnected, "the host did not reconnect to the relay", 8_000);

	const late = join("late");
	await waitFor(() => joined(late.frames, "late") === 1, "the guest that joined after the reconnect was not welcomed");
	expect(notices(late.frames).filter(notice => notice === RECONNECTED)).toHaveLength(1);

	// A guest that says hello again inside the room is resyncing, not rejoining: it is not told twice.
	late.socket.send({ t: "hello", proto: COLLAB_PROTO, name: "late" });
	await waitFor(() => joined(late.frames, "late") === 2, "the resyncing guest was not welcomed again");
	expect(notices(late.frames).filter(notice => notice === RECONNECTED)).toHaveLength(1);

	// Well after the reconnect a new guest has nothing to hear of it.
	setSystemTime(new Date(Date.now() + 61_000));
	const stale = join("stale");
	await waitFor(() => joined(stale.frames, "stale") === 1, "the guest that joined long after was not welcomed");
	expect(notices(stale.frames)).not.toContain(RECONNECTED);
	// Not through `session.emitNotice`, which would draw it in the host terminal next to its own status line.
	expect(seen.notices.filter(notice => notice.includes("relay reconnected"))).toEqual([]);
}, 20_000);
