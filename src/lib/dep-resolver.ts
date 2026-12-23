/**
 * Finds the imports of a file and resolves them, for `ModuleJson.dependencies` and for the files
 * that a session reads by itself. The checker resolves the imports in types separately
 * (`typescript-program.ts`).
 *
 * @see `session.ts`, which runs these for each file it's given
 *
 * @module
 */

import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import ts from 'typescript';

import { toPosixPath } from './paths.ts';

/**
 * Resolves an import specifier to the absolute path of a file, or to `null` when there is no such
 * file in the project. A result that isn't a source file, such as a path in `node_modules` or a
 * bundler's virtual id, adds no dependency, so it doesn't need to be filtered out.
 *
 * If it throws, the importing file gets a `resolver_failed` warning, and the import counts as
 * unresolved.
 *
 * @param fromFile - absolute path of the importing file, with forward slashes
 */
export type ResolveImportFn = (
	specifier: string,
	fromFile: string
) => string | null | Promise<string | null>;

/**
 * An import resolver that a session can recognize from one call to the next. A session looks up the
 * imports of an unchanged file again when the `identity` differs from last time.
 *
 * Use this form for a resolver that is built anew for each call but gives the same answers, as in a
 * bundler's plugin.
 */
export interface ImportResolver {
	resolve: ResolveImportFn;
	/**
	 * Identifies the resolver to a session. Two with an equal `identity` are taken to give the same
	 * answers, so change it when the answers can differ, as with other options. A symbol can't
	 * collide with another resolver's.
	 */
	identity: string | symbol;
	/**
	 * Drop what the resolver has cached. One that remembers failed lookups needs this, or an import
	 * stays unresolved after its file is added.
	 *
	 * A session calls it before it first uses the resolver, and before the first use after it has
	 * gained or lost a file. A file that is only added on disk doesn't count, so a resolver that
	 * remembers failed lookups there has to notice those itself.
	 */
	invalidate?: () => void;
}

/**
 * An import resolver, as every `resolveImport` option takes it: a function, or an `ImportResolver`.
 *
 * A function is enough for one-shot analysis and as a session's default. Passed with a single
 * `setFile` or `setFiles` call, a function counts as a new resolver each time, so the files of that
 * call have their imports resolved again even when unchanged. An `ImportResolver` avoids that.
 */
export type ResolveImport = ResolveImportFn | ImportResolver;

/**
 * Turn a `ResolveImport` into an `ImportResolver`. A function gets a new `identity` on each call,
 * so wrap it once and keep the result. `undefined` and an `ImportResolver` are returned as they
 * are.
 */
export const normalizeResolveImport = (
	value: ResolveImport | undefined
): ImportResolver | undefined =>
	value === undefined ? undefined : typeof value === 'function' ? wrapResolveImport(value) : value;

/** Whether a call of `node` is a dynamic import: `import` or `import.defer`. */
const isImportCallee = (node: ts.Expression): boolean =>
	node.kind === ts.SyntaxKind.ImportKeyword ||
	(ts.isMetaProperty(node) &&
		node.keywordToken === ts.SyntaxKind.ImportKeyword &&
		node.name.text === 'defer');

/**
 * The import specifiers in a file's text, in source order, without type checking. A specifier
 * imported twice is listed twice.
 *
 * Collected at the top level are `import` and `export … from` statements, type-only ones included,
 * `import x = require('…')`, and `declare module '…'` in a file that is a module. Collected at any
 * depth is `import('…')`, as a call or a type, and `import.defer('…')`. Left out are `require('…')`
 * calls, dynamic imports of anything but a fixed string, and imports written in JSDoc.
 *
 * @param content - TypeScript or JS. For a component, pass the code that svelte2tsx generated
 *   (`SvelteVirtualFile.content`), not the `.svelte` source
 * @param path - the file's path, needed for JSX: only with a `.tsx` or `.jsx` path is the content
 *   parsed as JSX, and imports in it can be lost otherwise
 *
 * @internal Not a stable API.
 */
export const lexImports = (content: string, path?: string): Array<string> => {
	// TypeScript's own parser, since a JS lexer reads some TypeScript as a regex or a
	// comparison (`a! / b`), and `ts.preProcessFile` misses `export * as ns from`
	const sourceFile = ts.createSourceFile(
		'lex.ts',
		content,
		ts.ScriptTarget.Latest,
		false,
		path !== undefined && /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
	);
	const found: Array<{ pos: number; text: string }> = [];
	const add = (node: ts.Node | undefined): void => {
		if (node && ts.isStringLiteralLike(node)) found.push({ pos: node.pos, text: node.text });
	};
	const isModule = ts.isExternalModule(sourceFile);
	for (const statement of sourceFile.statements) {
		if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
			add(statement.moduleSpecifier);
		} else if (
			ts.isImportEqualsDeclaration(statement) &&
			ts.isExternalModuleReference(statement.moduleReference)
		) {
			add(statement.moduleReference.expression);
		} else if (isModule && ts.isModuleDeclaration(statement)) {
			add(statement.name);
		}
	}
	// dynamic imports and import types can sit at any depth, so the full walk
	// runs only when the text could contain one
	if (/\bimport\s*[(/.]/.test(content)) {
		const visit = (node: ts.Node): void => {
			if (ts.isCallExpression(node) && isImportCallee(node.expression)) {
				add(node.arguments[0]);
			} else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
				add(node.argument.literal);
			}
			ts.forEachChild(node, visit);
		};
		visit(sourceFile);
		found.sort((a, b) => a.pos - b.pos);
	}
	return found.map((f) => f.text);
};

