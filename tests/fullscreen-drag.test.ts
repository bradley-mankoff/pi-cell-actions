/**
 * Wrapped text copies whole from pi 1.11.0's fullscreen screen.
 *
 * Drives pi's real `TuiAltScreen` with a stand-in terminal and simulated SGR
 * mouse drags, then reads the copy back through pi's own
 * `getActiveSelectionText`. Six drags check that text the screen wrapped —
 * a paragraph, a list item, a code line, one table cell, two cells, and a
 * drag from a paragraph through a table — copies with no line break at a
 * wrap. The remaining tests break the record of drawn lines on purpose:
 * highlighting and copying then give exactly one pi notification, write no
 * warning to the console, and pi's own copy still works; a reload does not
 * repeat the notification. They run last because a layer that fails is
 * dropped for the rest of the process.
 */

import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fromRoot = (path: string) => pathToFileURL(join(root, path)).href;

const tui = await import(fromRoot("node_modules/@earendil-works/pi-tui/dist/index.js"));
const pca = await import(fromRoot("node_modules/@earendil-works/pi-coding-agent/dist/index.js"));
pca.initTheme?.("dark");

// A failing patch layer must never write to the console: pi's screen is up.
const warnings: string[] = [];
const realWarn = console.warn;
console.warn = (...args: unknown[]) => {
	warnings.push(args.map(String).join(" "));
};

// A just-enough pi: `on` records the handlers the add-on registers, every
// other method is a no-op. Notifications and the theme are the stand-ins
// the session-start scenario below needs.
function fakePi() {
	const handlers = new Map<string, ((event: never, ctx: never) => void)[]>();
	const api = new Proxy(
		{},
		{
			get: (_target, prop) => {
				if (prop === "on") {
					return (event: string, handler: (event: never, ctx: never) => void) => {
						const list = handlers.get(event) ?? [];
						list.push(handler);
						handlers.set(event, list);
					};
				}
				return () => undefined;
			},
		},
	);
	return { api, handlers };
}

const notifications: { message: string; type: string | undefined }[] = [];
const fakeUi = {
	notify: (message: string, type?: string) => {
		notifications.push({ message, type });
	},
	// Unstyled text is enough: the theme only styles the hover chip here.
	theme: {
		style: (text: string) => text,
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		dim: (text: string) => text,
	},
};

function startSession(handlers: ReturnType<typeof fakePi>["handlers"], reason: string): void {
	for (const handler of handlers.get("session_start") ?? []) {
		handler({ type: "session_start", reason } as never, { hasUI: true, ui: fakeUi, cwd: root } as never);
	}
}

const extension = (await import(fromRoot("cell-actions/index.ts"))).default;
const first = fakePi();
extension(first.api);
startSession(first.handlers, "startup");

// A stand-in terminal: it keeps pi's input handler and swallows every write.
let input: (data: string) => void;
const base: Record<string, unknown> = {
	columns: 60,
	rows: 40,
	kittyProtocolActive: false,
	start(i: (data: string) => void) {
		input = i;
	},
	write() {},
	drainInput: async () => {},
};
const term = new Proxy(base, {
	get: (target, key) => (key in target ? target[key] : () => undefined),
	has: () => true,
});
const screen = new tui.TuiAltScreen(term, false, undefined, { copyOnSelect: false });

const text =
	"Intro paragraph that is long enough to wrap over more than one row on this narrow screen.\n\n" +
	"- a list item that is also long enough to wrap over more than one row here\n\n" +
	"```sh\necho a very long command line that wraps because it is longer than forty columns wide\n```\n\n" +
	"| Name | Meaning |\n| --- | --- |\n| alpha | the first entry has a long explanation that wraps over several drawn lines in its cell |\n| beta | short |\n\n" +
	"Closing paragraph that is also long enough to wrap over more than one row of the screen.\n";
