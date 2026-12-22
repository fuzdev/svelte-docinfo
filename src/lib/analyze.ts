/**
 * One-shot analysis: `analyzeFromFiles` finds a project's files on disk, and `analyze` takes files
 * that the caller has loaded.
 *
 * @see `session.ts` to analyze again as files change without starting over
 *
 * @module
 */

import type ts from 'typescript';

import { errorsOf, formatDiagnostic, warningsOf } from './diagnostics.ts';
import type { AnalysisLog } from './log.ts';
import { createAnalysisSession, type AnalysisSession } from './session.ts';
import type { RootFileNames } from './typescript-program.ts';
import {
	createSourceOptionsWithInclude,
	type ExcludeOption,
	type ModuleSourceOptions,
	type SourceOptionsOverrides
} from './source-config.ts';
import { discoverSourceFiles, type Discovery } from './discovery.ts';
import { noDepsResolver, type ResolveImport } from './dep-resolver.ts';
import {
	normalizeDiagnosticPaths,
	type AnalyzeResultJson,
	type OnDuplicates
} from './analyze-core.ts';
import type { SourceFileInfo } from './source.ts';

// analyze: one-shot, caller-supplied sourceFiles

export interface AnalyzeOptions {
	/**
	 * The files to analyze, with their content. The checker uses it in place of the file on disk,
	 * except for a `.d.ts` or `.json`, which it reads from disk. A file that fails `isSource` emits
	 * no module, but other files still get their types from it.
	 *
	 * Include each component that the others import, those in `internal/` too. TypeScript and JS
	 * files that are missing here are read from disk, but components aren't. Types taken from a
	 * missing one are `any`, and a re-export of it is a `partial` component without props. No
	 * diagnostic says so.
	 */
	sourceFiles: ReadonlyArray<SourceFileInfo>;
	/**
	 * Which files emit a module, and the directory that module paths are relative to. No defaults
	 * are filled in, so build it with `createSourceOptions`.
	 */
	sourceOptions: ModuleSourceOptions;
	/** Opt-in check that declaration names are unique across modules (see `OnDuplicates`). */
	onDuplicates?: OnDuplicates;
	/** Logger for progress. Most diagnostics are only returned and not logged. */
	log?: AnalysisLog;
	/**
	 * Finds the files that imports refer to, for `ModuleJson.dependencies`. Files with
	 * `dependencies` set don't use it. The default is TypeScript's module resolution with the
	 * tsconfig's options.
	 */
	resolveImport?: ResolveImport;
	/**
	 * Path to the tsconfig, relative to the project root, or `false` to analyze
	 * without one (see `LoadTsconfigOptions.tsconfig`).
	 * @default 'tsconfig.json'
	 */
	tsconfig?: string | false;
	/** Compiler options merged over the tsconfig's (see `LoadTsconfigOptions.compilerOptions`). */
	compilerOptions?: ts.CompilerOptions;
	/**
	 * Root files for the program in place of the tsconfig's (see `RootFileNames`).
	 * @default the tsconfig's roots
	 */
	rootFileNames?: RootFileNames;
}

/**
 * Analyze files that the caller has loaded, once. Nothing is discovered: the caller finds the
 * files, and passes the components they depend on as well (see `AnalyzeOptions.sourceFiles`). For
 * files on disk, use `analyzeFromFiles`.
 *
 * A problem in one file doesn't throw. It is reported in `diagnostics`.
 *
 * @returns the modules, sorted by path, and the diagnostics from loading and analyzing the files
 *
 * @throws Error when `sourceOptions` is invalid, when the tsconfig can't be loaded (see
 *   `loadTsconfig`), when a component is analyzed with a Svelte older than 5, or for a duplicate
 *   name under `onDuplicates: 'throw'`
 */
export const analyze = async (options: AnalyzeOptions): Promise<AnalyzeResultJson> => {
	const session = createAnalysisSession({
		sourceOptions: options.sourceOptions,
		log: options.log,
		resolveImport: options.resolveImport,
		tsconfig: options.tsconfig,
		compilerOptions: options.compilerOptions,
		rootFileNames: options.rootFileNames,
		// One-shot with caller-provided inputs: no watch loop, so TS/JS context
		// is read exactly once via the LS disk fallback either way — closure
		// ownership is pure overhead. *Svelte* dependencies are the exception
		// (the LS can't serve raw `.svelte` from disk); callers pass them in
		// `sourceFiles` — the query gate keeps the gated ones out of output.
		contextClosure: false
	});
	try {
		const ingest = await session.setFiles(options.sourceFiles);
		const query = session.query({ onDuplicates: options.onDuplicates, log: options.log });
		// Concat is safe by spec — ingest diagnostics are paths-normalized in
		// session.setFiles; query diagnostics are normalized in analyze-core.
		return {
			modules: query.modules,
			diagnostics: [...ingest.diagnostics, ...query.diagnostics]
		};
	} finally {
		session.dispose();
	}
};

