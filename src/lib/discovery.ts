/**
 * Finds a project's source files on disk, from its package.json `exports` or by glob.
 *
 * `analyzeFromFiles` starts here. A build tool that knows its own files can skip this and pass them
 * to `analyze` as `SourceFileInfo`.
 *
 * @see `exports.ts` for how `exports` leads to source files
 * @see `files.ts` for the globs
 *
 * @module
 */

import type { SourceFileInfo } from './source.ts';
import {
	type ModuleSourceOptions,
	getSourceRoot,
	normalizeIncludePatterns
} from './source-config.ts';
import type { Diagnostic } from './diagnostics.ts';
import type { AnalysisLog } from './log.ts';
import { globFiles, deriveIncludePatterns } from './files.ts';
import { discoverFromExports } from './exports.ts';

/**
 * How source files are found.
 *
 * - `'auto'`, the default: from package.json `exports`, or by glob when that finds none
 * - `'exports'`: from `exports` only. It throws when that finds none, when none of those can be
 *   read, and when there are several source paths with `projectRoot` as their source root, since a
 *   `dist` path can't be mapped back to one of several.
 * - `'glob'`: by glob only
 *
 * With `include`, `'auto'` goes straight to globs, and `'exports'` throws.
 */
export type Discovery = 'auto' | 'exports' | 'glob';

export interface DiscoverSourceFilesOptions {
	/**
	 * The project root, source paths, and exclusions. They must be normalized, as
	 * `createSourceOptions` returns them.
	 */
	sourceOptions: ModuleSourceOptions;

	/**
	 * Globs for the files to find, relative to `projectRoot`, or absolute inside it. With them,
	 * package.json `exports` isn't used, and `discovery: 'exports'` throws. An empty array finds
	 * nothing.
	 *
	 * Left out, files come from `exports` or a glob, as `discovery` says. The glob takes the files
	 * under `sourceOptions.sourcePaths` that have an extension analyzed by default
	 * (`deriveIncludePatterns`).
	 *
	 * Files found outside `sourcePaths` are returned here but not documented later, unless
	 * `sourceOptions` came from `createSourceOptionsWithInclude` with the same patterns.
	 */
	include?: Array<string>;

	/**
	 * How to look for files (see `Discovery`).
	 * @default `'auto'`
	 */
	discovery?: Discovery;

	/**
	 * The build output's directory, which `exports` paths are mapped back from. It's relative to
	 * `projectRoot`, or absolute inside it.
	 * @default `'dist'`
	 */
	distDir?: string;

	/** Receives which way the files were found and how many, and a fallback to globs. */
	log?: AnalysisLog;
}

export interface DiscoverSourceFilesResult {
	/** The files with their content, sorted by path. */
	files: Array<SourceFileInfo>;
	/** A `module_unreadable` error for each file that `exports` led to and that can't be read. */
	diagnostics: Array<Diagnostic>;
}

/**
 * Find and read a project's source files, without analyzing them. `sourceOptions.exclude` applies,
 * and below a source path, `node_modules` and dot-directories are skipped whatever it says.
 *
 * @throws Error when `include` has an absolute pattern outside `projectRoot`, when `'exports'`
 *   fails or is combined with `include` (see `Discovery`), or when a file found by glob can't be
 *   read
 *
 * @example
 * ```ts
 * const sourceOptions = createSourceOptions(process.cwd());
 * const {files, diagnostics} = await discoverSourceFiles({sourceOptions});
 * ```
 */
