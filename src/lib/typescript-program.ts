/**
 * Builds the TypeScript programs that analysis reads types from, out of the project's tsconfig and
 * files held in memory, such as the TypeScript that svelte2tsx generates for a component.
 *
 * - `createAnalysisLanguageService` keeps a program current as files change. A session runs on it.
 * - `createAnalysisProgram` builds a program once, for callers that run `analyzeModule` or
 *   `analyzeSvelteModule` themselves.
 *
 * Both read the tsconfig with `loadTsconfig` and turn `allowJs` on. In both, a relative import of a
 * component resolves to its generated TypeScript, when that is among the files in memory.
 *
 * @see `session.ts` for the API that most callers want
 *
 * @module
 */

import { createRequire } from 'node:module';
import { join, dirname, resolve } from 'node:path';
import ts from 'typescript';

import type { AnalysisLog } from './log.ts';
import { SVELTE_VIRTUAL_SUFFIX, isSvelteVirtualPath } from './source.ts';
import { type ModuleSourceOptions, getSourceRoot } from './source-config.ts';
import { toPosixPath } from './paths.ts';
import { compareStrings } from './postprocess.ts';

/** Which tsconfig a program uses, and what overrides it. */
export interface LoadTsconfigOptions {
	/**
	 * The project's root directory, as an absolute path.
	 * @default process.cwd()
	 */
	projectRoot?: string;
	/**
	 * The path of the config file, relative to `projectRoot`, or `false` to use none. When there is
	 * no file at that path, it's looked for in each parent directory.
	 *
	 * With `false`, the compiler options are `DEFAULT_COMPILER_OPTIONS`, with `compilerOptions`
	 * over them, and there are no config roots. That is never a fallback: a config that can't be
	 * found throws.
	 * @default 'tsconfig.json'
	 */
	tsconfig?: string | false;
	/**
	 * Compiler options that override the tsconfig's one by one. They don't replace the config file:
	 * without `tsconfig: false`, a missing one still throws.
	 */
	compilerOptions?: ts.CompilerOptions;
	/**
	 * The program's root files besides the analyzed ones, in place of those that the tsconfig's
	 * `files` and `include` name (see `RootFileNames`).
	 * @default the tsconfig's roots
	 */
	rootFileNames?: RootFileNames;
	/**
	 * What reads the disk.
	 * @default ts.sys
	 */
	system?: ts.System;
}

/**
 * The root files of a program: a list, or a function that gets the tsconfig's roots and returns the
 * ones to use. Paths are absolute or relative to `projectRoot`. Under `tsconfig: false` the
 * function gets `[]`.
 *
 * TypeScript loads the roots and everything that they import. By default every file that the
 * tsconfig includes is a root, so tests and routes are loaded too, however few files are analyzed.
 * Fewer roots make a faster start, and `[]` the fastest.
 *
 * The files that a session analyzes are always loaded. What fewer roots can lose is an ambient
 * type, such as one in a `declare global`, whose file nothing imports. What is typed through it
 * becomes `any`, with no diagnostic. `declarationFileRoots` keeps the `.d.ts` files, where ambient
 * types usually are:
 *
 * ```ts
 * rootFileNames: declarationFileRoots
 * ```
 */
export type RootFileNames = Array<string> | ((tsconfigRoots: Array<string>) => Array<string>);

/**
 * A `RootFileNames` function that keeps the tsconfig's declaration files (`.d.ts`, `.d.mts`,
 * `.d.cts`) and drops its other roots. A `declare global` or `declare module` in a `.ts` file that
 * nothing imports is lost.
 */
export const declarationFileRoots = (tsconfigRoots: Array<string>): Array<string> =>
	tsconfigRoots.filter((file) => DECLARATION_FILE_SUFFIXES.some((suffix) => file.endsWith(suffix)));

/**
 * The compiler options under `tsconfig: false`, which the caller's `compilerOptions` override.
 *
 * `strict` is written out because TypeScript 5 defaults to `false`, and without it `string | null`
 * prints as `string`.
 */
export const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
	strict: true,
	target: ts.ScriptTarget.ESNext,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	allowJs: true,
	checkJs: true,
	skipLibCheck: true,
	noEmit: true
};

