/**
 * Analysis of Svelte components, through svelte2tsx and the TypeScript checker.
 *
 * `transformSvelteSource` turns a component into a virtual TypeScript file, which the caller puts
 * in its program. `analyzeSvelteModule` reads the component and its `<script module>` exports from
 * there. What svelte2tsx drops, moves, or rewrites is read from the original source instead: the
 * module comment, the HTML `@component` comment, `export let` defaults, and CSS custom properties.
 *
 * Only Svelte 5 is supported, since svelte2tsx writes different output for older versions.
 *
 * @see `svelte-scripts.ts` for finding a component's script tags
 * @see `svelte-legacy.ts` for `export let` props
 * @see `svelte-css.ts` for the custom properties
 *
 * @module
 */

import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import { VERSION } from 'svelte/compiler';
import { svelte2tsx } from 'svelte2tsx';
import ts from 'typescript';

import type {
	ComponentPropJsonInput,
	GenericParamJsonInput,
	ParameterJsonInput,
	TypeJson
} from './types.ts';
import type {
	DeclarationJsonBuild,
	DeclarationAnalysis,
	ModuleAnalysis
} from './declaration-build.ts';
import {
	parseComment,
	applyToDeclaration,
	hasDocContent,
	hasModuleTag,
	parseCommentText,
	parseModuleComment,
	toModuleDocFields,
	type TsdocParsedComment
} from './tsdoc.ts';
import {
	parseGenericParam,
	filterDocumentedProperties,
	getTypeSignature,
	createExtractContext,
	optionalWidened,
	extractSignatureParameters,
	applyReturnType,
	applyThrowsTypeInfo,
	type SignatureReturnTarget,
	isExternalSignature,
	isStrayComponentTypedef,
	selectDeclarationNode,
	type ExtractContext,
	type FileExists,
	type IsEmittedFile
} from './typescript-extract-shared.ts';
import {
	referenceSymbolName,
	resolveTypeInfo,
	restElementForms,
	tupleElementName,
	tupleElements,
	writtenTypeAnnotation,
	type AliasRegistry
} from './typescript-extract-type-json.ts';
import {
	extractModuleComment,
	analyzeExports,
	warnModuleCommentTags
} from './typescript-exports.ts';
import {
	type SourceFileInfo,
	getComponentName,
	isSvelte2tsxGeneratedExport,
	SVELTE_VIRTUAL_SUFFIX
} from './source.ts';
import { type ModuleSourceOptions, extractDependencies } from './source-config.ts';
import { compareStrings } from './postprocess.ts';
import { type Diagnostic } from './diagnostics.ts';
import { toErrorMessage } from './error.ts';
import { toPosixPath } from './paths.ts';
import { resolveLegacyPropsAnchor, scanLegacyExports } from './svelte-legacy.ts';
import {
	analyzeComponentCss,
	documentCssProperties,
	findCsspropTagLine,
	type ComponentCss
} from './svelte-css.ts';
import {
	findHtmlComments,
	findScriptTags,
	isModuleScript,
	SPELLED_TAG_NAME,
	toSvelte2tsxSource,
	type HtmlComment,
	type SvelteScriptTag
} from './svelte-scripts.ts';

type SourceMap = InstanceType<typeof TraceMap>;

/**
 * A component as svelte2tsx transforms it, from `transformSvelteSource`. It is a valid
 * `VirtualFileEntry`, for `createAnalysisProgram`'s `virtualFiles` under `virtualPath`.
 */
export interface SvelteVirtualFile {
	/** The `.svelte` file's POSIX path with `SVELTE_VIRTUAL_SUFFIX` appended. */
	virtualPath: string;
	/** svelte2tsx's output. */
	content: string;
	/**
	 * Maps positions in `content` back to the `.svelte` source. `null` when svelte2tsx's map
	 * couldn't be read, which a `source_map_failed` diagnostic reports.
	 */
	sourceMap: SourceMap | null;
	/**
	 * How TypeScript parses `content`: `ts.ScriptKind.JS` for a component without `lang="ts"`, so
	 * that the checker reads its JSDoc types, else `ts.ScriptKind.TS`. svelte2tsx writes a few
	 * TypeScript-only statements into a JS component too. They still parse, with a grammar error
	 * that nothing reports.
	 *
	 * `ComponentDeclarationJson.lang` comes from this.
	 */
	scriptKind: ts.ScriptKind;
	/**
	 * The component's script tags in the original source (`findScriptTags`), found once here since
	 * every analysis reads them. When absent, as on a virtual built by hand, `analyzeSvelteModule`
	 * finds them in the source it's given.
	 */
	scriptTags?: ReadonlyArray<SvelteScriptTag>;
	/**
	 * The custom properties the component reads (`analyzeComponentCss`), or why they weren't read.
	 * It is found once and can be absent, like `scriptTags`.
	 */
	css?: ComponentCss;
}

export interface TransformResult {
	/** `undefined` when svelte2tsx threw, which a `transform_failed` in `diagnostics` reports. */
	virtual: SvelteVirtualFile | undefined;
	/** A `transform_failed`, a `source_map_failed`, or nothing. */
	diagnostics: Array<Diagnostic>;
}

/**
 * Transform a component into a virtual TypeScript file with svelte2tsx. In a program, it lets the
 * checker resolve the component's imported types and its `<script module>` exports, and what other
 * modules import from it.
 *
 * A failure is returned as a diagnostic, whose `file` is still the absolute path
 * (`normalizeDiagnosticPaths`).
 *
 * @throws Error when the installed Svelte is older than 5
 */
export const transformSvelteSource = (sourceFile: SourceFileInfo): TransformResult => {
	assertSvelteVersion();

	// Defensively posixify the id so direct callers (power users invoking
	// `transformSvelteSource` outside an `AnalysisSession`) can't slip a
	// backslash id through and produce a backslash `virtualPath` that
	// mismatches POSIX-keyed virtual maps downstream. No-op when the session
	// already posixified at ingest.
	const posixId = toPosixPath(sourceFile.id);
	const diagnostics: Array<Diagnostic> = [];
	// The first of the component's script tags with a valued `lang` attribute
	// decides the file, and only `ts` counts, as in Svelte. Reading the located
	// tags' parsed attributes keeps `lang="ts"` in markup, or on a `<script>`
	// nested in the template, from flipping a JS component to TS and discarding
	// its JSDoc prop types. Svelte's own parser is looser here: it enables
	// TypeScript syntax for the whole file from the first `<script … lang>` it
	// finds anywhere, nested or not.
	const foundScriptTags = findScriptTags(sourceFile.content);
	const scriptTags = foundScriptTags.tags;
	const firstLang = scriptTags
		.map((tag) => tag.attributes.get('lang'))
		.find((lang) => typeof lang === 'string');
	const isTsFile = firstLang === 'ts';

	let tsResult: ReturnType<typeof svelte2tsx>;
	try {
		tsResult = svelte2tsx(toSvelte2tsxSource(sourceFile.content, foundScriptTags), {
			filename: posixId,
			isTsFile,
			emitOnTemplateError: true
		});
	} catch (err) {
		diagnostics.push({
			kind: 'transform_failed',
			file: posixId,
			message: `svelte2tsx failed to transform Svelte source: ${toErrorMessage(err)}`,
			severity: 'error'
		});
		return { virtual: undefined, diagnostics };
	}

	const virtualPath = posixId + SVELTE_VIRTUAL_SUFFIX;

	let sourceMap: SourceMap | null = null;
	try {
		sourceMap = new TraceMap(tsResult.map as unknown as ConstructorParameters<typeof TraceMap>[0]);
	} catch (err) {
		diagnostics.push({
			kind: 'source_map_failed',
			file: posixId,
			message: `Failed to parse svelte2tsx source map: ${toErrorMessage(err)}. Line/column positions for this file will reference virtual TypeScript output instead of the original Svelte source.`,
			severity: 'warning'
		});
	}

	return {
		virtual: {
			virtualPath,
			content: tsResult.code.replaceAll(SPELLED_TAG_NAME, 'script'),
			sourceMap,
			scriptKind: isTsFile ? ts.ScriptKind.TS : ts.ScriptKind.JS,
			scriptTags,
			css: analyzeComponentCss(sourceFile.content)
		},
		diagnostics
	};
};

/**
 * The names this module looks for in svelte2tsx's output: the ones svelte2tsx generates, and the
 * two runes, which it leaves as written. The generated ones aren't an API, so a svelte2tsx release
 * can change them.
 */
const SVELTE2TSX_IDENTIFIERS = {
	/** The type alias of an untyped or inline-typed `$props()`. */
	COMPONENT_PROPS: '$$ComponentProps',
	/** The function that wraps the instance script and the template. */
	RENDER_FUNCTION: '$$render',
	/** A class that only a generic component has. */
	RENDER_CLASS: '__sveltets_Render',
	/** Called with the names of the `$bindable()` props, in a runes component. */
	BINDINGS_FUNCTION: '__sveltets_$$bindings',
	/** Called with the call in each `{@render}`. */
	ENSURE_SNIPPET_FUNCTION: '__sveltets_2_ensureSnippet',
	/** The return type of the arrow function that a `{#snippet}` becomes. */
	SNIPPET_RETURN_TYPE: "ReturnType<import('svelte').Snippet>",
	PROPS_RUNE: '$props',
	BINDABLE_RUNE: '$bindable'
} as const;

/** Throw when the installed Svelte is older than 5. */
const assertSvelteVersion = (): void => {
	if (parseInt(VERSION, 10) >= 5) return;
	throw new Error(
		`Svelte ${VERSION} detected but Svelte 5+ is required for source analysis. ` +
			`The svelte2tsx output format changed significantly between versions.`
	);
};

/** The parts of a virtual that component analysis reads. */
interface ComponentNodes {
	/** `function $$render()`, whose body holds the instance script and the template. */
	renderFunction?: ts.FunctionDeclaration;
	/** The object `$$render` returns: `{props: …, slots: …, bindings: …, …}`. */
	renderReturn?: ts.ObjectLiteralExpression;
	/** `class __sveltets_Render`, emitted for generic components. */
	renderClass?: ts.ClassDeclaration;
}