// analyzeFromFiles: high-level disk-discovery wrapper

export interface AnalyzeFromFilesOptions {
	/** Absolute path to project root directory. */
	projectRoot: string;
	/** Partial overrides for default source options (SvelteKit `src/lib` layout). */
	sourceOptions?: SourceOptionsOverrides;
	/** Opt-in check that declaration names are unique across modules (see `OnDuplicates`). */
	onDuplicates?: OnDuplicates;
	/** Logger for progress and for each diagnostic of the result. */
	log?: AnalysisLog;
	/**
	 * Glob patterns to include, relative to `projectRoot`. Collapses
	 * `discovery: 'auto'` to glob (combining with `'exports'` throws), and each
	 * pattern's static base widens `sourceOptions.sourcePaths` so the matched
	 * files emit modules (see `createSourceOptionsWithInclude`).
	 */
	include?: Array<string>;
	/**
	 * Glob patterns to leave out, or a function that extends the default ones (see
	 * `ExcludeOption`). When set, `sourceOptions.exclude` is ignored.
	 */
	exclude?: ExcludeOption;
	/**
	 * Whether to resolve imports. With `false`, `ModuleJson.dependencies` and `dependents` are
	 * empty.
	 *
	 * It also stops the search for components that discovery leaves out, such as those in
	 * `internal/`. Types taken from one are then `any`, and a re-export of it has no props. No
	 * diagnostic says so.
	 * @default true
	 */
	resolveDependencies?: boolean;
	/**
	 * Finds the files that imports refer to, in place of TypeScript's module resolution with the
	 * tsconfig's options. Setting it with `resolveDependencies: false` throws.
	 */
	resolveImport?: ResolveImport;
	/**
	 * How to find the source files (see `Discovery`).
	 * @default 'auto'
	 */
	discovery?: Discovery;
	/**
	 * The build output's directory, which `exports` paths are mapped back from. It's relative to
	 * `projectRoot`, with no `./` or trailing slash.
	 * @default 'dist'
	 */
	distDir?: string;
	/**
	 * Path to the tsconfig, relative to the project root, or `false` to analyze
	 * without one (see `LoadTsconfigOptions.tsconfig`).
	 * @default 'tsconfig.json'
	 */
	tsconfig?: string | false;
	/** Compiler options merged over the tsconfig's (see `LoadTsconfigOptions.compilerOptions`). */
	compilerOptions?: ts.CompilerOptions;
	/**
	 * Root files for the program in place of the tsconfig's (see `RootFileNames`).
	 * @default the tsconfig's roots
	 */
	rootFileNames?: RootFileNames;
}

/**
 * Find a project's source files on disk and analyze them, once. Files that they import and that
 * discovery leaves out, such as a component in `internal/`, are read too, but emit no module.
 *
 * @returns the modules, sorted by path, and the diagnostics from finding, loading, and analyzing
 *   the files
 *
 * @throws Error when options are invalid or contradict each other, when discovery fails (see
 *   `discoverSourceFiles`), when the tsconfig can't be loaded (see `loadTsconfig`), when a
 *   component is analyzed with a Svelte older than 5, or for a duplicate name under
 *   `onDuplicates: 'throw'`
 *
 * @example
 * ```ts
 * const {modules, diagnostics} = await analyzeFromFiles({projectRoot: process.cwd()});
 * ```
 */