/**
 * `compilerOptions` with `allowJs` on, as every program here runs, whatever the tsconfig says.
 * Without it, a JS file is left out of the program. It then documents nothing, and what a
 * TypeScript file imports from it is `any`.
 *
 * It doesn't depend on whether a JS file is analyzed. If it did, adding one would change the types
 * of files that import some other JS file.
 */
const withAllowJs = (compilerOptions: ts.CompilerOptions): ts.CompilerOptions =>
	compilerOptions.allowJs ? compilerOptions : { ...compilerOptions, allowJs: true };

/** A file held in memory, which is read in place of any file on disk at its path. */
export interface VirtualFileEntry {
	content: string;
	/**
	 * How to parse the file. Left out, the path's extension decides. A JS component's generated
	 * code needs `ts.ScriptKind.JS`, since its path ends in `.ts`.
	 */
	scriptKind?: ts.ScriptKind;
}

/**
 * The directories above a set of files, for a host's `directoryExists`. TypeScript doesn't look for
 * a file in a directory that the host says is missing. So a directory that exists only in the paths
 * of in-memory files has to be reported as present, or imports of those files don't resolve.
 *
 * Each directory has a count of the files below it, so a check is one lookup. Resolving one import
 * can check many directories.
 *
 * @internal Not a stable API.
 */
export interface OwnedDirIndex {
	/**
	 * Index the directories above `path`, an absolute path with forward slashes. Adding a path
	 * again does nothing.
	 */
	add(path: string): void;
	/** Undo `add`. A path that wasn't added is ignored. */
	remove(path: string): void;
	/**
	 * Whether `dir` is above an indexed path. It can end with a slash. For the root `/` this is
	 * always `false`.
	 */
	has(dir: string): boolean;
	clear(): void;
}

/** @internal Not a stable API. */
export const createOwnedDirIndex = (): OwnedDirIndex => {
	const paths = new Set<string>();
	const counts = new Map<string, number>();
	const walk = (path: string, delta: 1 | -1): void => {
		let dir = path;
		while (true) {
			const slash = dir.lastIndexOf('/');
			if (slash <= 0) break;
			dir = dir.slice(0, slash);
			const next = (counts.get(dir) ?? 0) + delta;
			if (next <= 0) counts.delete(dir);
			else counts.set(dir, next);
		}
	};
	return {
		add: (path) => {
			if (paths.has(path)) return;
			paths.add(path);
			walk(path, 1);
		},
		remove: (path) => {
			if (!paths.delete(path)) return;
			walk(path, -1);
		},
		has: (dir) => counts.has(dir.endsWith('/') && dir.length > 1 ? dir.slice(0, -1) : dir),
		clear: () => {
			paths.clear();
			counts.clear();
		}
	};
};

/**
 * Make a compiler host serve `virtualFiles`, by absolute path, before the disk. A later change to
 * the map has no effect.
 *
 * @returns a copy of the entries, for resolving modules against the same files. It holds only
 *   `content` and `scriptKind`, so that the program doesn't keep the rest of each
 *   `SvelteVirtualFile` in memory
 *
 * @mutates host - replaces `getSourceFile`, `fileExists`, `readFile`, and `directoryExists` if the
 *   host has one
 *
 * @internal Not a stable API.
 */
export const applyVirtualFiles = (
	host: ts.CompilerHost,
	virtualFiles: ReadonlyMap<string, VirtualFileEntry>
): ReadonlyMap<string, VirtualFileEntry> => {
	const originalGetSourceFile = host.getSourceFile;
	const originalFileExists = host.fileExists;
	const originalReadFile = host.readFile;
	// A virtual entry may live in a directory that exists nowhere on disk, so
	// its ancestor chain must report present (see `OwnedDirIndex` for
	// why resolution never reaches `fileExists` otherwise). A host with no
	// `directoryExists` assumes all directories exist — nothing to fix there,
	// and no index to pay for.
	const originalDirectoryExists = host.directoryExists;
	const virtualDirs = originalDirectoryExists ? createOwnedDirIndex() : undefined;

	const entries = new Map<string, VirtualFileEntry>();
	for (const [path, entry] of virtualFiles) {
		entries.set(path, { content: entry.content, scriptKind: entry.scriptKind });
		virtualDirs?.add(path);
	}

	host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
		const entry = entries.get(fileName);
		if (entry !== undefined) {
			return ts.createSourceFile(fileName, entry.content, languageVersion, true, entry.scriptKind);
		}
		return originalGetSourceFile.call(host, fileName, languageVersion, onError, shouldCreate);
	};

	host.fileExists = (fileName) => {
		if (entries.has(fileName)) return true;
		return originalFileExists.call(host, fileName);
	};

	host.readFile = (fileName) => {
		const entry = entries.get(fileName);
		if (entry !== undefined) return entry.content;
		return originalReadFile.call(host, fileName);
	};

	if (originalDirectoryExists && virtualDirs) {
		host.directoryExists = (directoryName) =>
			virtualDirs.has(directoryName) || originalDirectoryExists.call(host, directoryName);
	}

	return entries;
};

