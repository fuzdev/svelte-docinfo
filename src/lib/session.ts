/**
 * The analysis session: holds a project's files and analyzes them again as they change, for a dev
 * server or an editor.
 *
 * An ingest has three phases (`runBatch`): transform each component and find its imports, resolve
 * the imports of the whole batch in parallel, then store each file and hand it to the language
 * service. Two passes can follow. One reads dependencies that the caller didn't supply
 * (`ingestContextClosure`), and one retries imports that earlier ingests couldn't resolve
 * (`healUnresolvedEdges`).
 *
 * @see `analyze-core.ts` for the analysis that `AnalysisSession.query()` runs
 * @see `analyze.ts` for one-shot use
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import ts from 'typescript';

import {
	createAnalysisLanguageService,
	createOwnedDirIndex,
	type AnalysisLanguageService,
	type AnalysisLanguageServiceOptions
} from './typescript-program.ts';
import type { Diagnostic } from './diagnostics.ts';
import { toErrorMessage } from './error.ts';
import type { AnalysisLog } from './log.ts';
import { transformSvelteSource, type SvelteVirtualFile } from './svelte.ts';
import {
	type ImportResolver,
	type ResolveImport,
	createDefaultResolver,
	isNodeBuiltin,
	lexImports,
	normalizeResolveImport
} from './dep-resolver.ts';
import type { SourceFileInfo } from './source.ts';
import {
	type ModuleSourceOptions,
	hasBaselineExcludedSegment,
	isSource,
	normalizeSourceOptions
} from './source-config.ts';
import { toPosixPath } from './paths.ts';
import { MAX_FILE_CONCURRENCY, MAX_RESOLVE_CONCURRENCY, mapConcurrent } from './concurrency.ts';
import {
	analyzeCore,
	normalizeDiagnosticPaths,
	AnalyzeResultJson,
	type OnDuplicates
} from './analyze-core.ts';
import { compareStrings, computeDependents } from './postprocess.ts';

export interface SetFileOptions {
	/**
	 * Resolves the imports of this call's files, in place of the session's resolver. Files with
	 * `dependencies` don't use it. Pass it again each time these files are set, since a call
	 * without it resolves them with the session's.
	 *
	 * The files are resolved again even if unchanged, unless it's an `ImportResolver` with the
	 * `identity` they were last resolved with (see `ResolveImport`).
	 */
	resolveImport?: ResolveImport;
	/**
	 * Whether this call's files are context: they inform the types of other files, and emit no
	 * module. Without it they are inputs, which emit a module when they pass `isSource`.
	 *
	 * Each call sets the role again, so pass `true` when updating a file that should stay context.
	 * That includes the files the session read by itself (see
	 * `AnalysisSessionOptions.contextClosure`). A call that only changes a file's role reports it
	 * as changed, if it passes `isSource`.
	 * @default false
	 */
	context?: boolean;
}

export interface SetFileResult {
	/**
	 * `false` when nothing was done: the file was already held with the same content and role, and
	 * the same resolver. For a file with `dependencies`, the same list counts in place of the
	 * resolver. `true` doesn't mean that the output differs.
	 */
	changed: boolean;
	/**
	 * The problems found while loading the file, also when `changed` is `false`. The objects are
	 * the session's own, so copy one before modifying it.
	 */
	diagnostics: Array<Diagnostic>;
}

export interface SetFilesResult {
	/** The ids of the files whose `SetFileResult.changed` is `true`. */
	changedIds: ReadonlySet<string>;
	/**
	 * The diagnostics of all files in the call. Those of files that the session read by itself are
	 * only in `AnalysisSession.allIngestDiagnostics()`. The objects are the session's own, so copy
	 * one before modifying it.
	 */
	diagnostics: Array<Diagnostic>;
	/**
	 * The result for each file, by its id with forward slashes. A file without problems is here
	 * too, with an empty `diagnostics`.
	 */
	perFile: ReadonlyMap<string, SetFileResult>;
}

export interface QueryOptions {
	/** Opt-in check that declaration names are unique across modules (see `OnDuplicates`). */
	onDuplicates?: OnDuplicates;
	/**
	 * Logger for this query.
	 * @default the session's logger
	 */
	log?: AnalysisLog;
}

/**
 * Holds a project's files between analyses. Each file's content, the TypeScript generated for a
 * component, its resolved imports, and its loading diagnostics are kept until the file is set again
 * with something different, or deleted. `query` analyzes every module again each time, over a
 * program that parses only what changed.
 *
 * The caller reports changes, since the session doesn't watch the disk. Ids are absolute paths.
 *
 * **One call at a time.** Await each `setFile` and `setFiles` before the next call of any method.
 * They can wait on the resolver with only part of their work done.
 *
 * **Which files emit a module.** Any file can be set. `query` returns a module for each one that
 * passes `isSource` and isn't context (see `SetFileOptions.context`). The others inform types, and
 * are left out without a diagnostic.
 *
 * **Unresolved imports.** An import whose file isn't there yet gives no dependency. When a later
 * call adds files, the session resolves it again, so files can be set in any order. It does this
 * only if that call's resolver has the same `identity`. It doesn't for a file set with
 * `dependencies`.
 *
 * **Input order.** In a new session, `query` gives the same output whatever order the files were
 * set in, with these known limits:
 *
 * - The member order of a union without an alias, such as a list of literals. TypeScript prints one
 *   in the order it first met the members, and `typeInfo` can follow that (see `TypeJson`). An edit
 *   to an unrelated file can reorder such a union. So can using the checker of `getProgram` before
 *   the first `query`.
 * - An import that resolved to a file on disk (`dep.js`) before the file that should win (`dep.ts`)
 *   was set.
 */
