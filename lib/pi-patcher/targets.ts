/**
 * Every pi internal that extensions patch, in one place.
 *
 * When a pi upgrade moves a method, fix its entry here; `npm run check:patches` lists the
 * entries that no longer resolve. Each entry notes the private state its layers rely on,
 * which the check cannot see, and who layers on it.
 *
 * Static targets are constants. Targets on a live object (the TUI, its terminal, a
 * component prototype another extension registers) are functions of that object.
 */

import { AgentSession, AssistantMessageComponent, InteractiveMode, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { Component, Container, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { Image, TuiAltScreen } from "@earendil-works/pi-tui";
import { type Target, target } from "./patch.ts";

// ── pi-coding-agent ──────────────────────────────────────────────────────────

/** The private `AssistantMessageComponent` state that `updateContent` layers read. */
export interface AssistantInternals {
	/** Holds one child per content block; assistant text is a direct `Markdown` child. */
	contentContainer: Container;
	isStreaming: boolean;
}

/**
 * Rebuilds an assistant message's children from its content. Layers call `next` first, then
 * rewrite `contentContainer.children`. Their post-`next` work runs innermost first:
 * - `cell-actions.code-blocks` (order -10) splits code fences and tables out of the Markdown;
 * - `mermaid` (order 0) then splits mermaid fences out of what is left.
 */
export const assistantUpdateContent = target<AssistantInternals, [message: unknown, isStreaming?: boolean], void>({
	id: "AssistantMessageComponent.updateContent",
	host: () => AssistantMessageComponent.prototype,
	key: "updateContent",
});

/**
 * Draws a user message. `tool-display.user-box` (order 0) boxes and caches it;
 * `cell-actions` (order 100) composites its button on top, so it must stay outermost.
 */
export const userMessageRender = target<Component, [width: number], string[]>({
	id: "UserMessageComponent.render",
	host: () => UserMessageComponent.prototype,
	key: "render",
});

/**
 * Builds the title of a tool that has no `renderCall`, from `this.toolName`.
 * `tool-display.fallback-title` swaps in a readable name for the duration of the call.
 */
export const toolCallFallback = target<{ toolName: string }, [], unknown>({
	id: "ToolExecutionComponent.createCallFallback",
	host: () => ToolExecutionComponent.prototype,
	key: "createCallFallback",
});

/** The system-prompt options `AgentSession` keeps privately. */
export interface PromptOptions {
	customPrompt?: string;
	forceSystemPrompt?: string;
}

/** The system message `_preparePromptAndToolLoadout` returns: what pi persists and sends. */
export interface SystemMessageUpdate {
	role: "system";
	content: string;
	sections?: Record<string, string | null>;
	timestamp: number;
}

/** The private `AgentSession` state that prompt layers read. */
export interface SessionInternals {
	agent: { state: { messages: unknown[] } };
	_runSystemPromptOptions?: PromptOptions;
	_baseSystemPromptOptions: PromptOptions;
}

/**
 * Diffs the built prompt sections against the transcript and returns the system message
 * update, or undefined when nothing changed. `pi-identity` rewrites the `preamble` section.
 */
export const sessionPreparePrompt = target<SessionInternals, [options: PromptOptions, messages?: unknown[]], SystemMessageUpdate | undefined>({
	id: "AgentSession._preparePromptAndToolLoadout",
	host: () => AgentSession.prototype,
	key: "_preparePromptAndToolLoadout",
});

/** Getter behind `ctx.getSystemPrompt()`, rendered from options. `pi-identity` swaps its preamble. */
export const sessionSystemPrompt = target<SessionInternals, [], string>({
	id: "AgentSession.systemPrompt (getter)",
	host: () => AgentSession.prototype,
	key: "systemPrompt",
	accessor: "get",
});

/** The private `InteractiveMode` state that `init` layers read. */
export interface InteractiveInternals {
	editorContainer: Container;
	footerContainer: Container;
	editor: Component;
	footer: Component;
	ui: { requestRender(): void };
}

/**
 * Starts the interactive UI and paints its first frame before extensions bind.
 * `input-revamp.early-mount` empties the editor and footer slots around it.
 */
export const interactiveInit = target<InteractiveInternals, [], Promise<void>>({
	id: "InteractiveMode.init",
	host: () => InteractiveMode.prototype,
	key: "init",
});

// ── pi-tui ───────────────────────────────────────────────────────────────────

/** pi-tui's unexported `TuiBase`, the parent of `TuiAltScreen`. */
const tuiBase = () => Object.getPrototypeOf(TuiAltScreen.prototype) as object;

/**
 * Routes every pointer event no press has captured to the overlays. Only fullscreen mode
 * receives mouse input. `tui.pointer` (packages/custom-tui/pointer.ts) reports moves and presses to its listeners.
 */
export const overlayMouseDispatch = target<unknown, [event: TuiMouseEvent], unknown>({
	id: "TuiBase.dispatchMouseToOverlay",
	host: tuiBase,
	key: "dispatchMouseToOverlay",
});

/** Paints one overlay row over a base line. `tui.glass` (packages/custom-tui/glass.ts) blends rows marked as glass. */
export const overlayComposite = target<unknown, [baseLine: string, overlayLine: string, startCol: number, overlayWidth: number, totalWidth: number], string>({
	id: "TuiBase.compositeLineAt",
	host: tuiBase,
	key: "compositeLineAt",
});

/**
 * Dispatches a mouse event to the transcript layout. `cell-actions` resolves hover around it:
 * cells claim the move while it runs, and the innermost claim wins. Needs `requestRender`.
 */
export const layoutMouseDispatch = target<{ requestRender(): void }, [event: TuiMouseEvent], unknown>({
	id: "TuiAltScreen.dispatchMouseToLayout",
	host: () => TuiAltScreen.prototype,
	key: "dispatchMouseToLayout",
});

/**
 * The parts of the live TUI that `live-glyphs` reads: `mode`, `terminal` and `requestRender` are
 * public; `stopped` is protected on `TuiBase`; the rest are private on `TuiAltScreen`.
 */
export interface LineResetsInternals {
	mode: string;
	stopped: boolean;
	terminal: { columns: number; rows: number; write(data: string): void };
	requestRender(): void;
	/** Fullscreen only: false once the exit transcript is being written. */
	altScreenActive?: boolean;
	/** Fullscreen only: defined while the user drags a selection. */
	getSelectionBounds?(): unknown;
	/** Fullscreen only: defined while the search bar is open. */
	activeSearch?: unknown;
}

/**
 * Finishes a frame's lines just before the diff (protected on `TuiBase`), and the exit
 * transcript. `live-glyphs` strips its markers here and records where they land on screen.
 */
export const tuiApplyLineResets = target<LineResetsInternals, [lines: string[]], string[]>({
	id: "TuiBase.applyLineResets",
	host: tuiBase,
	key: "applyLineResets",
});

/** A point of pi's fullscreen selection, in screen or scroll-content coordinates. */
export interface SelectionPoint {
	row: number;
	col: number;
	boundary?: boolean;
	/** Set when the point is in a scroll view's content coordinates. */
	scrollView?: object;
}

export interface SelectionBounds {
	start: SelectionPoint;
	end: SelectionPoint;
}

/** A box of pi's private layout frame; scroll views keep their rendered content lines. */
export interface LayoutBoxInternals {
	component: Component;
	children: LayoutBoxInternals[];
	scrollView?: object;
	scrollContentLines?: readonly string[];
}

/**
 * A `Container`'s private record of its last render: each child and the lines it gave. The
 * container's own output is `lines`, the parts joined in order. `cell-actions.selection-source`
 * walks it to find the component behind a content row.
 */
export interface ContainerInternals {
	childLines?: SplitChildLines | JoinedChildLines;
}

/** The record up to pi 1.10: each child and the lines it gave, and those lines joined. */
export interface SplitChildLines {
	children: readonly Component[];
	parts: readonly (readonly string[])[];
	lines: readonly string[];
}

/** The record from pi 1.11 on: a nested plain container's output stays a record of its own until joined. */
export interface JoinedChildLines {
	children: readonly Component[];
	entries: readonly ({ kind: "lines"; lines: readonly string[] } | { kind: "nested"; childLines: JoinedChildLines })[];
	joinLines(): readonly string[];
}

/** The private `TuiAltScreen` selection state that `cell-actions` selection layers read. */
export interface SelectionInternals {
	currentLayout?: { root: LayoutBoxInternals };
	selectionAnchor?: SelectionPoint;
	selectionFocus?: SelectionPoint;
	lastClick?: { timestamp: number };
	getSelectionBounds(): SelectionBounds | undefined;
	getSelectionSourceLine(point: SelectionPoint): string;
	/** Selected display columns of `line`, after every layer on `getSelectionColumns`. */
	getSelectionColumns(line: string, row: number, selection: SelectionBounds): { start: number; end: number };
}

/** The raw SGR mouse event pi's selection handles. */
export interface RawMouseEvent {
	x: number;
	y: number;
	button: number;
	release: boolean;
}

const selection = <Args extends unknown[], R>(key: string) =>
	target<SelectionInternals, Args, R>({ id: `TuiAltScreen.${key}`, host: () => TuiAltScreen.prototype, key });

/**
 * pi's fullscreen selection, all private `TuiAltScreen` methods. `cell-actions.table-selection`
 * layers on every one of them and patches none unless all resolve. `cell-actions.selection-source`
 * layers on `getSelectionColumns` and `getActiveSelectionText`.
 */
export const selectionTargets = {
	getWordSelection: selection<[point: SelectionPoint], SelectionBounds | undefined>("getWordSelection"),
	getLineSelection: selection<[point: SelectionPoint], SelectionBounds>("getLineSelection"),
	getClickCount: selection<[point: SelectionPoint, word: SelectionBounds | undefined], number>("getClickCount"),
	getSelectionBounds: selection<[], SelectionBounds | undefined>("getSelectionBounds"),
	handleSelectionMouseEvent: selection<[event: RawMouseEvent], void>("handleSelectionMouseEvent"),
	getActiveSelectionText: selection<[], string | undefined>("getActiveSelectionText"),
	getSelectionColumns: selection<
		[line: string, row: number, selection: SelectionBounds, minColumn?: number, maxColumn?: number],
		{ start: number; end: number }
	>("getSelectionColumns"),
};

/** The private `TuiBase` overlay state that `hasOverlay` layers read. */
export interface OverlayInternals {
	overlayStack: { options?: { nonCapturing?: boolean } }[];
	isOverlayVisible(entry: unknown): boolean;
}

/**
 * Whether any overlay is visible, non-capturing ones included. A selection press calls it and,
 * when true, anchors in screen rows instead of the transcript's scroll content.
 * `cell-actions.table-selection` counts only capturing overlays during that press.
 */
export const tuiHasOverlay = target<OverlayInternals, [], boolean>({
	id: "TuiBase.hasOverlay",
	host: tuiBase,
	key: "hasOverlay",
});

/** Draws an image: the kitty `a=T` line, or fallback text. `kitty-placeholders` swaps in placeholder rows. */
export const imageRender = target<Image, [width: number], string[]>({
	id: "Image.render",
	host: () => Image.prototype,
	key: "render",
});

/** The private parts of the live `TuiAltScreen` that instance layers read. */
export interface AltScreenInternals {
	previousScreen: string[];
	previousScreenWidth: number;
	previousScreenHeight: number;
	altScreenActive: boolean;
	stopped: boolean;
	uploadedKittyImages: Map<number, unknown>;
	terminal: { columns: number; rows: number; write(data: string): void };
	wheelScroll?: object;
}

/** Paints one frame of the live TUI. `kitty-placeholders` uploads visible images after it. */
export const tuiDoRender = (tui: TUI) =>
	target<AltScreenInternals, [], void>({ id: "TuiAltScreen.doRender (instance)", host: () => tui, key: "doRender" });

/** Handles terminal input for the live TUI's viewport. `kitty-placeholders` re-uploads on focus-in. */
export const tuiViewportInput = (tui: TUI) =>
	target<AltScreenInternals, [data: string], unknown>({
		id: "TuiAltScreen.handleViewportInput (instance)",
		host: () => tui,
		key: "handleViewportInput",
	});

/**
 * Prepares kitty image commands for a frame: uploads new images, re-places known ones by id
 * from `uploadedKittyImages`. `mermaid.ghostty-fix` forgets uploads on frames that clear.
 */
export const tuiPrepareKitty = (tui: TUI) =>
	target<AltScreenInternals, [screen: string[]], unknown>({
		id: "TuiAltScreen.prepareKittyScreen (instance)",
		host: () => tui,
		key: "prepareKittyScreen",
	});

/** Writes to the live terminal. `mermaid.debug` logs kitty commands. */
export const terminalWrite = (tui: TUI) =>
	target<unknown, [data: string], void>({ id: "Terminal.write (instance)", host: () => tui.terminal, key: "write" });

/** The private state of pi-tui's unexported `WheelScrollAccelerator`. */
export interface WheelScrollInternals {
	lines: number | "auto";
	accelerate: boolean;
	lastTime: number;
	lastDirection: number;
	averageGap: number | undefined;
	carry: number;
}

/**
 * Lines to scroll for one wheel event. The class is unexported, so it is reached through the
 * live TUI's `wheelScroll`; patching its prototype covers every accelerator in the process.
 * `wheel-accel` replaces it.
 */
export const wheelScrollNext = (tui: TUI) =>
	target<WheelScrollInternals, [direction: number, now: number], number>({
		id: "WheelScrollAccelerator.next",
		host: () => {
			const accelerator = (tui as unknown as AltScreenInternals).wheelScroll;
			return accelerator && "accelerate" in accelerator ? (Object.getPrototypeOf(accelerator) as object) : undefined;
		},
		key: "next",
	});

// ── components registered at runtime ─────────────────────────────────────────

const name = (proto: object) => (proto as { constructor?: { name?: string } }).constructor?.name || "Component";

/** `render` of a component prototype. `cell-actions` (order 100) draws its button on cells. */
export const componentRender = (proto: object) =>
	target<Component, [width: number], string[]>({ id: `${name(proto)}.render`, host: () => proto, key: "render" });

/**
 * `handleMouse` of a component prototype; components without one get a no-op to layer on.
 * `cell-actions` opens its menu and claims hover here.
 */
export const componentHandleMouse = (proto: object) =>
	target<Component, [event: TuiMouseEvent], TuiMouseEventResult | undefined>({
		id: `${name(proto)}.handleMouse`,
		host: () => proto,
		key: "handleMouse",
		fallback: () => undefined,
	});

// ── for `npm run check:patches` ──────────────────────────────────────────────

/** The targets that exist without a running TUI. */
export const staticTargets: Target<any, any, any>[] = [
	assistantUpdateContent,
	userMessageRender,
	toolCallFallback,
	sessionPreparePrompt,
	sessionSystemPrompt,
	interactiveInit,
	overlayMouseDispatch,
	overlayComposite,
	layoutMouseDispatch,
	tuiApplyLineResets,
	...Object.values(selectionTargets),
	tuiHasOverlay,
	imageRender,
];

/** The targets on a live TUI. */
export const tuiTargets = (tui: TUI): Target<any, any, any>[] => [
	tuiDoRender(tui),
	tuiViewportInput(tui),
	tuiPrepareKitty(tui),
	terminalWrite(tui),
	wheelScrollNext(tui),
];