export interface AnalysisProgramOptions extends LoadTsconfigOptions {
	/**
	 * Files to serve from memory, by absolute path with forward slashes. Each is a root of the
	 * program, and is read in place of any file on disk at its path.
	 *
	 * A component is only visible to the checker through one of these. `transformSvelteSource`
	 * makes it, and its key is its `virtualPath`.
	 */
	virtualFiles?: Map<string, VirtualFileEntry>;
}

export interface AnalysisLanguageServiceOptions extends AnalysisProgramOptions {
	/**
	 * Lets several language services share the files they parse. Left out, a service has a registry
	 * of its own.
	 *
	 * Share one only between services that serve the same content at each path. The registry
	 * compares versions and not content, and each service counts its own versions. So where two
	 * serve different content at one path, the second can get what the first parsed, without an
	 * error.
	 */
	documentRegistry?: ts.DocumentRegistry;
}

/**
 * A `ts.Program` that follows changes to its files. `setFile` and `deleteFile` record a change, and
 * the next `getProgram` applies it, parsing again only what changed.
 *
 * A file that wasn't set is read from disk when the program first needs it. Later edits to it on
 * disk aren't noticed.
 *
 * @see `session.ts` for the API that also transforms components and caches their dependencies
 */
export interface AnalysisLanguageService {
	/**
	 * The program over the current files. It is the same object as before when nothing changed
	 * since. After a change it's a new one, and those fetched earlier are out of date.
	 */
	getProgram(): ts.Program;
	/**
	 * The compiler options that the program runs with: the tsconfig's, with the caller's
	 * `compilerOptions` over them and `allowJs` on. This is cheap, where `getProgram` can have to
	 * build a program.
	 *
	 * A resolver that should agree with the program has to use these. `allowJs` changes how
	 * TypeScript resolves a package's import of itself by name.
	 *
	 * Don't modify the object. The language service uses it too.
	 */
	getCompilerOptions(): ts.CompilerOptions;
	/**
	 * Add a file or replace its content. `path` is absolute, with forward slashes, and can be a
	 * component's `virtualPath`.
	 *
	 * @returns `false` when the file was already set to the same content and script kind, so that
	 *   nothing changed
	 */
	setFile(path: string, entry: VirtualFileEntry): boolean;
	/**
	 * Stop serving a file. If it's also on disk, and the program still needs it, it is read from
	 * there.
	 *
	 * To replace a file, set it without deleting it. After a delete, call `getProgram` before
	 * setting the same path again, or the program can keep the deleted content.
	 *
	 * @returns `false` when the file wasn't set
	 */
	deleteFile(path: string): boolean;
	/** Whether the file is set. One that the program reads from disk isn't. */
	hasFile(path: string): boolean;
	/** Release the language service and drop every file. Don't use it afterwards. */
	dispose(): void;
}

// `ts.Diagnostics` isn't in the public typings, so the codes are literals
/** An `extends` bare specifier that doesn't resolve. */
const TS_FILE_NOT_FOUND = 6053;
/** An `extends` path that doesn't exist or can't be read. */
const TS_CANNOT_READ_FILE = 5083;
/** An `extends` target whose root value isn't an object. */
const TS_ROOT_NOT_OBJECT = 5092;

/**
 * Whether a `parseJsonConfigFileContent` diagnostic means a config in the
 * `extends` chain didn't load: a target that's missing or unreadable, one that
 * fails to parse (a syntax diagnostic, TypeScript's 1xxx range), or one whose
 * root isn't an object.
 */
