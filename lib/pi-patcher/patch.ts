/**
 * One wrapper per pi method per process, shared by every extension that patches it.
 *
 * `patch(target, layer)` installs a wrapper on the target's first use and never removes it.
 * The wrapper runs a chain of layers, one per `owner`, kept on `globalThis` so a `/reload`
 * (which re-evaluates every module) replaces an owner's layer instead of stacking wrappers.
 * Disposing a layer drops it from the chain; anything that wrapped the method after us keeps
 * working, which restoring the original would break.
 *
 * Patches are duck-typed: a target that resolves to a function is patched, whatever pi
 * version is running. A layer that throws is dropped and pi's own behaviour takes over.
 */

/** A pi method (or getter) that layers can wrap. Declare targets in `targets.ts`. */
export interface Target<This = unknown, Args extends unknown[] = unknown[], R = unknown> {
	/** Stable name of the pi method. */
	readonly id: string;
	/** The object holding the method, or undefined when pi no longer has it. */
	readonly host: () => object | undefined;
	readonly key: PropertyKey;
	/** `get` wraps the property's getter instead of a method; layers then take no arguments. */
	readonly accessor?: "get";
	/** Stands in for the method when the host has none, so a layer can add behaviour to it. */
	readonly fallback?: (this: This, ...args: Args) => R;
	/** Type-only: carries the method signature. Never set. */
	readonly signature?: (this: This, ...args: Args) => R;
}

export interface Layer<This = unknown, Args extends unknown[] = unknown[], R = unknown> {
	/** One layer per owner and target: patching again with the same owner replaces it in place. */
	readonly owner: string;
	/** Higher runs outside lower. Among equal orders, the later registration runs outside. Default 0. */
	readonly order?: number;
	/**
	 * Runs instead of the method. Call `next` to continue down the chain. Keep the code before
	 * `next` synchronous: a rejected promise is not caught, so it would skip pi's method.
	 */
	readonly around: (this: This, next: (...args: Args) => R, ...args: Args) => R;
	/** Called once when a throw from `around` drops this layer. Without it the layer is dropped silently. */
	readonly onError?: (error: unknown) => void;
}

/** Declares a target. The type parameters describe the method as layers see it. */
export function target<This, Args extends unknown[], R>(spec: {
	id: string;
	host: () => object | undefined;
	key: PropertyKey;
	accessor?: "get";
	fallback?: (this: This, ...args: Args) => R;
}): Target<This, Args, R> {
	return spec;
}

type AnyFn = (this: unknown, ...args: unknown[]) => unknown;
type AnyLayer = Layer<unknown, unknown[], unknown>;
type AnyTarget = Target<any, any, any>;

interface Slot {
	readonly id: string;
	readonly host: object;
	readonly key: PropertyKey;
	readonly accessor?: "get";
	/** The host's own method when patched; undefined when it was inherited or absent. */
	readonly own?: AnyFn;
	readonly fallback?: AnyFn;
	readonly layers: Map<string, AnyLayer>;
	/** `layers` sorted outermost first; replaced, never mutated, so a running call keeps its snapshot. */
	chain: readonly AnyLayer[];
}

const REGISTRY = Symbol.for("pi-patch.registry.v2");
const root = globalThis as { [REGISTRY]?: WeakMap<object, Map<PropertyKey, Slot>> };
const registry = (root[REGISTRY] ??= new WeakMap<object, Map<PropertyKey, Slot>>());

/**
 * Wraps `target` with `layer`. Returns the disposer, or undefined when the target does not
 * resolve to a function (pi changed), in which case nothing is patched.
 */
export function patch<This, Args extends unknown[], R>(
	target: Target<This, Args, R>,
	layer: Layer<This, Args, R>,
): (() => void) | undefined {
	const slot = slotOf(target) ?? install(target);
	if (!slot) return undefined;
	const added = layer as unknown as AnyLayer;
	slot.layers.set(layer.owner, added);
	sortChain(slot);
	return () => drop(slot, added);
}

/** The method as pi defines it, without any layer. Undefined when the target does not resolve. */
export function original<This, Args extends unknown[], R>(
	target: Target<This, Args, R>,
): ((this: This, ...args: Args) => R) | undefined {
	const slot = slotOf(target);
	const fn = slot ? resolve(slot) : lookup(target, target.host());
	return fn as ((this: This, ...args: Args) => R) | undefined;
}