export interface AnalysisSession {
	/**
	 * Add a file, or replace its content. It does nothing when the file is unchanged.
	 *
	 * @throws Error as `setFiles` does
	 */
	setFile(file: SourceFileInfo, opts?: SetFileOptions): Promise<SetFileResult>;
	/**
	 * Add files, or replace their content. The session's other files stay. When the promise
	 * resolves, `query` and `getProgram` see the change.
	 *
	 * A problem in a file doesn't throw. It is reported in `diagnostics`.
	 *
	 * The checker gets the content of components and of the TypeScript and JS files that are
	 * analyzed. It reads any other file, such as a `.d.ts` or `.json`, from disk once, so types
	 * from one don't follow what is set here.
	 *
	 * @throws Error when a component is among the files and Svelte is older than 5
	 */
	setFiles(files: ReadonlyArray<SourceFileInfo>, opts?: SetFileOptions): Promise<SetFilesResult>;
	/**
	 * Remove a file. Its module goes, and so do the dependencies on it. If it's still on disk,
	 * files that import it still get their types from there, unless it's a component.
	 *
	 * To replace a file, set it without deleting it. After a delete, call `query` before setting
	 * the same path again, or its types can stay those of the deleted content.
	 *
	 * An id that isn't held is ignored.
	 */
	deleteFile(id: string): Promise<void>;
	/** Whether the session holds a file, including one that it read by itself. */
	has(id: string): boolean;
	/**
	 * The ids of the files that the session holds, including those it read by itself, in the order
	 * they were added.
	 */
	list(): ReadonlyArray<string>;
	/**
	 * Analyze the files as they are now.
	 *
	 * @returns the modules, sorted by path, and the diagnostics of this analysis. Those from
	 * loading the files aren't included: add `allIngestDiagnostics()` for the full list
	 *
	 * @throws Error for a duplicate name under `onDuplicates: 'throw'`
	 */
	query(opts?: QueryOptions): AnalyzeResultJson;
	/**
	 * The diagnostics from loading each file that the session holds now, including files it read by
	 * itself. The objects are the session's own, so copy one before modifying it.
	 */
	allIngestDiagnostics(): Array<Diagnostic>;
	/**
	 * The program over the current files, for work of your own with the checker. It's the same
	 * object as before when no file changed since. After a change it's a new one, and those fetched
	 * earlier are out of date.
	 *
	 * Call `query` first: checker work can change the order in which it prints some unions (see
	 * `AnalysisSession`, Input order).
	 */
	getProgram(): ts.Program;
	/** Release the language service and drop every file. Don't use the session afterwards. */
	dispose(): void;
}

export interface AnalysisSessionOptions extends Omit<
	AnalysisLanguageServiceOptions,
	'projectRoot' | 'virtualFiles'
> {
	/**
	 * Which files emit a module, and the directory that module paths are relative to. No defaults
	 * are filled in, so build it with `createSourceOptions`.
	 */
	sourceOptions: ModuleSourceOptions;
	/**
	 * Finds the files that imports refer to, for `ModuleJson.dependencies` and for the files that
	 * the session reads by itself. A `setFile` or `setFiles` call can use another (see
	 * `SetFileOptions.resolveImport`). The default is TypeScript's module resolution with the
	 * tsconfig's options (`createDefaultResolver`).
	 */
	resolveImport?: ResolveImport;
	/**
	 * Whether the session reads, from disk, the files that its files import and the caller didn't
	 * supply, and those that these import in turn. It takes files of a type it can analyze, inside
	 * `projectRoot`, outside `node_modules` and dot-directories. They become context: they inform
	 * types and emit no module (see `SetFileOptions.context`).
	 *
	 * It matters most for components. The checker sees a component only once the session holds it,
	 * and until then types taken from it are `any`. A missing TypeScript or JS file is read from
	 * disk either way, but one that the session doesn't hold is read once, and later edits don't
	 * count.
	 *
	 * The caller still has to report edits to these files. A watcher finds them with `has`, and
	 * sets them with `context: true`. They stay until they're deleted, even when nothing imports
	 * them any more. If one fails to load, the diagnostic is in `allIngestDiagnostics()` and not in
	 * the result of `setFiles`. One that can't be read is skipped without a diagnostic.
	 *
	 * `has` is `false` for a file created on disk later, so forward it anyway, with
	 * `context: true`. The session can miss it, even when a file that imports it is set again.
	 *
	 * Turn it off only when the caller supplies every component that the others import.
	 * @default true
	 */
	contextClosure?: boolean;
	/** Logger for progress. Most diagnostics are only returned and not logged. */
	log?: AnalysisLog;
}

/**
 * Whether two arrays have equal elements in the same order. A caller's `dependencies` are compared
 * with it, so a new array with the same paths counts as unchanged.
 */
const arraysShallowEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
};

/**
 * What both kinds of `OwnedEntry` hold. `mode` says which field, besides `content`, decides whether
 * a file is unchanged.
 */
interface OwnedEntryBase {
	content: string;
	virtual?: SvelteVirtualFile;
	/**
	 * The source files that this file imports, whether or not the session holds them. `query` keeps
	 * those that emit a module, so an edge comes and goes with its target and nothing has to update
	 * it here.
	 */
	unfilteredDeps: Array<string>;
	/**
	 * Relative to the project root already, so that `allIngestDiagnostics` can return them as they
	 * are.
	 */
	ingestDiagnostics: Array<Diagnostic>;
	/** Whether svelte2tsx failed. The file then emits a `partial` module without declarations. */
	transformFailed?: boolean;
	/**
	 * Whether the file passes `isSource` but shouldn't emit a module (see
	 * `SetFileOptions.context`). Never set for a file that fails `isSource`, which emits none
	 * anyway.
	 */
	context?: boolean;
}

interface OwnedEntryLexResolve extends OwnedEntryBase {
	mode: 'lex+resolve';
	/** The `identity` of the resolver that gave `unfilteredDeps`. */
	resolverIdentity: string | symbol;
	/**
	 * The file's specifiers and what each resolved to, for `healUnresolvedEdges`. Only set while
	 * one that isn't a Node builtin is unresolved.
	 *
	 * All of them are kept, not only the unresolved ones. That lets `unfilteredDeps` be rebuilt as
	 * a new ingest would give it, in the same order and without duplicates.
	 */
	unresolved?: {
		specifiers: ReadonlyArray<string>;
		resolved: Array<string | null>;
		/**
		 * The `ingestSeq` when these were last resolved. They aren't retried within that call,
		 * since the default resolver sees a call's files from the start. A custom resolver that
		 * sees only the files the session holds finds them at the next call that adds a file.
		 */
		seq: number;
	};
}