const findComponentNodes = (virtualSource: ts.SourceFile): ComponentNodes => {
	const nodes: ComponentNodes = {};
	for (const statement of virtualSource.statements) {
		if (ts.isFunctionDeclaration(statement)) {
			if (statement.name?.text === SVELTE2TSX_IDENTIFIERS.RENDER_FUNCTION) {
				nodes.renderFunction = statement;
				const returned = statement.body?.statements.findLast(ts.isReturnStatement)?.expression;
				if (returned && ts.isObjectLiteralExpression(returned)) nodes.renderReturn = returned;
			}
		} else if (ts.isClassDeclaration(statement)) {
			if (statement.name?.text === SVELTE2TSX_IDENTIFIERS.RENDER_CLASS) {
				nodes.renderClass = statement;
			}
		}
	}
	return nodes;
};

/** The value of `name: …` in the object `$$render` returns, when it's a plain property assignment. */
const renderReturnValue = (nodes: ComponentNodes, name: string): ts.Expression | undefined => {
	for (const property of nodes.renderReturn?.properties ?? []) {
		if (
			ts.isPropertyAssignment(property) &&
			ts.isIdentifier(property.name) &&
			property.name.text === name
		) {
			return property.initializer;
		}
	}
	return undefined;
};

/**
 * How svelte2tsx read a component:
 *
 * - `'legacy'` — its exported bindings are props, its default slot renders
 *   children
 * - `'runes'` — its props come from `$props()` alone, and an exported binding
 *   is an instance export
 * - `'unrecognized'` — the virtual doesn't say, so nothing is assumed
 */
type RenderMode = 'legacy' | 'runes' | 'unrecognized';

/**
 * Whether svelte2tsx read the component as legacy or runes. The `bindings` value that `$$render`
 * returns says: a string literal for legacy, and a `__sveltets_$$bindings` call for runes. The
 * call is matched by name. If svelte2tsx starts writing something else there, the result is
 * `'unrecognized'`, which `resolveExportLetPropsAnchor` reports, instead of a legacy component
 * passing for a runes one and losing its props with no warning.
 *
 * This isn't always the compiler's answer. Analysis never sees the compiler's `runes` option, and
 * svelte2tsx recognizes fewer runes: a component whose only rune is `$inspect`, or is in its
 * `<script module>`, reads as legacy.
 */
const classifyRenderMode = (nodes: ComponentNodes): RenderMode => {
	const bindings = renderReturnValue(nodes, 'bindings');
	if (!bindings) return 'unrecognized';
	if (ts.isStringLiteral(bindings)) return 'legacy';
	if (
		ts.isCallExpression(bindings) &&
		ts.isIdentifier(bindings.expression) &&
		bindings.expression.text === SVELTE2TSX_IDENTIFIERS.BINDINGS_FUNCTION
	) {
		return 'runes';
	}
	return 'unrecognized';
};

/**
 * Whether a legacy component has a default slot, by its declared `$$Slots`, or without one by a
 * `<slot />` in its template. It is also `false` when the virtual has no `slots` value or the
 * checker throws.
 *
 * Ask only about a component that `classifyRenderMode` reads as `'legacy'`. A runes component
 * accepts children through its `children` prop, and a `<slot />` in one doesn't count.
 */
const hasDefaultSlot = (nodes: ComponentNodes, checker: ts.TypeChecker): boolean => {
	const slots = renderReturnValue(nodes, 'slots');
	if (!slots) return false;
	try {
		return checker.getTypeAtLocation(slots).getProperty('default') !== undefined;
	} catch (_) {
		return false;
	}
};

/**
 * The component's type parameters, from its `generics` attribute or its `$$Generic` types.
 * svelte2tsx writes them on both the class and `$$render`.
 */
const extractGenericParams = (
	nodes: ComponentNodes,
	ctx: ExtractContext
): Array<GenericParamJsonInput> | undefined => {
	const typeParameters = nodes.renderClass?.typeParameters?.length
		? nodes.renderClass.typeParameters
		: nodes.renderFunction?.typeParameters;
	return typeParameters?.length
		? typeParameters.map((param) => parseGenericParam(param, ctx))
		: undefined;
};

/**
 * Map a virtual position to the original `.svelte` position, or `undefined` when nothing maps it.
 * The input is as trace-mapping takes it, a 1-based line and a 0-based column. Both are 1-based in
 * the result.
 */
const mapSourcePosition = (
	sourceMap: SourceMap,
	line: number,
	column: number
): { line: number; column: number } | undefined => {
	const original = originalPositionFor(sourceMap, { line, column });
	return original.line === null ? undefined : { line: original.line, column: original.column + 1 };
};

/**
 * The 1-based position of a virtual's node in the original `.svelte` file. It is `undefined`
 * without a source map, or when nothing maps the node. A node that svelte2tsx made up can still map
 * to nearby source, as `$$render` does.
 *
 * A diagnostic takes this one and leaves its position out when there is none, since it names the
 * original file, where a line of the virtual would mislead. A module export's `sourceLine` takes
 * `mapVirtualPositionWithFallback`.
 */
const mapVirtualPosition = (
	node: ts.Node,
	sourceFile: ts.SourceFile,
	sourceMap: SourceMap | null
): { line: number; column: number } | undefined => {
	if (!sourceMap) return undefined;
	const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
	return mapSourcePosition(sourceMap, line + 1, character);
};

/**
 * `mapVirtualPosition` with the virtual's own position as the fallback. That is the line a
 * declaration already has from `analyzeExports`, so an unmapped `sourceLine` stays as it was.
 */
const mapVirtualPositionWithFallback = (
	node: ts.Node,
	sourceFile: ts.SourceFile,
	sourceMap: SourceMap | null
): { line: number; column: number } => {
	const mapped = mapVirtualPosition(node, sourceFile, sourceMap);
	if (mapped) return mapped;
	const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
	return { line: line + 1, column: character + 1 };
};

/**
 * The component's line in the original `.svelte` file: its instance `<script>`, or 1 without one.
 * It is 1 too without a source map.
 */
const extractComponentSourceLine = (
	nodes: ComponentNodes,
	instanceScript: SvelteScriptTag | undefined,
	virtualSource: ts.SourceFile,
	sourceMap: SourceMap | null
): number => {
	// without an instance script `$$render` maps to the end of the module script
	if (!nodes.renderFunction || !instanceScript) return 1;
	return mapVirtualPosition(nodes.renderFunction, virtualSource, sourceMap)?.line ?? 1;
};

/**
 * The content of a component's instance `<script>`, the one of its script tags that isn't a module
 * script. `undefined` without one.
 *
 * Each call finds the tags again (`findScriptTags`), which can parse the template.
 */
export const extractScriptContent = (svelteSource: string): string | undefined =>
	findScriptTags(svelteSource).tags.find((tag) => !isModuleScript(tag.attributes))?.content;

/** The content of a component's `<script module>`, the counterpart of `extractScriptContent`. */
export const extractModuleScriptContent = (svelteSource: string): string | undefined =>
	findScriptTags(svelteSource).tags.find((tag) => isModuleScript(tag.attributes))?.content;

/**
 * Parse a script's content by itself, to read its syntax. It is parsed as TypeScript whatever the
 * script's language. Parents are set, which `getStart()` needs.
 */
