/**
 * cell-actions — hover a transcript cell in fullscreen mode to show a `⋯` button in its
 * top-right corner; click the button to open an action menu for that cell.
 *
 * pi has no decorator API for built-in transcript components, so this patches `render` and
 * `handleMouse` on the exported component prototypes. pi-tui has no enter/leave events
 * either: hover is resolved per `move` event by patching `TuiAltScreen.dispatchMouseToLayout`,
 * which clears the claim before dispatch and reads it afterwards. Cells are dispatched
 * outer-first but their wrappers claim after the inner dispatch returns, so the innermost
 * cell under the pointer wins. Mouse input only reaches components in fullscreen mode, so in
 * regular mode nothing is ever hovered and the patches are inert.
 *
 * The `render` layer must be outermost: other extensions layer on the same prototypes (e.g.
 * tool-display boxes user messages, rebuilding the body itself and caching the result), and
 * a layer beneath them is skipped or cached. So it uses pi-patch order `RENDER_ORDER`.
 *
 * The look follows herdr's tab bar (see custom-tui/chips.ts): the button is a muted chip while the cell
 * is hovered and turns into the solid accent chip under the pointer; the menu is a strip of
 * chips with an accent rule beneath. Actions per cell kind live in actions.ts. Top-level code
 * fences and tables in assistant messages become their own `CodeBlock` and `TableBlock` cells
 * (code-blocks.ts, tables.ts); shell code blocks can also run (run.ts), and a drag that starts
 * in a table cell selects within its column (table-selection.ts). Components that register a
 * selection source copy their source text instead of the rows drawn (selection-source.ts). Other
 * extensions add cells of their own through registry.ts, the same way the built-ins are added.
 */

import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	AssistantMessageComponent,
	CustomMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, compositeTuiLine, Markdown, TuiAltScreen, type TuiMouseEvent, visibleWidth } from "@earendil-works/pi-tui";
import { componentHandleMouse, componentRender, layoutMouseDispatch, patch } from "../lib/pi-patcher/index.ts";
import { type CellKind, cellActions, type RunAction } from "./actions.ts";
import { CodeBlock, installCodeBlockSplit } from "./code-blocks.ts";
import { ActionStrip } from "../lib/custom-tui/action-strip.ts";
import { registerRun } from "./run.ts";
import { copyMarkdown, logicalLineUnit, logicalText } from "./markdown-source.ts";
import { installSelectionSource, noteDecorated, registerColumnsSource, registerSelectionSource, resetCopyFailureNotice } from "./selection-source.ts";
import { setSettingsCwd } from "./settings.ts";
import { copyRows, layRows, placeByText } from "./source-text.ts";
import { installTableSelection } from "./table-selection.ts";
import { TableBlock } from "./tables.ts";
import { type CellAction, type CellType, onCellRegistered, registerCell } from "./registry.ts";
import { activeChip, inactiveChip } from "../lib/custom-tui/chips.ts";
import { BUTTON_TEXT, BUTTON_WIDTH } from "./style.ts";


/** Outside every other `render` layer, so the button lands on the final output. */
const RENDER_ORDER = 100;
const OWNER = "cell-actions";

interface State {
	ui: ExtensionUIContext | undefined;
	/** Cell currently showing the button. */
	hovered: Component | undefined;
	/** Innermost cell that saw the move event being dispatched. */
	claimed: Component | undefined;
	/** Whether the pointer is on the hovered cell's button, or its menu is open. */
	buttonHot: boolean;
	claimedHot: boolean;
	closeMenu: (() => void) | undefined;
}

/**
 * On globalThis because pi-patch layers are process-wide: every module copy (after `/reload`,
 * or loaded by an in-process child session) re-registers them, and they must all read the
 * one UI session's state rather than a copy that never saw `session_start`.
 */
const STATE = Symbol.for("pi-cell-actions/state");
const state: State = ((globalThis as typeof globalThis & { [STATE]?: State })[STATE] ??= {
	ui: undefined as ExtensionUIContext | undefined,
	/** Cell currently showing the button. */
	hovered: undefined as Component | undefined,
	/** Innermost cell that saw the move event being dispatched. */
	claimed: undefined as Component | undefined,
	/** Whether the pointer is on the hovered cell's button, or its menu is open. */
	buttonHot: false,
	claimedHot: false,
	closeMenu: undefined as (() => void) | undefined,
});


function withButton(cell: Component, lines: string[], width: number): string[] {
	if (state.hovered !== cell || lines.length === 0 || width <= BUTTON_WIDTH || !state.ui) return lines;
	const out = lines.slice();
	const chip = state.buttonHot || state.closeMenu ? activeChip : inactiveChip;
	const button = chip(state.ui.theme, BUTTON_TEXT);
	out[0] = compositeTuiLine(lines[0], button, width - BUTTON_WIDTH, BUTTON_WIDTH, width);
	noteDecorated(out, lines);
	return out;
}

function patchCell(proto: object, type: CellType): void {
	patch(componentRender(proto), {
		owner: OWNER,
		order: RENDER_ORDER,
		around(next, width) {
			return withButton(this, next(width), width);
		},
	});
	patch(componentHandleMouse(proto), {
		owner: OWNER,
		around(next, event) {
			const onButton = event.y === 0 && event.x >= event.width - BUTTON_WIDTH;
			if (event.type === "click" && event.button === "left" && state.hovered === this && onButton) {
				openMenu(type, this, event);
				return { handled: true };
			}
			const result = next(event);
			if (event.type === "move" && !state.claimed) {
				state.claimed = this;
				state.claimedHot = onButton;
			}
			return result;
		},
	});
}