export const analyzeFromFiles = async (
	options: AnalyzeFromFilesOptions
): Promise<AnalyzeResultJson> => {
	const {
		projectRoot,
		include,
		exclude,
		resolveDependencies: shouldResolveDependencies = true,
		resolveImport,
		sourceOptions,
		onDuplicates,
		log,
		discovery,
		distDir,
		tsconfig,
		compilerOptions,
		rootFileNames
	} = options;

	// A custom resolver with resolution turned off is a contradiction — the
	// resolver would never be consulted. Fail fast rather than silently dropping
	// it (mirrors the `discovery: 'exports'` + `include` config-error throw).
	if (!shouldResolveDependencies && resolveImport !== undefined) {
		throw new Error(
			'`resolveImport` cannot be combined with `resolveDependencies: false` — ' +
				'dependency resolution is disabled, so the resolver would never be consulted. ' +
				'Remove `resolveImport`, or set `resolveDependencies: true` (the default).'
		);
	}

	// Top-level `exclude` is an ergonomic shortcut that fully replaces
	// `sourceOptions.exclude` (no array merge). Apply before
	// `createSourceOptions` so the normalized options carry a single source
	// of truth.
	const mergedSourceOptions = exclude !== undefined ? { ...sourceOptions, exclude } : sourceOptions;
	// Explicit include patterns widen the source scope — their static bases
	// join `sourcePaths` so include-discovered files pass the query-time source
	// gate and get proper relative module paths; a pattern with no base scopes
	// the whole project root and logs.
	const resolvedSourceOptions = createSourceOptionsWithInclude(
		projectRoot,
		mergedSourceOptions,
		include,
		log
	);
	const normalizedProjectRoot = resolvedSourceOptions.projectRoot;

	// Step 1: discover files.
	const { files: discoveredFiles, diagnostics: discoveryDiagnostics } = await discoverSourceFiles({
		sourceOptions: resolvedSourceOptions,
		include,
		discovery,
		distDir,
		log
	});

	// Step 2: build the session-default resolver. When dep-resolution is
	// disabled, install the shared no-deps resolver so the session's lex+resolve
	// passes surface no edges (faster than relying on the default resolver to
	// return null for everything). Otherwise forward the caller's resolver — the
	// session normalizes the `ResolveImport` union (bare fn or token-paired) and
	// falls back to its TS+tsconfig default when undefined.
	const sessionResolver: ResolveImport | undefined = shouldResolveDependencies
		? resolveImport
		: noDepsResolver;

	// Step 3: ingest + analyze via single-use session.
	const session: AnalysisSession = createAnalysisSession({
		sourceOptions: resolvedSourceOptions,
		log,
		resolveImport: sessionResolver,
		tsconfig,
		compilerOptions,
		rootFileNames
		// Closure stays on (the session default) despite being one-shot:
		// discovery excludes gated files, so a gated `.svelte` dependency
		// (`export {default as X} from './internal/X.svelte'`) exists nowhere
		// else — the LS can't serve raw `.svelte` from disk, only the closure's
		// ingest runs svelte2tsx. TS/JS context would be covered by the disk
		// fallback either way; the closure's extra reads are the price of the
		// Svelte case resolving.
	});
	let result: AnalyzeResultJson;
	try {
		await session.setFiles(discoveredFiles);
		const query = session.query({ onDuplicates, log });
		result = {
			modules: query.modules,
			// Cumulative rather than the batch return: context-closure ingest
			// diagnostics (e.g. a gated Svelte file whose transform failed)
			// live only on entries.
			diagnostics: [...session.allIngestDiagnostics(), ...query.diagnostics]
		};
	} finally {
		session.dispose();
	}

	// Merge discovery diagnostics. `analyzeCore` and the session both already
	// normalized their own; normalize discovery in place (idempotent for paths
	// already project-relative) and append.
	normalizeDiagnosticPaths(discoveryDiagnostics, normalizedProjectRoot);
	for (const d of discoveryDiagnostics) result.diagnostics.push(d);

	if (log && shouldResolveDependencies) {
		const totalDeps = result.modules.reduce((sum: number, m) => sum + m.dependencies.length, 0);
		log.info(`Resolved ${totalDeps} module dependency edges`);
	}

	if (log && result.diagnostics.length > 0) {
		const errors = errorsOf(result.diagnostics);
		const warnings = warningsOf(result.diagnostics);

		if (errors.length > 0) {
			log.error(`Analysis completed with ${errors.length} error(s):`);
			for (const diagnostic of errors) {
				log.error(`  ${formatDiagnostic(diagnostic)}`);
			}
		}

		if (warnings.length > 0) {
			log.warn(`Analysis completed with ${warnings.length} warning(s):`);
			for (const diagnostic of warnings) {
				log.warn(`  ${formatDiagnostic(diagnostic)}`);
			}
		}
	}

	return result;
};
