/**
 * Which files are source, and what their module paths are.
 *
 * `ModuleSourceOptions` answers both, and `createSourceOptions` builds it. The options apply at two
 * stages: discovery uses them to choose what to read, and `isSource` to choose what the output
 * documents. Two filters hold at both: `exclude`, and a baseline that no option turns off
 * (`hasBaselineExcludedSegment`).
 *
 * @see `source.ts` for the checks that need no options, such as `isTypescript`
 *
 * @module
 */

import { resolve, relative } from 'node:path';
import picomatch from 'picomatch';
import { escapePath } from 'tinyglobby';

import { type AnalyzerType, type SourceFileInfo, getDefaultAnalyzer } from './source.ts';
import { isAbsolutePosixPath, toPosixPath } from './paths.ts';
import { compareStrings } from './postprocess.ts';
import type { AnalysisLog } from './log.ts';

/**
 * Which files are source, and what their module paths are relative to.
 *
 * Build it with `createSourceOptions`, which fills in the defaults, or `normalizeSourceOptions`.
 * `isSource` and `extractPath` need the normalized form.
 *
 * Every path and pattern is relative to `projectRoot`. An absolute one is accepted inside
 * `projectRoot` and refused outside it. That makes `'/src/lib'` an error: write `'src/lib'`.
 *
 * @example
 * ```ts
 * const options = createSourceOptions(process.cwd(), {
 *   sourcePaths: ['src/lib', 'src/routes'],
 *   sourceRoot: 'src',
 * });
 * ```
 */
export interface ModuleSourceOptions {
	/**
	 * The project's root directory, usually `process.cwd()`. A relative path resolves against the
	 * working directory.
	 */
	projectRoot: string;
	/**
	 * The directories whose files are documented, relative to `projectRoot`. There must be at least
	 * one, and each must be inside `projectRoot`. `'.'` is the whole project.
	 *
	 * @default `['src/lib']`
	 */
	sourcePaths: Array<string>;
	/**
	 * The directory that module paths are relative to, itself relative to `projectRoot`. With
	 * `'src'`, `src/lib/foo.ts` is `lib/foo.ts`, and with `'.'` or `''` it stays `src/lib/foo.ts`.
	 * Every entry of `sourcePaths` must be this directory or inside it.
	 *
	 * Left out, it's the source path when there is only one, or the longest directory path that
	 * several share. When they share none, module paths are relative to `projectRoot`.
	 *
	 * Exports discovery also looks here for the source of each `dist` file. With source files in
	 * `src/lib` and a root of `'src'`, it looks for `dist/foo.js` at `src/foo.ts`, and skips the
	 * entry when that doesn't exist.
	 */
	sourceRoot?: string;
	/**
	 * Globs for files to leave out of the output, relative to `projectRoot`. A file they match
	 * still informs the types of others.
	 *
	 * - They match the whole path from `projectRoot`. So `foo/**` doesn't match `src/lib/foo/a.ts`.
	 * - Name a directory's files with `src/lib/foo/**`. A bare `src/lib/foo` can leave them in.
	 * - A `!` pattern doesn't bring files back: it excludes every file it doesn't match.
	 *
	 * The default leaves out tests, and `internal/` directories, which are for modules that the
	 * package ships for its public ones to import. To add to the default instead of replacing it,
	 * pass a function where an `ExcludeOption` is accepted.
	 *
	 * `node_modules` and dot-directories below a source path are never source, whatever this says.
	 *
	 * @default `['**\/*.{test,spec}.{ts,mts,tsx,js,mjs,jsx}', '**\/internal/**']`
	 */
	exclude: Array<string>;
	/**
	 * Picks how to analyze a file from its absolute path, or returns `null` to leave it out. It's
	 * called more than once per file, so keep it cheap, and give the same answer each time.
	 *
	 * To support another extension, handle that one and pass the rest to `getDefaultAnalyzer`. Glob
	 * discovery looks only for the default extensions, so `.svx` also needs an `include`. That
	 * replaces the default patterns, so name the others too: `src/lib/**\/*.{ts,svelte,svx}`.
	 *
	 * @example
	 * ```ts
	 * // analyze .svx files as Svelte components
	 * getAnalyzerType: (path) => (path.endsWith('.svx') ? 'svelte' : getDefaultAnalyzer(path))
	 * ```
	 *
	 * @example
	 * ```ts
	 * // document .d.ts files, which the default leaves out
	 * getAnalyzerType: (path) => (path.endsWith('.d.ts') ? 'typescript' : getDefaultAnalyzer(path))
	 * ```
	 *
	 * @default `getDefaultAnalyzer`
	 */
	getAnalyzerType: (path: string) => AnalyzerType | null;
}

