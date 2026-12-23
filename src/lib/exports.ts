/**
 * Finds a package's source files from the `exports` of its package.json, by mapping each `dist`
 * path back to the source it was built from.
 *
 * `parsePackageExports` reads the field, `mapDistToSource` maps one path, and `discoverFromExports`
 * does the whole job, which `discoverSourceFiles` tries before globs.
 *
 * @module
 */

import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { escapePath, glob } from 'tinyglobby';

import type { SourceFileInfo } from './source.ts';
import type { Diagnostic } from './diagnostics.ts';
import { toErrorMessage } from './error.ts';
import { toPosixPath } from './paths.ts';
import { compareStrings } from './postprocess.ts';
import { MAX_FILE_CONCURRENCY, mapConcurrent } from './concurrency.ts';
import { baselineExcludesForBase, hasBaselineExcludedSegment } from './source-config.ts';

// Types

/** An entry of package.json `exports` that has a target. */
export interface ExportEntry {
	/**
	 * The key, such as `.` or `./*.js`. It's `.` when `exports` has no keys: a string, an array, or
	 * conditions alone (`{"types": …, "default": …}`).
	 */
	specifier: string;
	/** Whether the key has a `*`. */
	isPattern: boolean;
	/**
	 * Target paths by condition, such as
	 * `{types: './dist/index.d.ts', default: './dist/index.js'}`. A plain string is under
	 * `default`.
	 *
	 * Nested conditions are flattened to the innermost name, where the last one wins, except that a
	 * `.cjs` or `.d.cts` target never replaces another. So
	 * `{import: {default: './a.js'}, require: {default: './a.cjs'}}` is `{default: './a.js'}`.
	 */
	conditions: Record<string, string>;
}

export interface ExportsDiscoveryOptions {
	/** The project root: absolute, with forward slashes and no trailing slash. */
	projectRoot: string;
	/**
	 * The build output's directory, relative to `projectRoot`, or absolute inside it.
	 * @default `'dist'`
	 */
	distDir?: string;
	/**
	 * The directory that `distDir` is built from, relative to `projectRoot`, or absolute inside it.
	 * `''` is `projectRoot` itself, where a `./*.js` entry finds only top-level files.
	 * @default `'src/lib'`
	 */
	sourceDir?: string;
	/**
	 * Globs for files to skip, relative to `projectRoot`. Left out, tests and `internal/`
	 * directories are read too, since `DEFAULT_SOURCE_OPTIONS.exclude` isn't applied.
	 */
	exclude?: Array<string>;
}

export interface ExportsDiscoveryResult {
	/**
	 * The files with their content, sorted by path. `null` when package.json has no `exports` to
	 * read (`ParsedExports.hasExports`). Empty when it has, but no entry leads to a readable source
	 * file.
	 */
	files: Array<SourceFileInfo> | null;
	/** A `module_unreadable` error for each file that exists but can't be read. */
	diagnostics: Array<Diagnostic>;
}

export interface ParsedExports {
	/** The entries with a target, in order. `./package.json` is left out. */
	entries: Array<ExportEntry>;
	/**
	 * The keys with no target: `null`, as in `"./internal/*": null`, or an object or array with
	 * nothing usable in it. In Node such a key makes the subpaths it matches unresolvable, even
	 * where a broader wildcard would match them.
	 *
	 * Read it through `createBlockedSpecifierChecker`. Checking whether a specifier is in the list
	 * misses the wildcard keys, and the more specific entries that win over them.
	 */
	blocked: Array<string>;
	/**
	 * Whether package.json has `exports`: an object, an array, or a string that isn't empty. It's
	 * `false` for a package.json that is missing or malformed.
	 */
	hasExports: boolean;
}

// Condition priority

/**
 * The condition whose path is mapped to source, first match first. With none of them, it's the
 * first condition other than `types`.
 */
const CONDITION_PRIORITY = ['svelte', 'default', 'import', 'require'];

// Parsing

/**
 * Read the `exports` of a project's package.json. A missing or malformed package.json doesn't throw
 * (see `ParsedExports.hasExports`).
 *
 * @param projectRoot - the directory that has the package.json
 */