interface OwnedEntryPreResolved extends OwnedEntryBase {
	mode: 'pre-resolved';
	/**
	 * A copy of the caller's `dependencies`. With the caller's own array, a change made to it in
	 * place would look like no change.
	 */
	preResolvedDepsSnapshot: ReadonlyArray<string>;
}

type OwnedEntry = OwnedEntryLexResolve | OwnedEntryPreResolved;

interface PendingIngest {
	file: SourceFileInfo;
	virtual: SvelteVirtualFile | undefined;
	transformFailed: boolean;
	ingestDiagnostics: Array<Diagnostic>;
	/**
	 * Empty for a file that is unchanged, has `dependencies`, has no imports to find (CSS, JSON),
	 * or failed to transform.
	 */
	specifiers: Array<string>;
	/**
	 * `undefined` when every file of the batch has `dependencies`, so that no resolver was picked,
	 * or when the file is unchanged.
	 */
	resolverIdentity: string | symbol | undefined;
	/** Whether the file is unchanged. Its role can still differ. */
	cacheHit: boolean;
	/**
	 * The caller's `dependencies`, as given: native separators and files that aren't source
	 * included.
	 */
	preResolvedDeps?: ReadonlyArray<string>;
	/**
	 * The path of the component's virtual from before this ingest. If the transform fails now,
	 * phase 3 removes that virtual, or importers would keep the types of the old source.
	 */
	previousVirtualPath: string | undefined;
}

/**
 * Create a session. It starts empty: the caller finds the files, with `discoverSourceFiles` for
 * example, and sets them.
 *
 * The tsconfig is read here and not again, so an edit to it needs a new session.
 *
 * @throws Error when `sourceOptions` is invalid or the tsconfig can't be loaded (see
 *   `loadTsconfig`)
 *
 * @example
 * ```ts
 * const sourceOptions = createSourceOptions(process.cwd());
 * const {files} = await discoverSourceFiles({sourceOptions});
 *
 * const session = createAnalysisSession({sourceOptions});
 * await session.setFiles(files);
 * const {modules} = session.query();
 *
 * // when a file changes or goes away
 * await session.setFile({id: '/abs/path/src/lib/a.ts', content: 'export const a = 1;'});
 * await session.deleteFile('/abs/path/src/lib/b.ts');
 * const next = session.query();
 *
 * session.dispose();
 * ```
 */