/**
 * Whether a specifier names a Node builtin, such as `fs` or `node:fs/promises`. A session doesn't
 * resolve these, so one never adds a dependency, even where a tsconfig path maps the name to a
 * project file.
 *
 * @internal Not a stable API.
 */
export const isNodeBuiltin = (specifier: string): boolean => isBuiltin(specifier);

/**
 * `ts.resolveModuleName`, extended to files of types that TypeScript doesn't read, such as
 * `$lib/Foo.svelte` or `./foo.css`. They're found wherever TypeScript would look for the specifier,
 * `paths` and package.json `imports` included. `./Foo.svelte` resolves to `Foo.svelte` even with a
 * `Foo.svelte.ts` beside it.
 *
 * @param fileExists - whether a file that a specifier names in full is there, and wins over a
 *   declaration file for it, like `foo.d.css.ts`
 * @returns the path of that file, or TypeScript's own result when `fileExists` accepts none
 *
 * @internal Not a stable API.
 */
export const resolveModuleOrFile = (
	specifier: string,
	fromFile: string,
	compilerOptions: ts.CompilerOptions,
	host: ts.ModuleResolutionHost,
	fileExists: (path: string) => boolean,
	cache?: ts.ModuleResolutionCache
): string | ts.ResolvedModuleWithFailedLookupLocations => {
	/** The file that a declaration file stands for, when it's there. */
	const declaredFile = (path: string): string | undefined => {
		const file = path.replace(/\.d(\.[^./]+)\.ts$/, '$1');
		return file !== path && fileExists(file) ? file : undefined;
	};
	const result = ts.resolveModuleName(
		specifier,
		fromFile,
		compilerOptions,
		{
			...host,
			// TypeScript asks for `Foo.d.svelte.ts` before it adds an extension, so answer that for
			// `Foo.svelte`
			fileExists: (path) => declaredFile(path) !== undefined || host.fileExists(path)
		},
		cache
	);
	return (result.resolvedModule && declaredFile(result.resolvedModule.resolvedFileName)) ?? result;
};

/**
 * Create the resolver that a session uses when it's given none: TypeScript's module resolution with
 * the tsconfig's options, extended to components and other files that TypeScript doesn't read
 * (`resolveModuleOrFile`). In a relative or absolute specifier, `.svelte` can be left off. A
 * declaration file such as `icon.d.svg.ts` wins over the `icon.svg` it declares, but not over a
 * `.svelte` file.
 *
 * TypeScript's results are cached, failed lookups too, until `invalidate`.
 *
 * @param compilerOptions - from `AnalysisLanguageService.getCompilerOptions`, to agree with the
 *   checker. Those from `loadTsconfig` can lack `allowJs`
 * @param projectRoot - absolute path
 * @param host - where files are looked up. A session's host includes the files it holds in memory
 * @internal Not a stable API.
 */
export const createDefaultResolver = (
	compilerOptions: ts.CompilerOptions,
	projectRoot: string,
	host: ts.ModuleResolutionHost = ts.sys
): ImportResolver => {
	// Read case sensitivity off the host rather than `ts.sys` — the cache's
	// canonicalizer decides which paths collide, so a host disagreeing with the
	// disk about casing would key its own results wrong.
	const useCaseSensitiveFileNames =
		typeof host.useCaseSensitiveFileNames === 'function'
			? host.useCaseSensitiveFileNames()
			: (host.useCaseSensitiveFileNames ?? ts.sys.useCaseSensitiveFileNames);
	const cache = ts.createModuleResolutionCache(
		projectRoot,
		useCaseSensitiveFileNames ? (f) => f : (f) => f.toLowerCase(),
		compilerOptions
	);
	const resolve = (specifier: string, fromFile: string): string | null => {
		const result = resolveModuleOrFile(
			specifier,
			fromFile,
			compilerOptions,
			host,
			// a declaration file that is there wins, except over a `.svelte`. The checker
			// prefers a component of any extension
			(path) =>
				host.fileExists(path) &&
				(path.endsWith('.svelte') || !host.fileExists(path.replace(/\.[^./]+$/, '.d$&.ts'))),
			cache
		);
		if (typeof result === 'string') return result;
		// the cache can answer with a file that has left the disk
		const resolved = result.resolvedModule?.resolvedFileName;
		if (resolved !== undefined && host.fileExists(resolved)) return resolved;
		// TypeScript never tries to add `.svelte`
		if (specifier.startsWith('./') || specifier.startsWith('../') || isAbsolute(specifier)) {
			const withExt = specifier.endsWith('.svelte') ? specifier : specifier + '.svelte';
			// posixified for parity with ts.resolveModuleName, which always
			// returns forward-slash paths — and because a host serving in-memory
			// content keys its set that way (see `paths.ts`)
			const candidate = toPosixPath(
				isAbsolute(withExt) ? withExt : resolvePath(dirname(fromFile), withExt)
			);
			if (host.fileExists(candidate)) return candidate;
		}
		return null;
	};
	return { resolve, identity: Symbol('ts-default'), invalidate: () => cache.clear() };
};

/**
 * Turn a function into an `ImportResolver`. Without an `identity` it gets a new one on each call.
 *
 * @internal Not a stable API.
 */
export const wrapResolveImport = (
	resolveImport: ResolveImportFn,
	identity: string | symbol = Symbol('wrapped')
): ImportResolver => ({
	resolve: resolveImport,
	identity
});

/**
 * Resolves nothing, for `resolveDependencies: false`.
 *
 * @internal Not a stable API.
 */
export const noDepsResolver: ImportResolver = {
	resolve: () => null,
	identity: 'no-deps'
};