export const parsePackageExports = async (projectRoot: string): Promise<ParsedExports> => {
	let pkg: Record<string, unknown>;
	try {
		const content = await readFile(join(projectRoot, 'package.json'), 'utf-8');
		pkg = JSON.parse(content) as Record<string, unknown>;
	} catch {
		return { entries: [], blocked: [], hasExports: false };
	}

	const exportsField = pkg.exports;
	if (!exportsField || (typeof exportsField !== 'object' && typeof exportsField !== 'string')) {
		return { entries: [], blocked: [], hasExports: false };
	}

	const entries: Array<ExportEntry> = [];
	const blocked: Array<string> = [];

	for (const [specifier, value] of Object.entries(toSubpathExports(exportsField))) {
		// Skip package.json self-reference
		if (specifier === './package.json') continue;

		// A literal null target is Node's explicit exclusion — record it so
		// discovery can block the subpaths it covers.
		if (value === null) {
			blocked.push(specifier);
			continue;
		}

		const conditions = flattenConditions(value);
		if (!conditions) {
			// An object-ish shape with no usable target — a conditions object
			// of all-null values, an empty object, or a fallback array with no
			// usable element — blocks like a literal null: Node resolves
			// nothing for it. Non-object garbage (numbers, booleans) is
			// skipped and fails open.
			if (typeof value === 'object') blocked.push(specifier);
			continue;
		}

		entries.push({
			specifier,
			isPattern: specifier.includes('*'),
			conditions
		});
	}

	return { entries, blocked, hasExports: true };
};

/**
 * The `exports` field keyed by subpath. As in Node, a string, an array, or an object with no key
 * that starts with `.` is the target of the `.` key.
 */
const toSubpathExports = (exportsField: string | object): Record<string, unknown> => {
	if (typeof exportsField === 'string' || Array.isArray(exportsField)) return { '.': exportsField };
	const keys = Object.keys(exportsField);
	return keys.length > 0 && !keys.some((k) => k.startsWith('.'))
		? { '.': exportsField }
		: (exportsField as Record<string, unknown>);
};

/**
 * An export's value as `ExportEntry.conditions`, or `null` when nothing in it is usable. `prefix`
 * is the condition that the value is under.
 *
 * A `null` inside an object is skipped, where Node stops at it if its condition applies. An array
 * gives its first usable element. Node also passes over an invalid target such as `'not-relative'`,
 * which counts as usable here.
 */
const flattenConditions = (value: unknown, prefix?: string): Record<string, string> | null => {
	// Null condition target = that condition doesn't resolve
	if (value === null || value === undefined) return null;

	// String = direct path (condition is the parent key, or 'default')
	if (typeof value === 'string') {
		return { [prefix ?? 'default']: value };
	}

	// Array = fallback list: first usable element wins
	if (Array.isArray(value)) {
		for (const item of value) {
			const flattened = flattenConditions(item, prefix);
			if (flattened) return flattened;
		}
		return null;
	}

	// Object = conditions map (possibly nested; arrays returned above)
	if (typeof value === 'object') {
		// Null-prototype map: condition keys come from package.json `exports` (external
		// input) and are read back by key in `selectCondition` (`key in conditions`,
		// `conditions[key]`); avoids prototype keys leaking into membership/lookup.
		const result: Record<string, string> = Object.create(null);
		for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
			for (const [name, path] of Object.entries(flattenConditions(nested, key) ?? {})) {
				// A `.cjs` leads to no source that is analyzed, so it never replaces another target
				if (name in result && /\.c[jt]s$/.test(path)) continue;
				result[name] = path;
			}
		}
		return Object.keys(result).length > 0 ? result : null;
	}

	return null;
};

// Null-target blocking

/**
 * The text around the first `*`, or `null` with none. In an `exports` key, a second `*` is then
 * literal and matches no real specifier, which amounts to what Node does: it ignores such a key.
 */
const splitAtFirstStar = (s: string): { before: string; after: string } | null => {
	const star = s.indexOf('*');
	return star === -1 ? null : { before: s.slice(0, star), after: s.slice(star + 1) };
};

/** A wildcard key of `exports`, split at its `*`. */
interface ExportsPatternKey {
	base: string;
	trailer: string;
	/** The length of the whole key, which a specifier must reach to match. */
	length: number;
	blocked: boolean;
}

