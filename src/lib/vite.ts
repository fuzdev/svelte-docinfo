/**
 * The Vite plugin. It serves the analysis of a project's source files as the module
 * `virtual:svelte-docinfo`, and in dev it analyzes again as they change.
 *
 * Import the result anywhere in the app:
 *
 * ```ts
 * import {modules, diagnostics} from 'virtual:svelte-docinfo';
 * ```
 *
 * Empty arrays and `false` flags are left out of `modules` (see `AnalyzeResultJsonWire`).
 * `parseAnalyzeResult` restores them.
 *
 * For its types, add this to `app.d.ts`:
 *
 * ```ts
 * /// <reference types="svelte-docinfo/virtual-svelte-docinfo.js" />
 * ```
 *
 * In dev the plugin keeps one `AnalysisSession` and passes it the files that change, in batches
 * (`hmrDebounceMs`). When the output differs, it invalidates the virtual module in every
 * environment that loaded it, and reloads the page if the browser loaded it.
 *
 * Dev output should match a fresh build of the same tree, so only the files that discovery selects
 * become modules. An edit to any other file the session owns only refreshes what the checker sees.
 * A new source file runs discovery again.
 *
 * Dev needs Vite 6 or later (`configureServer` throws without it), and a plugin object serves one
 * dev server at a time.
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import svelteDocinfo from 'svelte-docinfo/vite.js';
 *
 * export default defineConfig({
 *   plugins: [
 *     sveltekit(),
 *     svelteDocinfo(),
 *   ],
 * });
 * ```
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Environment, Logger as ViteLogger, Plugin, ViteDevServer } from 'vite';

import type ts from 'typescript';

import {
	createAnalysisCache,
	createAnswerRecorder,
	hashText,
	type AnalysisCache
} from './analysis-cache.ts';
import { createAnalysisSession, type AnalysisSession } from './session.ts';
import { declarationFileRoots, type RootFileNames } from './typescript-program.ts';
import { normalizeDiagnosticPaths, type OnDuplicates } from './analyze-core.ts';
import { discoverSourceFiles, type Discovery } from './discovery.ts';
import { getDefaultAnalyzer, type SourceFileInfo } from './source.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { AnalysisLog } from './log.ts';
import { compactReplacer } from './declaration-helpers.ts';
import {
	createSourceOptionsWithInclude,
	isSource,
	type ExcludeOption,
	type ModuleSourceOptions,
	type SourceOptionsOverrides
} from './source-config.ts';
import { noDepsResolver, type ImportResolver } from './dep-resolver.ts';
import { toPosixPath } from './paths.ts';
import { toErrorMessage } from './error.ts';

const VIRTUAL_ID = 'virtual:svelte-docinfo';
const RESOLVED_VIRTUAL_ID = '\0virtual:svelte-docinfo';

/** Stable resolver identity for Vite's plugin-container resolver in dev mode. */
const VITE_DEV_IDENTITY = 'vite-plugin-container';

/**
 * Startup throws on `discovery: 'exports'` with `include`, on a source path or `include` pattern
 * outside `projectRoot`, and on a tsconfig that can't be loaded.
 */