const parseScriptContent = (scriptContent: string): ts.SourceFile =>
	ts.createSourceFile('script.ts', scriptContent, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** 1-based line number of `offset` within `text`. */
const lineOfOffset = (text: string, offset: number): number => {
	let line = 1;
	for (let i = 0; i < offset; i++) {
		if (text.charCodeAt(i) === 10 /* \n */) line++;
	}
	return line;
};

/**
 * Clean an HTML comment's content: normalize CRLF, strip the indentation its
 * lines share, and trim. Only the common indentation goes, so an indented
 * code block in an `@example` keeps its shape. The first line, which sits on
 * the `<!--` opener, is trimmed alone and doesn't count toward the common
 * indentation; blank lines don't count either. Lines indented with tabs and
 * lines indented with spaces share no common prefix, so mixed indentation
 * keeps its relative indentation.
 */
const dedentHtmlComment = (rawContent: string): string => {
	const [first = '', ...rest] = rawContent.replace(/\r\n?/g, '\n').split('\n');
	let indent: string | undefined;
	for (const line of rest) {
		if (!line.trim()) continue;
		const lineIndent = /^[ \t]*/.exec(line)![0];
		if (indent === undefined) {
			indent = lineIndent;
			continue;
		}
		let i = 0;
		while (i < indent.length && i < lineIndent.length && indent[i] === lineIndent[i]) i++;
		indent = indent.slice(0, i);
	}
	const dedented = rest.map((line) =>
		(indent && line.startsWith(indent) ? line.slice(indent.length) : line).trimEnd()
	);
	return [first.trim(), ...dedented].join('\n').trim();
};

/**
 * The module comment that a component has in HTML: the first `<!-- … -->` with a line starting
 * `@module`, parsed as a script's is (`parseModuleComment`). One that holds nothing but the tag is
 * passed over. `undefined` when none is left.
 */
export const extractHtmlModuleComment = (svelteSource: string): TsdocParsedComment | undefined => {
	for (const { content } of findHtmlComments(svelteSource)) {
		const cleaned = dedentHtmlComment(content);
		const parsed = cleaned && hasModuleTag(cleaned) ? parseModuleComment(cleaned) : undefined;
		if (parsed) return parsed;
	}
	return undefined;
};

/**
 * The module comment in the content of a component's `<script>` or `<script module>`, found as a
 * TypeScript module's is (`extractModuleComment`).
 */
export const extractSvelteModuleComment = (scriptContent: string): TsdocParsedComment | undefined =>
	extractModuleComment(parseScriptContent(scriptContent));

/** A line that starts with the `@component` tag, as opposed to a mention in prose. */
const COMPONENT_TAG_LINE = /^(\s*)@component\b[ \t]*/;

/**
 * The HTML comment that documents the component: the first with a line starting `@component`. A
 * mention within a line doesn't count.
 *
 * svelte2tsx picks by a looser rule (`svelte2tsxComponentComment`), and
 * `component_comment_mismatch` warns when the two differ, unless a JSDoc in the instance script
 * supplies the doc.
 */
const findHtmlComponentComment = (comments: ReadonlyArray<HtmlComment>): HtmlComment | undefined =>
	comments.find(({ content }) =>
		dedentHtmlComment(content)
			.split('\n')
			.some((line) => COMPONENT_TAG_LINE.test(line))
	);

/**
 * The comment that svelte2tsx documents the component with, and so an editor's hover: the last one
 * containing `@component` anywhere.
 */
const svelte2tsxComponentComment = (
	comments: ReadonlyArray<HtmlComment>
): HtmlComment | undefined => comments.findLast(({ content }) => content.includes('@component'));

/**
 * Parse an HTML component comment, without the `@component` that starts a line. Text after the tag
 * on its line is prose. `undefined` when the comment documents nothing.
 */
const parseHtmlComponentComment = (comment: HtmlComment): TsdocParsedComment | undefined => {
	const text = dedentHtmlComment(comment.content)
		.split('\n')
		.map((line) => line.replace(COMPONENT_TAG_LINE, '$1'))
		.join('\n')
		.trim();
	const parsed = parseCommentText(text);
	return parsed && hasDocContent(parsed) ? parsed : undefined;
};

/** A component `docComment` plus the authoring form it came from. */
interface ComponentTsdoc {
	tsdoc: TsdocParsedComment;
	/** `script` for in-script JSDoc, `html` for the `@component` comment. */
	source: 'script' | 'html';
}

/**
 * The component's doc comment: the JSDoc in its instance script, else the HTML `@component`
 * comment.
 *
 * The JSDoc is looked for only in `$$render`, which holds the instance script. The declarations of
 * a `<script module>` come before it in the virtual, and their JSDoc documents them, not the
 * component.
 *
 * The HTML comment is the one in the original source. svelte2tsx copies one into the virtual too,
 * but can pick another (`svelte2tsxComponentComment`).
 */
const extractComponentTsdoc = (
	nodes: ComponentNodes,
	sourceFile: ts.SourceFile,
	htmlComponentComment: HtmlComment | undefined
): ComponentTsdoc | undefined => {
	const renderBody = nodes.renderFunction?.body;
	if (renderBody) {
		const tsdoc = findInstanceTsdoc(renderBody, sourceFile);
		if (tsdoc) return { tsdoc, source: 'script' };
	}
	if (htmlComponentComment) {
		const tsdoc = parseHtmlComponentComment(htmlComponentComment);
		if (tsdoc) return { tsdoc, source: 'html' };
	}
	return undefined;
};

/**
 * The component's doc comment in its instance script: the first JSDoc on a top-level variable
 * declaration, down to the `$props()` one. A documented variable above `$props()` therefore
 * supplies it.
 *
 * Below `$props()` a JSDoc is some local's. Without a `$props()` they all are, so a legacy
 * `export let` component, or one with no props, is documented only by its HTML comment.
 *
 * A JSDoc above the script's first import is missed, since svelte2tsx moves it out of `$$render`
 * with the import.
 */
const findInstanceTsdoc = (
	renderBody: ts.Block,
	sourceFile: ts.SourceFile
): TsdocParsedComment | undefined => {
	const { statements } = renderBody;
	const anchorIndex = statements.findIndex(isPropsDeclaration);
	if (anchorIndex === -1) return undefined;
	for (let i = 0; i <= anchorIndex; i++) {
		const statement = statements[i]!;
		const tsdoc = ts.isVariableStatement(statement)
			? findComponentTsdoc(statement, sourceFile)
			: undefined;
		if (tsdoc) return tsdoc;
	}
	return undefined;
};

/** Whether `initializer` is a `$props()` call. */
const isPropsCall = (initializer: ts.Expression | undefined): initializer is ts.CallExpression =>
	initializer !== undefined &&
	ts.isCallExpression(initializer) &&
	ts.isIdentifier(initializer.expression) &&
	initializer.expression.text === SVELTE2TSX_IDENTIFIERS.PROPS_RUNE;

/** Check whether a statement is the `let {...} = $props()` declaration. */
const isPropsDeclaration = (statement: ts.Statement): boolean =>
	ts.isVariableStatement(statement) &&
	statement.declarationList.declarations.some((declaration) =>
		isPropsCall(declaration.initializer)
	);

/**
 * The first JSDoc on a variable statement or on one of its declarations. A JSDoc that documents
 * nothing, such as a type annotation alone, is passed over (`hasDocContent`). It would otherwise
 * hide the HTML `@component` comment.
 *
 * A JS component can lose its description in two ways. TypeScript attaches only the last JSDoc
 * block to a declaration, so a description in a block above the one with the type isn't read. And a
 * block that ends in an object type on one line, `@type {{…}}`, becomes a typedef in svelte2tsx's
 * output, with the description in it. The HTML comment works in both cases.
 *
 * A typedef's block is read here, unlike on other declarations. A typedef in the instance script is
 * documented nowhere, so the prose of its block is taken as the component's.
 */
const findComponentTsdoc = (
	statement: ts.VariableStatement,
	sourceFile: ts.SourceFile
): TsdocParsedComment | undefined => {
	for (const node of [statement, ...statement.declarationList.declarations]) {
		const tsdoc = parseComment(node, sourceFile, false);
		if (tsdoc && hasDocContent(tsdoc)) return tsdoc;
	}
	return undefined;
};

/**
 * Map the positions of diagnostics that point into svelte2tsx virtuals back to the original
 * `.svelte` files. A position that nothing maps is removed, since a line of the virtual would
 * mislead.
 *
 * Pass every virtual of the program. A module that re-exports from another component can have a
 * diagnostic in that component's virtual.
 *
 * It has to run before `normalizeDiagnosticPaths`, which strips the suffix that marks a virtual.
 *
 * @internal `finalizeDiagnostics` runs both in order.
 *
 * @mutates diagnostics - rewrites or removes `line` and `column`
 */
export const remapVirtualDiagnosticPositions = (
	diagnostics: Array<Diagnostic>,
	virtualFiles: Iterable<SvelteVirtualFile>
): void => {
	if (diagnostics.length === 0) return;
	const sourceMapsByVirtualPath = new Map<string, SourceMap | null>(
		Array.from(virtualFiles, (v) => [v.virtualPath, v.sourceMap])
	);
	for (const diagnostic of diagnostics) {
		if (diagnostic.line === undefined) continue;
		const sourceMap = sourceMapsByVirtualPath.get(diagnostic.file);
		if (sourceMap === undefined) continue; // not emitted against a virtual
		const mapped = sourceMap
			? mapSourcePosition(sourceMap, diagnostic.line, (diagnostic.column ?? 1) - 1)
			: undefined;
		if (mapped) {
			diagnostic.line = mapped.line;
			diagnostic.column = mapped.column;
		} else {
			delete diagnostic.line;
			delete diagnostic.column;
		}
	}
};

const assemblePropInfo = (
	propName: string,
	typeString: string,
	typeInfo: TypeJson | undefined,
	optional: boolean,
	tsdoc: TsdocParsedComment | undefined,
	anchor: PropsAnchor,
	parameters?: Array<ParameterJsonInput>,
	callbackReturn?: SignatureReturnTarget
): ComponentPropJsonInput => {
	const result: ComponentPropJsonInput = {
		name: propName,
		type: typeString,
		optional,
		description: tsdoc?.text || undefined,
		// Default value: AST first (source of truth), then @default tag (fallback)
		defaultValue: anchor.defaults.get(propName) ?? tsdoc?.defaultValue,
		bindable: anchor.bindable === 'all' || anchor.bindable.has(propName),
		examples: tsdoc?.examples,
		deprecatedMessage: tsdoc?.deprecatedMessage,
		seeAlso: tsdoc?.seeAlso,
		throws: tsdoc?.throws,
		since: tsdoc?.since,
		internalMessage: tsdoc?.internalMessage
	};
	// mirrors `applyToDeclaration`: an empty record is absence
	if (tsdoc?.mutates && Object.keys(tsdoc.mutates).length > 0) result.mutates = tsdoc.mutates;
	if (typeInfo) result.typeInfo = typeInfo;
	// Only set parameters when there are actual params to expose. Bare
	// Snippet/Snippet<[]> doesn't set this (consumers use the type string for
	// detection), nor does a zero-parameter callback (`returnType` marks it).
	if (parameters && parameters.length > 0) {
		result.parameters = parameters;
	}
	if (callbackReturn?.returnType !== undefined) {
		Object.assign(result, callbackReturn);
	}
	return result;
};

/** An expression without the parentheses and type assertions around it (`(a as string)!`). */
const unwrapExpression = (node: ts.Expression): ts.Expression =>
	ts.isParenthesizedExpression(node) ||
	ts.isAsExpression(node) ||
	ts.isSatisfiesExpression(node) ||
	ts.isNonNullExpression(node) ||
	ts.isTypeAssertionExpression(node)
		? unwrapExpression(node.expression)
		: node;

/**
 * A prop's doc comment: the one on `representative`, or when that documents nothing, the first in
 * the project on another of its declarations. A prop of a union has a declaration in each branch.
 */
const propTsdoc = (
	prop: ts.Symbol,
	representative: ts.Declaration | undefined,
	ctx: ExtractContext
): TsdocParsedComment | undefined => {
	if (!representative) return undefined;
	const own = parseComment(representative);
	if (own && hasDocContent(own)) return own;
	for (const declaration of prop.declarations ?? []) {
		if (declaration === representative || ctx.isExternalFile(declaration.getSourceFile())) continue;
		const tsdoc = parseComment(declaration);
		if (tsdoc && hasDocContent(tsdoc)) return tsdoc;
	}
	return own;
};

/** What the instance script says of its `$props()`, read from the virtual. */
interface PropsMetadata {
	/** Props marked with `$bindable()`. */
	bindableProps: Set<string>;
	/** Default values from the destructuring pattern, keyed by prop name. */
	propsDefaults: Map<string, string>;
	/**
	 * The prop names that the `$props()` destructuring binds, in its order: `class` for
	 * `class: className`, and `a` for a nested `a: {b}`. The `...rest` element and computed names
	 * aren't in it. Empty when `$props()` isn't destructured.
	 */
	destructuredProps: Array<string>;
	/** The `let {...} = $props()` declaration (first match), when present. */
	propsDeclaration: ts.VariableDeclaration | undefined;
}

/**
 * The prop name that an object binding element reads: the property name when the element renames
 * (`class: className`, `'aria-label': label`) or nests (`a: {b}`), else the bound identifier.
 * `undefined` for the rest element and for a computed name.
 */
const bindingElementPropName = (element: ts.BindingElement): string | undefined => {
	if (element.dotDotDotToken) return undefined;
	const nameNode = element.propertyName ?? element.name;
	if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
		return nameNode.text;
	}
	return undefined;
};

