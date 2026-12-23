/**
 * Reads source files from disk, by path or by glob. `discoverSourceFiles` and `analyzeFromFiles`
 * are the higher-level ways in.
 *
 * @module
 */

import { readFile } from 'node:fs/promises';
import { resolve, isAbsolute } from 'node:path';
import { escapePath, glob } from 'tinyglobby';

import type { SourceFileInfo } from './source.ts';
import { toPosixPath } from './paths.ts';
import { compareStrings } from './postprocess.ts';
import { MAX_FILE_CONCURRENCY, mapConcurrent } from './concurrency.ts';
import { baselineExcludesForBase, includePatternBase } from './source-config.ts';

/**
 * Read a source file from disk.
 *
 * @param path - absolute, or relative to `projectRoot`
 * @throws Error when the file can't be read
 *
 * @example
 * ```ts
 * const file = await loadFile('src/lib/math.ts', '/home/user/project');
 * // => {id: '/home/user/project/src/lib/math.ts', content: '...'}
 * ```
 */
export const loadFile = async (path: string, projectRoot: string): Promise<SourceFileInfo> => {
	const absolutePath = isAbsolute(path) ? path : resolve(projectRoot, path);
	const content = await readFile(absolutePath, 'utf-8');

	return {
		id: toPosixPath(absolutePath),
		content
	};
};

/**
 * The extensions that `getDefaultAnalyzer` knows, for a glob. One added there has to be added
 * here.
 */
const SOURCE_FILE_EXTENSIONS = 'ts,mts,tsx,js,mjs,jsx,svelte,css,json';

/**
 * Globs for the files under `sourcePaths` that have an extension analyzed by default. They don't
 * find a dotfile, such as `.config.ts`. A source path of `''` is the project root. Glob characters
 * in a path are escaped.
 *
 * @example
 * ```ts
 * deriveIncludePatterns(['packages/foo', ''])
 * // => [
 * //   'packages/foo/**\/*.{ts,mts,tsx,js,mjs,jsx,svelte,css,json}',
 * //   '**\/*.{ts,mts,tsx,js,mjs,jsx,svelte,css,json}'
 * // ]
 * ```
 */
export const deriveIncludePatterns = (sourcePaths: ReadonlyArray<string>): Array<string> =>
	sourcePaths.map((p) =>
		p ? `${escapePath(p)}/**/*.{${SOURCE_FILE_EXTENSIONS}}` : `**/*.{${SOURCE_FILE_EXTENSIONS}}`
	);

export interface GlobFilesOptions {
	/** The directory that the patterns are relative to, as an absolute path. */
	projectRoot: string;
	/**
	 * Globs for the files to read. One that starts with `!` takes files away from the others. A bare
	 * directory stands for the files below it, of any extension. Make an absolute pattern relative
	 * first (`normalizeIncludePatterns`), or `node_modules` below it isn't skipped.
	 */
	include: ReadonlyArray<string>;
	/**
	 * Globs for files to skip. Left out, tests and `internal/` directories are read too, since
	 * `DEFAULT_SOURCE_OPTIONS.exclude` isn't applied.
	 */
	exclude?: Array<string>;
}

/**
 * Find and read files by glob, sorted by path. It returns an empty array when nothing matches.
 *
 * `node_modules` and dot-directories are skipped below the directory each pattern starts from
 * (`includePatternBase`). So `**\/*.ts` skips them all, and `.hidden/src/**` still finds files.
 *
 * @throws Error when a file it finds can't be read
 *
 * @example
 * ```ts
 * const files = await globFiles({
 *   projectRoot: process.cwd(),
 *   include: deriveIncludePatterns(['src/lib']),
 *   exclude: DEFAULT_SOURCE_OPTIONS.exclude,
 * });
 * ```
 */
export const globFiles = async (options: GlobFilesOptions): Promise<Array<SourceFileInfo>> => {
	const { projectRoot, include, exclude } = options;

	// Group positive patterns by their static base so the baseline ignores
	// anchor below each base. Negated patterns are subtractive across the
	// whole set, so they join every group.
	const negated: Array<string> = [];
	const groups: Map<string, Array<string>> = new Map();
	for (const pattern of include) {
		const base = includePatternBase(pattern);
		if (base === null) {
			negated.push(pattern);
			continue;
		}
		let group = groups.get(base);
		if (!group) {
			group = [];
			groups.set(base, group);
		}
		group.push(pattern);
	}

	const seen: Set<string> = new Set();
	const filePaths: Array<string> = [];
	for (const [base, patterns] of groups) {
		const matched = await glob([...patterns, ...negated], {
			cwd: projectRoot,
			ignore: [...(exclude ?? []), ...baselineExcludesForBase(base)],
			absolute: true
		});
		for (const path of matched) {
			if (!seen.has(path)) {
				seen.add(path);
				filePaths.push(path);
			}
		}
	}

	// the crawl's order varies run to run; sort so logs and diagnostics are stable
	filePaths.sort(compareStrings);

	return mapConcurrent(filePaths, MAX_FILE_CONCURRENCY, async (id) => {
		const content = await readFile(id, 'utf-8');
		return { id: toPosixPath(id), content };
	});
};
