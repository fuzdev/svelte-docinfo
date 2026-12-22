/**
 * Source files, the kinds of them by extension, and the paths and names that svelte2tsx generates
 * for components. Nothing here reads any options.
 *
 * @see `source-config.ts` for the functions that do, such as `isSource` and `extractPath`
 *
 * @module
 */

/**
 * How a file is analyzed.
 *
 * - `'typescript'`: TypeScript or JS, through the TypeScript compiler API
 * - `'svelte'`: a Svelte component, converted by svelte2tsx and then read the same way
 * - `'css'` and `'json'`: not analyzed. The file is a module with no declarations.
 */
export type AnalyzerType = 'typescript' | 'svelte' | 'css' | 'json';

/**
 * A file to analyze, with its content, wherever that comes from: the disk, a build tool, or an
 * editor's buffer. TypeScript and JS files it imports that aren't supplied are read from disk. So
 * are components, except by `analyze`: supply those, or their types are lost.
 */
export interface SourceFileInfo {
	/** The absolute path. Windows separators are accepted. */
	id: string;
	/** The text to analyze, in place of the file on disk. */
	content: string;
	/**
	 * The absolute paths of the modules this file imports, for a build tool that already has them.
	 * Left out, a session parses the imports in `content` and resolves them.
	 *
	 * A session takes the list as complete and doesn't check it against `content`. A path the file
	 * doesn't import still becomes a dependency, and an import missing here is left out of the
	 * output without a warning. If it's a component that isn't supplied, its types are lost too. So
	 * include type-only imports, and files that `exclude` leaves out. Only documented files reach
	 * the output's `dependencies`, so paths in `node_modules` do no harm.
	 *
	 * A session treats the file as changed when the list differs from the last one, in order too. A
	 * new array with the same paths in the same order counts as unchanged.
	 */
	dependencies?: ReadonlyArray<string>;
}

/**
 * The default `ModuleSourceOptions.getAnalyzerType`, by file extension.
 *
 * - `.svelte`: `'svelte'`
 * - `.ts`, `.mts`, `.tsx`, `.js`, `.mjs`, `.jsx`: `'typescript'`, but not `.d.ts` or `.d.mts`
 * - `.css`: `'css'`
 * - `.json`: `'json'`
 * - anything else: `null`, which leaves the file out
 */
export const getDefaultAnalyzer = (path: string): AnalyzerType | null => {
	if (isSvelte(path)) return 'svelte';
	if (isTypescript(path)) return 'typescript';
	if (isCss(path)) return 'css';
	if (isJson(path)) return 'json';
	return null;
};

/**
 * A component's name: its file name without `.svelte`.
 *
 * @example
 * ```ts
 * getComponentName('components/Button.svelte') // => 'Button'
 * ```
 */
export const getComponentName = (modulePath: string): string =>
	modulePath.replace(/^.*\//, '').replace(/\.svelte$/, '');

const TYPESCRIPT_EXTENSIONS = ['.ts', '.mts', '.tsx'];
const JAVASCRIPT_EXTENSIONS = ['.js', '.mjs', '.jsx'];

/**
 * Whether a path is TypeScript or JS: `.ts`, `.mts`, `.tsx`, `.js`, `.mjs`, or `.jsx`. Declaration
 * files (`.d.ts`, `.d.mts`) don't count, and neither do `.cjs` and `.cts`, since CommonJS exports
 * aren't read (see the `commonjs_unsupported` diagnostic).
 */
export const isTypescript = (path: string): boolean =>
	JAVASCRIPT_EXTENSIONS.some((ext) => path.endsWith(ext)) ||
	(TYPESCRIPT_EXTENSIONS.some((ext) => path.endsWith(ext)) &&
		!path.endsWith('.d.ts') &&
		!path.endsWith('.d.mts'));

/** Whether a path is a component, `.svelte`. A `.svelte.ts` module isn't one. */
export const isSvelte = (path: string): boolean => path.endsWith('.svelte');

export const isCss = (path: string): boolean => path.endsWith('.css');

export const isJson = (path: string): boolean => path.endsWith('.json');

/**
 * The suffix that makes a component's path into the path of the TypeScript svelte2tsx generates for
 * it: `Button.svelte` is analyzed as `Button.svelte.__svelte2tsx__.ts`.
 */
export const SVELTE_VIRTUAL_SUFFIX = '.__svelte2tsx__.ts';

/**
 * The component's path for a virtual one: `Button.svelte` for `Button.svelte.__svelte2tsx__.ts`.
 * Any other path is returned unchanged. For text with paths inside it, use `scrubVirtualSuffixes`.
 */
export const stripVirtualSuffix = (path: string): string =>
	path.endsWith(SVELTE_VIRTUAL_SUFFIX) ? path.slice(0, -SVELTE_VIRTUAL_SUFFIX.length) : path;

/** Whether a path ends in `SVELTE_VIRTUAL_SUFFIX`. */
export const isSvelteVirtualPath = (path: string): boolean => path.endsWith(SVELTE_VIRTUAL_SUFFIX);

/**
 * Remove `SVELTE_VIRTUAL_SUFFIX` everywhere in a text, such as a diagnostic's message. For a path
 * alone, use `stripVirtualSuffix`.
 */
export const scrubVirtualSuffixes = (text: string): string =>
	text.includes(SVELTE_VIRTUAL_SUFFIX) ? text.split(SVELTE_VIRTUAL_SUFFIX).join('') : text;

/**
 * What svelte2tsx adds to a component's name for the const and type it generates:
 * `Button__SvelteComponent_`.
 */
export const SVELTE_COMPONENT_ALIAS_SUFFIX = '__SvelteComponent_';

/**
 * Whether a name has a form that svelte2tsx gives what it generates: `$$ComponentProps`,
 * `$$render`, `__sveltets_Render`, `Button__SvelteComponent_`. For an export's name, use
 * `isSvelte2tsxGeneratedExport`, which also covers `default`.
 */
export const isSvelte2tsxInternal = (name: string): boolean =>
	name.startsWith('$$') ||
	name.startsWith('__sveltets_') ||
	name.endsWith(SVELTE_COMPONENT_ALIAS_SUFFIX);

/**
 * Whether an export of a component's generated TypeScript comes from svelte2tsx and not the author:
 * an `isSvelte2tsxInternal` name, or `default`, which is the component itself.
 *
 * Only for an `isSvelteVirtualPath` file. In any other module, `default` is the author's export.
 */
export const isSvelte2tsxGeneratedExport = (name: string): boolean =>
	name === 'default' || isSvelte2tsxInternal(name);