const isConfigChainDiagnostic = (diagnostic: ts.Diagnostic): boolean =>
	diagnostic.category === ts.DiagnosticCategory.Error &&
	(diagnostic.code === TS_FILE_NOT_FOUND ||
		diagnostic.code === TS_CANNOT_READ_FILE ||
		diagnostic.code === TS_ROOT_NOT_OBJECT ||
		(diagnostic.code >= 1000 && diagnostic.code < 2000));

/**
 * Whether a chain diagnostic names a config SvelteKit generates during
 * `svelte-kit sync`: `$app/tsconfig` (SvelteKit 3) or
 * `.svelte-kit/tsconfig.json` (SvelteKit 2). Matched on the specifier alone,
 * not the quotes around it, since localized messages may quote differently.
 */
const isSvelteKitGeneratedConfigMessage = (message: string): boolean =>
	message.includes('$app/') || message.includes('.svelte-kit/tsconfig.json');

const formatConfigDiagnostic = (diagnostic: ts.Diagnostic, configPath: string): string => {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
	const file = diagnostic.file?.fileName;
	const location = file && file !== configPath ? ` in ${file}` : '';
	return `TS${diagnostic.code}${location}: ${message}`;
};

/**
 * Load a project's tsconfig: its compiler options, and the files it includes as the program's
 * roots, with the overrides of `LoadTsconfigOptions` applied.
 *
 * Relative paths inside the config resolve against its own directory, as with `tsc -p`, even when
 * it was found in a parent of `projectRoot`.
 *
 * Other mistakes in the config, such as an unknown option or an `include` that matches nothing, are
 * ignored here without a warning.
 *
 * Each call reads the config and searches the disk for the files, so keep the result.
 *
 * @returns `compilerOptions` as configured, and `rootFileNames` as absolute paths. The programs of
 *   this module turn `allowJs` on afterwards, so it can be off here
 *
 * @throws Error when the config is missing or isn't valid JSON, or one that it `extends` is.
 *   TypeScript itself would go on without the inherited options, and types would become `any` with
 *   no sign of why. A SvelteKit project's generated config is missing until `svelte-kit sync` has
 *   run, and the message then says to run it.
 */
export const loadTsconfig = (
	options?: LoadTsconfigOptions,
	log?: AnalysisLog
): { compilerOptions: ts.CompilerOptions; rootFileNames: Array<string> } => {
	const projectRoot = options?.projectRoot ?? process.cwd();
	const system = options?.system ?? ts.sys;

	if (options?.tsconfig === false) {
		log?.info('analyzing without a tsconfig');
		return {
			compilerOptions: { ...DEFAULT_COMPILER_OPTIONS, ...options.compilerOptions },
			rootFileNames: resolveRootFileNames(options.rootFileNames, [], projectRoot)
		};
	}
	const tsconfigName = options?.tsconfig ?? 'tsconfig.json';

	const configPath = ts.findConfigFile(projectRoot, system.fileExists, tsconfigName);
	if (!configPath) {
		throw new Error(`No ${tsconfigName} found in ${projectRoot} or its parent directories`);
	}

	log?.info(`using ${configPath}`);

	const configFile = ts.readConfigFile(configPath, system.readFile);
	if (configFile.error) {
		throw new Error(
			`Failed to read ${configPath}: ${formatConfigDiagnostic(configFile.error, configPath)}`
		);
	}
	// base path = the config's own dir (as `tsc -p` does), so relative
	// `extends`/`include` still resolve when the config was found by walking up
	// or `options.tsconfig` names a file in a subdirectory
	const parsedConfig = ts.parseJsonConfigFileContent(
		configFile.config,
		system,
		dirname(configPath),
		undefined,
		configPath
	);

	const chainErrors = parsedConfig.errors.filter(isConfigChainDiagnostic);
	if (chainErrors.length > 0) {
		const messages = chainErrors.map((d) => formatConfigDiagnostic(d, configPath));
		// the diagnostic text names the unresolved target, e.g. `File '$app/tsconfig' not found.`
		const hint = messages.some(isSvelteKitGeneratedConfigMessage)
			? ' SvelteKit generates its tsconfig: run `svelte-kit sync` (or `gro sync`) first.'
			: '';
		throw new Error(
			`Failed to load the extends chain of ${configPath}: ${messages.join(' ')}${hint}`
		);
	}

	const compilerOptions = options?.compilerOptions
		? { ...parsedConfig.options, ...options.compilerOptions }
		: parsedConfig.options;

	return {
		compilerOptions,
		rootFileNames: resolveRootFileNames(options?.rootFileNames, parsedConfig.fileNames, projectRoot)
	};
};