export const discoverSourceFiles = async (
	options: DiscoverSourceFilesOptions
): Promise<DiscoverSourceFilesResult> => {
	const { sourceOptions, discovery = 'auto', distDir, log } = options;
	const { projectRoot, exclude } = sourceOptions;
	// In-root absolute patterns relativize (out-of-root throws) so the glob
	// and its anchored baseline ignores see projectRoot-relative patterns.
	const include = options.include && normalizeIncludePatterns(options.include, projectRoot);

	// Reject contradictory configurations early. `include` parameterizes glob,
	// so combining it with strict `'exports'` is a user error rather than a
	// silent override.
	if (discovery === 'exports' && include) {
		throw new Error(
			"discovery: 'exports' is incompatible with `include` — `include` is a glob filter. " +
				"Use discovery: 'glob' (with include) or remove include for strict exports mode."
		);
	}

	// `include` collapses 'auto' to glob immediately — exports-discovery has
	// no concept of include patterns, so honoring `include` under 'auto' would
	// silently drop the user's filter on packages that have an `exports` field.
	const effectiveStrategy: Discovery = discovery === 'auto' && include ? 'glob' : discovery;

	let files: Array<SourceFileInfo> | null = null;
	let diagnostics: Array<Diagnostic> = [];

	if (effectiveStrategy === 'exports' || effectiveStrategy === 'auto') {
		const sourceDir = getSourceRoot(sourceOptions);

		// Exports discovery is single-`sourceDir`-only: it maps every dist path
		// through one source-dir prefix. When `sourcePaths.length > 1` and the
		// auto-derived (or explicit) `sourceRoot` is `''`, every dist entry
		// would resolve to project-root-relative paths instead of the user's
		// actual subdirs — exports discovery cannot represent the layout.
		// Short-circuit instead of letting it silently produce zero files
		// (under 'auto' that falls through harmlessly to glob, but under
		// 'exports' it would throw the misleading generic "resolved to no
		// source files" error).
		if (sourceOptions.sourcePaths.length > 1 && sourceDir === '') {
			if (effectiveStrategy === 'exports') {
				throw new Error(
					"discovery: 'exports' failed — source paths share no common prefix " +
						`(sourcePaths=${JSON.stringify(sourceOptions.sourcePaths)}, sourceRoot=''), ` +
						'so exports discovery cannot map dist paths to source files. ' +
						"Use discovery: 'auto' (default) or 'glob' for this layout, or " +
						'restructure to a single source root.'
				);
			}
			log?.info(
				'Source paths share no common prefix — exports discovery cannot represent this layout; falling back to glob patterns'
			);
		} else {
			const exportsResult = await discoverFromExports({
				projectRoot,
				exclude,
				sourceDir,
				distDir
			});
			const { files: exportsFiles, diagnostics: exportsDiagnostics } = exportsResult;
			diagnostics = exportsDiagnostics;

			if (exportsFiles && exportsFiles.length > 0) {
				files = exportsFiles;
				log?.info(`Discovered ${files.length} source files from package.json exports`);
			} else if (effectiveStrategy === 'exports') {
				// Strict mode: no fallback. Throw with a message that names the
				// failure mode so users can fix the package.json or relax the strictness.
				const unreadable = exportsFiles !== null && exportsDiagnostics.length > 0;
				const reason =
					exportsFiles === null
						? 'no `exports` field found in package.json'
						: unreadable
							? '`exports` field present but none of its source files could be read ' +
								`(${exportsDiagnostics.map((d) => `${d.file}: ${d.message}`).join('; ')})`
							: '`exports` field present but resolved to no source files';
				throw new Error(
					`discovery: 'exports' failed — ${reason}.` +
						// The mapping isn't at fault, and the glob of `'auto'` throws on an unreadable file it finds
						(unreadable
							? ''
							: " Use discovery: 'auto' (default) to fall back to glob, or fix the package.json exports mapping.")
				);
			} else if (exportsFiles === null) {
				log?.info('No package.json exports found, falling back to glob patterns');
			} else {
				log?.warn(
					'Package.json exports found but resolved no source files — falling back to glob patterns'
				);
			}
		}
	}

	// Fall back to glob-based discovery (auto fallback or explicit glob mode).
	// Derive include from `sourceOptions.sourcePaths` when none is supplied so
	// custom `sourcePaths` (e.g. `['packages/foo']`) discover files instead of
	// silently defaulting to `src/lib`.
	if (!files) {
		files = await globFiles({
			projectRoot,
			include: include ?? deriveIncludePatterns(sourceOptions.sourcePaths),
			exclude
		});
		log?.info(`Discovered ${files.length} source files via glob`);
	}

	return { files, diagnostics };
};
