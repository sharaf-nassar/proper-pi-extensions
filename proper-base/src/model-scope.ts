import {
	type AgentSession,
	type ModelRuntime,
	resolveModelScopeWithDiagnostics,
	type ScopedModel,
} from "@earendil-works/pi-coding-agent";

/** Marks a scope installed here. Pi replaces the array when the user picks one. */
const FOLLOWED = Symbol.for("pi-proper-base.model-scope");
// shortcut: Pi's catalog has no change event, so its snapshot is polled;
// subscribe instead once ModelRuntime offers a listener.
const POLL_MS = 250;

type Scope = ReadonlyArray<ScopedModel>;
type Models = ReturnType<ModelRuntime["getAvailableSnapshot"]>;
type ScopeSession = Pick<
	AgentSession,
	"scopedModels" | "setScopedModels" | "modelRuntime" | "settingsManager"
>;

export type ModelScopeController = {
	/**
	 * Follow this session. A `fresh` session's scope still comes straight from
	 * its patterns, so it is followed even if the catalog has moved on since.
	 * An empty scope is never taken over: SDK hosts start sessions unscoped.
	 */
	activate(
		session: unknown,
		fresh: boolean,
		onError: (error: unknown) => void,
	): void;
	/** Apply a pending catalog, settings, or scope change now. Never rejects. */
	sync(): Promise<void>;
	dispose(): void;
};

/** Feature-detect the session surface. An incompatible Pi keeps its own scope. */
function asScopeSession(value: unknown): ScopeSession | undefined {
	const session = value as Partial<ScopeSession> | undefined;
	return Array.isArray(session?.scopedModels) &&
		typeof session.setScopedModels === "function" &&
		typeof session.modelRuntime?.getAvailableSnapshot === "function" &&
		typeof session.settingsManager?.getEnabledModels === "function"
		? (session as ScopeSession)
		: undefined;
}

/**
 * Pi's own pattern matching over a plain model list. Passing the real runtime
 * would start an availability refresh on every check.
 */
async function resolve(
	patterns: readonly string[],
	models: Models,
): Promise<ScopedModel[]> {
	const runtime = {
		getAvailable: async () => models,
	} as unknown as ModelRuntime;
	const resolved = await resolveModelScopeWithDiagnostics(
		[...patterns],
		runtime,
	);
	return resolved.scopedModels;
}

const followedHere = (scope: Scope | undefined) =>
	scope !== undefined && FOLLOWED in scope;

/**
 * Same models in the same order. `exact` also requires the same thinking
 * levels and model objects, which a provider replaces when it re-registers.
 * Levels are otherwise ignored because `/scoped-models` stores none.
 */
function same(a: Scope, b: Scope, exact = false): boolean {
	return (
		a.length === b.length &&
		a.every((entry, index) => {
			const other = b[index];
			if (other === undefined) return false;
			return exact
				? entry.model === other.model &&
						entry.thinkingLevel === other.thinkingLevel
				: entry.model.provider === other.model.provider &&
						entry.model.id === other.model.id;
		})
	);
}

/**
 * Keep a session's scoped models equal to what a new session would resolve.
 * Pi resolves them once at startup, so a later catalog change leaves removed
 * models in `/model`, Ctrl+P, and `ctx.scopedModels` and never adds new ones.
 * @lat: [[lat.md/proper-base/lifecycle#Prompt history lifecycle#Live model scope]]
 */
export function followModelScope(
	/** `--models` patterns, which Pi prefers over the `enabledModels` setting. */
	cliModels: readonly string[] | undefined,
	pollMs = POLL_MS,
): ModelScopeController {
	let session: ScopeSession | undefined;
	let report: (error: unknown) => void = () => {};
	/** The scope a fresh session started with, until its first check. */
	let fresh: Scope | undefined;
	let seen: { scope?: Scope; available?: Models; patterns?: string } = {};
	let timer: ReturnType<typeof setInterval> | undefined;
	let queue = Promise.resolve();

	const dispose = () => {
		clearInterval(timer);
		timer = undefined;
		session = undefined;
	};

	const update = async (target: ScopeSession) => {
		const scope = target.scopedModels;
		const available = target.modelRuntime.getAvailableSnapshot();
		const patterns =
			cliModels ?? target.settingsManager.getEnabledModels() ?? [];
		const patternKey = patterns.join("\n");
		if (
			scope === seen.scope &&
			available === seen.available &&
			patternKey === seen.patterns
		)
			return;
		const wanted = await resolve(patterns, available);
		// A scope the user edited is theirs until it matches the patterns again.
		const followed =
			followedHere(scope) ||
			(scope.length > 0
				? same(scope, wanted) ||
					(scope === fresh &&
						same(
							scope,
							await resolve(
								patterns,
								scope.map((entry) => entry.model),
							),
						))
				: // `/scoped-models` replaces a scope when its refresh ends, edited or
					// not, and stores an empty one when that scope enabled every
					// available model or none is left. Neither is a narrower choice.
					followedHere(seen.scope) &&
					(wanted.length === 0 || wanted.length === available.length));
		// Never overwrite a scope chosen while resolving; the next check sees it.
		// A newer catalog is not a reason to wait: `seen` records the one used
		// here, so the next check resolves again.
		if (session !== target || target.scopedModels !== scope) return;
		if (followed && !(followedHere(scope) && same(scope, wanted, true)))
			target.setScopedModels(Object.assign(wanted, { [FOLLOWED]: true }));
		fresh = undefined;
		seen = { scope: target.scopedModels, available, patterns: patternKey };
	};

	// One check at a time. A failure means this Pi no longer fits the surface
	// above; an unhandled rejection from the timer would take the session down,
	// so stop following and report it once instead.
	const sync = () => {
		queue = queue.then(async () => {
			const target = session;
			if (!target) return;
			try {
				await update(target);
			} catch (error) {
				// A session activated meanwhile is not the one that failed.
				if (session !== target) return;
				dispose();
				report(error);
			}
		});
		return queue;
	};

	return {
		activate(value, isFresh, onError) {
			dispose();
			session = asScopeSession(value);
			if (!session) return;
			report = onError;
			fresh = isFresh ? session.scopedModels : undefined;
			seen = {};
			timer = setInterval(sync, pollMs);
			timer.unref?.();
			void sync();
		},
		sync,
		dispose,
	};
}