function patchHoverTracking(): void {
	patch(layoutMouseDispatch, {
		owner: OWNER,
		around(next, event) {
			if (event.type === "press") state.closeMenu?.();
			// An open menu pins the button to its cell.
			if (event.type !== "move" || state.closeMenu) return next(event);

			state.claimed = undefined;
			state.claimedHot = false;
			const result = next(event);
			if (state.claimed !== state.hovered || state.claimedHot !== state.buttonHot) {
				state.hovered = state.claimed;
				state.buttonHot = state.claimedHot;
				this.requestRender();
			}
			state.claimed = undefined;
			return result;
		},
	});
}

/** Widest chrome before a user message's text that its selection source skips. */
const USER_CHROME = 8;

/** Where each row of a user message's output shows its text, per output; see `placeByText`. */
const userPlacesCache = new WeakMap<readonly string[], ReturnType<typeof placeByText>>();

function userPlaces(cell: UserMessageComponent, rendered: readonly string[]): ReturnType<typeof placeByText> {
	if (userPlacesCache.has(rendered)) return userPlacesCache.get(rendered);
	const markdown = cell.children.find((child) => child instanceof Markdown);
	const text = markdown && logicalText(markdown);
	const places = text === undefined ? undefined : placeByText(rendered, text, USER_CHROME, logicalLineUnit);
	userPlacesCache.set(rendered, places);
	return places;
}

/** Rows the action strip takes: chips, then the rule. */
const MENU_HEIGHT = 2;

function openMenu({ kind, actions: actionsOf, menu }: CellType, cell: Component, event: TuiMouseEvent): void {
	const ui = state.ui;
	if (!ui || state.closeMenu) return;
	const actions = actionsOf(cell);
	if (actions.length === 0) {
		ui.notify(`No actions for this ${kind} cell`, "info");
		return;
	}
	const cellRight = event.screenX - event.x + event.width;
	const row = menu === "above" && event.screenY >= MENU_HEIGHT ? event.screenY - MENU_HEIGHT : event.screenY + 1;
	let strip: ActionStrip<CellAction> | undefined;
	let flash = (message: string) => ui.notify(message, "info");

	void ui
		.custom<CellAction | undefined>(
			(tui, theme, _keybindings, done) => {
				if (tui instanceof TuiAltScreen) flash = (message) => tui.flash(message);
				state.closeMenu = () => done(undefined);
				strip = new ActionStrip(actions, `${kind} cell`, theme, done);
				return strip;
			},
			{
				overlay: true,
				overlayOptions: () => ({
					width: strip?.width ?? 1,
					row,
					col: Math.max(0, cellRight - (strip?.width ?? 1)),
				}),
			},
		)
		.finally(() => {
			state.closeMenu = undefined;
			state.buttonHot = false;
		})
		.then((action) => action?.run())
		.then(
			(message) => message && flash(message),
			(error: unknown) => ui.notify(error instanceof Error ? error.message : String(error), "error"),
		);
}

function builtIn(kind: CellKind, runAction?: RunAction): CellType {
	return { kind, actions: (cell) => cellActions(kind, cell, runAction) };
}

export default function (pi: ExtensionAPI) {
	registerCell(UserMessageComponent.prototype, builtIn("user"));
	registerCell(AssistantMessageComponent.prototype, builtIn("assistant"));
	registerCell(ToolExecutionComponent.prototype, builtIn("tool"));
	registerCell(CustomMessageComponent.prototype, builtIn("custom"));
	registerCell(CodeBlock.prototype, builtIn("code", registerRun(pi)));
	registerCell(TableBlock.prototype, builtIn("table"));
	onCellRegistered(patchCell);
	installCodeBlockSplit(() => state.ui?.theme);
	patchHoverTracking();
	installTableSelection();
	registerSelectionSource(Markdown.prototype, copyMarkdown);
	// When nothing redraws a user message its Markdown child answers; when something does
	// (tool-display's bar and marker), its rows are matched against the Markdown's logical lines.
	registerSelectionSource(UserMessageComponent.prototype, (cell, lines, rendered) => {
		const places = userPlaces(cell, rendered);
		return places && copyRows(layRows(rendered, places), lines, "rendered");
	});
	// A redrawn row's content starts where its text was found, after the bar and marker. A row
	// with no text (a bar alone) has none.
	registerColumnsSource(UserMessageComponent.prototype, (cell, line, rendered) => {
		const places = userPlaces(cell, rendered);
		if (!places) return undefined;
		const place = places[line];
		return place ? { first: place.col, end: Math.max(place.col, visibleWidth(rendered[line] ?? "")) } : { first: 0, end: 0 };
	});
	installSelectionSource((message) => state.ui?.notify(message, "warning"));

	// `state` is module-wide, but in-process sessions without a UI (pi-subagents' children) load
	// this extension too; their start and shutdown must leave the UI session's state alone.
	pi.on("session_start", (event, ctx) => {
		if (!ctx.hasUI) return;
		state.ui = ctx.ui;
		setSettingsCwd(ctx.cwd);
		// One copying-failure notification per session; a reload is the same session.
		if (event.reason !== "reload") resetCopyFailureNotice();
	});
	pi.on("session_shutdown", (_event, ctx) => {
		if (!ctx.hasUI) return;
		state.closeMenu?.();
		state.ui = undefined;
		state.hovered = undefined;
	});
}