const chat = new tui.Container();
chat.addChild(new pca.AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" }));
const doc = new tui.Container();
doc.addChild(chat);
const scrollView = new tui.ScrollView(doc);
screen.setLayoutRoot(scrollView);
screen.start();

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
screen.requestRender(true);
await wait(80);

const rows: string[] = (screen.previousScreen ?? []).map((line: string) =>
	line.replace(/\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07/g, ""),
);
const at = (needle: string) => {
	const y = rows.findIndex((row) => row.includes(needle));
	assert.notEqual(y, -1, `screen shows ${JSON.stringify(needle)}`);
	return { y, x: rows[y].indexOf(needle) };
};
const endOfRow = (y: number) => ({ y, x: rows[y].replace(/\s+$/, "").length - 1 });
const mouse = (button: number, point: { x: number; y: number }, release = false) => {
	input(`\x1b[<${button};${point.x + 1};${point.y + 1}${release ? "m" : "M"}`);
};

/** One mouse drag: press, move to the end, release; the copy pi would paste. */
async function drag(from: { x: number; y: number }, to: { x: number; y: number }): Promise<string> {
	mouse(0, from);
	mouse(32, { x: from.x + 1, y: from.y });
	mouse(32, to);
	await wait(80);
	mouse(0, to, true);
	await wait(80);
	const copy: string = screen.getActiveSelectionText();
	// Keep the next press from counting as a click on this drag's selection.
	await wait(700);
	return copy;
}

const firstInCell = at("the first");
const intro = at("Intro");

test("a wrapped paragraph copies as one line", async () => {
	assert.equal(
		await drag(intro, endOfRow(intro.y + 1)),
		"Intro paragraph that is long enough to wrap over more than one row on this narrow screen.",
	);
});

test("a wrapped list item copies as one line", async () => {
	const listItem = at("- a list");
	assert.equal(
		await drag(listItem, endOfRow(listItem.y + 1)),
		"- a list item that is also long enough to wrap over more than one row here",
	);
});

test("a wrapped code line copies whole, with no line number or gutter", async () => {
	const code = at("echo");
	assert.equal(
		await drag(code, endOfRow(code.y + 1)),
		"echo a very long command line that wraps because it is longer than forty columns wide",
	);
});

test("a drag inside one table cell copies the cell text as one line", async () => {
	// The cell's last word, so the drag ends on the cell's last drawn line.
	const lastWord = at("cell");
	assert.equal(
		await drag(firstInCell, { x: lastWord.x + "cell".length - 1, y: lastWord.y }),
		"the first entry has a long explanation that wraps over several drawn lines in its cell",
	);
});

test("a drag across two cells copies each cell whole", async () => {
	assert.equal(
		await drag(at("alpha"), { x: firstInCell.x + 5, y: firstInCell.y }),
		"alpha\tthe first entry has a long explanation that wraps over several drawn lines in its cell",
	);
});

test("a drag from a paragraph through a table copies every wrapped line whole", async () => {
	const closing = at("Closing");
	assert.equal(
		await drag(intro, endOfRow(closing.y + 1)),
		"Intro paragraph that is long enough to wrap over more than one row on this narrow screen.\n\n" +
			"- a list item that is also long enough to wrap over more than one row here\n\n" +
			"echo a very long command line that wraps because it is longer than forty columns wide\n\n" +
			"Name\tMeaning\nalpha\tthe first entry has a long explanation that wraps over several drawn lines in its cell\nbeta\tshort\n\n" +
			"Closing paragraph that is also long enough to wrap over more than one row of the screen.",
	);
});

// Break the record of drawn lines: it now has the joined lines but none of
// the parts that say which child drew each line, so reading it throws.
function breakRecord(): void {
	const record = doc.childLines;
	record.lines = record.joinLines();
}

// Highlighting redraws the selection; copying asks for the selection text.
// Both must survive the broken record through pi's own behaviour.
async function highlightAndCopy(): Promise<string> {
	screen.requestRender(true);
	await wait(200);
	const copy: string = screen.getActiveSelectionText();
	await wait(200);
	return copy;
}

describe("with a broken record of drawn lines", () => {
	let copy: string;
	before(async () => {
		breakRecord();
		copy = await highlightAndCopy();
	});

	test("highlighting and copying give one notification that names the copying failure", () => {
		assert.equal(notifications.length, 1);
		assert.match(notifications[0].message, /^Copying wrapped lines whole is off:/);
	});

	test("no warning is written to the console", () => {
		assert.deepEqual(warnings, []);
	});

	test("pi's own copy still works from the drawn rows", () => {
		assert.match(copy, /one row on this narrow screen\./);
	});
});

// Follows the suite above: it needs that session's notification already shown.
test("a reload does not repeat the notification", async () => {
	const reloaded = fakePi();
	extension(reloaded.api);
	startSession(reloaded.handlers, "reload");
	breakRecord();
	await highlightAndCopy();
	assert.equal(notifications.length, 1);
	assert.deepEqual(warnings, [], "no warning is written to the console after a reload");
});

after(() => {
	console.warn = realWarn;
	screen.stop();
});
