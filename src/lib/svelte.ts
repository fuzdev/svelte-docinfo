/**
 * Svelte component analysis helpers.
 *
 * Extracts metadata from Svelte components using svelte2tsx transformations:
 *
 * - Component props with types and JSDoc
 * - Component-level documentation
 * - Type information
 *
 * Workflow: Transform Svelte to TypeScript via svelte2tsx, parse the transformed
 * TypeScript with the TS Compiler API, extract component-level JSDoc from original source.
 *
 * **Svelte 5 only**: The svelte2tsx output format changed significantly between versions.
 * This module requires Svelte 5+ and will throw a clear error if an older version is detected.
 * There is no Svelte 4 compatibility layer.
 *
 * @see `typescript-exports.ts` for `analyzeExports`, `extractModuleComment`
 * @see `typescript-extract-shared.ts` for `parseGenericParam`, `filterDocumentedProperties`, `createExtractContext`
 * @see `typescript-extract-type-json.ts` for `resolveTypeInfo`, `referenceSymbolName`, `tupleElements`, `restElementForms`
 * @see `tsdoc.ts` for `parseComment`, `applyToDeclaration`
 * @see `source.ts` for `SourceFileInfo`, `getComponentName`
 * @see `svelte-legacy.ts` for `scanLegacyExports`, `resolveLegacyPropsAnchor`
 * @see `svelte-scripts.ts` for `findScriptTags`, `isModuleScript`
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
	type HtmlComment,
	type SvelteScriptTag
} from './svelte-scripts.ts';

/** Resolved source map type (avoids repeating the verbose `InstanceType<...>` inline). */
type SourceMap = InstanceType<typeof TraceMap>;

/**
 * Pre-transformed Svelte virtual file data.
 *
 * Produced by `transformSvelteSource` and consumed by `analyzeSvelteModule`
 * to provide checker-backed analysis of Svelte components.
 */
export interface SvelteVirtualFile {
	/** Path used for the virtual file in the TypeScript program. */
	virtualPath: string;
	/** svelte2tsx transformed TypeScript content. */
	content: string;
	/** Source map for position mapping back to the original `.svelte` file. */
	sourceMap: SourceMap | null;
	/**
	 * Parser treatment for the virtual: `ts.ScriptKind.JS` for JS-only
	 * components (no `lang="ts"`), so the checker reads their JSDoc types —
	 * the parse tolerates the TS-only statements svelte2tsx emits (a grammar
	 * diagnostic, never surfaced) — else `ts.ScriptKind.TS`. The single
	 * encoding of the script language: `ComponentDeclarationJson.lang` is
	 * derived from it at output.
	 */
	scriptKind: ts.ScriptKind;
	/**
	 * The component's script tags as located in the original source: the
	 * top-level `<script>` tags, in source order (`findScriptTags`).
	 * `transformSvelteSource` locates them once, and `analyzeSvelteModule`
	 * reads the instance and module scripts from here on every analysis.
	 *
	 * Optional so a virtual built by hand needs none: `analyzeSvelteModule`
	 * then locates them in the source it's given.
	 */
	scriptTags?: ReadonlyArray<SvelteScriptTag>;
	/**
	 * The custom properties the component reads, as `analyzeComponentCss`
	 * finds them in the original source, read once at transform like
	 * `scriptTags`, plus the problem `analyzeSvelteModule` reports when the
	 * style wasn't read.
	 *
	 * Optional so a virtual built by hand needs none: `analyzeSvelteModule`
	 * then reads it from the source it's given.
	 */
	css?: ComponentCss;
}

/**
 * Result of `transformSvelteSource` — a virtual file (when transform succeeded)
 * plus any ingest-time diagnostics produced during the transform.
 *
 * `virtual` is `undefined` when svelte2tsx threw; in that case `diagnostics`
 * contains a `transform_failed` entry. When the transform succeeded but source
 * map construction failed, `virtual` is populated and `diagnostics` contains a
 * `source_map_failed` entry. The session's owned-entry stores both — the
 * virtual (or `transformFailed: true` flag) and the ingest diagnostics.
 */
export interface TransformResult {
	virtual: SvelteVirtualFile | undefined;
	diagnostics: Array<Diagnostic>;
}