export interface VitePluginSvelteDocinfoOptions {
	/**
	 * The project's root directory, which every other path and pattern here is relative to. A
	 * relative one resolves against the working directory.
	 *
	 * In dev, the source paths are watched even outside Vite's `root`. An edit to an imported file
	 * that is outside both can go unnoticed.
	 *
	 * @default Vite's `root`
	 */
	projectRoot?: string;
	/**
	 * Globs for the files to analyze, relative to `projectRoot`, or absolute inside it.
	 *
	 * The directory each pattern starts from joins `sourceOptions.sourcePaths`. That can change the
	 * module paths, which are relative to the directory the source paths share. With
	 * `sourceOptions.sourceRoot` set, they stay relative to it, and a pattern that starts outside it
	 * throws.
	 *
	 * Left out, `discovery` decides which files are found.
	 */
	include?: Array<string>;
	/**
	 * Globs for the files to leave out of the output, relative to `projectRoot`. An array replaces
	 * the default, which leaves out tests and `internal/` directories, and a function extends it
	 * (see `ExcludeOption`).
	 *
	 * When this is set, `sourceOptions.exclude` is ignored.
	 */
	exclude?: ExcludeOption;
	/**
	 * Whether to resolve imports. With `false`, `ModuleJson.dependencies` and `dependents` are
	 * empty.
	 *
	 * It also stops the search for files that discovery leaves out, such as those in `internal/`.
	 * Types taken from a component there can then be lost, often to `any`, a re-export of one has no
	 * props, and in dev an edit to such a file goes unnoticed. No diagnostic says so.
	 *
	 * @default true
	 */
	resolveDependencies?: boolean;
	/**
	 * How to find the source files: from package.json `exports`, by glob, or from `exports` with a
	 * glob when that finds none (see `Discovery`).
	 *
	 * @default 'auto'
	 */
	discovery?: Discovery;
	/**
	 * The build output's directory, which package.json `exports` paths are mapped back from. It's
	 * relative to `projectRoot`, or absolute inside it. Discovery by glob doesn't use it.
	 *
	 * @default 'dist'
	 */
	distDir?: string;
	/**
	 * The source directories and the other source options, over `DEFAULT_SOURCE_OPTIONS`, which
	 * documents `src/lib` (see `ModuleSourceOptions`).
	 */
	sourceOptions?: SourceOptionsOverrides;
	/**
	 * Checks that declaration names are unique across modules (see `OnDuplicates`). Left out,
	 * nothing is checked.
	 *
	 * `'throw'` fails a build, or the start of the dev server. A duplicate that an edit adds in dev
	 * logs an error, and the virtual module keeps its last output.
	 */
	onDuplicates?: OnDuplicates;
	/**
	 * The path to the tsconfig, relative to `projectRoot`, and looked for in its parent directories
	 * too, or `false` to analyze without one (see `LoadTsconfigOptions.tsconfig`).
	 *
	 * An edit to the tsconfig takes effect when the dev server restarts.
	 *
	 * @default 'tsconfig.json'
	 */
	tsconfig?: string | false;
	/** Compiler options merged over the tsconfig's (see `LoadTsconfigOptions.compilerOptions`). */
	compilerOptions?: ts.CompilerOptions;
	/**
	 * Root files for the program in place of the tsconfig's (see `RootFileNames`).
	 *
	 * @default the tsconfig's roots
	 */
	rootFileNames?: RootFileNames;
	/**
	 * How long the dev server waits after a change before it analyzes again, in milliseconds, so
	 * that files saved together are analyzed together. The wait starts at the first change, and
	 * later ones don't extend it.
	 *
	 * @default 100
	 */
	hmrDebounceMs?: number;
	/**
	 * Whether a build, or a server that watches nothing such as `vitest run`'s, can take the output
	 * that an earlier start kept in Vite's `cacheDir`, when nothing it was made from has changed.
	 *
	 * A function for `rootFileNames` or `sourceOptions.getAnalyzerType` turns this off, other than
	 * `declarationFileRoots` and `getDefaultAnalyzer`. An analysis that logged a warning or an error
	 * isn't kept, or the next start wouldn't log it.
	 *
	 * @default true
	 */
	cache?: boolean;
}

/**
 * Creates the plugin that serves a project's analysis as `virtual:svelte-docinfo`.
 *
 * In dev the page reloads when the output changes, if the browser has loaded the module.
 *
 * A component that doesn't parse doesn't fail the analysis. It is reported in the virtual module's
 * `diagnostics`. A syntax error in a TypeScript file isn't reported.
 */