/** `ModuleSourceOptions` without `projectRoot`, which has no default. */
export type SourceOptionsDefaults = Omit<ModuleSourceOptions, 'projectRoot'>;

/**
 * Exclude patterns, as an array or a function of the defaults.
 *
 * An array replaces `DEFAULT_SOURCE_OPTIONS.exclude`, so tests and `internal/` directories are
 * documented unless it names them too. A function gets a copy of those defaults and returns the
 * patterns to use:
 *
 * ```ts
 * exclude: (defaults) => [...defaults, '**\/*.gen.ts'] // add a pattern
 * exclude: (defaults) => defaults.filter((p) => p !== '**\/internal/**') // drop one
 * ```
 *
 * @see `ModuleSourceOptions.exclude` for how the patterns match
 */
export type ExcludeOption = Array<string> | ((defaults: Array<string>) => Array<string>);

/**
 * `ModuleSourceOptions` with every field optional, `projectRoot` left out, and `exclude` also
 * accepted as a function of the defaults.
 */
export type SourceOptionsOverrides = Omit<Partial<SourceOptionsDefaults>, 'exclude'> & {
	exclude?: ExcludeOption;
};

/**
 * The options that `createSourceOptions` starts from: the `src/lib` of a SvelteKit library, without
 * its tests and `internal/` directories.
 */
export const DEFAULT_SOURCE_OPTIONS: SourceOptionsDefaults = {
	sourcePaths: ['src/lib'],
	exclude: ['**/*.{test,spec}.{ts,mts,tsx,js,mjs,jsx}', '**/internal/**'],
	getAnalyzerType: getDefaultAnalyzer
};

/**
 * Source options for a project: `DEFAULT_SOURCE_OPTIONS` with `overrides` over them, validated and
 * normalized (`normalizeSourceOptions`). With `include` patterns, use
 * `createSourceOptionsWithInclude`.
 *
 * @throws Error when the options are invalid (see `normalizeSourceOptions`)
 *
 * @example
 * ```ts
 * // a standard SvelteKit library
 * const options = createSourceOptions(process.cwd());
 * ```
 *
 * @example
 * ```ts
 * // two source directories, with a pattern added to the default exclusions
 * const options = createSourceOptions(process.cwd(), {
 *   sourcePaths: ['src/lib', 'src/routes'],
 *   exclude: (defaults) => [...defaults, '**\/*.gen.ts'],
 * });
 * ```
 */
export const createSourceOptions = (
	projectRoot: string,
	overrides?: SourceOptionsOverrides
): ModuleSourceOptions =>
	normalizeSourceOptions({
		projectRoot,
		...DEFAULT_SOURCE_OPTIONS,
		...overrides,
		exclude: resolveExcludeOption(overrides?.exclude)
	});

/**
 * The patterns an `ExcludeOption` stands for. A function gets a copy of the defaults, so one that
 * mutates its argument can't change `DEFAULT_SOURCE_OPTIONS`.
 */
const resolveExcludeOption = (exclude: ExcludeOption | undefined): Array<string> => {
	if (Array.isArray(exclude)) return exclude;
	const defaults = [...DEFAULT_SOURCE_OPTIONS.exclude];
	return exclude ? exclude(defaults) : defaults;
};

/**
 * Validate source options and return a normalized copy. Normalizing the copy again changes nothing.
 *
 * - `projectRoot` becomes absolute, with forward slashes, and loses a trailing slash.
 * - `sourcePaths` and `sourceRoot` become relative to `projectRoot`, with their `.` and `..`
 *   segments resolved and trailing slashes dropped. A path that is `projectRoot` itself becomes
 *   `''`.
 * - An absolute `exclude` pattern becomes relative, and a relative one is kept as written.
 * - With several `sourcePaths` and no `sourceRoot`, `sourceRoot` is set to its default. With one it
 *   stays unset, so read it through `getSourceRoot`.
 *
 * @throws Error when `sourcePaths` is empty, when a source path, `sourceRoot`, or an absolute
 *   `exclude` pattern is outside `projectRoot`, or when `sourceRoot` doesn't contain every source
 *   path
 */