/**
 * Apply a `RootFileNames` option to the tsconfig's roots: absent keeps them,
 * a list replaces them, a function maps them. Results are POSIX and absolute
 * (relative entries resolve against `projectRoot`), like every path the
 * program hosts key on.
 */
const resolveRootFileNames = (
	option: RootFileNames | undefined,
	tsconfigRoots: Array<string>,
	projectRoot: string
): Array<string> => {
	if (option === undefined) return tsconfigRoots;
	const roots = typeof option === 'function' ? option([...tsconfigRoots]) : option;
	return roots.map((file) => toPosixPath(resolve(projectRoot, file)));
};

/**
 * The generated TypeScript that a relative import of a `.svelte` file stands for. `undefined`
 * leaves the import to TypeScript, for any other specifier and for a component that has no virtual.
 *
 * A component imported through an alias, like `$lib/Foo.svelte`, isn't matched, even when it has a
 * virtual. Its importers don't get its types.
 */
const resolveSvelteVirtualSpecifier = (
	specifier: string,
	containingFile: string,
	hasVirtual: (path: string) => boolean
): ts.ResolvedModuleFull | undefined => {
	if (!specifier.startsWith('.') || !specifier.endsWith('.svelte')) return undefined;
	// `join`/`dirname` return native separators on Windows. Posixify so the
	// `hasVirtual` lookup hits the POSIX-keyed virtual map populated by
	// session ingest.
	const resolved = toPosixPath(join(dirname(containingFile), specifier)) + SVELTE_VIRTUAL_SUFFIX;
	if (!hasVirtual(resolved)) return undefined;
	return {
		resolvedFileName: resolved,
		isExternalLibraryImport: false,
		extension: ts.Extension.Ts
	};
};

/**
 * Build the `resolveModuleNameLiterals` hook that both programs use. A relative `.svelte` specifier
 * resolves to its virtual (`resolveSvelteVirtualSpecifier`), and every other one with
 * `ts.resolveModuleName` against `resolutionHost`.
 */
const createResolveModuleNameLiterals =
	(
		hasVirtual: (path: string) => boolean,
		resolutionHost: ts.ModuleResolutionHost
	): NonNullable<ts.LanguageServiceHost['resolveModuleNameLiterals']> =>
	(literals, containingFile, _redirected, options) =>
		literals.map((literal) => {
			const resolved = resolveSvelteVirtualSpecifier(literal.text, containingFile, hasVirtual);
			if (resolved) return { resolvedModule: resolved };
			return ts.resolveModuleName(literal.text, containingFile, options, resolutionHost);
		});

/**
 * svelte2tsx's declarations of the helpers that its generated code calls, as file names in the
 * package's root directory. Without them every component's default export is `any`, and so is what
 * is typed through it, such as `ComponentProps<typeof Button>`.
 *
 * The path is built from that of the package's main entry. A subpath import would fail if the
 * package had an `exports` map without these files.
 *
 * `svelte-jsx-v4.d.ts` is left out on purpose. It types the markup, which isn't documented, and it
 * references the DOM lib. In a project whose `lib` leaves that out, it would change what the
 * project's own globals mean.
 */
const SVELTE_SHIM_FILE_NAMES = ['svelte-shims-v4.d.ts'];

let svelteShimPaths: ReadonlyArray<string> | undefined;

/** The shim files' POSIX paths, resolved once and cached (see `getSvelteShimRoots`). */
const resolveSvelteShimPaths = (): ReadonlyArray<string> => {
	if (!svelteShimPaths) {
		const packageRoot = dirname(createRequire(import.meta.url).resolve('svelte2tsx'));
		svelteShimPaths = SVELTE_SHIM_FILE_NAMES.map((n) => toPosixPath(join(packageRoot, n)));
	}
	return svelteShimPaths;
};

/**
 * Whether a file is one of the shims that `getSvelteShimRoots` returns. The same file in another
 * installed copy of svelte2tsx isn't.
 *
 * @param fileName - with forward slashes, as `ts.SourceFile.fileName` has it
 * @internal Not a stable API.
 */