const extractPropsMetadata = (virtualSource: ts.SourceFile): PropsMetadata => {
	const bindableProps: Set<string> = new Set();
	const propsDefaults: Map<string, string> = new Map();
	const destructuredProps: Array<string> = [];
	let propsDeclaration: ts.VariableDeclaration | undefined;

	function visit(node: ts.Node) {
		// Extract the declaration, its destructured names, and defaults from the
		// first $props() call (Svelte allows only one)
		if (ts.isVariableDeclaration(node) && !propsDeclaration && isPropsCall(node.initializer)) {
			propsDeclaration = node;

			if (ts.isObjectBindingPattern(node.name)) {
				for (const element of node.name.elements) {
					// keyed by the prop name, not the local binding, so a renamed
					// prop's default lands on the prop (`class: c = 'a'` → `class`)
					const propName = bindingElementPropName(element);
					if (!propName) continue;
					destructuredProps.push(propName);
					if (!element.initializer) continue;

					// Skip $bindable() with no args (no default), but extract argument if present
					const unwrapped = unwrapExpression(element.initializer);
					if (ts.isCallExpression(unwrapped)) {
						const expr = unwrapped.expression;
						if (ts.isIdentifier(expr) && expr.text === SVELTE2TSX_IDENTIFIERS.BINDABLE_RUNE) {
							bindableProps.add(propName);
							// Only extract if has argument: $bindable('value') → 'value'
							if (unwrapped.arguments.length > 0) {
								const arg = unwrapped.arguments[0]!;
								// Skip $bindable(undefined) - same semantic as $bindable()
								if (!(ts.isIdentifier(arg) && arg.text === 'undefined')) {
									propsDefaults.set(propName, arg.getText());
								}
							}
							// Skip $bindable() with no args
							continue;
						}
					}

					// Skip explicit undefined (same semantic as no default)
					if (ts.isIdentifier(element.initializer) && element.initializer.text === 'undefined') {
						continue;
					}

					// Regular default value
					propsDefaults.set(propName, element.initializer.getText());
				}
			}
		}

		ts.forEachChild(node, visit);
	}

	visit(virtualSource);
	return { bindableProps, propsDefaults, destructuredProps, propsDeclaration };
};

// Snippet Detection

/**
 * Whether a type is a `Snippet`, or an instantiation of any other generic callable of that name.
 * The type's origin isn't checked.
 *
 * A union or an intersection with a `Snippet` in it doesn't match. Strip `null` and `undefined`
 * first.
 */
export const isSnippetType = (type: ts.Type, checker: ts.TypeChecker): boolean =>
	referenceSymbolName(type, checker) === 'Snippet' && type.getCallSignatures().length > 0;

/**
 * The parameters of a `Snippet<[...]>` type. There are none for a bare `Snippet`, or for one whose
 * type argument isn't a tuple (`Snippet<any>`). An unnamed parameter is named by its position,
 * `arg0`.
 *
 * An optional parameter's type has no `undefined`, even under `exactOptionalPropertyTypes`, where a
 * property keeps a written one. A rest parameter has the array type, `B[]` for `...rest: B[]`, and
 * a spread type parameter (`...T`) is `T` itself. Both have `rest` set.
 *
 * @param snippetType - a type that `isSnippetType` accepts. A union with one in it gives no
 *   parameters
 * @param aliasRegistry - recovers type names in `typeInfo` (`ExtractContext.aliasRegistry`)
 * @param writtenNode - the annotation the type came from, which recovers names too. Pass the one
 *   that the prop's own tree gets, so that the two agree
 */
export const extractSnippetParameters = (
	snippetType: ts.Type,
	checker: ts.TypeChecker,
	aliasRegistry: AliasRegistry | undefined,
	writtenNode?: ts.TypeNode
): Array<ParameterJsonInput> => {
	// Snippet<T> is an interface — type args accessed via TypeReference, not aliasTypeArguments.
	// The params tuple is the *last* tuple-typed argument, not positionally [0]: a
	// scope-captured Snippet-shaped interface (structural detection accepts those)
	// carries its outer type parameters before its own, so searching from the end
	// finds the declared one even when a captured parameter is itself a tuple.
	const typeArgs = checker.getTypeArguments(snippetType as ts.TypeReference);
	const tupleType = typeArgs.findLast((t) => checker.isTupleType(t));
	if (!tupleType) return [];

	return tupleElements(tupleType as ts.TypeReference, checker).map((el, i) => {
		// `arg${i}` keeps unnamed elements addressable in docs
		const name = tupleElementName(el) ?? `arg${i}`;
		// a rest element reports as the array it collects, flat string and tree
		// together (`restElementForms`); everything else takes the widening strip
		const { type, typeInfo } = el.rest
			? restElementForms(el.type, checker, aliasRegistry, writtenNode)
			: {
					type: getTypeSignature(el.type, checker, el.optional),
					typeInfo: resolveTypeInfo(el.type, checker, aliasRegistry, el.optional, { writtenNode })
				};
		const param: ParameterJsonInput = {
			name,
			type,
			optional: el.optional,
			rest: el.rest || el.variadic
		};
		if (typeInfo) param.typeInfo = typeInfo;
		return param;
	});
};

/**
 * The signature that makes a prop a callback: the first call signature of its type that the project
 * declares. `ComponentPropJson.returnType` says which props have one.
 *
 * A union has none. TypeScript gives it a signature whose parameters intersect the members', which
 * describes none of them.
 *
 * Pass the type without `null` and `undefined`, as for `isSnippetType`.
 */
const localCallSignature = (type: ts.Type, ctx: ExtractContext): ts.Signature | undefined =>
	type.isUnion()
		? undefined
		: type.getCallSignatures().find((sig) => !isExternalSignature(sig, ctx.isExternalFile));

/**
 * Whether a printed return type is the one of an exported snippet, which svelte2tsx turns into a
 * function returning `ReturnType<import('svelte').Snippet>`. A function that an author annotates
 * with that type matches too.
 */
export const isSnippetReturnType = (returnType: string): boolean => {
	// both parts, since user code can write the message alone
	return (
		returnType.includes('{@render ...} must be called with a Snippet') &&
		returnType.includes('unique symbol')
	);
};

/**
 * Turn the function that svelte2tsx makes of an exported snippet back into a `'snippet'`. Any other
 * declaration is left alone.
 *
 * Such a function turns up among a component's own exports, and in another module that re-exports
 * the snippet under an alias.
 *
 * @mutates declaration - sets `kind` and `typeSignature`, and drops the return, `this`, and
 *   overload fields
 */
export const reclassifySnippetDeclaration = (declaration: DeclarationJsonBuild): void => {
	if (declaration.kind !== 'function' || !declaration.returnType) return;
	if (!isSnippetReturnType(declaration.returnType)) return;
	declaration.kind = 'snippet';
	// a clean Snippet type string instead of the svelte2tsx noise
	declaration.typeSignature = synthesizeSnippetTypeSignature(declaration.parameters ?? []);
	// snippets don't have meaningful return types or overloads
	delete declaration.returnType;
	delete declaration.returnTypeInfo;
	delete declaration.returnPredicate;
	delete declaration.thisType;
	delete declaration.thisTypeInfo;
	delete declaration.returnDescription;
	delete declaration.overloads;
};

/**
 * Print a snippet's type from its parameters, such as `Snippet<[a: number, b?: string]>`. An
 * optional parameter prints without the `| undefined` that the checker would add.
 *
 * A rest parameter keeps its `...`. Svelte rejects one in a `{#snippet}`, but svelte2tsx lets it
 * through.
 */
export const synthesizeSnippetTypeSignature = (parameters: Array<ParameterJsonInput>): string => {
	const inner = parameters
		.map((p) => `${p.rest ? '...' : ''}${p.name}${p.optional ? '?' : ''}: ${p.type}`)
		.join(', ');
	return `Snippet<[${inner}]>`;
};

// Checker-Backed Analysis

/**
 * Whether the props type has a `Snippet` as its `children`, or as a member of a union or
 * intersection there. `children` counts when a package's type declares it too.
 *
 * When the checker throws on its type, this warns `svelte_prop_failed` and returns `false`.
 */
const detectChildrenSnippet = (
	propsType: ts.Type,
	propsTypeNode: ts.Node,
	ctx: ExtractContext,
	componentName: string,
	diagnosticFile: string
): boolean => {
	const { checker } = ctx;
	const childrenSym = propsType.getProperty('children');
	if (!childrenSym) return false;
	try {
		// stripped unconditionally — the optional widening and a written `| null`
		// both wrap the `Snippet` reference in a union; a union with non-nullable
		// members (e.g. `Snippet | string`) survives and hits the branch check below
		const childrenType = checker.getNonNullableType(
			checker.getTypeOfSymbolAtLocation(childrenSym, propsTypeNode)
		);
		// an intersection wrapping a `Snippet` still accepts children — walk its
		// branches, since `isSnippetType` deliberately checks the bare shape
		const matches = (t: ts.Type): boolean =>
			isSnippetType(t, checker) ||
			(t.isIntersection() && t.types.some((m) => isSnippetType(m, checker)));
		return childrenType.isUnion() ? childrenType.types.some(matches) : matches(childrenType);
	} catch (err) {
		ctx.diagnostics.push({
			kind: 'svelte_prop_failed',
			file: diagnosticFile,
			message: `Failed to resolve type for "children" in ${componentName} while detecting acceptsChildren: ${toErrorMessage(err)}`,
			severity: 'warning',
			componentName,
			propName: 'children'
		});
		return false;
	}
};

/**
 * Whether the template renders `children` (`{@render children()}`), other than a
 * `{#snippet children()}`, a snippet's parameter, or an `{#each}` item of that name. A `children`
 * declared another way in the template, such as by `{:then children}` or `let:children`, still
 * counts. An instance script variable counts under any local name when it is destructured from a
 * property named `children`, at the top of the pattern.
 */
const rendersChildren = (nodes: ComponentNodes, checker: ts.TypeChecker): boolean => {
	const visit = (node: ts.Node): boolean => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === SVELTE2TSX_IDENTIFIERS.ENSURE_SNIPPET_FUNCTION &&
			node.arguments[0]
		) {
			const rendered = unwrapExpression(node.arguments[0]);
			const callee = ts.isCallExpression(rendered) && unwrapExpression(rendered.expression);
			if (callee && ts.isIdentifier(callee)) {
				const declaration = checker.getSymbolAtLocation(callee)?.valueDeclaration;
				if (declaration && isScriptChildren(declaration, nodes)) return true;
				if (callee.text === 'children' && !(declaration && isTemplateLocal(declaration))) {
					return true;
				}
			}
		}
		return ts.forEachChild(node, visit) ?? false;
	};
	return nodes.renderFunction ? visit(nodes.renderFunction) : false;
};