/**
 * Pre-transform a Svelte source file via svelte2tsx.
 *
 * Produces a `SvelteVirtualFile` containing the transformed TypeScript content
 * and source map. The virtual file can be included in a TypeScript program
 * (via `createAnalysisProgram({ virtualFiles })`, or the language service's
 * `setFile` in sessions) so that the checker can resolve imported types,
 * `<script module>` exports, and re-exports.
 *
 * Errors at ingest are returned via `diagnostics` rather than thrown:
 * - svelte2tsx throws → `transform_failed`, `virtual: undefined`
 * - source map construction fails → `source_map_failed`, virtual populated
 *
 * Diagnostic file paths are the original `.svelte` source ID; downstream
 * normalization rewrites them to project-root-relative form.
 *
 * @param sourceFile - the Svelte source file with content loaded
 * @returns virtual file data (or `undefined` on transform failure) plus ingest diagnostics
 * @throws Error if Svelte version is below 5 (checked once on first call)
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
	// decides the file, and only `ts` counts (svelte2tsx's fallback also takes
	// `typescript`; Svelte core doesn't). Reading the located tags' parsed
	// attributes keeps `lang="ts"` in markup, or on a `<script>` nested in the
	// template, from flipping a JS component to TS and discarding its JSDoc
	// prop types. Svelte's own parser is looser here: it enables TypeScript
	// syntax for the whole file from the first `<script … lang>` it finds
	// anywhere, nested or not.
	const scriptTags = findScriptTags(sourceFile.content).tags;
	const firstLang = scriptTags
		.map((tag) => tag.attributes.get('lang'))
		.find((lang) => typeof lang === 'string');
	const isTsFile = firstLang === 'ts';

	let tsResult: ReturnType<typeof svelte2tsx>;
	try {
		tsResult = svelte2tsx(sourceFile.content, {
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
			content: tsResult.code,
			sourceMap,
			scriptKind: isTsFile ? ts.ScriptKind.TS : ts.ScriptKind.JS,
			scriptTags,
			css: analyzeComponentCss(sourceFile.content)
		},
		diagnostics
	};
};

/**
 * svelte2tsx generated identifier names (magic strings from svelte2tsx output).
 * These are implementation details of svelte2tsx that we rely on for props extraction.
 */
const SVELTE2TSX_IDENTIFIERS = {
	/** Type alias containing component props in non-generic components. */
	COMPONENT_PROPS: '$$ComponentProps',
	/** Function containing props type in generic components. */
	RENDER_FUNCTION: '$$render',
	/** Class declaration for generic components. */
	RENDER_CLASS: '__sveltets_Render',
	/** Function call marking bindable props. */
	BINDINGS_FUNCTION: '__sveltets_$$bindings',
	/** Identifier for `$props()` rune. */
	PROPS_RUNE: '$props',
	/** Identifier for `$bindable()` rune. */
	BINDABLE_RUNE: '$bindable'
} as const;

/**
 * Lazily validated Svelte major version.
 * `null` = not yet checked, `number` = validated major version.
 */
let svelteMajorVersion: number | null = null;

/**
 * Assert Svelte 5+ is installed (lazy, runs once on first use).
 * Throws a clear error message if an older version is detected.
 */
const assertSvelteVersion = (): void => {
	if (svelteMajorVersion !== null) return;
	const [major] = VERSION.split('.');
	svelteMajorVersion = parseInt(major!, 10);
	if (svelteMajorVersion < 5) {
		throw new Error(
			`Svelte ${VERSION} detected but Svelte 5+ is required for source analysis. ` +
				`The svelte2tsx output format changed significantly between versions.`
		);
	}
};

/**
 * The svelte2tsx landmarks that component analysis reads.
 *
 * Everything the synthesized `ComponentDeclarationJson` needs — generics,
 * source line, doc comment — keys off these three nodes, so they're located in
 * one pass and the virtual's layout is described in one place.
 */
interface ComponentNodes {
	/** `function $$render()`, whose body is the instance `<script>`. */
	renderFunction?: ts.FunctionDeclaration;
	/**
	 * The object `$$render` returns (`{props: …, slots: …, bindings: …, …}`):
	 * where svelte2tsx's legacy-or-runes reading, a legacy component's default
	 * slot, and its props are read.
	 */
	renderReturn?: ts.ObjectLiteralExpression;
	/** `class __sveltets_Render`, emitted for generic components. */
	renderClass?: ts.ClassDeclaration;
}

/** Locate the svelte2tsx landmarks in a transformed source. */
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
 * - `'legacy'` — runes-less: its exported bindings are props, its default slot
 *   renders children
 * - `'runes'` — its props come from `$props()` alone, and an exported binding
 *   is an instance export
 * - `'unrecognized'` — the virtual doesn't say, so nothing is assumed
 */
type RenderMode = 'legacy' | 'runes' | 'unrecognized';