export const isSvelteShimPath = (fileName: string): boolean =>
	resolveSvelteShimPaths().includes(fileName);

/**
 * The root files that a program over `paths` needs for components: svelte2tsx's shims when a path
 * is a component's virtual, and otherwise none, so that a program without components keeps its own
 * globals. They go first in the root list.
 *
 * The shims are those of the svelte2tsx that svelte-docinfo imports, so they match the code it
 * generates.
 *
 * They also declare global types with ordinary names, such as `Expand` and `SvelteStore`. Where the
 * project has a global type of the same name, the shim's wins, being loaded first. So with a
 * component in the program, a file that uses that global can be documented with the shim's meaning,
 * without a warning.
 *
 * @internal Not a stable API.
 */
export const getSvelteShimRoots = (paths: Iterable<string>): ReadonlyArray<string> => {
	for (const path of paths) {
		if (isSvelteVirtualPath(path)) return resolveSvelteShimPaths();
	}
	return [];
};

/**
 * A program's root files: the Svelte shims if they're needed (`getSvelteShimRoots`), then
 * `tsconfigRoots`, then `extraRoots`, each path once.
 *
 * @param extraRoots - the analyzed files, virtuals included. Their order can change the output,
 *   since it decides the order in which global declarations merge, so pass them sorted
 * @internal Not a stable API.
 */
export const buildRootFileNames = (
	tsconfigRoots: Iterable<string>,
	extraRoots: ReadonlyArray<string>
): Array<string> => [
	...new Set([...getSvelteShimRoots(extraRoots), ...tsconfigRoots, ...extraRoots])
];

/**
 * Build a program once, from the tsconfig's files and `virtualFiles`. A file that is in neither,
 * and that none of them import, isn't in it.
 *
 * For files that change, `createAnalysisSession` reuses what it has parsed.
 *
 * @throws Error when the tsconfig can't be loaded (see `loadTsconfig`)
 *
 * @example
 * ```ts
 * const program = createAnalysisProgram({projectRoot: process.cwd()});
 * ```
 */
export const createAnalysisProgram = (
	options?: Omit<AnalysisProgramOptions, 'system'>,
	log?: AnalysisLog
): ts.Program => {
	const { compilerOptions: configured, rootFileNames } = loadTsconfig(options, log);
	const compilerOptions = withAllowJs(configured);
	const virtualFiles = options?.virtualFiles;

	if (!virtualFiles || virtualFiles.size === 0) {
		return ts.createProgram(rootFileNames, compilerOptions);
	}

	// virtual file paths alongside real files, Svelte shims first
	const allRootFiles = buildRootFileNames(rootFileNames, [...virtualFiles.keys()]);

	const host = ts.createCompilerHost(compilerOptions);
	// Resolution keys off the copied snapshot, not the caller's map — same
	// view as the file-serving hooks, and no `SvelteVirtualFile` retention.
	const entries = applyVirtualFiles(host, virtualFiles);
	host.resolveModuleNameLiterals = createResolveModuleNameLiterals((p) => entries.has(p), host);

	return ts.createProgram(allRootFiles, compilerOptions, host);
};

/**
 * Create a program that can be updated file by file. `createAnalysisSession` is built on it and
 * suits most callers. Used directly, each component has to be transformed first
 * (`transformSvelteSource`) and set at its `virtualPath`.
 *
 * The tsconfig is read here and not again.
 *
 * @throws Error when the tsconfig can't be loaded (see `loadTsconfig`)
 *
 * @example
 * ```ts
 * const ls = createAnalysisLanguageService({projectRoot: process.cwd()});
 * ls.setFile('/abs/path/to/foo.ts', {content: 'export const x = 1;'});
 * const before = ls.getProgram();
 * ls.setFile('/abs/path/to/foo.ts', {content: 'export const x = 2;'});
 * const after = ls.getProgram(); // a new program, with only foo.ts parsed again
 * ls.dispose();
 * ```
 */
