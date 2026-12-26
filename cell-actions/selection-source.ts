/**
 * Copying a fullscreen selection from source text instead of screen rows. pi copies the rows it
 * drew, so soft wraps become newlines and chrome such as gutters comes along. A component can
 * register a `SelectionSource`: given the lines of it that a selection covers, it returns the text
 * those lines came from.
 *
 * A copy maps each selected content row to the innermost component that drew it. The walk starts
 * at the scroll view's document and goes down through each `Container`'s record of its last render
 * (`childLines`), and stops where a row no longer matches its parent's or a component keeps no
 * record. Consecutive rows of one sourced component go to its source together; every other row is
 * copied as pi would. Pieces join with newlines, in row order.
 *
 * The registry lives on globalThis under a `Symbol.for` key, like registry.ts, so registering
 * modules and this one may load in either order and survive `/reload`.
 */

import { type Component, MouseRegion, sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { sameLine } from "./source-text.ts";
import {
	type ContainerInternals,
	type EagerChildLines,
	type LayoutBoxInternals,
	patch,
	type SelectionBounds,
	type SelectionInternals,
	selectionTargets,
} from "../lib/pi-patcher/index.ts";

/** Selected display columns `start..end` (end exclusive) of a component's own rendered line `line`. */
export interface SelectedLine {
	line: number;
	start: number;
	end: number;
}

/**
 * Source text for the selected lines of `component`, in order and contiguous. Lines and columns
 * are those of `rendered`, the component's output in the frame being copied. Undefined copies
 * those lines as drawn.
 */
export type SelectionSource<T extends Component = Component> = (
	component: T,
	lines: readonly SelectedLine[],
	rendered: readonly string[],
) => string | undefined;

const OWNER = "cell-actions.selection-source";
/** Inside table-selection's copy layer, which handles rectangles and in-cell drags itself. */
const ORDER = -10;
const REGISTRY = Symbol.for("pi-cell-actions/selection-sources");
const DECORATED = Symbol.for("pi-cell-actions/decorated-lines");

/** Decorated output (a cell with the hover button drawn on it) to the lines its component rendered. */
function decorations(): WeakMap<readonly string[], readonly string[]> {
	return ((globalThis as typeof globalThis & { [DECORATED]?: WeakMap<readonly string[], readonly string[]> })[DECORATED] ??= new WeakMap());
}

/**
 * Record that `decorated` is `own`, a component's output, with something drawn over it. Sources
 * then get `own`, so they see their component's lines and not the decoration.
 */
export function noteDecorated(decorated: readonly string[], own: readonly string[]): void {
	decorations().set(decorated, own);
}

function undecorated(lines: readonly string[]): readonly string[] {
	return decorations().get(lines) ?? lines;
}

/**
 * A component's own selection source, as a method under this key. Use it for components this
 * code defines: a registry keyed by prototype misses instances of a class from an older module
 * copy (after `/reload`), while the key is the same in every copy.
 */
export const COPY_SELECTION = Symbol.for("pi-cell-actions/copy-selection");

export interface SelectionSourced {
	[COPY_SELECTION](lines: readonly SelectedLine[], rendered: readonly string[]): string | undefined;
}

/**
 * Display columns `first..end` (end exclusive) of a rendered line that hold content: no margin and
 * no chrome such as a bar or gutter. A selection neither highlights nor copies columns outside them.
 */
export interface ContentColumns {
	first: number;
	end: number;
}

/** Content columns of `rendered[line]`; undefined leaves the choice to the components around it. */
export type ColumnsSource<T extends Component = Component> = (component: T, line: number, rendered: readonly string[]) => ContentColumns | undefined;

/** A component's own `ColumnsSource`, as a method under this key; see `COPY_SELECTION`. */
export const SELECTION_COLUMNS = Symbol.for("pi-cell-actions/selection-columns");

export interface ColumnsSourced {
	[SELECTION_COLUMNS](line: number, rendered: readonly string[]): ContentColumns | undefined;
}

const COLUMNS_REGISTRY = Symbol.for("pi-cell-actions/columns-sources");

function columnsRegistry(): Map<object, ColumnsSource> {
	return ((globalThis as typeof globalThis & { [COLUMNS_REGISTRY]?: Map<object, ColumnsSource> })[COLUMNS_REGISTRY] ??= new Map());
}

/** Content columns for instances of `proto`, a class this code doesn't define. */
export function registerColumnsSource<T extends Component>(proto: T, source: ColumnsSource<T>): void {
	columnsRegistry().set(proto, source as ColumnsSource);
}

/** Content columns inside `margin` blank columns either side of a line. */
export function insideMargin(margin: number, line: string): ContentColumns | undefined {
	if (margin <= 0) return undefined;
	return { first: margin, end: Math.max(margin, visibleWidth(line) - margin) };
}

/**
 * Content columns of a component's line: its own method, a registered source, or else its
 * `paddingX` (pi's `Markdown`, `Text` and `Box`).
 */
function columnsOf(component: Component, line: number, rendered: readonly string[]): ContentColumns | undefined {
	const own = (component as Partial<ColumnsSourced>)[SELECTION_COLUMNS];
	if (typeof own === "function") return own.call(component, line, rendered);
	const registry = columnsRegistry();
	for (let proto = Object.getPrototypeOf(component); proto; proto = Object.getPrototypeOf(proto)) {
		const source = registry.get(proto);
		if (source) return source(component, line, rendered);
	}
	const padding = (component as { paddingX?: unknown }).paddingX;
	return typeof padding === "number" ? insideMargin(padding, rendered[line] ?? "") : undefined;
}

function sources(): Map<object, SelectionSource> {
	return ((globalThis as typeof globalThis & { [REGISTRY]?: Map<object, SelectionSource> })[REGISTRY] ??= new Map());
}

/**
 * Copy instances of `proto`, and of its subclasses, through `source`. For classes this code doesn't
 * define (pi's `Markdown`); see `COPY_SELECTION` for its own. Registering the same
 * prototype again replaces its source.
 */
export function registerSelectionSource<T extends Component>(proto: T, source: SelectionSource<T>): void {
	sources().set(proto, source as SelectionSource);
}

function sourceOf(component: Component): SelectionSource | undefined {
	const own = (component as Partial<SelectionSourced>)[COPY_SELECTION];
	if (typeof own === "function") return (target, lines, rendered) => own.call(target, lines, rendered);
	const registry = sources();
	for (let proto = Object.getPrototypeOf(component); proto; proto = Object.getPrototypeOf(proto)) {
		const source = registry.get(proto);
		if (source) return source;
	}
	return undefined;
}

interface Sourced {
	component: Component;
	/** The component's output, and the row in it. */
	rendered: readonly string[];
	line: number;
}

/**
 * The innermost sourced component that drew `row` of `root`'s `lines`, and the row in its own
 * output; and the row as the innermost component reached drew it, without decorations such as
 * the hover button. Every container walked through draws its children's lines unchanged, so that
 * row has the same columns as `lines[row]`. `columns` are the content columns of the row, from the
 * innermost component reached that knows them.
 */
function sourcedAt(root: Component, lines: readonly string[], row: number): { found?: Sourced; plain: string; columns?: ContentColumns } {
	let component = root;
	let rendered = undecorated(lines);
	let line = row;
	let found: Sourced | undefined;
	let columns: ContentColumns | undefined;
	const visit = () => {
		if (sourceOf(component)) found = { component, rendered, line };
		columns = columnsOf(component, line, rendered) ?? columns;
	};
	visit();
	const at = () => ({ found, plain: rendered[line] ?? "", columns });
	for (;;) {
		// A MouseRegion draws its child's lines as they are.
		if (component instanceof MouseRegion) {
			component = (component as unknown as { child: Component }).child;
			visit();
			continue;
		}
		const record = childLinesOf(component);
		// A container that decorates its children's lines (padding, a frame) can't be walked into.
		if (!record || record.lines.length !== rendered.length || !sameLine(rendered[line] ?? "", record.lines[line] ?? "")) return at();
		let top = 0;
		const index = record.parts.findIndex((part) => {
			if (line < top + part.length) return true;
			top += part.length;
			return false;
		});
		if (index < 0) return at();
		component = record.children[index];
		rendered = undecorated(record.parts[index]);
		line -= top;
		visit();
	}
}

/** A container's record of its last render, in the shape pi up to 1.10 keeps, whichever pi is running. */
function childLinesOf(component: Component): EagerChildLines | undefined {
	const record = (component as Partial<ContainerInternals>).childLines;
	if (!record) return undefined;
	if ("lines" in record) return record;
	const parts = record.entries.map((entry) => (entry.kind === "lines" ? entry.lines : entry.childLines.joinLines()));
	return { children: record.children, parts, lines: record.joinLines() };
}

function findScrollBox(box: LayoutBoxInternals, scrollView: object): LayoutBoxInternals | undefined {
	if (box.scrollView === scrollView) return box;
	for (const child of box.children) {
		const found = findScrollBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

interface Run {
	component: Component | undefined;
	rendered: readonly string[];
	rows: { line: number; start: number; end: number; plain: string }[];
}

/** Source text for a selection in a scroll view, or undefined when no selected row has a source. */
function sourceSelection(screen: SelectionInternals, bounds: SelectionBounds): string | undefined {
	const scrollView = bounds.start.scrollView;
	const box = scrollView && screen.currentLayout && findScrollBox(screen.currentLayout.root, scrollView);
	const lines = box?.scrollContentLines;
	const document = box?.children[0]?.component;
	if (!lines || !document) return undefined;

	const runs: Run[] = [];
	for (let row = bounds.start.row; row <= bounds.end.row; row++) {
		const { start, end } = screen.getSelectionColumns(lines[row] ?? "", row, bounds);
		const { found, plain } = sourcedAt(document, lines, row);
		const last = runs.at(-1);
		const entry = { line: found?.line ?? row, start, end, plain };
		if (last && last.component === found?.component) last.rows.push(entry);
		else runs.push({ component: found?.component, rendered: found?.rendered ?? lines, rows: [entry] });
	}
	if (runs.every((run) => !run.component)) return undefined;

	const drawn = (rows: Run["rows"]) =>
		rows.map(({ plain, start, end }) => stripTerminalSequences(sliceByColumn(plain, start, Math.max(0, end - start), true)).trimEnd());
	const parts = runs.flatMap((run) => {
		const text = run.component && sourceOf(run.component)?.(run.component, run.rows, run.rendered);
		return text ?? drawn(run.rows);
	});
	const text = parts.join("\n");
	return text.length > 0 ? text : undefined;
}

/**
 * The columns of content row `row` a selection may cover, from the innermost component that drew
 * it and knows them. Undefined when no component does, or the row is not in a scroll view's content.
 */
function contentColumns(screen: SelectionInternals, bounds: SelectionBounds, row: number): ContentColumns | undefined {
	const scrollView = bounds.start.scrollView;
	const box = scrollView && screen.currentLayout && findScrollBox(screen.currentLayout.root, scrollView);
	const lines = box?.scrollContentLines;
	const document = box?.children[0]?.component;
	if (!lines || !document || row < 0 || row >= lines.length) return undefined;
	return sourcedAt(document, lines, row).columns;
}

/** Shown once per session when a layer that copies wrapped lines whole fails and is dropped. */
const COPY_FAILURE_MESSAGE =
	"Copying wrapped lines whole is off: pi changed something the cell-actions add-on reads. Copies will have a line break at each wrap.";

interface CopyFailureNotice {
	/** The one notification has been shown, or queued, this session. */
	notified: boolean;
	/** How to show a notification, set at install from the session's UI. */
	notify: ((message: string) => void) | undefined;
}

const COPY_FAILURE = Symbol.for("pi-cell-actions/copy-failure-notice");

/** On globalThis so a `/reload`, which re-evaluates this module, does not repeat the notice. */
function copyFailureNotice(): CopyFailureNotice {
	return ((globalThis as typeof globalThis & { [COPY_FAILURE]?: CopyFailureNotice })[COPY_FAILURE] ??= {
		notified: false,
		notify: undefined,
	});
}

/**
 * Allow the one notification again. The caller invokes this at a session start that is not a
 * reload, so each session can show it once and a reload within a session cannot show it twice.
 */
export function resetCopyFailureNotice(): void {
	copyFailureNotice().notified = false;
}

/**
 * A copying layer threw and was dropped. Shows the one notification after the current draw:
 * the highlight layer fails while pi is drawing, and a notice must not land mid-frame.
 */
function reportCopyFailure(): void {
	const notice = copyFailureNotice();
	if (notice.notified) return;
	notice.notified = true;
	queueMicrotask(() => {
		try {
			notice.notify?.(COPY_FAILURE_MESSAGE);
		} catch {
			// Reporting a failure must never take pi down with it.
		}
	});
}

export function installSelectionSource(notify: (message: string) => void): void {
	copyFailureNotice().notify = notify;
	// Both pi's highlight and its copy take their columns from here, so a selection neither shows
	// nor copies a component's margins and chrome. pi passes
	// screen coordinates when it draws and content coordinates when it copies. The shift between
	// `selection` and the stored bounds converts either one to content coordinates. This layer runs
	// outside table-selection's, which moves `selection` into a cell and would break that shift.
	patch(selectionTargets.getSelectionColumns, {
		owner: OWNER,
		order: -ORDER,
		onError: reportCopyFailure,
		around(next, line, row, selection, minColumn = 0, maxColumn = visibleWidth(line)) {
			const bounds = this.getSelectionBounds();
			const columns = bounds && contentColumns(this, bounds, row - (selection.start.row - bounds.start.row));
			if (!bounds || !columns) return next(line, row, selection, minColumn, maxColumn);
			const shift = selection.start.col - bounds.start.col;
			return next(line, row, selection, Math.max(minColumn, shift + columns.first), Math.min(maxColumn, shift + columns.end));
		},
	});
	patch(selectionTargets.getActiveSelectionText, {
		owner: OWNER,
		order: ORDER,
		onError: reportCopyFailure,
		around(next) {
			const bounds = this.getSelectionBounds();
			return (bounds && sourceSelection(this, bounds)) ?? next();
		},
	});
}