/**
 * Classify how svelte2tsx read the component, legacy or runes.
 *
 * This is svelte2tsx's classification, not the compiler's: analysis never
 * sees the compiler's `runes` option, and svelte2tsx decides from the source
 * alone (a rune in the script or template, or `<svelte:options runes />`). It
 * records the decision in the `bindings` value `$$render` returns: a string
 * literal (`bindings: ""`) for a legacy component, a `__sveltets_$$bindings`
 * call (`bindings: __sveltets_$$bindings('a')`) for a runes one.
 * Template-only components and rune-free scripts read as legacy.
 *
 * The one mode signal, read once per component: the legacy props path and
 * the default-slot rule both take it. The runes arm matches the callee by name, not any call, so a
 * svelte2tsx that starts writing something else there is `'unrecognized'`
 * and gets reported, instead of passing for runes and silently dropping a
 * legacy component's props. A missing value is `'unrecognized'` too.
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
 * Whether a legacy component has a default slot, read off the type of the
 * `slots` value `$$render` returns. That covers a template `<slot />` and a
 * declared `$$Slots`, with props or without, with a script or template-only.
 * A named slot alone doesn't count.
 *
 * The caller asks only for a component svelte2tsx read as legacy
 * (`classifyRenderMode`): a runes component declares what it accepts through
 * its `children` prop, and a `<slot />` there is ignored. An unrecognized
 * mode isn't read either.
 *
 * @returns `false` too when the virtual has no recognized `slots` value or the checker throws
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
 * Extract generic type parameters from Svelte component.
 *
 * svelte2tsx preserves generic parameters from the component's `generics`
 * attribute on both the `$$render` function and the `__sveltets_Render` class.
 * The class wins when both carry them — it's the later declaration.
 *
 * @returns array of `GenericParamJson`, or undefined if no generics found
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
 * Map a virtual position to the original `.svelte` position via the source
 * map, or `undefined` when unmappable. Takes trace-mapping's input convention
 * (1-based line, 0-based column) and returns 1-based line and column — the
 * one owner of the ±1 conversion; callers choose their own fallback.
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
 * Map a virtual file node's position back to the original `.svelte` file.
 *
 * Diagnostics take this form: publishing the virtual's own coordinates under
 * the original-source `file` is actively misleading, the same rule
 * `remapVirtualDiagnosticPositions` applies to extractor diagnostics. Callers
 * populating `sourceLine` take `mapVirtualPositionWithFallback` instead.
 *
 * @returns mapped `{line, column}` (1-based), or `undefined` when there is no
 *   source map or the position is unmappable (a node svelte2tsx synthesized)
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
 * `mapVirtualPosition` with the virtual's own coordinates as the fallback.
 *
 * `sourceLine` has no absent form — an unmapped one keeps the virtual line
 * `analyzeExports` already assigned — so the fallback re-states what the field
 * would hold anyway and the assignment stays unconditional. Diagnostics want
 * the opposite (absence over a misleading line) and take
 * `mapVirtualPosition`.
 *
 * @returns mapped `{line, column}` (1-based), else the virtual's own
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

/** Whether a node is a JSDoc `@typedef`/`@callback` tag in the given virtual. */
const isVirtualTypedefTag = (
	node: ts.Node,
	virtualSource: ts.SourceFile
): node is ts.JSDocTypedefTag | ts.JSDocCallbackTag =>
	(ts.isJSDocTypedefTag(node) || ts.isJSDocCallbackTag(node)) &&
	node.getSourceFile() === virtualSource;

/**
 * Extract the original source line for the component's `<script>` tag.
 *
 * Maps the `$$render` function's position back to the original `.svelte` file
 * via the source map. Falls back to line 1 when no source map is available or
 * the mapping fails — the component declaration's own line, so an unmappable
 * one points at the top of the file rather than into the virtual.
 */
const extractComponentSourceLine = (
	nodes: ComponentNodes,
	virtualSource: ts.SourceFile,
	sourceMap: SourceMap | null
): number => {
	if (!nodes.renderFunction) return 1;
	return mapVirtualPosition(nodes.renderFunction, virtualSource, sourceMap)?.line ?? 1;
};

/**
 * Extract the content of the component's instance `<script>` from Svelte
 * source: the top-level one that isn't a module script (`<script module>`,
 * `<script context="module">`). A commented-out script doesn't count, and
 * neither does one nested in the template (`<svelte:head>`, an element, a
 * block), which is an ordinary element.
 *
 * Locates the tags itself on every call (`findScriptTags`), parsing the
 * template when the scan can't prove them top-level.
 *
 * @returns the script tag content, or undefined if the source has no instance script
 */
export const extractScriptContent = (svelteSource: string): string | undefined =>
	findScriptTags(svelteSource).tags.find((tag) => !isModuleScript(tag.attributes))?.content;

/**
 * Extract the content of the component's module `<script>` from Svelte source.
 *
 * Counterpart of `extractScriptContent`: matches only the module script, under
 * the same top-level rule and at the same per-call cost, so the two partition
 * a source's script tags consistently.
 *
 * @returns the module script tag content, or undefined if no module script is found
 */
export const extractModuleScriptContent = (svelteSource: string): string | undefined =>
	findScriptTags(svelteSource).tags.find((tag) => isModuleScript(tag.attributes))?.content;

/**
 * Parse script-tag content as standalone TypeScript for syntactic scans.
 *
 * TS is a syntactic superset of both script langs, so the parse serves JS
 * scripts too. Parents are set so consumers can call `getStart()` freely.
 * Shared by `extractSvelteModuleComment` and the legacy-export scan
 * (`scanLegacyExports`) — `analyzeSvelteModule` parses the instance script once
 * and hands the result to both.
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
 * Extract and parse the `@module` comment from HTML comments in Svelte source.
 *
 * Scans all `<!-- ... -->` comments for one containing `@module` at the
 * start of a line. This allows `@component` and `@module` to coexist as
 * separate HTML comments. Works for template-only components.
 *
 * The lines' common indentation is stripped (`dedentHtmlComment`), then the
 * text parses through `parseModuleComment`, the parser a script's module
 * comment uses, so tags read the same in either form (a `*\/` in the HTML
 * text survives intact).
 *
 * @param svelteSource - the full Svelte source code
 * @returns the parsed module comment, or undefined if no `@module` HTML
 *   comment is found or it holds nothing but `@module`
 */
export const extractHtmlModuleComment = (svelteSource: string): TsdocParsedComment | undefined => {
	for (const { content } of findHtmlComments(svelteSource)) {
		const cleaned = dedentHtmlComment(content);
		if (cleaned && hasModuleTag(cleaned)) return parseModuleComment(cleaned);
	}
	return undefined;
};