/** Owners layered on `target`, outermost first. */
export function owners(target: AnyTarget): string[] {
	return slotOf(target)?.chain.map((layer) => layer.owner) ?? [];
}

function slotOf(target: AnyTarget): Slot | undefined {
	const host = target.host();
	return host ? registry.get(host)?.get(target.key) : undefined;
}

/** The method or getter `host` resolves `target.key` to, own or inherited. */
function lookup(target: Pick<AnyTarget, "key" | "accessor" | "fallback">, host: object | undefined): AnyFn | undefined {
	for (let at = host; at; at = Object.getPrototypeOf(at) as object | null ?? undefined) {
		const descriptor = Object.getOwnPropertyDescriptor(at, target.key);
		if (!descriptor) continue;
		const fn = target.accessor === "get" ? descriptor.get : descriptor.value;
		return typeof fn === "function" ? (fn as AnyFn) : (target.fallback as AnyFn | undefined);
	}
	return target.fallback as AnyFn | undefined;
}

/** The function the innermost layer calls: the host's own method, or the parent's live one. */
function resolve(slot: Slot): AnyFn | undefined {
	return slot.own ?? lookup(slot, Object.getPrototypeOf(slot.host) as object | undefined);
}

function install(target: AnyTarget): Slot | undefined {
	const host = target.host();
	if (!host || !lookup(target, host)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(host, target.key);
	const ownFn = target.accessor === "get" ? descriptor?.get : descriptor?.value;
	const slot: Slot = {
		id: target.id,
		host,
		key: target.key,
		accessor: target.accessor,
		own: typeof ownFn === "function" ? (ownFn as AnyFn) : undefined,
		fallback: target.fallback as AnyFn | undefined,
		layers: new Map(),
		chain: [],
	};
	const wrapper = function (this: unknown, ...args: unknown[]) {
		return run(slot, slot.chain, 0, this, args);
	};
	if (target.accessor === "get") {
		Object.defineProperty(host, target.key, {
			configurable: true,
			enumerable: descriptor?.enumerable ?? false,
			get: wrapper,
			set: descriptor?.set ?? inheritedSetter(host, target.key),
		});
	} else {
		(host as Record<PropertyKey, unknown>)[target.key] = wrapper;
	}
	let slots = registry.get(host);
	if (!slots) registry.set(host, (slots = new Map()));
	slots.set(target.key, slot);
	return slot;
}

function inheritedSetter(host: object, key: PropertyKey): ((value: unknown) => void) | undefined {
	for (let at = Object.getPrototypeOf(host) as object | null; at; at = Object.getPrototypeOf(at) as object | null) {
		const descriptor = Object.getOwnPropertyDescriptor(at, key);
		if (descriptor) return descriptor.set;
	}
	return undefined;
}

function sortChain(slot: Slot): void {
	// Map order is registration order; a replaced owner keeps its place.
	slot.chain = [...slot.layers.values()].reverse().sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
}

function drop(slot: Slot, layer: AnyLayer): void {
	if (slot.layers.get(layer.owner) !== layer) return;
	slot.layers.delete(layer.owner);
	sortChain(slot);
}

function run(slot: Slot, chain: readonly AnyLayer[], index: number, self: unknown, args: unknown[]): unknown {
	const layer = chain[index];
	if (!layer) return resolve(slot)?.apply(self, args);

	let reached = false;
	let innerThrew = false;
	let result: unknown;
	const next = (...nextArgs: unknown[]) => {
		reached = true;
		try {
			result = run(slot, chain, index + 1, self, nextArgs);
			return result;
		} catch (error) {
			innerThrew = true;
			throw error;
		}
	};

	try {
		return layer.around.call(self, next, ...args);
	} catch (error) {
		// A throw from further down is not this layer's fault.
		if (innerThrew) throw error;
		drop(slot, layer);
		// Never write to the console here: the throw can happen while pi's screen is up,
		// where a warning would draw over the input box. A layer that wants to tell the
		// person says so through `onError`; every other layer is dropped silently.
		layer.onError?.(error);
		// The rest of the chain already ran: running it again would repeat its effects.
		return reached ? result : run(slot, chain, index + 1, self, args);
	}
}