export const normalizeSourceOptions = (options: ModuleSourceOptions): ModuleSourceOptions => {
	// Normalize projectRoot: resolve to absolute, posixify, strip trailing slash.
	// Posixify after `resolve` because `path.resolve` returns native separators
	// on Windows; everything internal compares against forward-slash form.
	let projectRoot = toPosixPath(resolve(options.projectRoot));
	if (projectRoot.length > 1 && projectRoot.endsWith('/')) {
		projectRoot = projectRoot.slice(0, -1);
	}

	// Normalize sourcePaths through resolve+relative: posixify (in case a
	// Windows user supplies `'src\\lib'`), collapse `.`/`..` segments so the
	// textual prefix checks in `isSource`/`extractPath` see canonical entries
	// (`src/../lib` → `lib`, `.` → `''`), and accept absolute entries that
	// resolve inside the project root by storing them root-relative (matching
	// `loadFile`'s treatment of path inputs). An entry that resolves outside
	// the project root throws: out-of-root modules are unrepresentable
	// (`ModuleJson.path` is relative to `sourceRoot` and cannot name a file
	// outside the root), so the config would be silently dead — discovery finds
	// the files, ingest accepts them, and the query-time source gate drops every
	// one with no trace beyond its info log. Include-pattern widening re-runs
	// `createSourceOptions`, so an out-of-root include base fails here too.
	const sourcePaths = options.sourcePaths.map((p) =>
		toRootRelativePath(
			p,
			projectRoot,
			'sourcePaths entry',
			'Out-of-root files cannot be analyzed — module paths and diagnostics are ' +
				'project-root-relative. Point projectRoot at a common ancestor of all source ' +
				'directories instead. (Explicit include patterns contribute their base ' +
				'directories to sourcePaths, so an out-of-root include fails here too.)'
		)
	);

	// Validate sourcePaths non-empty
	if (sourcePaths.length === 0) {
		throw new Error(
			'ModuleSourceOptions.sourcePaths must have at least one entry. ' +
				"For SvelteKit projects, the default is ['src/lib']; for plain TS, try ['src']."
		);
	}

	// Normalize sourceRoot the same way. `.` (the ergonomic CLI form) and `''`
	// (the shell-quoting form) both resolve to the project-root sentinel `''`,
	// which `extractPath` interprets as "strip projectRoot only" (module paths
	// stay project-relative).
	let sourceRoot =
		options.sourceRoot === undefined
			? undefined
			: toRootRelativePath(
					options.sourceRoot,
					projectRoot,
					'sourceRoot',
					'Module paths are extracted relative to projectRoot/sourceRoot, so sourceRoot ' +
						'must stay inside the project root.'
				);

	// Auto-derive sourceRoot for multiple sourcePaths when not explicitly provided.
	// Empty common prefix is a valid result — `extractPath` will produce
	// project-relative module paths (e.g., `lib/foo.ts`, `routes/page.svelte`)
	// instead of stripping a common directory prefix.
	if (sourceRoot === undefined && sourcePaths.length > 1) {
		sourceRoot = deriveCommonPrefix(sourcePaths);
	}

	// Validate sourceRoot prefix constraint (if sourceRoot is set — either explicit or auto-derived)
	if (sourceRoot !== undefined && sourceRoot !== '') {
		for (const sourcePath of sourcePaths) {
			if (sourcePath !== sourceRoot && !sourcePath.startsWith(sourceRoot + '/')) {
				throw new Error(
					`sourcePaths entry "${sourcePath}" must start with sourceRoot "${sourceRoot}". ` +
						`extractPath uses sourceRoot to compute module paths.`
				);
			}
		}
	}

	// Normalize exclude globs the same way include patterns normalize at the
	// discovery seams: an in-root absolute pattern relativizes (textual prefix
	// strip — glob metacharacters aren't path segments), an out-of-root one
	// throws. Keeps the stages agreeing: tinyglobby's glob `ignore` honors
	// absolute excludes at discovery, while `isSource` and the concrete-export
	// check match root-relative paths and would silently never exclude.
	const exclude = options.exclude.map((p) => normalizeGlobPattern(p, projectRoot, 'exclude glob'));

	return { ...options, projectRoot, sourcePaths, sourceRoot, exclude };
};