export const createAnalysisLanguageService = (
	options?: AnalysisLanguageServiceOptions,
	log?: AnalysisLog
): AnalysisLanguageService => {
	const projectRoot = options?.projectRoot ?? process.cwd();
	const system = options?.system ?? ts.sys;
	const { compilerOptions: configured, rootFileNames } = loadTsconfig(options, log);
	const compilerOptions = withAllowJs(configured);
	const documentRegistry = options?.documentRegistry ?? ts.createDocumentRegistry();

	interface OwnedFile extends VirtualFileEntry {
		version: number;
		snapshot: ts.IScriptSnapshot;
	}
	const owned = new Map<string, OwnedFile>();
	/**
	 * The directories above the owned files, for `directoryExists`. Every change to `owned` has to
	 * be made here too.
	 */
	const ownedDirs = createOwnedDirIndex();
	/**
	 * The configured root files. One that is also owned stays a root after `deleteFile`, and is
	 * then read from disk.
	 */
	const tsconfigRoots = new Set<string>(rootFileNames);
	/** The owned files that aren't in `tsconfigRoots`, which are roots only while they're owned. */
	const ownedRoots = new Set<string>();

	const setFileInternal = (path: string, entry: VirtualFileEntry): boolean => {
		const existing = owned.get(path);
		// Script-kind change with identical content still bumps — a `.svelte`
		// file flipping `lang` must reparse under the new kind.
		if (
			existing &&
			existing.content === entry.content &&
			existing.scriptKind === entry.scriptKind
		) {
			return false;
		}
		ownedDirs.add(path);
		owned.set(path, {
			content: entry.content,
			version: existing ? existing.version + 1 : 1,
			snapshot: ts.ScriptSnapshot.fromString(entry.content),
			scriptKind: entry.scriptKind
		});
		if (!tsconfigRoots.has(path)) ownedRoots.add(path);
		return true;
	};

	// Seed initial virtuals from options.
	if (options?.virtualFiles) {
		for (const [path, entry] of options.virtualFiles) {
			setFileInternal(path, entry);
		}
	}

	/**
	 * Resolves modules against the owned files first, then the disk. The language-service host
	 * shares its methods.
	 */
	const moduleResolutionHost: ts.ModuleResolutionHost = {
		fileExists: (path) => owned.has(path) || system.fileExists(path),
		readFile: (path) => {
			const entry = owned.get(path);
			if (entry) return entry.content;
			return system.readFile(path);
		},
		// Owned files may live in directories that exist nowhere on disk
		// (virtuals, unsaved buffers) — see `OwnedDirIndex` for why the
		// answer must come from the owned set as well as the disk.
		directoryExists: (path) => ownedDirs.has(path) || system.directoryExists(path),
		getCurrentDirectory: () => projectRoot,
		getDirectories: system.getDirectories,
		realpath: system.realpath,
		useCaseSensitiveFileNames: system.useCaseSensitiveFileNames
	};

	const host: ts.LanguageServiceHost = {
		getCompilationSettings: () => compilerOptions,
		getScriptFileNames: () => {
			// Combine tsconfig roots with owned roots. Set semantics
			// dedupe when an owned file was also a tsconfig root. Owned roots
			// are sorted rather than kept in ingest order: root order sets the
			// program's file order, and with it the merge order of
			// `declare global`, module augmentations, and interface merging.
			// The LS compares root lists by content, so a stable sort keeps
			// program reuse intact.
			// Svelte shims lead (see `getSvelteShimRoots`), joining with the
			// first owned virtual and leaving with the last.
			if (ownedRoots.size === 0) return [...tsconfigRoots];
			return buildRootFileNames(tsconfigRoots, [...ownedRoots].sort(compareStrings));
		},
		getScriptVersion: (fileName) => {
			const entry = owned.get(fileName);
			// External / disk-only files: stable version. We don't watch them;
			// the LS reads them once into the document registry. The sentinel is
			// non-numeric so it can never collide with an owned version — owned
			// versions start at 1, and the LS/document registry reparse only on a
			// version-string *change*, so a colliding constant would make the
			// first `setFile` of a previously-disk-resolved file a silent no-op
			// (stale AST served despite new content).
			return entry ? String(entry.version) : 'disk';
		},
		getScriptSnapshot: (fileName) => {
			const entry = owned.get(fileName);
			if (entry) return entry.snapshot;
			if (!system.fileExists(fileName)) return undefined;
			const content = system.readFile(fileName);
			if (content === undefined) return undefined;
			return ts.ScriptSnapshot.fromString(content);
		},
		getCurrentDirectory: () => projectRoot,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		// `ScriptKind.Unknown` (0) is falsy, so `ensureScriptKind` falls back to
		// extension inference for files without an override — the pre-hook default.
		getScriptKind: (fileName) => owned.get(fileName)?.scriptKind ?? ts.ScriptKind.Unknown,
		fileExists: moduleResolutionHost.fileExists,
		readFile: moduleResolutionHost.readFile,
		directoryExists: moduleResolutionHost.directoryExists,
		getDirectories: moduleResolutionHost.getDirectories,
		readDirectory: system.readDirectory,
		realpath: moduleResolutionHost.realpath,
		useCaseSensitiveFileNames: () => system.useCaseSensitiveFileNames,
		resolveModuleNameLiterals: createResolveModuleNameLiterals(
			(p) => owned.has(p),
			moduleResolutionHost
		)
	};

	const ls = ts.createLanguageService(host, documentRegistry);

	const getProgram = (): ts.Program => {
		const program = ls.getProgram();
		if (!program) {
			throw new Error('LanguageService.getProgram() returned undefined');
		}
		return program;
	};

	const getCompilerOptions = (): ts.CompilerOptions => compilerOptions;

	const setFile = (path: string, entry: VirtualFileEntry): boolean => setFileInternal(path, entry);

	const deleteFile = (path: string): boolean => {
		const removed = owned.delete(path);
		ownedDirs.remove(path);
		ownedRoots.delete(path);
		return removed;
	};

	const hasFile = (path: string): boolean => owned.has(path);

	const dispose = (): void => {
		ls.dispose();
		owned.clear();
		ownedDirs.clear();
		ownedRoots.clear();
	};

	return { getProgram, getCompilerOptions, setFile, deleteFile, hasFile, dispose };
};

