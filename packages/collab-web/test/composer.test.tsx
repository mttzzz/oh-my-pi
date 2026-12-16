import { expect, it } from "bun:test";
import type { HostFrame, SessionState } from "@oh-my-pi/pi-wire";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer, type ComposerProps, shouldSubmitOnEnter } from "../src/components/shell/Composer";
import { COLLAB_PROTO } from "../src/lib/link";
import { guestClient, TIMESTAMP } from "./helpers/Ucollabweb1";

type ComposerOverrides = Partial<Pick<ComposerProps, "working" | "queuedMessageCount" | "queuedMessages">>;

function renderMarkup(
	client: ComposerProps["client"],
	uiRequest: ComposerProps["uiRequest"],
	overrides: ComposerOverrides = {},
): string {
	return renderToStaticMarkup(
		<Composer
			client={client}
			phase="live"
			readOnly={false}
			uiRequest={uiRequest}
			working
			queuedMessageCount={0}
			{...overrides}
		/>,
	);
}

function render(uiRequest: ComposerProps["uiRequest"], overrides: ComposerOverrides = {}): string {
	return renderMarkup(guestClient(), uiRequest, overrides);
}

it("offers host choices and their descriptions to mobile guests", () => {
	const html = render({
		reqId: 1,
		kind: "select",
		title: "Continue?",
		options: ["Yes", { label: "No", description: "Stop here" }],
	});
	for (const label of ["Continue?", "Yes", "Stop here"]) expect(html).toContain(label);
});

/** Each option row's marker, in order ("" for a row without one). */
function markers(html: string): string[] {
	return [...html.matchAll(/<span class="sh-ask-option-marker">([^<]*)<\/span>/g)].map(match => match[1]!);
}

it("fills the radio row the host preselected, as the terminal does", () => {
	const html = render({
		reqId: 3,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "C"],
		initialIndex: 1,
		selectionMarker: "radio",
	});
	expect(markers(html)).toEqual(["○", "◉", "○"]);
	expect(html.match(/sh-ask-option-checked/g)?.length).toBe(1);
});

it("leaves action rows after markableCount without a marker", () => {
	const radio = render({
		reqId: 4,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "Other (type your own)", "Discuss in chat"],
		initialIndex: 0,
		selectionMarker: "radio",
		markableCount: 2,
	});
	expect(markers(radio)).toEqual(["◉", "○", "", ""]);
	const checkbox = render({
		reqId: 5,
		kind: "select",
		title: "Pick some",
		options: ["A", "B", "Next"],
		selectionMarker: "checkbox",
		checkedIndices: [1],
		markableCount: 2,
	});
	expect(markers(checkbox)).toEqual(["☐", "☑", ""]);
});

it("preserves a whitespace-only host editor draft and keeps submit enabled", () => {
	const html = render({ reqId: 2, kind: "editor", title: "Other", prefill: "   " });
	expect(html).toContain("Other");
	expect(html).toContain(">   </textarea>");
	expect(html).toContain("Submit");
	let enabled = false;
	new HTMLRewriter()
		.on('button[title="submit response"]:not([disabled])', {
			element() {
				enabled = true;
			},
		})
		.transform(html);
	expect(enabled).toBe(true);
});

it.each([
	["Enter", false, false, false, true],
	["Enter", true, false, false, false],
	["Enter", false, true, false, false],
	["Enter", false, false, true, false],
	["a", false, false, false, false],
])("submits %s with Shift=%s, native IME=%s, WebKit IME=%s: %s", (key, shiftKey, isComposing, webkit, submit) => {
	const event = { key, shiftKey, nativeEvent: { isComposing } } as KeyboardEvent<HTMLTextAreaElement>;
	expect(shouldSubmitOnEnter(event, webkit)).toBe(submit);
});

it("lists queued steering and follow-up messages and marks the steering input the agent took", () => {
	const html = render(null, {
		working: false,
		queuedMessageCount: 3,
		queuedMessages: {
			steering: ["use bun, not npm", "also check the lint"],
			followUp: ["then run the tests"],
			liveSteered: 1,
		},
	});
	for (const text of [
		"Steering · 2",
		"Follow-up · 1",
		"use bun, not npm",
		"also check the lint",
		"then run the tests",
	]) {
		expect(html).toContain(text);
	}
	const items = [...html.matchAll(/<li class="([^"]*)"><span class="sh-queue-text"[^>]*>([^<]*)<\/span>/g)].map(
		([, className, text]) => ({ text, steered: className!.includes("sh-queue-item-steered") }),
	);
	expect(items).toEqual([
		{ text: "use bun, not npm", steered: true },
		{ text: "also check the lint", steered: false },
		{ text: "then run the tests", steered: false },
	]);
	expect(html.match(/class="sh-queue-tag"/g)?.length).toBe(1);
	expect(html).not.toContain('class="sh-queued"');
});

it("shows, updates, and clears the queue as state frames arrive", () => {
	const host = guestClient();
	const fromHost = (): string => {
		const state = host.getSnapshot().state;
		return renderMarkup(host, null, {
			working: state?.isStreaming ?? false,
			queuedMessageCount: state?.queuedMessageCount ?? 0,
			queuedMessages: state?.queuedMessages,
		});
	};
	const stateFrame = (queuedMessageCount: number, queuedMessages?: SessionState["queuedMessages"]): HostFrame => ({
		t: "state",
		state: {
			isStreaming: true,
			queuedMessageCount,
			...(queuedMessages ? { queuedMessages } : {}),
			cwd: "/work",
			participants: [],
		},
	});
	host.applyFrameForTest({
		t: "welcome",
		proto: COLLAB_PROTO,
		agents: [],
		entryCount: 0,
		header: { type: "session", id: "s1", timestamp: TIMESTAMP, cwd: "/work" },
		state: {
			isStreaming: true,
			queuedMessageCount: 1,
			queuedMessages: { steering: ["first"], followUp: [], liveSteered: 0 },
			cwd: "/work",
			participants: [],
		},
	});
	expect(fromHost()).toContain("first");
	host.applyFrameForTest(stateFrame(2, { steering: [], followUp: ["later"], liveSteered: 0 }));
	let html = fromHost();
	expect(html).not.toContain("first");
	expect(html).toContain("Follow-up · 1");
	expect(html).toContain("later");
	host.applyFrameForTest(stateFrame(0, { steering: [], followUp: [], liveSteered: 0 }));
	html = fromHost();
	expect(html).not.toContain("later");
	expect(html).not.toContain("sh-queue");
});

it("keeps the count pill for hosts that do not send queued texts", () => {
	const html = render(null, { working: true, queuedMessageCount: 2 });
	expect(html).toContain('class="sh-queued"');
	expect(html).toContain("×2");
	expect(html).not.toContain('class="sh-queue"');
});