/** Strip every leading and trailing forward slash. */
const stripSlashes = (p: string): string => {
	let result = p;
	while (result.startsWith('/')) result = result.slice(1);
	while (result.endsWith('/')) result = result.slice(0, -1);
	return result;
};

/**
 * A path option relative to `projectRoot`, in the one form that the prefix checks of `isSource` and
 * `extractPath` match: no `.` or `..` segments, and no trailing slash. A path outside `projectRoot`
 * throws, with `label` naming the option and `detail` saying why.
 */
const toRootRelativePath = (
	value: string,
	projectRoot: string,
	label: string,
	detail: string
): string => {
	const posix = toPosixPath(value);
	const rel = toPosixPath(relative(projectRoot, resolve(projectRoot, posix)));
	// On Windows, `relative` between two drives is the absolute path
	if (rel === '..' || rel.startsWith('../') || isAbsolutePosixPath(rel)) {
		const absoluteHint = posix.startsWith('/')
			? ' Absolute paths are accepted when they resolve inside projectRoot; for a ' +
				`project-root-relative path drop the leading slash ("${stripSlashes(posix)}").`
			: '';
		throw new Error(
			`${label} "${posix}" escapes projectRoot "${projectRoot}". ${detail}${absoluteHint}`
		);
	}
	return rel;
};

/**
 * The directory an include pattern starts from: `src/other` for `src/other/**\/*.ts`, and `''`, the
 * project root, for `**\/*.ts`. `null` for a negated pattern.
 *
 * A pattern with no glob syntax is read as a file's path, so its base is the directory above, even
 * when it names a directory: `src` for both `src/foo.ts` and `src/other`.
 *
 * The base is a path and not a pattern: `src/[slug]` for `src/\[slug\]/**\/*.ts`.
 *
 * An absolute pattern would lose its leading slash and pass for a relative one. Make it relative
 * first with `normalizeIncludePatterns`.
 */
export const includePatternBase = (pattern: string): string | null => {
	// A backslash in a pattern is an escape, never a separator. `scan` takes an escaped `{` for the
	// start of a brace, so hide it. Its `unescape` option misses some escapes in `\[a\]/\[b]`, so
	// unescape the base here.
	const hidden = pattern.replace(/\\(.)/g, (escaped, c) => (c === '{' ? '\0' : escaped));
	const scanned = picomatch.scan(hidden);
	if (scanned.negated) return null;
	let base = stripSlashes(scanned.base).replace(/\\(.)/g, '$1').replaceAll('\0', '{');
	if (!scanned.isGlob) {
		base = base.includes('/') ? base.slice(0, base.lastIndexOf('/')) : '';
	}
	return base;
};

/** The start of an absolute pattern, after any `!`: a slash, or a drive letter like `C:/`. */
const ABSOLUTE_PATTERN_RE = /^(?:\/|[A-Za-z]:\/)/;

/**
 * A pattern relative to `projectRoot`, any leading `!` kept. An absolute one must start with
 * `projectRoot`, or this throws.
 *
 * A relative pattern is returned as written. Its backslashes can't be turned into slashes, since in
 * a glob a backslash is an escape.
 */
const normalizeGlobPattern = (pattern: string, projectRoot: string, label: string): string => {
	let negation = '';
	let rest = pattern;
	while (rest.startsWith('!')) {
		negation += '!';
		rest = rest.slice(1);
	}
	if (!ABSOLUTE_PATTERN_RE.test(rest)) return pattern;
	if (rest.startsWith(projectRoot + '/')) {
		// A doubled slash after the root would leave a pattern that is absolute again
		return negation + rest.slice(projectRoot.length).replace(/^\/+/, '');
	}
	throw new Error(
		`${label} "${pattern}" is absolute and escapes projectRoot "${projectRoot}". ` +
			'Patterns resolve against projectRoot; absolute patterns are accepted only when ' +
			'they start with it. For a project-root-relative pattern drop the leading slash ' +
			`("${negation + stripSlashes(rest)}").`
	);
};