/**
 * Whether a declaration is a top-level variable of the instance script, destructured from a property
 * named `children` at the top of the pattern, under any local name. svelte2tsx writes the instance
 * script directly in the render function's body and the template in a function nested there, so the
 * statement's parent tells them apart.
 */
const isScriptChildren = (declaration: ts.Declaration, nodes: ComponentNodes): boolean => {
	if (!ts.isBindingElement(declaration)) return false;
	if (bindingElementPropName(declaration) !== 'children') return false;
	const variable = declaration.parent.parent;
	return (
		ts.isVariableDeclaration(variable) &&
		variable.parent.parent.parent === nodes.renderFunction?.body
	);
};

/**
 * Whether a declaration in the virtual is one that svelte2tsx writes for a template block: an
 * `{#each}` item (a `for…of` variable), a snippet (a const set to an arrow function with the return
 * type `SVELTE2TSX_IDENTIFIERS.SNIPPET_RETURN_TYPE`), or a snippet's parameter.
 */
const isTemplateLocal = (declaration: ts.Declaration): boolean => {
	const root = ts.isBindingElement(declaration)
		? ts.walkUpBindingElementsAndPatterns(declaration)
		: declaration;
	if (ts.isParameter(root)) return true;
	if (!ts.isVariableDeclaration(root)) return false;
	if (ts.isForOfStatement(root.parent.parent)) return true;
	return (
		root.initializer !== undefined &&
		ts.isArrowFunction(root.initializer) &&
		root.initializer.type?.getText() === SVELTE2TSX_IDENTIFIERS.SNIPPET_RETURN_TYPE
	);
};

/**
 * Where a component's props are read from: the resolved props type plus what
 * the component's own script says about each prop. `extractPropsViaChecker`
 * projects props from it the same way whichever syntax declared them.
 *
 * Runes components build one from the `$props()` declaration
 * (`resolveRunesPropsAnchor`); legacy `export let` components from the
 * instance script's exports and the `$$render` return
 * (`resolveExportLetPropsAnchor`). The optional fields are the legacy
 * differences, absent on the runes path.
 */
interface PropsAnchor {
	type: ts.Type;
	/**
	 * The node the type was read from, in the component's own virtual. Property
	 * types resolve at it, its file is the component's own for picking a prop's
	 * representative declaration, and when it's a type node the `externalTypes`
	 * walk reads it.
	 */
	node: ts.Node;
	/**
	 * Prop names the script itself binds, in source order: the `$props()`
	 * destructuring's, or the `export let` names. An external-origin property
	 * is documented only when named here.
	 */
	scriptNames: ReadonlyArray<string>;
	/** Default values as written in the script, keyed by prop name. */
	defaults: ReadonlyMap<string, string>;
	/** The bindable prop names, or `'all'`. */
	bindable: ReadonlySet<string> | 'all';
	/**
	 * Order every `scriptNames` prop first, in that order, ahead of props only
	 * the type declares. Unset, props the project declares come first in
	 * declaration order and `scriptNames` orders just the admitted external
	 * ones.
	 */
	scriptNamesFirst?: boolean;
	/**
	 * Which of the type's properties are props. Unset, all are. A legacy
	 * component's type also lists its accessors, which aren't passed in.
	 */
	isProp?: (name: string) => boolean;
	/**
	 * Optional prop names, replacing the type's own optionality. Set for an `'untyped'` legacy
	 * props value (`LegacyPropsAnchor.kind`), whose every property reads as required.
	 */
	optionalNames?: ReadonlySet<string>;
}

/**
 * The type that the author wrote for `$props()`. svelte2tsx moves an inline one into an alias
 * (`$$ComponentProps`), which is followed.
 */
const writtenPropsType = (typeNode: ts.TypeNode, checker: ts.TypeChecker): ts.TypeNode => {
	if (
		!ts.isTypeReferenceNode(typeNode) ||
		!ts.isIdentifier(typeNode.typeName) ||
		typeNode.typeName.text !== SVELTE2TSX_IDENTIFIERS.COMPONENT_PROPS
	) {
		return typeNode;
	}
	const alias = checker.getSymbolAtLocation(typeNode.typeName)?.declarations?.[0];
	if (alias && ts.isTypeAliasDeclaration(alias)) return alias.type;
	if (alias && ts.isJSDocTypedefTag(alias) && alias.typeExpression) {
		const { typeExpression } = alias;
		if (ts.isJSDocTypeExpression(typeExpression)) return typeExpression.type;
	}
	return typeNode;
};

/** How much of a `$props()` type a diagnostic quotes, in characters. An inline one can run to thousands. */
const PROPS_TYPE_TEXT_MAX = 80;

/**
 * The props anchor of a component with a `$props()` declaration. It is `undefined` when the
 * declaration has no type, such as an undestructured `let props = $props()`, or when the checker
 * throws on the type.
 *
 * A type that the checker throws on is reported as `svelte_prop_failed`, and so is one that doesn't
 * resolve, which has no properties to read. An `any` that the author wrote isn't.
 */
const resolveRunesPropsAnchor = (
	metadata: PropsMetadata,
	propsDeclaration: ts.VariableDeclaration,
	ctx: ExtractContext,
	componentName: string,
	diagnosticFile: string,
	sourceMap: SourceMap | null
): PropsAnchor | undefined => {
	// JS components carry the props type as JSDoc instead of a TypeNode —
	// the author's `@type {Props}`, or the `@type {$$ComponentProps}`
	// typedef svelte2tsx synthesizes for untyped destructuring. The JSDoc
	// type participates in checking because JS-lang virtuals parse with
	// `ScriptKind.JS` (see `SvelteVirtualFile.scriptKind`). In a TS virtual
	// svelte2tsx synthesizes a real annotation (`$$ComponentProps`) for an
	// untyped destructuring, and a stray JSDoc `@type` is ignored, not honored.
	const typeNode = propsDeclaration.type ?? ts.getJSDocType(propsDeclaration);
	if (!typeNode) return undefined;
	// Type and node are both-or-neither — the node is what
	// `filterDocumentedProperties` and snippet extraction walk, so a resolved
	// type without one is useless
	let type: ts.Type | undefined;
	try {
		// not `getTypeAtLocation`, which gives an error type for JSDoc-only syntax (`*`, `!Props`)
		type = ctx.checker.getTypeFromTypeNode(typeNode);
	} catch (_) {
		// reported below
	}
	const unresolved = (type as { intrinsicName?: string } | undefined)?.intrinsicName === 'error';
	if (!type || unresolved) {
		const written = writtenPropsType(typeNode, ctx.checker);
		// a JSDoc type over several lines has a `*` at the start of each
		const fullText = written
			.getText()
			.replace(/\n\s*\*(?!\/)/g, '\n')
			.replace(/\s+/g, ' ');
		const typeText =
			fullText.length > PROPS_TYPE_TEXT_MAX
				? fullText.slice(0, PROPS_TYPE_TEXT_MAX - 1) + '…'
				: fullText;
		const position = mapVirtualPosition(written, written.getSourceFile(), sourceMap);
		ctx.diagnostics.push({
			kind: 'svelte_prop_failed',
			file: diagnosticFile,
			line: position?.line,
			column: position?.column,
			message: `Component "${componentName}" uses $props() with type "${typeText}" but the checker could not resolve it. ${unresolved ? 'A name in it may not exist, or its import may not resolve.' : 'This may indicate an incompatible svelte2tsx version.'}`,
			severity: 'warning',
			componentName,
			propName: typeText
		});
	}
	if (!type) return undefined;
	return {
		type,
		node: typeNode,
		scriptNames: metadata.destructuredProps,
		defaults: metadata.propsDefaults,
		bindable: metadata.bindableProps
	};
};

/**
 * The props anchor of a component without a `$props()` declaration, from its `export let` props.
 * `undefined` when it has none.
 *
 * It joins two readings. The original instance script gives the names, order, defaults, and
 * accessors (`scanLegacyExports`), since svelte2tsx rewrites the `export` away. The virtual gives
 * the types (`resolveLegacyPropsAnchor`). A component that svelte2tsx read as runes isn't scanned,
 * since its exported bindings are instance exports.
 *
 * When the render mode or the `props` value isn't recognized, no prop is documented, and each
 * exported one is reported as `svelte_prop_failed`.
 *
 * @param svelteSource - the original source, for the lines of the diagnostics
 */
const resolveExportLetPropsAnchor = (
	renderMode: RenderMode,
	nodes: ComponentNodes,
	instanceScript: { tag: SvelteScriptTag; source: ts.SourceFile } | undefined,
	svelteSource: string,
	ctx: ExtractContext,
	componentName: string,
	diagnosticFile: string
): PropsAnchor | undefined => {
	if (!instanceScript || renderMode === 'runes') return undefined;
	const { props, accessors } = scanLegacyExports(instanceScript.source);
	if (props.length === 0) return undefined;

	const legacyAnchor =
		renderMode === 'legacy'
			? resolveLegacyPropsAnchor(renderReturnValue(nodes, 'props'), ctx.checker)
			: undefined;
	if (!legacyAnchor) {
		for (const prop of props) {
			ctx.diagnostics.push({
				kind: 'svelte_prop_failed',
				file: diagnosticFile,
				line: lineOfOffset(svelteSource, instanceScript.tag.start + prop.pos),
				message: `Failed to extract prop "${prop.name}" in ${componentName}: the svelte2tsx output has no recognized props type for its legacy export let syntax. svelte2tsx may not have read the instance script, or its version may be incompatible.`,
				severity: 'warning',
				componentName,
				propName: prop.name
			});
		}
		return undefined;
	}

	const scriptNames = props.map((p) => p.name);
	const scriptNameSet = new Set(scriptNames);
	return {
		type: legacyAnchor.type,
		node: legacyAnchor.node,
		scriptNames,
		defaults: new Map(
			props.flatMap((p) => (p.defaultValue === undefined ? [] : [[p.name, p.defaultValue]]))
		),
		// any `export let` can be bound
		bindable: 'all',
		scriptNamesFirst: true,
		isProp:
			legacyAnchor.kind === 'authored'
				? (name) => !accessors.has(name)
				: (name) => scriptNameSet.has(name),
		optionalNames:
			legacyAnchor.kind === 'untyped'
				? new Set(props.filter((p) => p.hasInitializer).map((p) => p.name))
				: undefined
	};
};