/**
 * Orders wildcard keys as Node's `patternKeyCompare` does, most specific first: the longer text
 * before the `*`, then the longer key.
 */
const comparePatternKeys = (a: ExportsPatternKey, b: ExportsPatternKey): number =>
	b.base.length - a.base.length || b.length - a.length;

/**
 * A function that tells whether a specifier such as `./internal/foo.js` is blocked, by Node's
 * rules: an exact key decides, then the most specific wildcard key that matches. `null` when the
 * package blocks nothing.
 *
 * `false` doesn't mean the specifier is exported. One that no key matches is `false` too.
 */
export const createBlockedSpecifierChecker = (
	parsed: ParsedExports
): ((specifier: string) => boolean) | null => {
	if (parsed.blocked.length === 0) return null;

	const exact = new Map<string, boolean>();
	const patterns: Array<ExportsPatternKey> = [];
	const add = (key: string, blocked: boolean): void => {
		const split = splitAtFirstStar(key);
		if (split === null) {
			exact.set(key, blocked);
			return;
		}
		patterns.push({ base: split.before, trailer: split.after, length: key.length, blocked });
	};
	for (const entry of parsed.entries) add(entry.specifier, false);
	for (const key of parsed.blocked) add(key, true);

	return (specifier) => {
		const exactHit = exact.get(specifier);
		if (exactHit !== undefined) return exactHit;
		let best: ExportsPatternKey | null = null;
		for (const p of patterns) {
			// Node's match rule: specifier extends the base, and the trailer (when
			// present) matches with at least one captured character.
			if (!specifier.startsWith(p.base) || specifier === p.base) continue;
			if (p.trailer !== '' && !(specifier.endsWith(p.trailer) && specifier.length >= p.length)) {
				continue;
			}
			if (best === null || comparePatternKeys(p, best) < 0) best = p;
		}
		return best?.blocked ?? false;
	};
};

// Source mapping

/**
 * The source path, relative to the project root, that a `dist` path was most likely built from.
 * `null` when `distPath` is outside `distDir`, or `condition` is `types`. Whether the file exists
 * isn't checked.
 *
 * `.js` becomes `.ts` and `.mjs` becomes `.mts`, and any other extension stays. A `.js` can also
 * come from a `.tsx`, `.js`, or `.jsx` source, which `discoverFromExports` looks for too.
 *
 * @param distPath - a target from `exports`, which can have a `*`
 * @param options.distDir - with no `./` or trailing slash, or every result is `null`
 *
 * @example
 * ```ts
 * const options = {distDir: 'dist', sourceDir: 'src/lib'};
 * mapDistToSource('./dist/index.js', 'default', options) // => 'src/lib/index.ts'
 * mapDistToSource('./dist/X.svelte', 'svelte', options) // => 'src/lib/X.svelte'
 * mapDistToSource('./dist/index.d.ts', 'types', options) // => null
 * ```
 */