/**
 * Make include patterns relative to `projectRoot`, as `normalizeSourceOptions` does for `exclude`:
 * an absolute one inside it becomes relative, and a relative one is kept as written.
 *
 * @param projectRoot - a normalized `ModuleSourceOptions.projectRoot`
 * @throws Error when an absolute pattern is outside `projectRoot`
 */
export const normalizeIncludePatterns = (
	include: ReadonlyArray<string>,
	projectRoot: string
): ReadonlyArray<string> =>
	include.map((p) => normalizeGlobPattern(p, projectRoot, 'include pattern'));

/**
 * Add the base directory of each include pattern (`includePatternBase`) to the source paths.
 * Without it, a file that `include` finds outside `sourcePaths` is read and then left out of the
 * output. A pattern like `**\/*.ts` adds `''`, which makes the whole project source.
 *
 * Returns `sourcePaths` itself when there is nothing to add. Otherwise the result still has to be
 * validated, and `sourceRoot` derived from it, as `createSourceOptionsWithInclude` does.
 */
export const widenSourcePathsForInclude = (
	sourcePaths: ReadonlyArray<string>,
	include: ReadonlyArray<string>
): ReadonlyArray<string> => {
	const seen = new Set(sourcePaths);
	const widened = [...sourcePaths];
	for (const pattern of include) {
		const base = includePatternBase(pattern);
		if (base === null || seen.has(base)) continue;
		seen.add(base);
		widened.push(base);
	}
	return widened.length === sourcePaths.length ? sourcePaths : widened;
};

/**
 * `createSourceOptions` for a project with `include` patterns: the directory each pattern starts
 * from joins `sourcePaths`, so that the files it finds are documented.
 *
 * This can change module paths, since a `sourceRoot` left out is derived from the wider list. With
 * an include of `src/other/**`, `src/lib/a.ts` becomes `lib/a.ts` instead of `a.ts`. A pattern with
 * no directory of its own, like `**\/*.ts` or `vite.config.ts`, makes the whole project source,
 * which is logged.
 *
 * @param include - patterns relative to `projectRoot`, or absolute inside it. With none, this is
 *   `createSourceOptions`.
 * @throws Error when the options are invalid (see `normalizeSourceOptions`), which includes a
 *   pattern outside `projectRoot` and a `sourceRoot` that doesn't contain a pattern's directory
 */
export const createSourceOptionsWithInclude = (
	projectRoot: string,
	overrides: SourceOptionsOverrides | undefined,
	include: ReadonlyArray<string> | undefined,
	log?: AnalysisLog
): ModuleSourceOptions => {
	const options = createSourceOptions(projectRoot, overrides);
	if (!include?.length) return options;
	// In-root absolute patterns relativize (out-of-root throws) before the
	// base scan, so widening sees canonical projectRoot-relative patterns.
	const normalizedInclude = normalizeIncludePatterns(include, options.projectRoot);
	const widened = widenSourcePathsForInclude(options.sourcePaths, normalizedInclude);
	if (widened === options.sourcePaths) return options;
	if (widened.includes('') && !options.sourcePaths.includes('')) {
		const rootPatterns = normalizedInclude.filter((p) => includePatternBase(p) === '');
		log?.info(
			`Include ${rootPatterns.length === 1 ? 'pattern' : 'patterns'} ` +
				`${rootPatterns.map((p) => `"${p}"`).join(', ')} ` +
				`${rootPatterns.length === 1 ? 'has' : 'have'} no base directory — scoping the whole ` +
				'project root as source (module paths become project-root-relative; node_modules and ' +
				'dot-directories stay excluded)'
		);
	}
	// Rebuild from `overrides`, not from `options`: a `sourceRoot` derived for the
	// original source paths would count as explicit there and fail validation
	// against the wider ones. The `exclude` array is the already-resolved one, so
	// that a callback-form `exclude` runs once.
	return createSourceOptions(options.projectRoot, {
		...overrides,
		exclude: options.exclude,
		sourcePaths: [...widened]
	});
};

/** The longest directory path that every path starts with, or `''` when they share none. */
const deriveCommonPrefix = (paths: Array<string>): string => {
	if (paths.length === 0) return '';
	const segments = paths[0]!.split('/');
	let common = '';
	for (const segment of segments) {
		const candidate = common ? common + '/' + segment : segment;
		if (paths.every((p) => p === candidate || p.startsWith(candidate + '/'))) {
			common = candidate;
		} else {
			break;
		}
	}
	return common;
};