const svelteDocinfo = (options: VitePluginSvelteDocinfoOptions = {}): Plugin => {
	const {
		include,
		exclude,
		resolveDependencies = true,
		discovery,
		distDir,
		sourceOptions,
		onDuplicates,
		hmrDebounceMs = 100,
		cache = true
	} = options;

	let projectRoot: string;
	let resolvedSourceOptions: ModuleSourceOptions;
	let logger: ViteLogger | null = null;
	let cacheDir: string | undefined;
	let modulesJson = '[]';
	let diagnosticsJson = '[]';
	let cachedModuleCode: string | null = null;
	/**
	 * The dev server that the session serves: resolving imports, invalidating, and reloading go
	 * through it. `null` in a build.
	 *
	 * `configureServer` records a server as `pendingServer` without switching to it. The
	 * `buildStart` of its client environment adopts it here, which runs when the server starts (in
	 * middleware mode during creation, otherwise at `listen`) or on the first resolve through that
	 * environment, whichever comes first.
	 *
	 * Adopting in `configureServer` would break a restart that fails. A restart that reuses this
	 * plugin builds the new server before it closes the old one. When a later plugin's
	 * `configureServer` throws, Vite logs the failure and keeps the old server running. The plugin
	 * would then invalidate the dead server's graphs and reload its clients, while the live one
	 * served stale output. Resolving through the dead server's plugin container would also start
	 * it, and run this `buildStart` again against it.
	 *
	 * One case is left: in middleware mode the new server starts during its creation, so a failure
	 * after that (another plugin's client `buildStart` throws) leaves the plugin on the failed
	 * server. Nothing signals it.
	 */
	let server: ViteDevServer | null = null;
	let pendingServer: ViteDevServer | null = null;
	/**
	 * Every server ever adopted. Watcher events from one that wasn't are dropped: its creation
	 * failed, or it hasn't started yet.
	 *
	 * The watcher of an adopted server keeps feeding the session until Vite closes it, so a
	 * middleware-mode restart, which adopts the new server before it closes the old one, loses no
	 * event in between. An event that both watchers report is harmless, by the event sequence check
	 * and the session's content check.
	 */
	const adoptedServers = new WeakSet<ViteDevServer>();
	let session: AnalysisSession | null = null;
	/** The environment whose `buildStart` created `session`. In dev, only its `buildEnd` disposes it. */
	let sessionEnvironment: Environment | null = null;

	/**
	 * The diagnostics of the last discovery pass, which runs at the start and when a source file
	 * appears. They are kept here because the session doesn't know of discovery: it takes the files
	 * that the plugin passes it.
	 */
	let discoveryDiagnostics: Array<Diagnostic> = [];

	// Resolver wiring
	/**
	 * Resolves imports in dev, through the client environment's `pluginContainer`. That is what the
	 * mixed `server.pluginContainer` delegates to without `ssr`.
	 */
	const viteDevResolver: ImportResolver = {
		resolve: async (specifier, fromFile) => {
			// Outside the `try`: `configureServer` rejects servers without
			// `environments`, and anything else unexpected here throws to the
			// session, which records `resolver_failed` per specifier instead of
			// reading it as "no dependency"
			const { pluginContainer } = server!.environments.client;
			try {
				const r = await pluginContainer.resolveId(specifier, fromFile);
				return r?.id ?? null;
			} catch {
				return null;
			}
		},
		identity: VITE_DEV_IDENTITY
	};

	// In-flight analysis tracking
	// Initial analysis runs once in buildStart; HMR flushes run on debounce.
	// `load()` awaits both, so an import during one gets its result.
	let initialPromise: Promise<void> | null = null;
	let hmrFlushPromise: Promise<void> | null = null;
	const waitInflight = async (): Promise<void> => {
		if (initialPromise) await initialPromise;
		if (hmrFlushPromise) await hmrFlushPromise;
	};

	/**
	 * The changes that no flush has taken yet, from path to new content, or to `null` for a deleted
	 * file. `flushBatch` drains it, and an event that arrives while it runs waits for the next one.
	 */
	const pendingChanges = new Map<string, string | null>();
	/**
	 * Paths with an `add` event not yet acted on, the event that can change what discovery selects
	 * (see `flushBatch`). A path is recorded when the event fires, not when its read lands: a
	 * `change` arriving during the read supersedes the content, and the file is no less new for it.
	 * A path leaves when a flush carries its content, or when the file or the session is gone.
	 */
	const pendingAdds = new Set<string>();

	let eventSeqCounter = 0;
	/**
	 * The number of the latest watcher event for each path. A handler that reads the file takes the
	 * number first, and drops what it read if a newer event has been counted since. Without this, an
	 * `unlink` that arrives during a `change`'s read is lost when the read lands with the content
	 * of a file that is gone. The `unlink` of a file the session doesn't own isn't counted.
	 */
	const eventSeqs = new Map<string, number>();
	const stampEvent = (path: string): number => {
		const seq = ++eventSeqCounter;
		eventSeqs.set(path, seq);
		return seq;
	};
	const isLatestEvent = (path: string, seq: number): boolean => eventSeqs.get(path) === seq;

	/**
	 * The virtual module's code. It has no `import.meta.hot.accept()`: a data module that accepts
	 * itself runs again on an update while its importers (such as a layout that builds a `Library`
	 * from `modules`) keep the old values. The page reloads instead (`invalidateAndReload`).
	 */
	const buildModuleCode = (): string => {
		if (cachedModuleCode !== null) return cachedModuleCode;
		cachedModuleCode = [
			`export const modules = ${modulesJson};`,
			`export const diagnostics = ${diagnosticsJson};`,
			`export default {modules, diagnostics};`
		].join('\n');
		return cachedModuleCode;
	};

	/**
	 * Publish a query's result, with the diagnostics of ingest and discovery added. Returns whether
	 * the output changed.
	 */
	const updateOutputFromQuery = (
		modules: ReadonlyArray<unknown>,
		queryDiagnostics: ReadonlyArray<Diagnostic>
	): boolean => {
		// `compactReplacer` gives `undefined` for an empty array at the root
		const newModulesJson = modules.length === 0 ? '[]' : JSON.stringify(modules, compactReplacer);
		// the session has no discovery diagnostics (see `discoveryDiagnostics`)
		const ingest = session ? session.allIngestDiagnostics() : [];
		const merged: Array<Diagnostic> = [...ingest, ...discoveryDiagnostics, ...queryDiagnostics];
		const newDiagnosticsJson = JSON.stringify(merged);
		if (newModulesJson === modulesJson && newDiagnosticsJson === diagnosticsJson) return false;
		modulesJson = newModulesJson;
		diagnosticsJson = newDiagnosticsJson;
		cachedModuleCode = null;
		return true;
	};

	/**
	 * Invalidate the virtual module in every dev environment that loaded it, then reload the
	 * browser.
	 *
	 * Each environment has its own module graph. The client's backs the browser, and a server's
	 * (SvelteKit's `ssr`, or one that a framework or adapter names) backs SSR, so this walks them
	 * all rather than a fixed pair. Only the client has browsers to reload, and the reload is
	 * skipped when none has loaded the module.
	 */
	const invalidateAndReload = (): void => {
		if (!server) return;
		for (const { moduleGraph } of Object.values(server.environments)) {
			const mod = moduleGraph.getModuleById(RESOLVED_VIRTUAL_ID);
			if (mod) moduleGraph.invalidateModule(mod);
		}
		const { client } = server.environments;
		if (!client.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ID)) return;
		// `path: '*'` is Vite's own form for a reload not tied to an HTML file;
		// the client reloads unconditionally for any path not ending in `.html`
		client.hot.send({ type: 'full-reload', path: '*' });
	};

	const errorLog = (err: unknown): void => {
		const log: Pick<AnalysisLog, 'error'> = logger ?? { error: (msg) => console.error(msg) };
		const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
		log.error(`[svelte-docinfo] ${message}`);
	};

	/**
	 * Whether an edit to the file is analyzed: it's a source file, or one the session owns as
	 * context, such as an `internal/` module that a public one imports. A context file emits no
	 * module, but its types reach the output of those that do.
	 *
	 * A context file that fails `isSource`, created after its importer was last ingested, is owned
	 * from the importer's next change, since the dev resolver doesn't cache misses (see
	 * `AnalysisSessionOptions.contextClosure`). Until then its events are dropped.
	 */
	const isWatchedFile = (file: string): boolean =>
		isSource(file, resolvedSourceOptions) || (session?.has(file) ?? false);

	/**
	 * The files that discovery selected: the session's inputs, and the only ones that emit a
	 * module. Everything else it owns is context.
	 *
	 * The session takes a file's role from each call (`SetFileOptions.context`), so the plugin has
	 * to remember it. Otherwise an edit to a context file that passes `isSource` would turn it
	 * into a module, which a cold build of the same tree wouldn't have.
	 */
	let inputIds: Set<string> = new Set();

	const discover = (): ReturnType<typeof discoverSourceFiles> =>
		discoverSourceFiles({
			sourceOptions: resolvedSourceOptions,
			include,
			discovery,
			distDir,
			log: logger ?? undefined
		});

	/** The cache of this start's output, or `null` when it can't have one. */
	const openCache = (resolverName: string): AnalysisCache | null => {
		if (!cache || !cacheDir) return null;
		const { getAnalyzerType, ...serializableSourceOptions } = resolvedSourceOptions;
		// what another function returns can change with nothing here to show it
		if (getAnalyzerType !== getDefaultAnalyzer) return null;
		const { rootFileNames } = options;
		if (typeof rootFileNames === 'function' && rootFileNames !== declarationFileRoots) return null;
		return createAnalysisCache(
			join(cacheDir, 'svelte-docinfo'),
			JSON.stringify({
				resolverName,
				sourceOptions: serializableSourceOptions,
				onDuplicates,
				tsconfig: options.tsconfig,
				compilerOptions: options.compilerOptions,
				rootFileNames:
					typeof rootFileNames === 'function' ? 'declarationFileRoots' : (rootFileNames ?? null)
			})
		);
	};

	/**
	 * The first analysis, run by `buildStart`: from the cache when nothing watches and the entry
	 * still holds, else through a new session.
	 *
	 * @param resolver - `undefined` for the session's default
	 */
	const runInitialAnalysis = async (resolver: ImportResolver | undefined): Promise<void> => {
		const watches = !!server && server.config.server.watch !== null;
		const store = openCache(
			resolver === undefined ? 'default' : resolver === noDepsResolver ? 'none' : VITE_DEV_IDENTITY
		);
		const { files, diagnostics } = await discover();
		inputIds = new Set(files.map((f) => f.id));
		// Discovery is the one source that doesn't normalize its own diagnostics
		// (the session normalizes ingest at rest, `analyzeCore` normalizes query),
		// and these get published verbatim on `virtual:svelte-docinfo` — so an
		// unscrubbed `module_unreadable` message would ship the developer's
		// absolute path into the client bundle. `analyzeFromFiles` does the same
		// before merging.
		normalizeDiagnosticPaths(diagnostics, resolvedSourceOptions.projectRoot);
		discoveryDiagnostics = diagnostics;

		const inputs = store
			? hashText(JSON.stringify([files.map((f) => [f.id, hashText(f.content)]), diagnostics]))
			: '';
		if (store && !watches) {
			const output = await store.read(inputs, resolver ?? null);
			if (output) {
				({ modulesJson, diagnosticsJson } = output);
				cachedModuleCode = null;
				return;
			}
		}

		const recorder = store ? createAnswerRecorder() : null;
		let logged = false;
		const base: AnalysisLog = logger ?? console;
		const log: AnalysisLog = {
			info: (message) => logger?.info(message),
			warn: (message) => {
				logged = true;
				base.warn(message);
			},
			error: (message) => {
				logged = true;
				base.error(message);
			}
		};
		session = createAnalysisSession({
			sourceOptions: resolvedSourceOptions,
			resolveImport:
				recorder && resolver === viteDevResolver ? recorder.recordResolver(resolver) : resolver,
			tsconfig: options.tsconfig,
			compilerOptions: options.compilerOptions,
			rootFileNames: options.rootFileNames,
			system: recorder?.system,
			log
		});
		const current = session;
		await current.setFiles(files);
		// a `buildEnd` can land while the files load
		if (session !== current) return;
		const result = current.query({ onDuplicates, log });
		updateOutputFromQuery(result.modules, result.diagnostics);

		const answers = recorder?.finish();
		if (!store || !answers || logged) return;
		try {
			await store.write(inputs, answers, { modulesJson, diagnosticsJson });
		} catch (err) {
			log.info(`[svelte-docinfo] the analysis couldn't be cached: ${toErrorMessage(err)}`);
		}
	};

	/** Drain `pendingChanges` into the session, and publish the output if it changed. */
	const flushBatch = async (): Promise<void> => {
		if (initialPromise) await initialPromise;
		// After `buildEnd` there's no session to flush into: drop what's pending
		// (discovery reads disk), or `scheduleFlush`'s loop never drains and
		// spins on microtasks
		if (!session) {
			pendingChanges.clear();
			pendingAdds.clear();
			return;
		}
		if (pendingChanges.size === 0) return;
		// A `buildEnd` (server close or restart) can land at any await below;
		// bail when it does rather than touching a disposed session
		const current = session;

		// Drain. New events arriving during this flush land in pendingChanges
		// and are picked up by the surrounding while-loop in `scheduleFlush`.
		const drained = [...pendingChanges];
		pendingChanges.clear();

		// only the adds this flush carries content for; one whose read is still
		// in flight waits for the flush that brings it
		const addedIds = new Set<string>();
		for (const [path, content] of drained) {
			if (content !== null && pendingAdds.delete(path)) addedIds.add(path);
		}

		const changed: Array<SourceFileInfo> = [];
		const toDelete: Array<string> = [];
		for (const [path, content] of drained) {
			if (content === null) toDelete.push(path);
			else changed.push({ id: path, content });
		}
		for (const path of toDelete) inputIds.delete(path);

		const toAdd: Array<SourceFileInfo> = [];
		const toRefresh: Array<SourceFileInfo> = [];

		// A file that appeared may be an input: that is discovery's call (a
		// wildcard export or a glob may cover it, an explicit exports map may
		// not), so ask again. "Appeared" is an `add` event — whether or not the
		// session owns the file yet, since the closure can ingest a new file as
		// context before its event arrives, when an importer's edit lands
		// first — or, failing that, a file the session doesn't own.
		const appeared = changed.filter(
			(f) => !inputIds.has(f.id) && (addedIds.has(f.id) || !current.has(f.id))
		);
		if (appeared.length > 0) {
			try {
				const { files, diagnostics } = await discover();
				if (session !== current) return;
				const previous = inputIds;
				inputIds = new Set(files.map((f) => f.id));
				normalizeDiagnosticPaths(diagnostics, resolvedSourceOptions.projectRoot);
				discoveryDiagnostics = diagnostics;

				// The selection can move for files with no event of their own (an
				// edited exports map), so bring every owned file's role in line
				// with it: discovery hands over the newly selected ones, and the
				// deselected ones are re-read to be passed back as context.
				const inBatch = new Set(drained.map(([path]) => path));
				for (const file of files) {
					if (!previous.has(file.id) && !inBatch.has(file.id)) toAdd.push(file);
				}
				for (const id of previous) {
					if (inputIds.has(id) || inBatch.has(id) || !current.has(id)) continue;
					try {
						toRefresh.push({ id, content: await readFile(id, 'utf-8') });
					} catch {
						// gone from disk: its unlink event removes it
					}
					if (session !== current) return;
				}
			} catch (err) {
				// keep the known inputs: a discovery failure mid-session (an
				// exports map edited into a broken state) shouldn't drop edits.
				// The files stay marked new, so their next edit asks again.
				for (const file of appeared) pendingAdds.add(file.id);
				errorLog(err);
			}
		}

		// Inputs keep emitting. Everything else goes in as context, owned
		// already or not: a non-input that reappears (deleted and recreated,
		// a branch switch) may be a dependency of an owned file whose own
		// content didn't change, and nothing else would give the checker its
		// content back.
		for (const file of changed) {
			(inputIds.has(file.id) ? toAdd : toRefresh).push(file);
		}

		for (const path of toDelete) {
			await current.deleteFile(path);
			if (session !== current) return;
		}

		let anyChanged = toDelete.length > 0;
		if (toAdd.length > 0) {
			const ingest = await current.setFiles(toAdd);
			if (session !== current) return;
			if (ingest.changedIds.size > 0) anyChanged = true;
		}
		if (toRefresh.length > 0) {
			const ingest = await current.setFiles(toRefresh, { context: true });
			if (session !== current) return;
			if (ingest.changedIds.size > 0) anyChanged = true;
		}

		if (!anyChanged) return;

		const result = current.query({ onDuplicates, log: logger ?? undefined });
		const updated = updateOutputFromQuery(result.modules, result.diagnostics);
		if (updated) invalidateAndReload();
	};

	/**
	 * Flush the pending changes after `hmrDebounceMs`, or join the flush already scheduled or
	 * running. It never rejects: an error is logged, and the last output stays.
	 */
	const scheduleFlush = (): Promise<void> => {
		if (hmrFlushPromise) return hmrFlushPromise;
		hmrFlushPromise = (async () => {
			await new Promise<void>((r) => setTimeout(r, hmrDebounceMs));
			try {
				// Progress invariant: every `flushBatch` either empties
				// `pendingChanges` before its first await on the session (drain or
				// drop) or throws, which exits the loop.
				while (pendingChanges.size > 0) {
					await flushBatch();
				}
			} catch (err) {
				errorLog(err);
			} finally {
				hmrFlushPromise = null;
			}
		})();
		return hmrFlushPromise;
	};

	const enqueueChange = (path: string, content: string | null): void => {
		pendingChanges.set(path, content);
		if (content === null) pendingAdds.delete(path);
		// `eventSeqs[path]` is no longer needed once the latest event has been
		// enqueued: any older in-flight handler will fail `isLatestEvent`
		// against `undefined`, and any newer event will re-stamp on arrival.
		// Bounds the Map's growth in long-running dev sessions with churn.
		eventSeqs.delete(path);
		void scheduleFlush();
	};

	return {
		name: 'vite-plugin-svelte-docinfo',

		configResolved(config) {
			projectRoot = options.projectRoot ?? config.root;
			cacheDir = config.cacheDir;
			// Assign the logger before widening — `createSourceOptionsWithInclude`
			// logs when an include pattern scopes the whole project root.
			logger = config.logger;
			// `exclude` shortcut overrides `sourceOptions.exclude` (same precedence
			// as `analyzeFromFiles`).
			const mergedSourceOptions =
				exclude !== undefined ? { ...sourceOptions, exclude } : sourceOptions;
			// Explicit include patterns widen the source scope (same as
			// `analyzeFromFiles`), which the watcher needs too: its `isWatchedFile`
			// gate reads `sourcePaths` and would otherwise ignore changes to
			// include-discovered files outside them.
			resolvedSourceOptions = createSourceOptionsWithInclude(
				projectRoot,
				mergedSourceOptions,
				include,
				logger
			);
			// Reject contradictory discovery config upfront so failures are at
			// config-load time rather than first analysis.
			if (discovery === 'exports' && include) {
				throw new Error(
					"svelte-docinfo: discovery: 'exports' is incompatible with `include`. " +
						"Use discovery: 'glob' (with include) or remove include for strict exports mode."
				);
			}
		},

		async buildStart() {
			// In dev, the server whose client environment this is has started:
			// adopt it (see `server`). Other environments' `buildStart` (under
			// `perEnvironmentStartEndDuringDev`) adopt nothing.
			if (pendingServer && this.environment === pendingServer.environments.client) {
				server = pendingServer;
				adoptedServers.add(pendingServer);
				pendingServer = null;
			}

			// Choose resolver based on mode (for dev, after the adoption above set
			// `server`).
			let sessionResolver: ImportResolver | undefined;
			if (!resolveDependencies) {
				sessionResolver = noDepsResolver;
			} else if (server) {
				sessionResolver = viteDevResolver;
			} else {
				// Build mode: leaving `resolveImport` undefined gives the session's
				// TS-based default (`createDefaultResolver`), which honors tsconfig
				// `paths` and package.json `imports`.
				sessionResolver = undefined;
			}

			// `vite build --watch` runs this for each rebuild, and no watcher events
			// reach a session there, so each one starts from the files on disk.
			session?.dispose();
			session = null;
			sessionEnvironment = this.environment;

			initialPromise = runInitialAnalysis(sessionResolver).finally(() => {
				initialPromise = null;
			});
			await initialPromise;
		},

		// Releases the session's language service. In dev, Vite runs this for the
		// client environment when the server closes (for each one under
		// `server.perEnvironmentStartEndDuringDev`), middleware mode included,
		// where there's no `httpServer` to listen on. In build mode (no `server`)
		// it runs after the bundle's `load` calls, and `buildStart` creates a fresh
		// session for a `--watch` rebuild.
		buildEnd() {
			// Dispose only the session this environment's `buildStart` created: a
			// middleware-mode restart that reuses this plugin runs the new server's
			// `buildStart` before the old server's `buildEnd`
			if (server && this.environment !== sessionEnvironment) return;
			session?.dispose();
			session = null;
		},

		resolveId(id) {
			if (id === VIRTUAL_ID) return RESOLVED_VIRTUAL_ID;
			return undefined;
		},

		async load(id) {
			if (id !== RESOLVED_VIRTUAL_ID) return undefined;
			await waitInflight();
			return buildModuleCode();
		},

		configureServer(devServer) {
			// `server.environments` arrived in Vite 6. For modules, resolving, and
			// reloading, dev uses these per-environment APIs, which give no warning
			// under Vite's `future` flags.
			if (!devServer.environments) {
				throw new Error('svelte-docinfo: the Vite plugin requires Vite 6 or later');
			}
			// Adopted by this server's `buildStart` (see `server`); until then, and
			// for good if its creation fails, its watcher's events are dropped
			// (see `adoptedServers`)
			pendingServer = devServer;

			// a source path can be outside Vite's root, where Vite may not watch
			const viteRoot = `${toPosixPath(devServer.config.root).replace(/\/$/, '')}/`;
			for (const sourcePath of resolvedSourceOptions.sourcePaths) {
				const dir = toPosixPath(join(resolvedSourceOptions.projectRoot, sourcePath));
				if (!`${dir}/`.startsWith(viteRoot)) devServer.watcher.add(dir);
			}

			devServer.watcher.on('change', (rawFile) => {
				if (!adoptedServers.has(devServer)) return;
				// Watcher emits native-separator paths on Windows. Posixify at
				// the boundary so eventSeqs/pendingChanges keys, isWatchedFile
				// checks, and downstream session calls all share one canonical id.
				const file = toPosixPath(rawFile);
				if (!isWatchedFile(file)) return;
				// Stamp the event before awaiting readFile so a later unlink/add
				// for the same path bumps the seq and our resolution drops below.
				const seq = stampEvent(file);
				// `.catch(errorLog)` — a sync throw before the first `await` would
				// otherwise become an unhandled rejection.
				void (async () => {
					// Re-read the file. Editors that touch mtime without changing
					// content (formatters saving idempotently) trigger spurious
					// events; the session's content-equality check in setFile
					// handles that case — `changed: false` short-circuits the
					// reload.
					let newContent: string;
					try {
						newContent = await readFile(file, 'utf-8');
					} catch {
						// File became unreadable between event and read — treat as unlink.
						if (isLatestEvent(file, seq)) enqueueChange(file, null);
						return;
					}
					// A newer event (unlink/add/change) stamped this path while we
					// were reading — discard our result so we don't overwrite it
					// with stale content (e.g. ingesting a since-deleted file).
					if (!isLatestEvent(file, seq)) return;
					enqueueChange(file, newContent);
				})().catch(errorLog);
			});

			devServer.watcher.on('add', (rawFile) => {
				if (!adoptedServers.has(devServer)) return;
				const file = toPosixPath(rawFile);
				if (!isWatchedFile(file)) return;
				pendingAdds.add(file);
				const seq = stampEvent(file);
				void (async () => {
					try {
						const content = await readFile(file, 'utf-8');
						if (!isLatestEvent(file, seq)) return;
						enqueueChange(file, content);
					} catch (err) {
						errorLog(err);
					}
				})().catch(errorLog);
			});

			devServer.watcher.on('unlink', (rawFile) => {
				if (!adoptedServers.has(devServer)) return;
				const file = toPosixPath(rawFile);
				pendingAdds.delete(file);
				// TODO: this also drops the `unlink` of a new file whose `add` isn't
				// ingested yet. If its content was read, the session then ingests a file that
				// is gone, and what imports it takes its types.
				if (!session?.has(file)) return;
				stampEvent(file);
				enqueueChange(file, null);
			});
		}
	};
};

export default svelteDocinfo;