export const createAnalysisSession = (options: AnalysisSessionOptions): AnalysisSession => {
	const sourceOptions = normalizeSourceOptions(options.sourceOptions);

	const ls: AnalysisLanguageService = createAnalysisLanguageService(
		{
			projectRoot: sourceOptions.projectRoot,
			tsconfig: options.tsconfig,
			compilerOptions: options.compilerOptions,
			rootFileNames: options.rootFileNames,
			documentRegistry: options.documentRegistry
		},
		options.log
	);

	const owned = new Map<string, OwnedEntry>();
	/**
	 * The directories above the owned files, for the resolver's `directoryExists`. Every change to
	 * `owned` has to be made here too.
	 */
	const ownedDirs = createOwnedDirIndex();

	/**
	 * Changes when `owned` gains or loses a path. A resolver last used in an earlier generation has
	 * its cache dropped first, since a lookup that failed then could succeed now.
	 */
	let ownedGeneration = 0;
	/**
	 * The `ownedGeneration` each resolver was last used in. It's tracked for each, so that using
	 * one for a single call doesn't count for the session's own.
	 */
	const resolverGenerations = new WeakMap<ImportResolver, number>();

	/** The number of the current `setFiles` call. The batches of its context closure share it. */
	let ingestSeq = 0;

	/**
	 * The files of the batch being ingested, by id. Imports are resolved before the batch is
	 * stored, and its files have to find each other. Only one batch runs at a time.
	 */
	const pendingBatch = new Map<string, string>();
	const pendingDirs = createOwnedDirIndex();

	/**
	 * Where the default resolver looks up files: in memory first, as the checker does, or an import
	 * of a file that isn't on disk would have a type and no dependency.
	 */
	const resolutionHost: ts.ModuleResolutionHost = {
		fileExists: (path) => pendingBatch.has(path) || owned.has(path) || ts.sys.fileExists(path),
		readFile: (path) => pendingBatch.get(path) ?? owned.get(path)?.content ?? ts.sys.readFile(path),
		directoryExists: (path) =>
			pendingDirs.has(path) || ownedDirs.has(path) || ts.sys.directoryExists(path),
		realpath: ts.sys.realpath,
		getCurrentDirectory: () => sourceOptions.projectRoot,
		useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames
	};

	// TODO: the owned-entry cache is in-memory only, so cold one-shot runs
	// (`analyzeFromFiles` from the CLI, `vite build`) re-transform and re-analyze
	// every file from scratch — the expensive case given svelte2tsx + the TS
	// checker. A schema-versioned disk cache (cf. fuz_css `css_cache.ts`: mirror
	// the source tree, key each file's extracted JSON by content hash, stamp an
	// integer cache-version bumped on output-shape changes, self-heal on
	// hash/version/parse mismatch, atomic temp-file+rename writes, skip on CI)
	// would make those cold paths incremental across process restarts. The
	// existing per-entry content-equality check is the in-memory analog; the
	// cache key would need the same `(content, mode-specific key)` discipline
	// the session already uses, plus the version stamp.

	/**
	 * The resolver for a session that was given none, created on first use. A session whose files
	 * all come with `dependencies` may never need it.
	 */
	let lazyDefault: ImportResolver | undefined;
	const getDefaultResolver = (): ImportResolver => {
		lazyDefault ??= createDefaultResolver(
			ls.getCompilerOptions(),
			sourceOptions.projectRoot,
			resolutionHost
		);
		return lazyDefault;
	};

	// wrapped once, so that a plain function keeps its `identity` for the session's lifetime
	const sessionDefaultResolver = normalizeResolveImport(options.resolveImport);

	const pickResolver = (override?: ImportResolver): ImportResolver => {
		if (override) return override;
		if (sessionDefaultResolver) return sessionDefaultResolver;
		return getDefaultResolver();
	};

	/**
	 * Phase 1, for one file: compare it with what is held, and if it changed, transform it when
	 * it's a component and find its imports. Nothing is stored yet.
	 *
	 * @param resolver - `null` when every file of the batch has `dependencies`
	 */
	const phase1 = (file: SourceFileInfo, resolver: ImportResolver | null): PendingIngest => {
		const existing = owned.get(file.id);

		// Pre-resolved deps mode: caller asserted `file.dependencies` is the
		// authoritative absolute-path list. Skip lex+resolve; Svelte still gets
		// transformed because the LS needs the virtual.
		const preResolvedDeps = file.dependencies;
		const usePreResolved = preResolvedDeps !== undefined;

		// Cache hit shape depends on mode:
		//   pre-resolved → match content + element-wise deps equality (a fresh
		//                  array with the same contents still hits — Gro's
		//                  `[...Map.keys()]` per-call pattern cache-reuses
		//                  cleanly across persistent-session calls)
		//   lex+resolve  → match content + same resolver identity AND prior
		//                  entry was lex+resolve mode (mode flip invalidates)
		// All or nothing: a hit reuses the transform, the imports, and the diagnostics together.
		const cacheHit =
			existing !== undefined &&
			existing.content === file.content &&
			(usePreResolved
				? existing.mode === 'pre-resolved' &&
					arraysShallowEqual(existing.preResolvedDepsSnapshot, preResolvedDeps)
				: existing.mode === 'lex+resolve' &&
					resolver !== null &&
					existing.resolverIdentity === resolver.identity);

		if (cacheHit) {
			return {
				file,
				virtual: existing.virtual,
				transformFailed: existing.transformFailed === true,
				ingestDiagnostics: existing.ingestDiagnostics,
				specifiers: [],
				// Phase 3 short-circuits on `cacheHit: true` before reading this
				// field — leave it undefined to document that it's unused on
				// the cache-hit path (the entry in `owned` already carries the
				// authoritative resolver identity / deps snapshot).
				resolverIdentity: undefined,
				cacheHit: true,
				previousVirtualPath: undefined,
				preResolvedDeps: usePreResolved ? preResolvedDeps : undefined
			};
		}

		// Capture the prior virtual path before we replace the entry. If the new
		// transform fails, phase 3 evicts the stale virtual from the LS.
		const previousVirtualPath = existing?.virtual?.virtualPath;

		const ingestDiagnostics: Array<Diagnostic> = [];
		const analyzer = sourceOptions.getAnalyzerType(file.id);

		// Transform if Svelte. transformSvelteSource returns ingest diagnostics
		// directly (transform_failed on throw, source_map_failed on map error).
		// Runs regardless of mode — the LS host needs the virtual for checker
		// state, independent of how we obtain dependency edges.
		let virtual: SvelteVirtualFile | undefined;
		let transformFailed = false;
		if (analyzer === 'svelte') {
			const tres = transformSvelteSource(file);
			for (const d of tres.diagnostics) ingestDiagnostics.push(d);
			if (tres.virtual) {
				virtual = tres.virtual;
			} else {
				transformFailed = true;
			}
		}

		// Lex import specifiers — skipped when caller supplied pre-resolved deps.
		// CSS/JSON files have nothing to lex; transform_failed Svelte has no
		// virtual content to lex. The parse tolerates malformed source, so the
		// catch only guards an unexpected throw.
		let specifiers: Array<string> = [];
		if (
			!usePreResolved &&
			!transformFailed &&
			(analyzer === 'typescript' || analyzer === 'svelte')
		) {
			try {
				specifiers = virtual ? lexImports(virtual.content) : lexImports(file.content, file.id);
			} catch (err) {
				ingestDiagnostics.push({
					kind: 'import_parse_failed',
					file: file.id,
					message: `Failed to parse imports: ${toErrorMessage(err)}`,
					severity: 'warning'
				});
			}
		}

		return {
			file,
			virtual,
			transformFailed,
			ingestDiagnostics,
			specifiers,
			resolverIdentity: resolver?.identity,
			cacheHit: false,
			previousVirtualPath,
			preResolvedDeps: usePreResolved ? preResolvedDeps : undefined
		};
	};

	/**
	 * The dependencies to store for a file's resolved imports: source files only, each once, in the
	 * order they're imported. Phase 3 and `healUnresolvedEdges` have to agree on this.
	 */
	const depsFromResolved = (resolved: ReadonlyArray<string | null>): Array<string> => {
		const depSet = new Set<string>();
		for (const r of resolved) {
			if (r === null) continue;
			if (!isSource(r, sourceOptions)) continue;
			depSet.add(r);
		}
		return [...depSet];
	};

	/**
	 * Whether an import is unresolved and worth trying again. A Node builtin isn't: it's never
	 * resolved.
	 */
	const hasDeferredResolution = (
		specifiers: ReadonlyArray<string>,
		resolved: ReadonlyArray<string | null>
	): boolean => specifiers.some((s, i) => resolved[i] === null && !isNodeBuiltin(s));

	/** Phase 3, for one file: store it and hand it to the language service. */
	const phase3 = (
		pending: PendingIngest,
		resolved: ReadonlyArray<string | null>,
		asContext: boolean
	): SetFileResult => {
		if (pending.cacheHit) {
			// A call sets the file's role as well as its content (see
			// `SetFileOptions.context`). Nothing re-ingests on a role change, but
			// the emitted set moves, so the call reports a change.
			const existing = owned.get(pending.file.id)!;
			const context = asContext && isSource(pending.file.id, sourceOptions);
			if (context !== (existing.context === true)) {
				existing.context = context || undefined;
				return { changed: true, diagnostics: [...pending.ingestDiagnostics] };
			}
			// Unchanged. The copy keeps the caller from changing the entry's own array.
			return { changed: false, diagnostics: [...pending.ingestDiagnostics] };
		}

		// Normalize ingest diagnostics to project-root-relative paths before
		// the entry is stored. After this point, `entry.ingestDiagnostics` is
		// normalized at rest — `allIngestDiagnostics()` can read it directly
		// without depending on a later in-place mutation via the aggregate.
		normalizeDiagnosticPaths(pending.ingestDiagnostics, sourceOptions.projectRoot);

		// Build `unfilteredDeps` from one of two sources:
		//   pre-resolved → caller's `file.dependencies`, posixified + filtered
		//   lex+resolve  → resolver task outputs, already posixified, filtered
		// The Set dedupes in first-occurrence order — multiple statements
		// importing the same module (or a duplicate caller-declared edge) are
		// one edge.
		let unfilteredDeps: Array<string>;
		if (pending.preResolvedDeps !== undefined) {
			const depSet = new Set<string>();
			for (const raw of pending.preResolvedDeps) {
				const posix = toPosixPath(raw);
				if (!isSource(posix, sourceOptions)) continue;
				depSet.add(posix);
			}
			unfilteredDeps = [...depSet];
		} else {
			unfilteredDeps = depsFromResolved(resolved);
		}

		// Build a mode-specific entry. The discriminator (`mode`) tags which
		// cache-key field to read on the next ingest: `resolverIdentity` for
		// lex+resolve, `preResolvedDepsSnapshot` for pre-resolved. Snapshot
		// the caller's array on the pre-resolved branch — owning a copy means
		// subsequent caller-side mutation doesn't produce false cache hits.
		const entry: OwnedEntry =
			pending.preResolvedDeps !== undefined
				? {
						mode: 'pre-resolved',
						content: pending.file.content,
						virtual: pending.virtual,
						unfilteredDeps,
						preResolvedDepsSnapshot: pending.preResolvedDeps.slice(),
						ingestDiagnostics: pending.ingestDiagnostics
					}
				: {
						mode: 'lex+resolve',
						content: pending.file.content,
						virtual: pending.virtual,
						unfilteredDeps,
						// Non-null assert: lex+resolve branch implies the batch picked a
						// resolver, so phase 1 stored its identity on the pending entry.
						resolverIdentity: pending.resolverIdentity!,
						ingestDiagnostics: pending.ingestDiagnostics
					};
		if (entry.mode === 'lex+resolve' && hasDeferredResolution(pending.specifiers, resolved)) {
			entry.unresolved = {
				specifiers: pending.specifiers,
				resolved: [...resolved],
				seq: ingestSeq
			};
		}
		if (pending.transformFailed) entry.transformFailed = true;
		if (asContext && isSource(pending.file.id, sourceOptions)) entry.context = true;
		// A path new to the owned set falsifies cached resolution failures, so
		// the generation moves; the dir index is idempotent and just gets told.
		if (!owned.has(pending.file.id)) ownedGeneration++;
		ownedDirs.add(pending.file.id);
		owned.set(pending.file.id, entry);

		// LS push — virtual path for successful Svelte transforms, real path
		// for TS/JS. Any other type is skipped, and the checker reads it from disk.
		// Transform-failed Svelte: no virtual; skip.
		const analyzer = sourceOptions.getAnalyzerType(pending.file.id);
		if (pending.virtual) {
			ls.setFile(pending.virtual.virtualPath, pending.virtual);
		} else if (analyzer === 'typescript') {
			ls.setFile(pending.file.id, pending.file);
		} else if (pending.previousVirtualPath) {
			// Transform regressed (had virtual → now transform_failed). Evict the
			// stale virtual from the LS so other files importing this `.svelte`
			// don't see the prior svelte2tsx output via the checker.
			ls.deleteFile(pending.previousVirtualPath);
		}

		return { changed: true, diagnostics: [...pending.ingestDiagnostics] };
	};

	/**
	 * Ingest a batch in three phases, without the passes that `setFiles` adds after it.
	 *
	 * @returns `rawDeps`, the resolved imports of the files that changed, before any filtering,
	 * from which the context closure starts
	 */
	const runBatch = async (
		files: ReadonlyArray<SourceFileInfo>,
		opts: SetFileOptions | undefined,
		asContext: boolean
	): Promise<{ result: SetFilesResult; rawDeps: Set<string> }> => {
		// Resolver gating: pick one only if any file in the batch lacks
		// `dependencies` (i.e., needs lex+resolve). For fully pre-resolved
		// batches the resolver is never consulted, so we skip `pickResolver`
		// entirely — that avoids constructing the lazy default
		// (`createDefaultResolver`) for consumers like the Gro filer that
		// always hand over pre-resolved deps.
		const needsResolver = files.some((f) => f.dependencies === undefined);
		// Normalize the per-call override (bare fn → fresh identity each call).
		const resolver: ImportResolver | null = needsResolver
			? pickResolver(normalizeResolveImport(opts?.resolveImport))
			: null;

		// Drop resolution state cached before the owned set last changed shape.
		// The default resolver caches `ts.resolveModuleName` results for its
		// lifetime, failed lookups included — without this, a dep ingested
		// after an importer already failed to resolve it would never produce an
		// edge, however many times the importer changed afterwards. A resolver
		// that has never run here counts as stale (no entry ≠ current
		// generation), which costs one no-op clear on a cold cache.
		if (resolver !== null && resolverGenerations.get(resolver) !== ownedGeneration) {
			resolver.invalidate?.();
			resolverGenerations.set(resolver, ownedGeneration);
		}

		// Posixify ids at ingest — the internal contract is forward-slash
		// everywhere. Skip the clone when the input is already POSIX (common
		// path on Linux/macOS).
		const normalizedFiles = files.map((f) => {
			const posixId = toPosixPath(f.id);
			return posixId === f.id ? f : { ...f, id: posixId };
		});

		// Overlay the batch onto the resolution host's view for the duration
		// of the phases — see `pendingBatch`.
		for (const f of normalizedFiles) {
			pendingBatch.set(f.id, f.content);
			pendingDirs.add(f.id);
		}
		try {
			// Phase 1: sync per-file transform + lex.
			const pendings: Array<PendingIngest> = [];
			for (const file of normalizedFiles) {
				pendings.push(phase1(file, resolver));
			}

			// Phase 2: parallel resolve. `Promise.resolve(sync)` adapts sync resolvers
			// without per-call branching; async resolvers (Vite/Rollup) parallelize
			// naturally. Each task returns its (file, idx, resolved) tuple so we can
			// scatter results back into the right pending entry.
			//
			// Resolver throws are caught per-task and emitted as `resolver_failed`
			// ingest diagnostics on the importing file. Treating throws as `null`
			// (legitimately unresolvable) would silently mask buggy resolvers; the
			// distinction matters for LSP-style consumers that publish failures.
			interface ResolveTask {
				pendingIdx: number;
				specIdx: number;
				specifier: string;
			}
			const tasks: Array<ResolveTask> = [];
			for (let pi = 0; pi < pendings.length; pi++) {
				const p = pendings[pi]!;
				// Load-bearing beyond the wasted work it avoids: a cache hit's
				// `ingestDiagnostics` is the *stored* array, already normalized at
				// rest, and phase 3 skips it — so a `resolver_failed` pushed here
				// would never be normalized and would ship an absolute path.
				if (p.cacheHit) continue;
				for (let si = 0; si < p.specifiers.length; si++) {
					// Skip Node builtins — never a source file, and routing them
					// through a host resolver (Vite/Rollup) provokes spurious
					// "externalized for browser compatibility" warnings. The
					// resolved slot stays `null` (its pre-filled default).
					if (isNodeBuiltin(p.specifiers[si]!)) continue;
					tasks.push({ pendingIdx: pi, specIdx: si, specifier: p.specifiers[si]! });
				}
			}
			// Resolver invariant: `tasks` non-empty implies `resolver !== null`.
			// A task is only enqueued for a non-cache-hit pending with at least
			// one specifier, which by phase 1's logic implies the file went
			// through the lex+resolve branch, which only runs when at least one
			// file in the batch lacks `dependencies` — i.e., `needsResolver` was
			// `true` and a resolver was picked. Convert this unreachable-by-
			// invariant into unreachable-by-throw so the `resolver!` below has
			// an explicit runtime defense rather than relying on the chain.
			if (tasks.length > 0 && resolver === null) {
				throw new Error(
					'svelte-docinfo: phase-2 invariant violated — tasks pending without a resolver'
				);
			}
			const taskResults = await mapConcurrent(tasks, MAX_RESOLVE_CONCURRENCY, async (t) => {
				const pending = pendings[t.pendingIdx]!;
				try {
					const resolved = await resolver!.resolve(t.specifier, pending.file.id);
					// Posixify resolver output — custom resolvers (Vite/Rollup,
					// user-supplied) may emit native paths on Windows. The TS
					// default resolver already returns POSIX, so this is a no-op
					// there. Storing POSIX keeps unfilteredDeps consistent with
					// owned-set keys in `query()`'s ownedIds filter.
					return {
						...t,
						resolved: resolved === null ? null : toPosixPath(resolved),
						error: undefined
					};
				} catch (err) {
					return {
						...t,
						resolved: null,
						error: toErrorMessage(err)
					};
				}
			});

			// Group resolved results by pending index for phase 3. Resolver errors
			// land on the importing file's ingest diagnostics so per-file grouping
			// (LSP publish, etc.) keeps them attached to the right source.
			// Dedup on (pendingIdx, specifier) — duplicate imports of the same path
			// throw N times, but the diagnostic carries no per-import-site info, so
			// emitting once per specifier keeps the output non-redundant.
			const resolvedByPending: Array<Array<string | null>> = pendings.map((p) =>
				p.cacheHit ? [] : new Array<string | null>(p.specifiers.length).fill(null)
			);
			const seenFailures = new Map<number, Set<string>>();
			for (const r of taskResults) {
				resolvedByPending[r.pendingIdx]![r.specIdx] = r.resolved;
				if (r.error === undefined) continue;
				let seen = seenFailures.get(r.pendingIdx);
				if (!seen) {
					seen = new Set();
					seenFailures.set(r.pendingIdx, seen);
				}
				if (seen.has(r.specifier)) continue;
				seen.add(r.specifier);
				const pending = pendings[r.pendingIdx]!;
				pending.ingestDiagnostics.push({
					kind: 'resolver_failed',
					file: pending.file.id,
					message: `Import resolver threw for "${r.specifier}": ${r.error}`,
					severity: 'warning',
					specifier: r.specifier
				});
			}

			// Raw dependency targets of the batch's changed files (posixified,
			// pre-`isSource`) — the context-closure seed. Cache-hit entries
			// contribute nothing: their closure was walked when they last changed,
			// and a context file missed then (e.g. an unreadable candidate)
			// self-heals on the importer's next change.
			const rawDeps = new Set<string>();
			for (let i = 0; i < pendings.length; i++) {
				const p = pendings[i]!;
				if (p.cacheHit) continue;
				if (p.preResolvedDeps !== undefined) {
					for (const raw of p.preResolvedDeps) rawDeps.add(toPosixPath(raw));
				} else {
					for (const r of resolvedByPending[i]!) {
						if (r !== null) rawDeps.add(r);
					}
				}
			}

			// Phase 3: serial per-file LS push + entry write. Single LS mutator
			// across the batch — no interleaved updates from concurrent tasks.
			const perFile = new Map<string, SetFileResult>();
			const changedIds = new Set<string>();
			const aggregateDiagnostics: Array<Diagnostic> = [];

			for (let i = 0; i < pendings.length; i++) {
				const pending = pendings[i]!;
				const result = phase3(pending, resolvedByPending[i]!, asContext);
				perFile.set(pending.file.id, result);
				if (result.changed) changedIds.add(pending.file.id);
				for (const d of result.diagnostics) aggregateDiagnostics.push(d);
			}

			return { result: { changedIds, diagnostics: aggregateDiagnostics, perFile }, rawDeps };
		} finally {
			// Whole-overlay clear rather than per-file removal: the overlay is
			// exactly this batch (never nested, never overlapping), so there is
			// nothing else in it to preserve.
			pendingBatch.clear();
			pendingDirs.clear();
		}
	};

	// Context-closure ingest (see `AnalysisSessionOptions.contextClosure`).

	const contextClosureEnabled = options.contextClosure ?? true;
	const rootPrefix = sourceOptions.projectRoot.endsWith('/')
		? sourceOptions.projectRoot
		: `${sourceOptions.projectRoot}/`;

	/**
	 * Whether an import's target is a file to read as context (see
	 * `AnalysisSessionOptions.contextClosure`). One that passes `isSource` counts too, TypeScript
	 * files included, since a component can be behind any number of them.
	 */
	const isContextCandidate = (dep: string): boolean =>
		!owned.has(dep) &&
		dep.startsWith(rootPrefix) &&
		!hasBaselineExcludedSegment(dep.slice(rootPrefix.length)) &&
		sourceOptions.getAnalyzerType(dep) !== null;

	/**
	 * Read the context files that `seedDeps` lead to, a level of imports at a time, until there are
	 * no new ones. A file that can't be read is skipped, and is tried again when a file that
	 * imports it changes.
	 */
	const ingestContextClosure = async (
		seedDeps: ReadonlySet<string>,
		opts: SetFileOptions | undefined
	): Promise<void> => {
		const attempted = new Set<string>();
		let candidates = [...seedDeps].filter(isContextCandidate);
		while (candidates.length > 0) {
			for (const c of candidates) attempted.add(c);
			const loaded = await mapConcurrent(candidates, MAX_FILE_CONCURRENCY, async (id) => {
				try {
					return { id, content: await readFile(id, 'utf-8') };
				} catch {
					return null;
				}
			});
			const files = loaded.filter((f) => f !== null);
			if (files.length === 0) return;
			const batch = await runBatch(files, opts, true);
			candidates = [...batch.rawDeps].filter((id) => !attempted.has(id) && isContextCandidate(id));
		}
	};

	/**
	 * Resolve again what earlier calls couldn't, after a call that added files. The importer itself
	 * hasn't changed, so setting it again would do nothing, and a watcher reports only the file
	 * that was added.
	 *
	 * Only unresolved imports are tried, and only for files last resolved by a resolver with the
	 * same `identity`. When one resolves, its `resolver_failed` diagnostic is dropped. If the
	 * resolver throws here, the import stays unresolved for the next call that adds a file.
	 *
	 * Two cases are left until the importer itself changes. A file that is found this way isn't
	 * read as context if the session doesn't hold it. And an import that resolved to a file on disk
	 * isn't tried again when a new file would now come first (`dep.ts` before `dep.js`).
	 */
	const healUnresolvedEdges = async (opts: SetFileOptions | undefined): Promise<void> => {
		// A scan of the owned set rather than a side index of deferred entries:
		// it can't desync, and it only runs on a batch that added paths.
		const stale: Array<[string, OwnedEntryLexResolve]> = [];
		for (const [id, entry] of owned) {
			if (entry.mode === 'lex+resolve' && entry.unresolved && entry.unresolved.seq !== ingestSeq) {
				stale.push([id, entry]);
			}
		}
		if (stale.length === 0) return;

		const resolver = pickResolver(normalizeResolveImport(opts?.resolveImport));
		const retries: Array<{ id: string; entry: OwnedEntryLexResolve; slot: number }> = [];
		for (const [id, entry] of stale) {
			if (entry.resolverIdentity !== resolver.identity) continue;
			const { specifiers, resolved } = entry.unresolved!;
			for (let i = 0; i < specifiers.length; i++) {
				if (resolved[i] === null && !isNodeBuiltin(specifiers[i]!)) {
					retries.push({ id, entry, slot: i });
				}
			}
		}
		if (retries.length === 0) return;

		const results = await mapConcurrent(retries, MAX_RESOLVE_CONCURRENCY, async (r) => {
			try {
				const resolved = await resolver.resolve(r.entry.unresolved!.specifiers[r.slot]!, r.id);
				return { ...r, resolved: resolved === null ? null : toPosixPath(resolved) };
			} catch {
				return { ...r, resolved: null };
			}
		});

		const attempted = new Set<OwnedEntryLexResolve>();
		const settled = new Map<OwnedEntryLexResolve, Set<string>>();
		for (const r of results) {
			attempted.add(r.entry);
			if (r.resolved === null) continue;
			r.entry.unresolved!.resolved[r.slot] = r.resolved;
			let specifiers = settled.get(r.entry);
			if (!specifiers) {
				specifiers = new Set();
				settled.set(r.entry, specifiers);
			}
			specifiers.add(r.entry.unresolved!.specifiers[r.slot]!);
		}
		for (const entry of attempted) {
			const { specifiers, resolved } = entry.unresolved!;
			const settledSpecifiers = settled.get(entry);
			if (settledSpecifiers) {
				entry.unfilteredDeps = depsFromResolved(resolved);
				// A `resolver_failed` for a specifier that now resolves is no
				// longer true — durable ingest diagnostics would otherwise
				// publish it (LSP, the Vite virtual module) for the session's
				// life. Phase 2 emits at most one per (file, specifier), so
				// matching on the specifier drops exactly the settled ones.
				if (entry.ingestDiagnostics.length > 0) {
					entry.ingestDiagnostics = entry.ingestDiagnostics.filter(
						(d) => d.kind !== 'resolver_failed' || !settledSpecifiers.has(d.specifier)
					);
				}
			}
			if (hasDeferredResolution(specifiers, resolved)) {
				// Attempted under this call, so don't retry within it; the next
				// call that adds a path tries the remainder again — the specifier
				// it needs may be exactly what that call brings.
				entry.unresolved!.seq = ingestSeq;
			} else {
				// All settled — drop the retry state so the entry stops being scanned.
				entry.unresolved = undefined;
			}
		}
	};

	const setFiles = async (
		files: ReadonlyArray<SourceFileInfo>,
		opts?: SetFileOptions
	): Promise<SetFilesResult> => {
		ingestSeq++;
		const generationBefore = ownedGeneration;
		const { result, rawDeps } = await runBatch(files, opts, opts?.context === true);
		if (contextClosureEnabled) await ingestContextClosure(rawDeps, opts);
		// Only additions can settle a deferred resolution, and `deleteFile`
		// moves the generation too — but a batch never deletes, so a moved
		// generation here means paths were added.
		if (ownedGeneration !== generationBefore) await healUnresolvedEdges(opts);
		return result;
	};

	const setFile = async (file: SourceFileInfo, opts?: SetFileOptions): Promise<SetFileResult> => {
		const batch = await setFiles([file], opts);
		return batch.perFile.get(toPosixPath(file.id))!;
	};

	// synchronous, but returns a promise like `setFile`
	const deleteFile = (id: string): Promise<void> => {
		const posixId = toPosixPath(id);
		const entry = owned.get(posixId);
		if (!entry) return Promise.resolve();
		if (entry.virtual) {
			ls.deleteFile(entry.virtual.virtualPath);
		} else {
			ls.deleteFile(posixId);
		}
		owned.delete(posixId);
		ownedDirs.remove(posixId);
		ownedGeneration++;
		return Promise.resolve();
	};

	const has = (id: string): boolean => owned.has(toPosixPath(id));
	const list = (): ReadonlyArray<string> => [...owned.keys()];

	const allIngestDiagnostics = (): Array<Diagnostic> => {
		const out: Array<Diagnostic> = [];
		for (const entry of owned.values()) {
			for (const d of entry.ingestDiagnostics) out.push(d);
		}
		return out;
	};

	const query = (opts?: QueryOptions): AnalyzeResultJson => {
		// Build query inputs from owned entries — gated by `isSource`, per cache
		// strategy A (store unfiltered, filter at query). Owned files outside
		// `sourcePaths` or matching `exclude` emit no module: they exist to give
		// the checker in-memory content (unsaved buffers, virtual files — the LS
		// host serves owned entries before falling back to disk), and gating at
		// query rather than ingest keeps that context intact while duplicates,
		// re-export resolution, and dependents all see only the emitted set.
		// Dependency edges were already `isSource`-filtered at ingest; filtering
		// against the emitted set here makes the invariant local — output never
		// references a module it doesn't contain. (`analyzeCore` drops the edges
		// to a file it skips, `module_skipped`, which this set can't know.)
		const log = opts?.log ?? options.log;
		const emittedIds = new Set<string>();
		for (const [id, entry] of owned) {
			if (!entry.context && isSource(id, sourceOptions)) emittedIds.add(id);
		}
		// the gate is silent in diagnostics (context files are a supported use,
		// not a problem) — but a misconfigured sourcePaths yields an empty
		// result with zero signal, so surface the count as info
		const gatedCount = owned.size - emittedIds.size;
		if (gatedCount > 0) {
			log?.info(
				`Source gate: ${gatedCount} of ${owned.size} owned files emit no module (outside sourcePaths, matching exclude, or context-only)`
			);
		}
		const sourceFiles: Array<SourceFileInfo> = [];
		const contextSvelteFiles: Array<SourceFileInfo> = [];
		const svelteVirtualFiles = new Map<string, SvelteVirtualFile>();
		const transformFailedIds = new Set<string>();

		// Analysis order is sorted, not ingest order, so output is a function of
		// the owned file set. TypeScript prints a union with no alias origin
		// (`z.enum` members, literal unions) in type-creation order, so the
		// order the checker first visits files in reorders those members;
		// ingest order varies with the filesystem crawl and with which files
		// an incremental session received first.
		const ownedSorted = [...owned].sort((a, b) => compareStrings(a[0], b[0]));
		for (const [id, entry] of ownedSorted) {
			if (!emittedIds.has(id)) {
				// Non-emitting Svelte file with a good virtual (context closure, or
				// a caller-pushed gated input): offered to `analyzeCore` as canonical-fill
				// context so a public re-export of a gated component documents
				// with props. Analyzed only when referenced; never emits.
				if (entry.virtual && !entry.transformFailed) {
					contextSvelteFiles.push({ id, content: entry.content, dependencies: [] });
					svelteVirtualFiles.set(id, entry.virtual);
				}
				continue;
			}
			const filteredDeps = entry.unfilteredDeps.filter((d) => emittedIds.has(d));
			sourceFiles.push({ id, content: entry.content, dependencies: filteredDeps });
			if (entry.virtual) svelteVirtualFiles.set(id, entry.virtual);
			if (entry.transformFailed) transformFailedIds.add(id);
		}

		// Compute bidirectional dependents from the filtered forward edges.
		const filesWithDeps = computeDependents(sourceFiles);

		// `getProgram()` returns the same `ts.Program` reference as the prior
		// call when no version bumped, or a fresh program reusing unchanged
		// ASTs via the document registry.
		const program = ls.getProgram();

		const result = analyzeCore({
			sourceFiles: filesWithDeps,
			sourceOptions,
			program,
			svelteVirtualFiles,
			transformFailedIds,
			contextSvelteFiles,
			fileExists: (file) => owned.has(file) || ts.sys.fileExists(file),
			onDuplicates: opts?.onDuplicates,
			log
		});

		return result;
	};

	const dispose = (): void => {
		ls.dispose();
		owned.clear();
		ownedDirs.clear();
	};

	return {
		setFile,
		setFiles,
		deleteFile,
		has,
		list,
		query,
		allIngestDiagnostics,
		getProgram: () => ls.getProgram(),
		dispose
	};
};