/**
 * Extract module-level comment from Svelte script content.
 *
 * Parses the script content as TypeScript and delegates to `extractModuleComment`
 * for the shared `@module` tag detection logic. Works on either script's
 * content — instance `<script>` and `<script module>` (see
 * `extractScriptContent`/`extractModuleScriptContent`).
 *
 * @param scriptContent - the content of a `<script>` or `<script module>` tag
 * @returns the parsed module comment, or undefined if none is found
 */
export const extractSvelteModuleComment = (scriptContent: string): TsdocParsedComment | undefined =>
	extractModuleComment(parseScriptContent(scriptContent));

/** A line that starts with the `@component` tag, as opposed to a mention in prose. */
const COMPONENT_TAG_LINE = /^(\s*)@component\b[ \t]*/;

/**
 * The HTML component comment: the first HTML comment with a line starting
 * `@component`, the rule `@module` follows. A backticked or mid-prose mention
 * doesn't count.
 *
 * svelte2tsx, and so editor hover, picks differently: the *last* HTML comment
 * containing `@component` anywhere (`svelte2tsxComponentComment`), which
 * `analyzeSvelteModule` warns about as `component_comment_mismatch` when the
 * two disagree.
 */
const findHtmlComponentComment = (comments: ReadonlyArray<HtmlComment>): HtmlComment | undefined =>
	comments.find(({ content }) =>
		dedentHtmlComment(content)
			.split('\n')
			.some((line) => COMPONENT_TAG_LINE.test(line))
	);

/** The comment svelte2tsx documents the component with: the last one containing `@component`. */
const svelte2tsxComponentComment = (
	comments: ReadonlyArray<HtmlComment>
): HtmlComment | undefined => comments.findLast(({ content }) => content.includes('@component'));

/**
 * Parse an HTML component comment with `parseCommentText`, after removing the
 * `@component` tag from each line it starts. Text after the tag on its line
 * stays prose (`<!-- @component A button. -->`), and the lines' common
 * indentation is stripped (`dedentHtmlComment`), as for an HTML module comment.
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
 * Extract the component-level TSDoc comment.
 *
 * Two authoring forms reach here, searched in precedence order:
 *
 * 1. in-script JSDoc, read from the svelte2tsx output — the instance
 *    `<script>` becomes the body of the `$$render()` function, so the comment
 *    rides the props destructuring (or an earlier statement in that body)
 * 2. the HTML `@component` comment, read from the original source
 *    (`findHtmlComponentComment`), not from the JSDoc svelte2tsx re-emits for
 *    it, since svelte2tsx picks the comment by a looser rule
 *
 * Scoping the in-script search to `$$render` is what keeps `<script module>`
 * out: its declarations hoist above `$$render`, and a whole-file walk would
 * take the first one's JSDoc — which documents that export, not the component.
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
 * Find the in-script component JSDoc: the first one at or above the `$props()`
 * declaration.
 *
 * The anchor is located first and bounds the search, encoding both halves of
 * the precedence rule: a documented local below it — a JSDoc'd `$state`
 * declaration, say — can't pass itself off as the component's own docs, and
 * with no anchor at all the in-script doc slot doesn't exist (the first
 * documented statement in a propless runes component or a legacy `export let`
 * component is some local's doc, not the component's). The HTML `@component`
 * comment is the authoring path for anchorless components.
 *
 * A JSDoc above the instance script's first import is missed: svelte2tsx
 * hoists imports out of `$$render`, taking their leading comments with them.
 */