/**
 * Read a component's props from the type in `anchor`. `ComponentDeclarationJson.props` says which
 * properties are props, and in what order.
 *
 * A prop whose type the checker throws on is typed `any`, with a `svelte_prop_failed` warning. A
 * prop's type that doesn't resolve, such as a missing import, gets no warning.
 */
const extractPropsViaChecker = (
	virtualSource: ts.SourceFile,
	ctx: ExtractContext,
	componentName: string,
	diagnosticFile: string,
	sourceMap: SourceMap | null,
	anchor: PropsAnchor
): {
	props: Array<ComponentPropJsonInput>;
	externalTypes?: Array<string>;
	acceptsChildren: boolean;
} => {
	const { checker, diagnostics } = ctx;
	const { type: propsType, node: propsTypeNode } = anchor;

	// Detect `acceptsChildren` via type inference: `children` must resolve to a
	// `Snippet<...>` type. Checking the symbol name alone would misreport a
	// non-Snippet `children` (e.g. `children: string`) as accepting children.
	// The lookup runs on the unfiltered props type so inherited `children` from
	// `SvelteHTMLElements`/`DOMAttributes` (declared as `Snippet`) is honored
	// even when its declaration lives in node_modules.
	const acceptsChildren = detectChildrenSnippet(
		propsType,
		propsTypeNode,
		ctx,
		componentName,
		diagnosticFile
	);

	// Drop properties contributed by external types (node_modules / svelte's
	// element-attribute bags like `SvelteHTMLElements['li']`); those external
	// types are summarized in `externalTypes` rather than enumerated as props.
	// No `hasExtractableProperties` gate here, unlike the type-alias path, so
	// union prop types (`HTMLButtonAttributes | HTMLAnchorAttributes`) still get
	// `externalTypes`.
	//
	// The exception is a prop the `$props()` destructuring names: binding it
	// shows the component handles it (`type = 'text'` over
	// `HTMLInputAttributes`), so it's documented like a local prop, with the
	// external declaration's type and JSDoc and the destructuring's default.
	// The rest element names nothing, and a name the props type lacks (a type
	// error in the component) or matches only through an index signature has
	// no property to admit, so neither invents a prop.
	//
	// A legacy component's `export let` names are admitted by the same rule,
	// and `isProp` drops what its props type lists beyond the props.
	const filtered = filterDocumentedProperties(
		propsType,
		propsTypeNode,
		checker,
		ctx.isExternalFile,
		new Set(anchor.scriptNames)
	);
	const { externalTypes } = filtered;
	const { isProp } = anchor;
	const properties = isProp
		? filtered.properties.filter((p) => isProp(p.name))
		: filtered.properties;
	const admitted = isProp ? filtered.admitted.filter((p) => isProp(p.name)) : filtered.admitted;

	// One pick rule for "which declaration represents this prop": the symbol's
	// declaration in the component's own file when one exists, else the usual
	// valueDeclaration-first fallback. The sort key, the prop's JSDoc, the
	// written annotation (typeInfo name recovery resolves identifiers in the
	// annotation's own scope), and diagnostic position mapping all read it —
	// a prop redeclared over an external bag (`HTMLAttributes<HTMLElement> &
	// {onclick?: ...}`, the mainline idiom) merges its symbol with the bag's
	// declaration, which would otherwise hand each of them the external one:
	// wrong order group, the author's doc lost, a foreign-scope annotation,
	// an unmappable position.
	//
	// Props emit in source order — `getPropertiesOfType` returns the binder's
	// order, which visibly interleaves the authored declaration order, and
	// consumers can't recover source order client-side. Total order: (file,
	// position); symbols without declarations sort last by name so the result
	// stays deterministic. Cross-file grouping for genuinely-inherited props
	// is by path, not "the component's own file first" — a prop inherited from
	// a project-local base interface lands before or after the local ones
	// depending on how the two paths compare. String ordering goes through
	// `compareStrings` like every other output ordering, for
	// environment-independent results.
	const ownFile = propsTypeNode.getSourceFile();
	const representativeDeclaration = (symbol: ts.Symbol): ts.Declaration | undefined =>
		symbol.declarations?.find((d) => d.getSourceFile() === ownFile) ??
		symbol.valueDeclaration ??
		symbol.declarations?.[0];
	const sortedProperties = [...properties].sort((a, b) => {
		const declA = representativeDeclaration(a);
		const declB = representativeDeclaration(b);
		if (declA && declB) {
			const fileA = declA.getSourceFile().fileName;
			const fileB = declB.getSourceFile().fileName;
			if (fileA !== fileB) return compareStrings(fileA, fileB);
			return declA.getStart() - declB.getStart();
		}
		if (declA) return -1;
		if (declB) return 1;
		return compareStrings(a.name, b.name);
	});
	// Admitted external props follow, in destructuring order. Their declaration
	// position is in a package's `.d.ts`, which says nothing about the
	// component, and sorting by it would group them by how the package path
	// compares to the component's; the pattern is the only position the
	// component itself gives them.
	const scriptOrder = new Map(anchor.scriptNames.map((name, i) => [name, i]));
	const admittedInOrder = admitted.sort(
		(a, b) => scriptOrder.get(a.name)! - scriptOrder.get(b.name)!
	);
	let orderedProperties = [...sortedProperties, ...admittedInOrder];
	// Legacy components order by the script instead: every `export let` prop in
	// export order, whichever side declared its type, then the props only a
	// `$$Props` type declares, in the order above. The exports are the
	// component's own statement of its props; `$$Props` is a type beside them.
	if (anchor.scriptNamesFirst) {
		const inScript = orderedProperties
			.filter((p) => scriptOrder.has(p.name))
			.sort((a, b) => scriptOrder.get(a.name)! - scriptOrder.get(b.name)!);
		orderedProperties = [...inScript, ...orderedProperties.filter((p) => !scriptOrder.has(p.name))];
	}

	const props: Array<ComponentPropJsonInput> = [];

	for (const prop of orderedProperties) {
		const propDecl = representativeDeclaration(prop);

		// Check optionality via symbol flags (computed before type resolution
		// since the type-string path strips the widened `undefined` for optional props)
		const optional = anchor.optionalNames
			? anchor.optionalNames.has(prop.name)
			: (prop.flags & ts.SymbolFlags.Optional) !== 0;

		// Get type string via checker
		let typeString = 'any';
		let typeInfo: TypeJson | undefined;
		let callableParams: Array<ParameterJsonInput> | undefined;
		let callbackReturn: SignatureReturnTarget | undefined;
		try {
			const propType = checker.getTypeOfSymbolAtLocation(prop, propsTypeNode);
			// For optional properties, the checker includes `undefined` in the union.
			// Strip it to match the declared type (e.g., `number` not `number | undefined`).
			// Under `exactOptionalPropertyTypes` the checker doesn't widen, so the
			// strip is gated off and a written `| undefined` survives.
			// (A legacy JS prop made optional by its initializer strips the same
			// way, so `optional` carries the `undefined` whichever syntax said it.)
			const widened = optionalWidened(ctx, optional);
			typeString = getTypeSignature(propType, checker, widened);
			// the written annotation (in the svelte2tsx virtual or an imported
			// props type, or a JS typedef's `@property` tag) feeds name recovery
			// and union order; only symbols are resolved from it, so
			// source-position remapping is not implicated
			const annotation =
				propDecl && (ts.isPropertySignature(propDecl) || ts.isJSDocPropertyTag(propDecl))
					? writtenTypeAnnotation(propDecl)
					: undefined;
			typeInfo = resolveTypeInfo(propType, checker, ctx.aliasRegistry, widened, {
				writtenNode: annotation
			});

			// Detect Snippet-typed props structurally, then extract structured
			// parameters. Stripped unconditionally so detection and extraction see
			// the `Snippet<...>` TypeReference rather than a union wrapping it — the
			// optional widening and a written `| null` both hide the type arguments
			// otherwise (`getTypeArguments` on a union returns nothing).
			const strippedPropType = checker.getNonNullableType(propType);
			if (isSnippetType(strippedPropType, checker)) {
				// the same annotation feeds both trees, so a recovered name in the
				// prop's tuple typeArg and in `parameters[i].typeInfo` can't disagree
				callableParams = extractSnippetParameters(
					strippedPropType,
					checker,
					ctx.aliasRegistry,
					annotation
				);
			} else {
				const signature = localCallSignature(strippedPropType, ctx);
				if (signature) {
					// both or neither: parameters without a `returnType` would read
					// as a snippet's
					const parameters = extractSignatureParameters(signature, ctx, undefined);
					const returned: SignatureReturnTarget = {};
					applyReturnType(returned, signature, ctx);
					callableParams = parameters;
					callbackReturn = returned;
				}
			}
		} catch (err) {
			// Map position if possible. A prop declared outside the virtual (an
			// imported props type) and an unmappable one both leave the position
			// absent — `file` is the original `.svelte` path, so anything but an
			// original-source line misreports where the failure lives.
			let finalLine: number | undefined;
			let finalColumn: number | undefined;
			if (propDecl) {
				const propSource = propDecl.getSourceFile();
				if (propSource.fileName === virtualSource.fileName) {
					const mapped = mapVirtualPosition(propDecl, propSource, sourceMap);
					if (mapped) ({ line: finalLine, column: finalColumn } = mapped);
				}
			}
			diagnostics.push({
				kind: 'svelte_prop_failed',
				file: diagnosticFile,
				line: finalLine,
				column: finalColumn,
				message: `Failed to resolve type for prop "${prop.name}" in ${componentName}, falling back to 'any': ${toErrorMessage(err)}`,
				severity: 'warning',
				componentName,
				propName: prop.name
			});
		}

		props.push(
			assemblePropInfo(
				prop.name,
				typeString,
				typeInfo,
				optional,
				propTsdoc(prop, propDecl, ctx),
				anchor,
				callableParams,
				callbackReturn
			)
		);
	}

	return { props, externalTypes, acceptsChildren };
};