/**
 * The directory that module paths are relative to, itself relative to `projectRoot`: `sourceRoot`,
 * or its default when unset (see `ModuleSourceOptions.sourceRoot`). `''` is `projectRoot`.
 */
export const getSourceRoot = (options: ModuleSourceOptions): string => {
	if (options.sourceRoot !== undefined) {
		return options.sourceRoot;
	}
	if (options.sourcePaths.length === 1) {
		return options.sourcePaths[0]!;
	}
	return deriveCommonPrefix(options.sourcePaths);
};

/**
 * A file's module path, as in `ModuleJson.path`: its path relative to the source root
 * (`getSourceRoot`). A file outside the source root keeps its absolute path, with forward slashes.
 *
 * @param sourceId - the file's absolute path
 *
 * @example
 * ```ts
 * const options = createSourceOptions('/home/user/project');
 * extractPath('/home/user/project/src/lib/foo.ts', options) // => 'foo.ts'
 * extractPath('/home/user/project/src/lib/nested/bar.svelte', options) // => 'nested/bar.svelte'
 * ```
 *
 * @example
 * ```ts
 * const options = createSourceOptions('/home/user/project', {
 *   sourcePaths: ['src/lib', 'src/routes'],
 * });
 * extractPath('/home/user/project/src/lib/foo.ts', options) // => 'lib/foo.ts'
 * ```
 */
export const extractPath = (sourceId: string, options: ModuleSourceOptions): string => {
	// Posixify input so the prefix slice works regardless of which separator
	// the caller's path system uses. `options.projectRoot` is already POSIX.
	const posixId = toPosixPath(sourceId);
	const effectiveRoot = getSourceRoot(options);
	// Build the full prefix: projectRoot + '/' + sourceRoot + '/'
	// When sourceRoot is empty, prefix is just projectRoot + '/'
	const prefix = effectiveRoot
		? options.projectRoot + '/' + effectiveRoot + '/'
		: options.projectRoot + '/';

	if (posixId.startsWith(prefix)) {
		return posixId.slice(prefix.length);
	}
	// outside the source root, such as a file in `node_modules`
	return posixId;
};

/**
 * Whether a file is inside a `node_modules` or a dot-directory (`.svelte-kit`, `.git`), and so is
 * never source. A dotfile such as `.config.ts` is not, since only directories count.
 *
 * Pass the path relative to the source path, not to `projectRoot`. That is what lets a source path
 * that is itself in a dot-directory (`.hidden/src`) work.
 *
 * This is apart from `DEFAULT_SOURCE_OPTIONS.exclude` because an `exclude` array replaces that.
 * `dist` and `build` aren't here because a project can keep source under those names. Discovery
 * applies the same rule as globs (`baselineExcludesForBase`), so change the two together.
 *
 * @param relPath - with forward slashes
 */
export const hasBaselineExcludedSegment = (relPath: string): boolean => {
	let start = 0;
	for (;;) {
		const slash = relPath.indexOf('/', start);
		if (slash === -1) return false; // final segment is the file, not a directory
		const segment = relPath.slice(start, slash);
		if (segment === 'node_modules' || segment.startsWith('.')) return true;
		start = slash + 1;
	}
};

/** The rule of `hasBaselineExcludedSegment` as globs. */
const BASELINE_EXCLUDE_GLOBS: ReadonlyArray<string> = ['**/node_modules/**', '**/.*/**'];

/**
 * Ignore globs for the files that are never source (see `hasBaselineExcludedSegment`), applied
 * below `base`, a directory relative to the project root. `''` is the root itself. A dot-directory
 * in `base` isn't ignored, so `.hidden/src` can be searched. Glob characters in `base` are escaped.
 */
export const baselineExcludesForBase = (base: string): Array<string> =>
	BASELINE_EXCLUDE_GLOBS.map((g) => (base ? `${escapePath(base)}/${g}` : g));

/**
 * Compiled `exclude` matchers by options object, since `isSource` runs for every file and import.
 * A changed `exclude` array on the same object goes unnoticed.
 */