/**
 * Whether a source file is outside the project, by the rule of `createIsExternalFile`. What such a
 * file adds to a type, such as the attributes of `svelte/elements` that a component's props extend,
 * is left out of the output, except the props that the component's script names. `externalTypes`
 * lists what was left out.
 */
export type IsExternalFile = (sourceFile: ts.SourceFile) => boolean;

/** The project/source prefixes both externality predicates compare against. */
const externalityPrefixes = (
	options: ModuleSourceOptions
): { projectPrefix: string; sourcePrefix: string } => {
	const projectPrefix = options.projectRoot + '/';
	const effectiveRoot = getSourceRoot(options);
	return {
		projectPrefix,
		sourcePrefix: effectiveRoot ? projectPrefix + effectiveRoot + '/' : projectPrefix
	};
};

/**
 * Create the check for files outside the project. A file is external when it is outside
 * `projectRoot`, in a `node_modules`, or a declaration file outside the source root
 * (`getSourceRoot`). The last covers generated files such as `.svelte-kit/non-ambient.d.ts`, while
 * a `.d.ts` beside the source is the project's own.
 *
 * `createIsExternalPath` applies the same rule to a path. Change the two together.
 *
 * @param options - normalized, as `createSourceOptions` returns them
 */
export const createIsExternalFile = (options: ModuleSourceOptions): IsExternalFile => {
	const { projectPrefix, sourcePrefix } = externalityPrefixes(options);
	return (sf) =>
		!sf.fileName.startsWith(projectPrefix) ||
		sf.fileName.includes('/node_modules/') ||
		(sf.isDeclarationFile && !sf.fileName.startsWith(sourcePrefix));
};

/** Declaration-file suffixes — the path-string stand-in for `isDeclarationFile`. */
const DECLARATION_FILE_SUFFIXES = ['.d.ts', '.d.mts', '.d.cts'];

/**
 * `createIsExternalFile` for a path with forward slashes, where there is no `ts.SourceFile`. The
 * extension tells whether it's a declaration file.
 *
 * This isn't the opposite of `isSource`. A file in `src/lib/internal/`, which the default `exclude`
 * leaves out, is neither source nor external, and a re-export from it isn't one from a package.
 *
 * @param options - normalized, as `createSourceOptions` returns them
 */
export const createIsExternalPath = (options: ModuleSourceOptions): ((file: string) => boolean) => {
	const { projectPrefix, sourcePrefix } = externalityPrefixes(options);
	return (file) =>
		!file.startsWith(projectPrefix) ||
		file.includes('/node_modules/') ||
		(DECLARATION_FILE_SUFFIXES.some((suffix) => file.endsWith(suffix)) &&
			!file.startsWith(sourcePrefix));
};