/**
 * Analyze a component and its `<script module>` exports. The program has to hold the component's
 * virtual (`transformSvelteSource`).
 *
 * The exports are read from the virtual as a TypeScript module's are (`analyzeExports`), without
 * what svelte2tsx generates, and an exported snippet becomes a `'snippet'`. Their lines are mapped
 * back to the original source.
 *
 * The component's own declaration comes first. It is put together from:
 *
 * - its props type, from `$props()` or from a legacy component's `export let` props (`PropsAnchor`)
 * - `acceptsChildren`, set by a `Snippet` typed `children` prop, by a template that renders
 *   `children`, or by a legacy component's default slot
 * - its doc comment, the instance script's JSDoc before the HTML `@component` comment
 * - its custom properties (`SvelteVirtualFile.css`), with the `@cssprop` tags of that doc comment
 *
 * The module comment is the instance script's, else the one in `<script module>`, else the HTML
 * one. A comment with no field for the module, such as one that holds only a misplaced tag, gives
 * way to a later one that has some.
 *
 * Diagnostics are appended with absolute paths, and some with positions in the virtual.
 * `finalizeDiagnostics` turns both into what a result carries.
 *
 * @param modulePath - relative to the source root, for `ModuleJson.path` and the component's name
 * @param aliasRegistry - from `buildAliasRegistry`. Without one, `typeInfo` recovers a type's name
 *   only from a written annotation
 * @param isEmittedFile - defaults to `isSource`
 * @param fileExists - defaults to the disk, which misses a file that is only in memory
 * @returns `undefined` when the program doesn't hold the virtual, which a `module_skipped` reports
 *
 * @mutates diagnostics - appends what the analysis warns about
 */