const excludeMatcherCache: WeakMap<ModuleSourceOptions, (relPath: string) => boolean> =
	new WeakMap();

const getExcludeMatcher = (options: ModuleSourceOptions): ((relPath: string) => boolean) => {
	let matcher = excludeMatcherCache.get(options);
	if (!matcher) {
		matcher = options.exclude.length === 0 ? () => false : picomatch(options.exclude);
		excludeMatcherCache.set(options, matcher);
	}
	return matcher;
};

/**
 * Whether a file is source: under one of `sourcePaths`, not in a `node_modules` or dot-directory
 * below it, not matched by `exclude`, and of a type that `getAnalyzerType` knows. Only source files
 * get a module in the output of `AnalysisSession.query`.
 *
 * @param path - the file's absolute path. A relative one is never source.
 *
 * @example
 * ```ts
 * const options = createSourceOptions('/home/user/project');
 * isSource('/home/user/project/src/lib/foo.ts', options) // => true
 * isSource('/home/user/project/src/lib/styles.css', options) // => true
 * isSource('/home/user/project/src/lib/foo.test.ts', options) // => false
 * isSource('/home/user/project/src/routes/+page.svelte', options) // => false
 * ```
 */
export const isSource = (path: string, options: ModuleSourceOptions): boolean => {
	// Posixify input — callers may pass native paths (Windows backslashes).
	// `options.projectRoot` and `sourcePaths` are already POSIX after
	// `normalizeSourceOptions`.
	const posixPath = toPosixPath(path);

	// Source-dir prefix check first — guarantees the path lives under projectRoot
	// before we relativize for glob matching. Out-of-root files (which can't be
	// sources anyway) short-circuit here without reaching the matcher.
	const inSourceDir = options.sourcePaths.some((sourcePath) => {
		// '' scopes to the whole project root (a root-crossing include base —
		// see `widenSourcePathsForInclude`)
		const fullPrefix =
			sourcePath === '' ? options.projectRoot + '/' : options.projectRoot + '/' + sourcePath + '/';
		if (!posixPath.startsWith(fullPrefix)) return false;
		// Always-on baseline, relative to the matched sourcePath: node_modules
		// and dot-directory segments below it are never source. Per-sourcePath
		// so a broader scope (a widened `''`) can't veto a specific opt-in
		// (`.hidden/src`) — see `hasBaselineExcludedSegment`.
		return !hasBaselineExcludedSegment(posixPath.slice(fullPrefix.length));
	});
	if (!inSourceDir) return false;

	// Glob-match the project-root-relative path against `exclude`. `relative`
	// returns native separators on Windows; posixify so the matcher sees the
	// same forward-slash form the user wrote their globs in.
	const relPath = toPosixPath(relative(options.projectRoot, posixPath));
	if (getExcludeMatcher(options)(relPath)) return false;

	// Check if file type is analyzable. Pass the posixified form so analyzer
	// callbacks see the canonical id, not a native-separator variant.
	return options.getAnalyzerType(posixPath) !== null;
};

/**
 * A module's `dependencies` and `dependents` for the output: the module paths (`extractPath`) of
 * the ones that are source (`isSource`), sorted. A list that `sourceFile` doesn't have comes back
 * empty.
 *
 * @param sourceFile - `dependents` is what `computeDependents` adds to a `SourceFileInfo`
 */
export const extractDependencies = (
	sourceFile: SourceFileInfo & { dependents?: ReadonlyArray<string> },
	options: ModuleSourceOptions
): { dependencies: Array<string>; dependents: Array<string> } => {
	const dependencies: Array<string> = [];
	const dependents: Array<string> = [];

	// Extract dependencies (files this module imports) if provided
	if (sourceFile.dependencies) {
		for (const depId of sourceFile.dependencies) {
			if (isSource(depId, options)) {
				dependencies.push(extractPath(depId, options));
			}
		}
	}

	// Extract dependents (files that import this module) if provided
	if (sourceFile.dependents) {
		for (const dependentId of sourceFile.dependents) {
			if (isSource(dependentId, options)) {
				dependents.push(extractPath(dependentId, options));
			}
		}
	}

	// Sort for deterministic output
	dependencies.sort(compareStrings);
	dependents.sort(compareStrings);

	return { dependencies, dependents };
};