const findInstanceTsdoc = (
	renderBody: ts.Block,
	sourceFile: ts.SourceFile
): TsdocParsedComment | undefined => {
	const { statements } = renderBody;
	const anchorIndex = statements.findIndex(isPropsDeclaration);
	if (anchorIndex === -1) return undefined;
	for (let i = 0; i <= anchorIndex; i++) {
		const tsdoc = findComponentTsdoc(statements[i]!, sourceFile);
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
 * Search `root` recursively for the first JSDoc-bearing variable declaration.
 *
 * Prop-level JSDoc rides `PropertySignature` nodes, so those are skipped;
 * `parseComment` filters module-level `@module` blocks. Type machinery is
 * gated by `hasDocContent` — a JS component's `/** @type {Props} *\/`
 * annotation (or the one svelte2tsx synthesizes for untyped `$props()`)
 * parses to an empty result and would otherwise claim the doc slot, masking
 * the HTML `@component` fallback.
 *
 * Two JS-component caveats: a description block written above a separate
 * `/** @type {...} *\/` block never attaches (TypeScript binds only the last
 * block — write docs in the HTML comment, or inside the `@type` block), and
 * svelte2tsx consumes descriptions merged into an inline `@type {{...}}`
 * literal when it rewrites it into a synthesized typedef (the HTML fallback
 * still applies).
 *
 * Typedef blocks aren't skipped here: an instance-script typedef is local to
 * `$$render` and never emitted, and this doc slot is the package's convention
 * rather than a declaration's hover, so the block's prose stays the
 * component's.
 */
const findComponentTsdoc = (
	root: ts.Node,
	sourceFile: ts.SourceFile
): TsdocParsedComment | undefined => {
	let foundTsdoc: TsdocParsedComment | undefined = undefined;

	const visit = (node: ts.Node): void => {
		if (foundTsdoc) return; // already found, stop searching

		// prop-level JSDoc, not component-level
		if (ts.isPropertySignature(node)) return;

		if (ts.isVariableStatement(node) || ts.isVariableDeclaration(node)) {
			const tsdoc = parseComment(node, sourceFile, false);
			if (tsdoc && hasDocContent(tsdoc)) {
				foundTsdoc = tsdoc;
				return;
			}
		}

		ts.forEachChild(node, visit);
	};

	visit(root);
	return foundTsdoc;
};

/**
 * Remap diagnostic positions emitted against svelte2tsx virtuals back to
 * original `.svelte` positions, in place.
 *
 * Extractors locate diagnostics via `getNodeLocation`, which reads whatever
 * source file the node lives in — for a `<script module>` declaration that's
 * the virtual. `normalizeDiagnosticPaths` later rewrites `file` to the
 * `.svelte` path but has no position input, so without this pass the published
 * combination is the original file with the virtual's line — actively
 * misleading. Runs over the whole batch keyed by `file`, so a diagnostic
 * emitted against *another* component's virtual (a rename re-export
 * re-analyzes its canonical in the canonical's own source file) remaps through
 * that virtual's map.
 *
 * Must run before `normalizeDiagnosticPaths`, which strips the virtual suffix
 * this pass matches on. An unmappable position (no source map, or a node
 * svelte2tsx synthesized) drops `line`/`column` — absence over a virtual
 * line.
 *
 * @internal Half of an ordered pair — `finalizeDiagnostics` (in
 * `analyze-core.ts`) owns the order and is the entry point for callers
 * assembling modules themselves through `analyzeModule` /
 * `analyzeSvelteModule`.
 *
 * @mutates diagnostics - rewrites `line`/`column` on virtual-file entries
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

/**
 * Assemble a `ComponentPropJsonInput` from extracted metadata.
 */
const assemblePropInfo = (
	propName: string,
	typeString: string,
	typeInfo: TypeJson | undefined,
	optional: boolean,
	propDecl: ts.Node | undefined,
	anchor: PropsAnchor,
	parameters?: Array<ParameterJsonInput>,
	callbackReturn?: SignatureReturnTarget
): ComponentPropJsonInput => {
	const tsdoc = propDecl ? parseComment(propDecl) : undefined;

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

/**
 * Metadata extracted from $props() patterns in svelte2tsx transformed output.
 */
interface PropsMetadata {
	/** Props marked with `$bindable()`. */
	bindableProps: Set<string>;
	/** Default values from the destructuring pattern, keyed by prop name. */
	propsDefaults: Map<string, string>;
	/**
	 * Prop names the `$props()` destructuring pattern binds, in pattern order:
	 * every element but the `...rest` one, keyed by the prop name (`class` for
	 * `class: className`), a nested pattern by its top-level name. Empty when
	 * `$props()` isn't destructured.
	 */
	destructuredProps: Array<string>;
	/** The `let {...} = $props()` declaration (first match), when present. */
	propsDeclaration: ts.VariableDeclaration | undefined;
}

/**
 * The prop name an object binding element reads — the property name when the
 * element renames (`class: className`, `'aria-label': label`) or nests
 * (`a: {b}`), else the bound identifier. `undefined` for the rest element and
 * for computed names, which name no statically known prop.
 */
const bindingElementPropName = (element: ts.BindingElement): string | undefined => {
	if (element.dotDotDotToken) return undefined;
	const nameNode = element.propertyName ?? element.name;
	if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
		return nameNode.text;
	}
	return undefined;
};

/**
 * Extract all props-related metadata in a single AST traversal: bindables from
 * the `__sveltets_$$bindings(...)` call, the destructured names and defaults
 * from the `$props()` binding pattern, and the `$props()` declaration itself
 * (the anchor `extractPropsViaChecker` resolves the props type from).
 *
 * @param virtualSource - the svelte2tsx transformed TypeScript source
 * @returns combined metadata from single traversal
 */
const extractPropsMetadata = (virtualSource: ts.SourceFile): PropsMetadata => {
	const bindableProps: Set<string> = new Set();
	const propsDefaults: Map<string, string> = new Map();
	const destructuredProps: Array<string> = [];
	let propsDeclaration: ts.VariableDeclaration | undefined;

	function visit(node: ts.Node) {
		// Extract bindable props from __sveltets_$$bindings call
		if (ts.isCallExpression(node)) {
			const expr = node.expression;
			if (ts.isIdentifier(expr) && expr.text === SVELTE2TSX_IDENTIFIERS.BINDINGS_FUNCTION) {
				// Extract string literal arguments
				for (const arg of node.arguments) {
					if (ts.isStringLiteral(arg)) {
						bindableProps.add(arg.text);
					}
				}
			}
		}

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
					if (ts.isCallExpression(element.initializer)) {
						const expr = element.initializer.expression;
						if (ts.isIdentifier(expr) && expr.text === SVELTE2TSX_IDENTIFIERS.BINDABLE_RUNE) {
							// Only extract if has argument: $bindable('value') → 'value'
							if (element.initializer.arguments.length > 0) {
								const arg = element.initializer.arguments[0]!;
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
 * Whether a checker type is a `Snippet` instantiation, structurally: a named
 * generic instantiation (`referenceSymbolName`) named `Snippet` that carries a
 * call signature — by construction the same shape the `TypeJson` builder
 * classifies as a `Snippet` reference.
 *
 * Callers pass the bare type — a union wrapping the `Snippet` reference
 * (optional widening, `| null`) doesn't match, and neither does an
 * intersection (`Snippet<[]> & {...}`); strip or walk members first.
 */
export const isSnippetType = (type: ts.Type, checker: ts.TypeChecker): boolean =>
	referenceSymbolName(type, checker) === 'Snippet' && type.getCallSignatures().length > 0;

/**
 * Extract structured parameters from a `Snippet<[...]>` type.
 *
 * `Snippet` is an interface, so type arguments are on `TypeReference` (accessed
 * via `checker.getTypeArguments`), not on `aliasTypeArguments` (which is only
 * for type aliases).
 *
 * Returns full `ParameterJson` input objects (with `optional` and `rest` always set)
 * for runtime consistency with `extractSignatureParameters` in `typescript-extract-shared.ts`.
 * Optional tuple elements are widened to include `undefined` — under
 * `exactOptionalPropertyTypes` too, unlike properties — so the element type
 * is stripped unconditionally via `getTypeSignature` and `optional: true`
 * carries it alone. Rest elements report like rest signature parameters —
 * `rest: true` with the printed array form (`...rest: B[]` carries `B[]`) —
 * and a variadic spread (`...T`) carries the spread type itself, mirroring
 * the structured `typeInfo` tuple (`buildTuple`). Callers pass
 * the bare `Snippet<...>` TypeReference — a union
 * wrapping it (optional widening, `| null`) reports no type arguments.
 *
 * @param aliasRegistry - the analyzed set's alias registry, or `undefined` when
 *   no pre-pass ran — feeds `typeInfo` name recovery like the prop-level tree
 * @param writtenNode - the written annotation the snippet type came from, when
 *   one exists — feeds `typeInfo` name recovery, the same node the caller
 *   hands the prop-level tree so the two projections can't disagree
 * @returns array of parameter info for the snippet's tuple type arguments,
 *   or `[]` for bare `Snippet` / `Snippet<[]>`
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
 * The signature that makes a prop a callback: the first call signature of its
 * type that this project declared, or `undefined` when there is none.
 *
 * External-origin signatures never count — the rule callable members follow
 * (`populatePropertyMember`). It keeps the non-callbacks among external
 * callables out (`Component`, an intersection of `Snippet`s, a class
 * constructor's call form), and in an intersection of an own signature with an
 * external one it selects the own. A union reports no signature: TypeScript
 * synthesizes one whose parameters intersect the members', which describes
 * none of them.
 *
 * Callers pass the type with `null`/`undefined` stripped, as for
 * `isSnippetType`.
 */
const localCallSignature = (type: ts.Type, ctx: ExtractContext): ts.Signature | undefined =>
	type.isUnion()
		? undefined
		: type.getCallSignatures().find((sig) => !isExternalSignature(sig, ctx.isExternalFile));

/**
 * Check if a return type string matches svelte2tsx's snippet return type pattern.
 *
 * svelte2tsx transforms exported snippets into arrow functions with
 * `ReturnType<import('svelte').Snippet>` as the return type annotation.
 * The resolved return type includes `unique symbol` (from Svelte's non-exported
 * `SnippetReturn` unique symbol) intersected with the branded render message.
 * We match on both parts to avoid false positives — the branded message alone
 * could theoretically be crafted by user code, but the `unique symbol` intersection
 * cannot since `SnippetReturn` is not exported from svelte.
 */
export const isSnippetReturnType = (returnType: string): boolean => {
	return (
		returnType.includes('{@render ...} must be called with a Snippet') &&
		returnType.includes('unique symbol')
	);
};

/**
 * Turn the function declaration svelte2tsx makes of an exported snippet back
 * into a `kind: 'snippet'`, in place; any other declaration is left alone.
 *
 * svelte2tsx transforms `{#snippet}` + export into an arrow function whose
 * return type is `ReturnType<import('svelte').Snippet>` (`isSnippetReturnType`),
 * so the checker-backed extraction sees a function with svelte2tsx's types.
 * Runs wherever such a declaration can surface: a component's own module
 * exports, and an alias another module synthesizes when it re-exports the
 * snippet from a component that emits no module of its own.
 *
 * @mutates declaration - sets `kind` and `typeSignature`, drops the return and overload fields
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
 * Synthesize a `Snippet<[...]>` type string from structured parameters.
 *
 * Used for `kind: 'snippet'` declarations where the raw svelte2tsx type
 * is implementation noise. Renders the normalized form — an optional parameter
 * as `b?: number`, matching the structured parameter fields rather than the
 * checker's widened `b?: number | undefined`, and a rest parameter with its
 * `...` marker (Svelte compile-errors rest parameters in `{#snippet}`, but
 * analysis never runs that check — svelte2tsx passes them through, so the
 * invalid-but-parseable case renders faithfully rather than dropping the
 * marker).
 */
export const synthesizeSnippetTypeSignature = (parameters: Array<ParameterJsonInput>): string => {
	const inner = parameters
		.map((p) => `${p.rest ? '...' : ''}${p.name}${p.optional ? '?' : ''}: ${p.type}`)
		.join(', ');
	return `Snippet<[${inner}]>`;
};

// Checker-Backed Analysis

/**
 * Detect whether the props type accepts a `Snippet`-typed `children` prop.
 *
 * Resolves the `children` symbol on the (unfiltered) props type, strips
 * `null`/`undefined` (unconditionally, matching the prop-extraction path), and
 * checks the resulting type — including each branch of a union, and
 * intersection branches (`Snippet<[]> & X`) inside or outside one — against
 * `isSnippetType`. Returns `false` for non-Snippet `children` (e.g.
 * `string`) and emits a `svelte_prop_failed` warning when type resolution
 * throws so the false negative is observable.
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
	/** The props type. */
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
	 * Optional prop names, replacing the type's own optionality. Set when the
	 * type can't carry it: a legacy JS component's props object, whose every
	 * property reads as required.
	 */
	optionalNames?: ReadonlySet<string>;
}

/**
 * Resolve the props anchor of a runes component: the type of its `$props()`
 * declaration, with the destructuring's names and defaults and the
 * `$bindable()` props.
 *
 * Emits `svelte_prop_failed` when the declaration names a type the checker
 * throws on.
 *
 * @returns the anchor, or `undefined` when the declaration carries no type or it doesn't resolve
 */
const resolveRunesPropsAnchor = (
	metadata: PropsMetadata,
	propsDeclaration: ts.VariableDeclaration,
	ctx: ExtractContext,
	componentName: string,
	diagnosticFile: string
): PropsAnchor | undefined => {
	// JS components carry the props type as JSDoc instead of a TypeNode —
	// the author's `@type {Props}`, or the `@type {$$ComponentProps}`
	// typedef svelte2tsx synthesizes for untyped destructuring. The JSDoc
	// type participates in checking because JS-lang virtuals parse with
	// `ScriptKind.JS` (see `SvelteVirtualFile.scriptKind`). TS virtuals
	// never reach the fallback — svelte2tsx synthesizes a real annotation
	// (`$$ComponentProps`) even for untyped `$props()` — so a stray JSDoc
	// `@type` on a TS component is ignored, not honored.
	const typeNode = propsDeclaration.type ?? ts.getJSDocType(propsDeclaration);
	if (!typeNode) return undefined;
	// Type and node are both-or-neither — the node is what
	// `filterDocumentedProperties` and snippet extraction walk, so a resolved
	// type without one is useless
	let type: ts.Type;
	try {
		type = ctx.checker.getTypeAtLocation(typeNode);
	} catch (_) {
		// the name is read from the AST, so a throw still knows what it failed
		// to resolve; an unnamed type fails silently
		if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
			const propsTypeName = typeNode.typeName.text;
			ctx.diagnostics.push({
				kind: 'svelte_prop_failed',
				file: diagnosticFile,
				message: `Component "${componentName}" uses $props() with type "${propsTypeName}" but the checker could not resolve it. This may indicate an incompatible svelte2tsx version.`,
				severity: 'warning',
				componentName,
				propName: propsTypeName
			});
		}
		return undefined;
	}
	return {
		type,
		node: typeNode,
		scriptNames: metadata.destructuredProps,
		defaults: metadata.propsDefaults,
		bindable: metadata.bindableProps
	};
};

/**
 * Resolve the props anchor of a component with no `$props()` declaration: the
 * `export let` props of one svelte2tsx read as legacy.
 *
 * Joins the two legacy readings: the scan of the original instance script
 * (`scanLegacyExports`: names, order, defaults, accessors), which svelte2tsx
 * can't supply since it rewrites the `export` modifier away, and the checker
 * anchor in the `$$render` return (`resolveLegacyPropsAnchor`: the type).
 *
 * A component read as runes isn't scanned: it has no props without
 * `$props()`, and its exported bindings are instance exports.
 *
 * Emits a `svelte_prop_failed` per scanned export when there's nothing to
 * type them from, refusing rather than guessing: the mode is unrecognized
 * (the exports look like props, but nothing says the component is legacy), or
 * the props value is. The latter includes the empty value svelte2tsx writes
 * when it found no exports where the scan did. The known case is a script
 * closed with whitespace before the `>` (`</script >`): Svelte's parser and
 * `findScriptTags` take it, svelte2tsx's own tag matcher doesn't, so its
 * virtual doesn't have the instance script as written, and the message names
 * that cause beside a version mismatch.
 *
 * @param instanceScript - the instance script's tag and parsed content, when the component has one
 * @param svelteSource - the original Svelte source, for diagnostic lines
 * @returns the anchor, or `undefined` when the script exports no props or they were refused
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
				message: `Failed to extract prop "${prop.name}" in ${componentName}: the svelte2tsx output has no recognized props type for its legacy export let syntax. svelte2tsx may not have read the instance script (a closing tag with whitespace before the ">", as in "</script >", on either script makes it skip or misread it), or its version may be incompatible.`,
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
 * Extract props from svelte2tsx output using the TypeScript checker.
 *
 * Reads the props type off `anchor`, which the checker resolved, so imported
 * types that aren't locally defined are included.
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
				propDecl,
				anchor,
				callableParams,
				callbackReturn
			)
		);
	}

	return { props, externalTypes, acceptsChildren };
};

/**
 * Analyze a Svelte module using checker-backed analysis.
 *
 * Requires the svelte2tsx virtual output to be included in the TypeScript program
 * (via `createAnalysisProgram({ virtualFiles })`, or the language service's
 * `setFile` in sessions). Provides full type resolution for:
 * - Imported prop types (`let {x}: ImportedProps = $props()`)
 * - `<script module>` exports (constants, types, re-exports)
 * - Star exports and re-exports from Svelte files
 *
 * Mirrors the numbered steps in the body:
 *
 * 1. `analyzeExports` on the virtual collects `<script module>` exports,
 *    re-exports, and star exports
 * 2. svelte2tsx internals are filtered (`isSvelte2tsxGeneratedExport`) and
 *    exported snippets reclassified to `kind: 'snippet'` (`isSnippetReturnType`);
 *    2b remaps module-level `sourceLine`s to the original `.svelte` source
 * 3. the component declaration is synthesized: props via `extractPropsViaChecker`
 *    from the component's `PropsAnchor` (`resolveRunesPropsAnchor` for a
 *    `$props()` declaration, else `resolveExportLetPropsAnchor` for a legacy
 *    component's exports), `acceptsChildren` from a `Snippet`-typed `children`
 *    prop, template use (`__sveltets_2_ensureSnippet`) or, failing those, a
 *    legacy component's default slot (`hasDefaultSlot`), the custom properties read
 *    at transform (`SvelteVirtualFile.css`), plus generics, doc comment, and
 *    source line from the landmarks `findComponentNodes` locates
 * 4. the module comment is read from the original source
 * 5. declarations combine, component first
 * 6. dependencies are extracted
 *
 * @param sourceFile - the original Svelte source file
 * @param modulePath - module path relative to source root; feeds
 *   `ModuleJson.path` and the component name, never `Diagnostic.file` (which
 *   is project-root-relative — a different base)
 * @param checker - TypeScript type checker (from the program containing virtual files)
 * @param options - module source options for path extraction
 * @param diagnostics - diagnostics collector for non-fatal issues
 * @param program - TypeScript program containing the virtual file
 * @param virtualFile - pre-transformed virtual file data
 * @param aliasRegistry - the analyzed set's alias registry (see `buildAliasRegistry`), or `undefined` when no pre-pass ran
 * @param isEmittedFile - whether a file emits a module this pass (see `IsEmittedFile`); defaults to `isSource`
 * @param fileExists - whether a path exists, owned content included (see `SvelteFileStatus`); defaults to the disk
 * @returns module analysis with declarations, re-exports, and star exports;
 *   `undefined` if the virtual file is not found in the program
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
		// Build name→node map from virtual source statements
		const nodesByName = new Map<string, ts.Node>();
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
			if (ts.isVariableStatement(stmt)) {
				for (const decl of stmt.declarationList.declarations) {
					if (ts.isIdentifier(decl.name)) {
						nodesByName.set(decl.name.text, decl);
					}
				}
			} else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
				nodesByName.set(stmt.name.text, stmt);
			} else if (ts.isClassDeclaration(stmt) && stmt.name) {
				nodesByName.set(stmt.name.text, stmt);
			} else if (ts.isInterfaceDeclaration(stmt)) {
				nodesByName.set(stmt.name.text, stmt);
			} else if (ts.isTypeAliasDeclaration(stmt)) {
				nodesByName.set(stmt.name.text, stmt);
			} else if (ts.isEnumDeclaration(stmt)) {
				nodesByName.set(stmt.name.text, stmt);
			} else if (ts.isExportDeclaration(stmt)) {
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
		// a JS `<script module>`'s `@typedef`/`@callback` declares no statement:
		// its node is the tag, which also wins over a same-named const
		// (`selectDeclarationNode` documents the merged pair as the typedef)
		for (const symbol of virtualExports) {
			if (strayTypedefNames.has(symbol.name)) continue;
			const node = selectDeclarationNode(symbol);
			if (node && isVirtualTypedefTag(node, virtualTsSource)) {
				nodesByName.set(symbol.name, node);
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
				diagnosticFile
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

	// Determine acceptsChildren via three paths, cheapest first:
	// Path A: children found in props type (from extractPropsViaChecker, before external-property filtering)
	// Path B: implicit children usage in template (for components without $props() children declaration)
	// Path C: a legacy component's default slot (a runes component's `<slot />` is ignored)
	const acceptsChildren =
		propsAcceptsChildren ||
		// Path B: scan virtual source for __sveltets_2_ensureSnippet(children pattern
		virtualFile.content.includes('__sveltets_2_ensureSnippet(children') ||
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
		virtualTsSource,
		virtualFile.sourceMap
	);

	// The custom properties read, found at transform, with the doc comment's
	// `@cssprop` tags merged in; the problem and unread tags report here, each
	// query, like the other per-component warnings
	const css = virtualFile.css ?? analyzeComponentCss(sourceFile.content);
	const csspropTags = componentTsdoc?.tsdoc.cssProperties ?? [];
	// the winning doc comment's range in the original source, where its tags sit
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