export const analyzeSvelteModule = (
	sourceFile: SourceFileInfo & { dependents?: ReadonlyArray<string> },
	modulePath: string,
	checker: ts.TypeChecker,
	options: ModuleSourceOptions,
	diagnostics: Array<Diagnostic>,
	program: ts.Program,
	virtualFile: SvelteVirtualFile,
	aliasRegistry?: AliasRegistry,
	isEmittedFile?: IsEmittedFile,
	fileExists?: FileExists
): ModuleAnalysis | undefined => {
	// Every diagnostic below carries the absolute `.svelte` id, never
	// `modulePath` — see the `Diagnostic.file` schema doc for why the absolute
	// form is the one a producer writes. Posixified defensively for direct
	// callers, like `transformSvelteSource`'s `posixId`.
	const diagnosticFile = toPosixPath(sourceFile.id);

	// Look up the virtual source file in the program
	const virtualTsSource = program.getSourceFile(virtualFile.virtualPath);
	if (!virtualTsSource) {
		diagnostics.push({
			kind: 'module_skipped',
			file: diagnosticFile,
			// `virtualPath` would leak the svelte2tsx suffix; interpolating the
			// same id as `file` keeps the two from disagreeing, since the message
			// gets the same project-root scrub.
			message: `Virtual file not found in program: ${diagnosticFile}`,
			severity: 'warning',
			reason: 'not_in_program'
		});
		return undefined;
	}

	// One pass-scoped extraction context, shared by the export walk (step 1)
	// and the component synthesis (steps 3+)
	const ctx = createExtractContext(
		program,
		checker,
		options,
		diagnostics,
		aliasRegistry,
		isEmittedFile,
		fileExists
	);

	// 1. Use analyzeExports for full checker-backed analysis (same as .ts files).
	// Its `moduleDoc` is undefined for virtuals — the `<script module>`
	// comment is extracted from the original source in step 4, because svelte2tsx
	// hoists instance-script imports (with their leading JSDoc) to the virtual's
	// top level, where an instance `@module` comment would masquerade as a
	// `<script module>` one.
	const {
		declarations: rawDeclarations,
		reExports,
		starExports,
		externalReExports,
		externalStarExports
	} = analyzeExports(virtualTsSource, ctx, options);
	// stray typedefs from the HTML `@component` comment document nothing, so
	// their `alias_lost` warnings drop with them
	const virtualModuleSymbol = checker.getSymbolAtLocation(virtualTsSource);
	const virtualExports = virtualModuleSymbol ? checker.getExportsOfModule(virtualModuleSymbol) : [];
	const strayTypedefNames = new Set(
		virtualExports.filter(isStrayComponentTypedef).map((symbol) => symbol.name)
	);
	if (strayTypedefNames.size) {
		for (let i = diagnostics.length - 1; i >= 0; i--) {
			const diagnostic = diagnostics[i]!;
			if (
				diagnostic.kind === 'alias_lost' &&
				diagnostic.file === virtualTsSource.fileName &&
				strayTypedefNames.has(diagnostic.aliasName)
			) {
				diagnostics.splice(i, 1);
			}
		}
	}

	// 2. Filter internal svelte2tsx symbols and the default export (generated component class),
	//    the stray typedefs, and reclassify exported snippets from 'function' to 'snippet'
	const moduleDeclarations: Array<DeclarationAnalysis> = [];
	for (const d of rawDeclarations) {
		// The svelte2tsx-emitted component default export (`export default Foo__SvelteComponent_`)
		// surfaces here as `name: 'default'`. The component declaration itself is
		// synthesized fresh below — drop it with the rest of the generated names.
		const name = d.declaration.name;
		if (name === undefined || isSvelte2tsxGeneratedExport(name)) continue;
		if (strayTypedefNames.has(name)) continue;

		reclassifySnippetDeclaration(d.declaration);

		moduleDeclarations.push(d);
	}

	// 2b. Remap source lines for module-level exports using source map.
	// analyzeExports extracts sourceLine from virtual file positions — remap to original .svelte.
	if (virtualFile.sourceMap) {
		// Export name → the node that documents it, the one `analyzeDeclaration`
		// takes the line from
		const nodesByName = new Map<string, ts.Node>();
		for (const symbol of virtualExports) {
			if (strayTypedefNames.has(symbol.name)) continue;
			const resolved =
				symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
			const node = selectDeclarationNode(resolved);
			if (node?.getSourceFile() === virtualTsSource) nodesByName.set(symbol.name, node);
		}
		// Export-statement bindings (specifiers + `* as ns`), kept separate:
		// `const foo = 1; export {foo}` would otherwise collide — the
		// declaration's line should point at the const, the synthesized
		// alias's at the specifier.
		const exportNodesByName = new Map<string, ts.Node>();
		// Virtual line → export binding node, for re-export edges. Edges
		// can't be matched by name (Svelte default-slot re-keying renames
		// them), but every edge's virtual sourceLine is some binding's line.
		const exportNodesByLine = new Map<number, ts.Node>();
		const addExportNode = (name: string, node: ts.Node) => {
			exportNodesByName.set(name, node);
			const line =
				virtualTsSource.getLineAndCharacterOfPosition(node.getStart(virtualTsSource)).line + 1;
			if (!exportNodesByLine.has(line)) exportNodesByLine.set(line, node);
		};
		/** Both remaps below target this virtual and its map. */
		const originalLineOf = (node: ts.Node): number =>
			mapVirtualPositionWithFallback(node, virtualTsSource, virtualFile.sourceMap).line;
		for (const stmt of virtualTsSource.statements) {
			if (ts.isExportDeclaration(stmt)) {
				if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
					for (const spec of stmt.exportClause.elements) {
						addExportNode(spec.name.text, spec);
					}
				} else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
					addExportNode(stmt.exportClause.name.text, stmt.exportClause);
				} else if (!stmt.exportClause) {
					// `export * from`: no binding to name, but the declarations and
					// edges materialized from a star over a module that emits
					// nothing carry the statement's line
					const line =
						virtualTsSource.getLineAndCharacterOfPosition(stmt.getStart(virtualTsSource)).line + 1;
					if (!exportNodesByLine.has(line)) exportNodesByLine.set(line, stmt);
				}
			}
		}
		for (const d of moduleDeclarations) {
			if (d.declaration.name === undefined) continue;
			// Synthesized aliases and namespace declarations point at their
			// export statement; everything else at its value declaration
			const fromExportStatement =
				d.declaration.aliasOf !== undefined || d.declaration.kind === 'namespace';
			const node = fromExportStatement
				? (exportNodesByName.get(d.declaration.name) ??
					// star-materialized: no specifier names it, its line is the star's
					(d.declaration.sourceLine !== undefined
						? exportNodesByLine.get(d.declaration.sourceLine)
						: undefined))
				: nodesByName.get(d.declaration.name);
			if (node) d.declaration.sourceLine = originalLineOf(node);
		}

		// Remap edge lines by virtual line (name-independent — see above)
		for (const edge of [...reExports, ...externalReExports]) {
			if (edge.sourceLine === undefined) continue;
			const node = exportNodesByLine.get(edge.sourceLine);
			if (node) edge.sourceLine = originalLineOf(node);
		}
	}

	// 3. Synthesize component declaration
	const componentName = getComponentName(modulePath);
	const componentDecl: DeclarationJsonBuild = {
		name: componentName,
		kind: 'component'
	};

	// Propagate script language to component declaration
	if (virtualFile.scriptKind === ts.ScriptKind.JS) {
		componentDecl.lang = 'js';
	}

	// the component's script tags in the original source, located at transform
	// time — the legacy-prop scan reads the instance script, step 4's
	// module-comment extraction reads both
	const scriptTags = virtualFile.scriptTags ?? findScriptTags(sourceFile.content).tags;
	const instanceScript = scriptTags.find((tag) => !isModuleScript(tag.attributes));
	const instanceScriptSource = instanceScript
		? parseScriptContent(instanceScript.content)
		: undefined;

	// Locate the svelte2tsx landmarks once — the legacy props anchor, the
	// default slot, generics, doc comment, and source line all read from them
	const componentNodes = findComponentNodes(virtualTsSource);

	// svelte2tsx's legacy-or-runes reading, taken once for the props anchor and
	// the default-slot rule
	const renderMode = classifyRenderMode(componentNodes);

	// Resolve where the props are read from: the `$props()` declaration, or
	// without one a legacy component's `export let` exports
	const propsMetadata = extractPropsMetadata(virtualTsSource);
	const propsAnchor = propsMetadata.propsDeclaration
		? resolveRunesPropsAnchor(
				propsMetadata,
				propsMetadata.propsDeclaration,
				ctx,
				componentName,
				diagnosticFile,
				virtualFile.sourceMap
			)
		: resolveExportLetPropsAnchor(
				renderMode,
				componentNodes,
				instanceScript && instanceScriptSource
					? { tag: instanceScript, source: instanceScriptSource }
					: undefined,
				sourceFile.content,
				ctx,
				componentName,
				diagnosticFile
			);

	// Extract props via checker (resolves imported types)
	const {
		props,
		externalTypes,
		acceptsChildren: propsAcceptsChildren
	}: ReturnType<typeof extractPropsViaChecker> = propsAnchor
		? extractPropsViaChecker(
				virtualTsSource,
				ctx,
				componentName,
				diagnosticFile,
				virtualFile.sourceMap,
				propsAnchor
			)
		: { props: [], acceptsChildren: false };
	if (props.length > 0) {
		componentDecl.props = props;
	}

	if (externalTypes?.length) {
		componentDecl.externalTypes = externalTypes;
	}

	// Determine acceptsChildren via three paths:
	// Path A: children found in props type (from extractPropsViaChecker, before external-property filtering)
	// Path B: the template renders children (`rendersChildren`)
	// Path C: a legacy component's default slot (a runes component's `<slot />` is ignored)
	const acceptsChildren =
		propsAcceptsChildren ||
		rendersChildren(componentNodes, checker) ||
		(renderMode === 'legacy' && hasDefaultSlot(componentNodes, checker));
	if (acceptsChildren) {
		componentDecl.acceptsChildren = true;
	}

	// Extract generic params
	const genericParams = extractGenericParams(componentNodes, ctx);
	if (genericParams?.length) {
		componentDecl.genericParams = genericParams;
	}

	// Extract component-level TSDoc: in-script JSDoc from the virtual source,
	// else the HTML `@component` comment from the original
	const htmlComments = findHtmlComments(sourceFile.content);
	const htmlComponentComment = findHtmlComponentComment(htmlComments);
	const componentTsdoc = extractComponentTsdoc(
		componentNodes,
		virtualTsSource,
		htmlComponentComment
	);
	applyToDeclaration(componentDecl, componentTsdoc?.tsdoc);

	// Extract source line via source map (maps $$render back to <script> tag)
	componentDecl.sourceLine = extractComponentSourceLine(
		componentNodes,
		instanceScript,
		virtualTsSource,
		virtualFile.sourceMap
	);

	// The custom properties read, found at transform, with the doc comment's
	// `@cssprop` tags merged in; the problem and unread tags report here, each
	// query, like the other per-component warnings
	const css = virtualFile.css ?? analyzeComponentCss(sourceFile.content);
	const csspropTags = componentTsdoc?.tsdoc.cssProperties ?? [];
	// the range to look for the tags in: the HTML comment, or the whole instance
	// script for a JSDoc
	const [docStart, docEnd] =
		componentTsdoc?.source === 'script'
			? instanceScript
				? [instanceScript.start, instanceScript.start + instanceScript.content.length]
				: [0, 0]
			: htmlComponentComment
				? [
						htmlComponentComment.start,
						// `<!--`, the content, `-->`
						htmlComponentComment.start + htmlComponentComment.content.length + 7
					]
				: [0, 0];
	const tagLineOf = (name: string | undefined, occurrence = 0): number =>
		findCsspropTagLine(sourceFile.content, docStart, docEnd, name, occurrence) ??
		componentDecl.sourceLine ??
		1;
	const documentedCss = documentCssProperties(css, csspropTags, tagLineOf);
	if (documentedCss.properties.length) {
		componentDecl.cssCustomProperties = documentedCss.properties;
	}
	if (css.problem) {
		diagnostics.push({ ...css.problem, file: diagnosticFile, severity: 'warning' });
	}
	for (const { name, sourceLine } of documentedCss.unread) {
		diagnostics.push({
			kind: 'unknown_cssprop',
			file: diagnosticFile,
			line: sourceLine,
			message: `@cssprop "${name}" on "${componentName}" names a custom property the component never reads (typo, or one it leaves to its children?)`,
			severity: 'warning',
			propertyName: name,
			componentName
		});
	}
	for (const property of documentedCss.mismatched) {
		diagnostics.push({
			kind: 'cssprop_default_mismatch',
			file: diagnosticFile,
			line: property.sourceLine,
			message: `@cssprop "${property.name}" on "${componentName}" documents the default "${property.default}" but the style falls back to "${property.fallback}"`,
			severity: 'warning',
			propertyName: property.name,
			componentName,
			default: property.default!,
			fallback: property.fallback!
		});
	}
	// the tags that document nothing, each at its own line: the nth malformed
	// tag, or the nth repeat of a name (its first tag is occurrence 0)
	let malformedSeen = 0;
	const repeatsSeen: Map<string, number> = new Map();
	for (const problem of componentTsdoc?.tsdoc.cssPropertyProblems ?? []) {
		if (problem.kind === 'malformed') {
			diagnostics.push({
				kind: 'malformed_tag',
				file: diagnosticFile,
				line: tagLineOf(undefined, malformedSeen++),
				message: `${problem.text ? `@cssprop "${problem.text}"` : 'An empty @cssprop'} on "${componentName}" names no custom property (the form is \`@cssprop {<syntax>} [--name=default] - description\`), so it's dropped`,
				severity: 'warning',
				tagName: 'cssprop',
				declarationName: componentName
			});
		} else {
			const occurrence = (repeatsSeen.get(problem.name!) ?? 0) + 1;
			repeatsSeen.set(problem.name!, occurrence);
			diagnostics.push({
				kind: 'duplicate_tag',
				file: diagnosticFile,
				line: tagLineOf(problem.name, occurrence),
				message: `@cssprop "${problem.name}" on "${componentName}" repeats an earlier tag, which wins; this one is dropped`,
				severity: 'warning',
				tagName: 'cssprop',
				declarationName: componentName,
				key: problem.name!
			});
		}
	}

	// Warn when svelte2tsx (and so editor hover) would document the component
	// with a different HTML comment than the one read here; moot when in-script
	// JSDoc supplies the doc
	const svelte2tsxComment = svelte2tsxComponentComment(htmlComments);
	if (componentTsdoc?.source !== 'script' && svelte2tsxComment !== htmlComponentComment) {
		const svelte2tsxLine = lineOfOffset(sourceFile.content, svelte2tsxComment!.start);
		diagnostics.push({
			kind: 'component_comment_mismatch',
			file: diagnosticFile,
			line: svelte2tsxLine,
			message: htmlComponentComment
				? `svelte2tsx and editor hover document the component with the HTML comment at line ${svelte2tsxLine}, the last one containing @component; using the one at line ${lineOfOffset(sourceFile.content, htmlComponentComment.start)}, the first with @component at a line start.`
				: `The HTML comment at line ${svelte2tsxLine} mentions @component, so svelte2tsx and editor hover use it as the component's docs; no line starts with @component, so the component has none here.`,
			severity: 'warning'
		});
	}

	// Warn when both the in-script JSDoc and the HTML @component comment carry
	// documentation (prose or a tag): the JSDoc wins whole, so the HTML
	// comment's prose and tags are lost, even to a JSDoc of tags alone
	if (
		componentTsdoc?.source === 'script' &&
		htmlComponentComment &&
		parseHtmlComponentComment(htmlComponentComment)
	) {
		diagnostics.push({
			kind: 'duplicate_comment',
			commentType: 'doc_comment',
			file: diagnosticFile,
			message:
				"Both the JSDoc in <script> and the HTML @component comment document the component. Using the JSDoc; the HTML comment's prose and tags are ignored.",
			severity: 'warning'
		});
	}

	// 4. Extract module comment from original Svelte source (not virtual).
	// Priority: instance <script> @module > <script module> @module > HTML
	// <!-- @module -->, but a comment that projects to no module field (only
	// declaration-only tags, like `@nodocs`) yields to one that does
	const instanceModuleComment = instanceScriptSource
		? extractModuleComment(instanceScriptSource)
		: undefined;
	const moduleScript = scriptTags.find((tag) => isModuleScript(tag.attributes));
	const scriptModuleComment = moduleScript
		? extractSvelteModuleComment(moduleScript.content)
		: undefined;
	const htmlModuleComment = extractHtmlModuleComment(sourceFile.content);
	const moduleCommentSources = [
		{ doc: instanceModuleComment, label: 'JSDoc in <script>' },
		{ doc: scriptModuleComment, label: 'JSDoc in <script module>' },
		{ doc: htmlModuleComment, label: 'HTML comment' }
	].filter((source): source is { doc: TsdocParsedComment; label: string } => !!source.doc);
	const moduleCommentWinner =
		moduleCommentSources.find(({ doc }) => Object.keys(toModuleDocFields(doc)).length > 0) ??
		moduleCommentSources[0];
	const moduleDoc = moduleCommentWinner?.doc;

	// declaration-only tags (`@param`, `@nodocs`, …) do nothing in a module
	// comment — warn per comment, the losers' included
	warnModuleCommentTags(instanceModuleComment, diagnosticFile, diagnostics);
	warnModuleCommentTags(scriptModuleComment, diagnosticFile, diagnostics);
	warnModuleCommentTags(htmlModuleComment, diagnosticFile, diagnostics);

	// Warn if multiple @module sources exist. A source counts when it parsed to
	// anything (prose or a tag, even a tag-only comment); a bare `@module` doesn't
	if (moduleCommentSources.length > 1) {
		diagnostics.push({
			kind: 'duplicate_comment',
			commentType: 'module_comment',
			file: diagnosticFile,
			message: `Multiple @module comments found (${moduleCommentSources.map(({ label }) => label).join(', ')}). Using ${moduleCommentWinner!.label}.`,
			severity: 'warning'
		});
	}

	// 5. Combine: component declaration first (primary export), then <script module> exports;
	// `@nodocs` is read from whichever doc source won (in-script JSDoc over the
	// HTML `@component` comment), so an HTML `@nodocs` is ignored when in-script
	// JSDoc supplies the doc
	// the module declarations' were resolved by `analyzeExports`
	applyThrowsTypeInfo([componentDecl], ctx);
	const allDeclarations: Array<DeclarationAnalysis> = [
		{ declaration: componentDecl, nodocs: componentTsdoc?.tsdoc.nodocs === true },
		...moduleDeclarations
	];

	// 6. Extract dependencies
	const { dependencies, dependents } = extractDependencies(sourceFile, options);

	return {
		path: modulePath,
		moduleDoc,
		declarations: allDeclarations,
		dependencies,
		dependents,
		starExports,
		reExports,
		externalReExports,
		externalStarExports
	};
};