export const mapDistToSource = (
	distPath: string,
	condition: string,
	options: { distDir: string; sourceDir: string }
): string | null => {
	const { distDir, sourceDir } = options;

	// Skip types-only conditions (not source files)
	if (condition === 'types') return null;

	// Normalize: strip leading ./
	const normalized = distPath.replace(/^\.\//, '');

	// Must start with dist dir
	if (!normalized.startsWith(distDir + '/')) return null;

	// Replace dist prefix with source prefix. Empty `sourceDir` means "source
	// files live at project root" — emit `relPath` directly rather than
	// `'/relPath'`, which would resolve as an absolute path and fail every
	// `fileExists` check.
	const relPath = normalized.slice(distDir.length + 1);
	const sourceBase = sourceDir ? `${sourceDir}/${relPath}` : relPath;

	if (sourceBase.endsWith('.css')) {
		return sourceBase;
	}

	if (sourceBase.endsWith('.json')) {
		return sourceBase;
	}

	// .js → .ts and .mjs → .mts (primary); the caller falls back through
	// `SOURCE_EXTENSION_VARIANTS` (.tsx, .js, .jsx; .mjs) by existence
	if (sourceBase.endsWith('.js')) {
		return sourceBase.replace(/\.js$/, '.ts');
	}
	if (sourceBase.endsWith('.mjs')) {
		return sourceBase.replace(/\.mjs$/, '.mts');
	}

	return sourceBase;
};

// Discovery

/** What the entries of one `discoverFromExports` call share. */
interface ExportsDiscoveryContext {
	projectRoot: string;
	mappingOptions: { distDir: string; sourceDir: string };
	/** For the glob of a wildcard entry. */
	exclude: Array<string> | undefined;
	/** `exclude` compiled, for an entry that names one file. */
	excludeMatcher: ((relPath: string) => boolean) | undefined;
	/** `null` when the package blocks nothing. */
	isBlockedSpecifier: ((specifier: string) => boolean) | null;
	/** The files found so far: absolute path to path from `projectRoot`. */
	discovered: Map<string, string>;
}

/**
 * The condition to map to source and its path (`CONDITION_PRIORITY`), or `null` when there is only
 * `types`.
 */
const selectCondition = (conditions: Record<string, string>): [string, string] | null => {
	for (const key of CONDITION_PRIORITY) {
		if (key in conditions) return [key, conditions[key]!];
	}
	// Fall back to first non-types condition
	for (const [key, value] of Object.entries(conditions)) {
		if (key !== 'types') return [key, value];
	}
	return null;
};

/**
 * Find and read a package's source files from the `exports` of its package.json. A key blocked with
 * `null` (`"./internal/*": null`) keeps its files out, as it does for importers.
 *
 * A wildcard entry like `./*.js` finds files at any depth. It also finds the other sources that a
 * `.js` can stand for, which include `.svelte` and `.css` files.
 *
 * An entry whose source file isn't found is skipped without a diagnostic.
 */
export const discoverFromExports = async (
	options: ExportsDiscoveryOptions
): Promise<ExportsDiscoveryResult> => {
	const { projectRoot, exclude } = options;
	// The one form that the prefix checks below match
	const toRelativeDir = (dir: string): string =>
		toPosixPath(relative(projectRoot, resolve(projectRoot, toPosixPath(dir))));
	const distDir = toRelativeDir(options.distDir ?? 'dist');
	const sourceDir = toRelativeDir(options.sourceDir ?? 'src/lib');

	const parsed = await parsePackageExports(projectRoot);
	if (!parsed.hasExports) return { files: null, diagnostics: [] };

	const ctx: ExportsDiscoveryContext = {
		projectRoot,
		mappingOptions: { distDir, sourceDir },
		exclude,
		excludeMatcher: exclude?.length ? picomatch(exclude) : undefined,
		// Blocked keys gate the subpaths they best-match (Node semantics);
		// `null` when the exports field has none.
		isBlockedSpecifier: createBlockedSpecifierChecker(parsed),
		discovered: new Map()
	};

	for (const entry of parsed.entries) {
		const selected = selectCondition(entry.conditions);
		if (!selected) continue;
		const [condition, distPath] = selected;

		if (entry.isPattern) {
			// Wildcard: expand via glob. Files whose specifier a blocked key
			// best-matches are skipped; a file reachable through several
			// wildcard entries stays discovered if any of its specifiers
			// resolves (Map union).
			await expandWildcardExport(distPath, condition, entry.specifier, ctx);
		} else {
			// Concrete: map directly. Never block-checked — an exact key with a
			// target wins over every wildcard in Node's resolution, blocked keys
			// included.
			await resolveConcreteExport(distPath, condition, ctx);
		}
	}

	const { discovered } = ctx;
	if (discovered.size === 0) return { files: [], diagnostics: [] };

	// Load file contents with bounded concurrency to keep FD pressure under
	// the typical ulimit on large projects. See `concurrency.ts`.
	const diagnostics: Array<Diagnostic> = [];
	const absPaths = Array.from(discovered.keys()).sort(compareStrings);
	const results = await mapConcurrent(
		absPaths,
		MAX_FILE_CONCURRENCY,
		async (absPath): Promise<SourceFileInfo | null> => {
			try {
				const content = await readFile(absPath, 'utf-8');
				return { id: absPath, content } satisfies SourceFileInfo;
			} catch (err) {
				diagnostics.push({
					kind: 'module_unreadable',
					severity: 'error',
					file: toPosixPath(relative(projectRoot, absPath)),
					message: `Could not read file discovered via package.json exports: ${toErrorMessage(err)}`
				});
				return null;
			}
		}
	);
	const files = results.filter((r): r is SourceFileInfo => r !== null);

	return { files, diagnostics };
};

/**
 * Add the source file of an entry with no wildcard, if it exists. The exclusions are checked by
 * hand here, where a wildcard entry leaves them to the glob.
 */
const resolveConcreteExport = async (
	distPath: string,
	condition: string,
	ctx: ExportsDiscoveryContext
): Promise<void> => {
	const { mappingOptions, projectRoot, excludeMatcher, discovered } = ctx;
	const sourcePath = mapDistToSource(distPath, condition, mappingOptions);
	if (!sourcePath) return;
	// `mapDistToSource` prefixes `sourceDir/`, so the slice is the base-relative
	// remainder; the extension fallbacks below differ only in the final segment,
	// which the baseline never checks, so one check covers them all.
	const { sourceDir } = mappingOptions;
	const baseRelative = sourceDir ? sourcePath.slice(sourceDir.length + 1) : sourcePath;
	if (hasBaselineExcludedSegment(baseRelative)) return;
	if (excludeMatcher?.(sourcePath)) return;

	const absPath = toPosixPath(resolve(projectRoot, sourcePath));
	if (discovered.has(absPath)) return;

	// Check existence — the mapped path first, then its fallbacks in
	// TypeScript's resolution order (`./x.js` → `x.ts`, `x.tsx`, `x.js`, `x.jsx`)
	if (await fileExists(absPath)) {
		discovered.set(absPath, sourcePath);
		return;
	}
	const variant = sourceExtensionVariant(sourcePath);
	if (!variant) return;
	const stem = sourcePath.slice(0, -variant.extension.length);
	for (const ext of variant.fallbacks) {
		const fallbackPath = stem + ext;
		if (excludeMatcher?.(fallbackPath)) continue;
		const absFallback = toPosixPath(resolve(projectRoot, fallbackPath));
		if (discovered.has(absFallback)) return;
		if (await fileExists(absFallback)) {
			discovered.set(absFallback, fallbackPath);
			return;
		}
	}
};

/**
 * A mapped wildcard path as globs that cross directories, as the `*` of `exports` does:
 * `src/lib/*.ts` becomes `src/lib/**\/*.ts`, and `src/lib/icon-*.ts` also gets
 * `src/lib/icon-*\/**\/*.ts`. Without that, nested modules are silently missed.
 *
 * A `*` at the project root (`*.ts`, from an empty `sourceDir`) finds files in one directory only,
 * since it would take in the build output too.
 */
const toRecursiveExportGlobs = (pattern: string): Array<string> => {
	const split = splitAtFirstStar(pattern);
	if (split === null) return [pattern];
	const { after } = split;
	const before = escapePath(split.before);
	if (before.endsWith('/')) return [`${before}**/*${after}`];
	const sameDirectory = `${before}*${after}`;
	return before.includes('/') ? [sameDirectory, `${before}*/**/*${after}`] : [sameDirectory];
};

/**
 * The other source extensions that a path from `mapDistToSource` can stand for.
 *
 * - `fallbacks`: for an entry that names one file, tried in this order, which is TypeScript's
 * - `globbed`: for a wildcard entry, which finds them all
 */
const SOURCE_EXTENSION_VARIANTS: ReadonlyArray<{
	extension: string;
	fallbacks: ReadonlyArray<string>;
	globbed: ReadonlyArray<string>;
}> = [
	{
		extension: '.ts',
		fallbacks: ['.tsx', '.js', '.jsx'],
		globbed: ['.tsx', '.svelte', '.js', '.jsx', '.css']
	},
	{ extension: '.mts', fallbacks: ['.mjs'], globbed: ['.mjs'] }
];

const sourceExtensionVariant = (
	path: string
): (typeof SOURCE_EXTENSION_VARIANTS)[number] | undefined =>
	SOURCE_EXTENSION_VARIANTS.find((v) => path.endsWith(v.extension));

/**
 * A pattern, or the end of one, with each source extension it can stand for, its own first. The
 * glob and `createSpecifierForSourcePath` both use this. If they differed, a blocked key would stop
 * applying to the extensions that only the glob knew.
 */
const tsExtensionVariants = (pattern: string): Array<string> => {
	const variant = sourceExtensionVariant(pattern);
	if (!variant) return [pattern];
	const stem = pattern.slice(0, -variant.extension.length);
	return [pattern, ...variant.globbed.map((ext) => stem + ext)];
};

/** Add the source files that a wildcard entry matches, except blocked ones. */
const expandWildcardExport = async (
	distPath: string,
	condition: string,
	entrySpecifier: string,
	ctx: ExportsDiscoveryContext
): Promise<void> => {
	const { mappingOptions, projectRoot, exclude, isBlockedSpecifier, discovered } = ctx;
	const mappedPattern = mapDistToSource(distPath, condition, mappingOptions);
	if (!mappedPattern) return;

	// The exports `*` crosses directory separators; a glob `*` does not — widen
	// it so nested modules aren't silently dropped. A `.ts`-mapped pattern also
	// matches TSX/Svelte/JS/JSX/CSS sources, a `.mts` one `.mjs`
	// (`tsExtensionVariants`).
	const patterns = toRecursiveExportGlobs(mappedPattern).flatMap(tsExtensionVariants);

	// Blocked-key checking: reconstruct the specifier this entry would resolve
	// a file under and ask the best-match checker. A path whose specifier can't
	// be reconstructed (degenerate multi-`*` pattern, unmatched shape) fails
	// open — the file stays discovered, matching the pre-blocking behavior.
	const toSpecifier =
		isBlockedSpecifier && createSpecifierForSourcePath(mappedPattern, entrySpecifier);
	const isBlockedPath =
		isBlockedSpecifier && toSpecifier
			? (relPath: string): boolean => {
					const specifier = toSpecifier(relPath);
					return specifier !== null && isBlockedSpecifier(specifier);
				}
			: null;

	const filePaths = await glob(patterns, {
		cwd: projectRoot,
		// user exclude + the always-on baseline anchored below the source dir —
		// anchoring preserves an explicit dot-dir source dir (`.hidden/src`)
		ignore: [...(exclude ?? []), ...baselineExcludesForBase(mappingOptions.sourceDir)],
		absolute: true
	});

	for (const rawAbsPath of filePaths) {
		// Posixify before keying, as every stored path is.
		const absPath = toPosixPath(rawAbsPath);
		if (discovered.has(absPath)) continue;
		// Compute relative source path from absolute. Both sides are POSIX
		// at this point, so the slice produces a forward-slash relative path.
		const relPath = absPath.slice(projectRoot.length + 1);
		if (isBlockedPath?.(relPath)) continue;
		discovered.set(absPath, relPath);
	}
};

/**
 * A function from a source path to the specifier that a wildcard entry exports it under, used to
 * check it against the blocked keys. For the entry `./*.js`, mapped to `src/lib/*.ts`,
 * `src/lib/internal/foo.ts` is `./internal/foo.js`.
 *
 * The specifier has the entry's extension, so `X.svelte` found by `./*.js` is `./X.js`. A blocked
 * key that names another extension (`./*.svelte`) doesn't match it.
 *
 * `null`, from this or from the function, means the specifier can't be worked out, as with a second
 * `*` in the pattern. The file is then kept.
 */
const createSpecifierForSourcePath = (
	mappedPattern: string,
	entrySpecifier: string
): ((relPath: string) => string | null) | null => {
	const pattern = splitAtFirstStar(mappedPattern);
	const specifier = splitAtFirstStar(entrySpecifier);
	if (!pattern || !specifier || pattern.after.includes('*')) return null;

	const trailers = tsExtensionVariants(pattern.after);

	return (relPath) => {
		if (!relPath.startsWith(pattern.before)) return null;
		for (const t of trailers) {
			if (relPath.length > pattern.before.length + t.length && relPath.endsWith(t)) {
				const capture = relPath.slice(pattern.before.length, relPath.length - t.length);
				return specifier.before + capture + specifier.after;
			}
		}
		return null;
	};
};

const fileExists = async (path: string): Promise<boolean> => {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
};
