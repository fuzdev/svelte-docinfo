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

	// a direct caller can pass backslashes, and the virtual maps are keyed by POSIX paths
	const posixId = toPosixPath(sourceFile.id);
	const diagnostics: Array<Diagnostic> = [];
	// The first of the component's own script tags with a valued `lang` decides, and only `ts`
	// counts. Reading the located tags keeps a `lang="ts"` in the markup, or on a nested `<script>`,
	// from making a JS component TS and losing its JSDoc prop types.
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
	ts.createSourceFile(
		'script.ts',
		scriptContent,
		{
			languageVersion: ts.ScriptTarget.Latest,
			// a script is a module even without an import or export, so a top-level `await` is an operator
			setExternalModuleIndicator: (file) => {
				(file as { externalModuleIndicator?: true }).externalModuleIndicator = true;
			}
		},
		true,
		ts.ScriptKind.TS
	);

/**
 * Report the first syntax error in a script as `script_parse_failed`. The transform doesn't fail on
 * one, since svelte2tsx parses scripts with TypeScript, which recovers.
 */
const reportScriptError = (
	tag: SvelteScriptTag,
	script: ts.SourceFile,
	svelteSource: string,
	diagnosticFile: string,
	diagnostics: Array<Diagnostic>
): void => {
	// not in TypeScript's public types, where only a program gives syntax errors
	const [error] =
		(script as { parseDiagnostics?: Array<ts.DiagnosticWithLocation> }).parseDiagnostics ?? [];
	if (!error) return;
	const offset = tag.start + error.start;
	diagnostics.push({
		kind: 'script_parse_failed',
		file: diagnosticFile,
		line: lineOfOffset(svelteSource, offset),
		column: offset - svelteSource.lastIndexOf('\n', offset - 1),
		message: `Syntax error in <script${isModuleScript(tag.attributes) ? ' module' : ''}>: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`,
		severity: 'warning'
	});
};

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
 * The module comment that a component has in HTML: the first `<!-- … -->` that `hasModuleTag`
 * accepts, parsed as a script's is (`parseModuleComment`). One that holds nothing but the tag is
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
 * svelte2tsx picks by a looser rule (`svelte2tsxComponentComment`).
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
 * on its line is kept, and a tag that starts it counts, as `@nodocs` would. `undefined` when the
 * comment documents nothing.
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
	/** The JSDoc's offsets in the virtual, for `script`. */
	range?: TextRange;
}

type TextRange = [start: number, end: number];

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
		const found = findInstanceTsdoc(renderBody, sourceFile);
		if (found) return found;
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
 * A JSDoc just above an import is missed, since svelte2tsx moves it out of `$$render` with the
 * import.
 */
const findInstanceTsdoc = (
	renderBody: ts.Block,
	sourceFile: ts.SourceFile
): ComponentTsdoc | undefined => {
	const { statements } = renderBody;
	const anchorIndex = statements.findIndex(isPropsDeclaration);
	if (anchorIndex === -1) return undefined;
	for (let i = 0; i <= anchorIndex; i++) {
		const statement = statements[i]!;
		const found = ts.isVariableStatement(statement)
			? findComponentTsdoc(statement, sourceFile)
			: undefined;
		if (found) return found;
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
 * A JS component can lose its description. Of several JSDoc blocks in a row, only the last can give
 * it, so one above the block with the type is lost. And svelte2tsx can turn a block with an object
 * type, `@type {{…}}`, into a typedef, which takes the description.
 *
 * A typedef's block is read here, unlike on other declarations. A typedef in the instance script is
 * documented nowhere, so the prose of its block is taken as the component's.
 */
const findComponentTsdoc = (
	statement: ts.VariableStatement,
	sourceFile: ts.SourceFile
): ComponentTsdoc | undefined => {
	for (const node of [statement, ...statement.declarationList.declarations]) {
		const tsdoc = parseComment(node, sourceFile, false);
		if (!tsdoc || !hasDocContent(tsdoc)) continue;
		// a declaration's blocks include its statement's, which documents nothing here
		const blocks = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
		return {
			tsdoc,
			source: 'script',
			range: blocks.length
				? [Math.min(...blocks.map((b) => b.pos)), Math.max(...blocks.map((b) => b.end))]
				: undefined
		};
	}
	return undefined;
};

/**
 * Map a range of a virtual to the original `.svelte` source. `undefined` when nothing maps it, or
 * when the text there isn't the same.
 */
const mapVirtualRange = (
	[start, end]: TextRange,
	virtualSource: ts.SourceFile,
	svelteSource: string,
	sourceMap: SourceMap | null
): TextRange | undefined => {
	if (!sourceMap) return undefined;
	const { line, character } = virtualSource.getLineAndCharacterOfPosition(start);
	const mapped = mapSourcePosition(sourceMap, line + 1, character);
	if (!mapped) return undefined;
	let offset = 0;
	for (let i = 1; i < mapped.line; i++) offset = svelteSource.indexOf('\n', offset) + 1;
	offset += mapped.column - 1;
	return svelteSource.startsWith(virtualSource.text.slice(start, end), offset)
		? [offset, offset + end - start]
		: undefined;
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

					// `$bindable()` and `$bindable(undefined)` give no default
					const unwrapped = unwrapExpression(element.initializer);
					if (ts.isCallExpression(unwrapped)) {
						const expr = unwrapped.expression;
						if (ts.isIdentifier(expr) && expr.text === SVELTE2TSX_IDENTIFIERS.BINDABLE_RUNE) {
							bindableProps.add(propName);
							if (unwrapped.arguments.length > 0) {
								const arg = unwrapped.arguments[0]!;
								if (!(ts.isIdentifier(arg) && arg.text === 'undefined')) {
									propsDefaults.set(propName, arg.getText());
								}
							}
							continue;
						}
					}

					// Skip explicit undefined (same semantic as no default)
					if (ts.isIdentifier(element.initializer) && element.initializer.text === 'undefined') {
						continue;
					}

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
 * Whether a return type is an exported snippet's. It takes the text that `checker.typeToString`
 * prints with its default flags (`FunctionDeclarationJson.returnType`), which expands the
 * `ReturnType<import('svelte').Snippet>` that svelte2tsx writes. The unexpanded text doesn't match.
 * A function that an author annotates with that type matches too.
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
 * optional parameter prints without the `| undefined` that the checker would add. No parameters
 * give `Snippet<[]>`.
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
 * counts, and so does a variable that `isScriptChildren` accepts.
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

/** Whether a type is the checker's error type, which also prints as `any` or as the missing name. */
const isErrorType = (type: ts.Type): boolean =>
	(type as { intrinsicName?: string }).intrinsicName === 'error';

/**
 * Whether an error type stands for a class, an enum, or an enum's member of the component's script.
 * svelte2tsx can move an interface or alias out of its render function, and leaves the classes and
 * enums inside, so such a name doesn't resolve where the interface now is. On its own the type still
 * prints right. In a union, an optional prop's included, or an intersection, it is lost as `any`, and
 * this is `false`.
 *
 * TODO: this is also `true` for `B['x']` and `Partial<B>` of a class `B`, which print as `B`
 *
 * @param node - a node inside the render function
 */
const isScriptClassOrEnum = (type: ts.Type, node: ts.Node, checker: ts.TypeChecker): boolean => {
	const names: Array<string> = [];
	// a dotted name (`Enum.Member`) is a chain of parents
	let unresolved: (ts.Symbol & { parent?: ts.Symbol }) | undefined = type.aliasSymbol;
	for (; unresolved; unresolved = unresolved.parent) names.unshift(unresolved.name);
	const [first, ...members] = names;
	let symbol = checker
		.getSymbolsInScope(node, ts.SymbolFlags.Class | ts.SymbolFlags.Enum)
		.find((s) => s.name === first);
	for (const member of members) symbol = symbol?.exports?.get(ts.escapeLeadingUnderscores(member));
	// a class's static members are in its `exports` too, and aren't types
	return symbol !== undefined && (symbol.flags & ts.SymbolFlags.Type) !== 0;
};

/**
 * Whether a written type has a name in it that doesn't resolve, at any depth, including in the
 * project's own aliases and interfaces that it names. The types of members don't count, since a
 * missing one leaves the member in place.
 */
const hasUnresolvedName = (written: ts.Node, ctx: ExtractContext): boolean => {
	const { checker } = ctx;
	const visited = new Set<ts.Node>();
	const visit = (node: ts.Node): boolean => {
		if (visited.has(node) || ts.isTypeElement(node) || ts.isJSDocPropertyTag(node)) return false;
		visited.add(node);
		if (ts.isTypeNode(node) && isErrorType(checker.getTypeFromTypeNode(node))) return true;
		const name = ts.isTypeReferenceNode(node)
			? node.typeName
			: ts.isExpressionWithTypeArguments(node)
				? node.expression
				: ts.isImportTypeNode(node)
					? node.qualifier
					: undefined;
		if (name) {
			let symbol = checker.getSymbolAtLocation(name);
			if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
			for (const declaration of symbol?.declarations ?? []) {
				if (
					(ts.isTypeAliasDeclaration(declaration) ||
						ts.isInterfaceDeclaration(declaration) ||
						ts.isJSDocTypedefTag(declaration)) &&
					!ctx.isExternalFile(declaration.getSourceFile()) &&
					visit(declaration)
				) {
					return true;
				}
			}
		}
		return ts.forEachChild(node, visit) ?? false;
	};
	return visit(written);
};

/**
 * Whether a props type is taken to have lost its props to a name that doesn't resolve: it is the
 * error type, or, as with `Omit<Missing, 'a'>`, it has no props and `hasUnresolvedName` finds one.
 *
 * @param isProp - which of the type's properties are props. All are when absent
 */
const isUnresolvedPropsType = (
	type: ts.Type,
	node: ts.Node,
	ctx: ExtractContext,
	isProp: (name: string) => boolean = () => true
): boolean =>
	isErrorType(type) ||
	(!ctx.checker.getPropertiesOfType(type).some((p) => isProp(p.name)) &&
		hasUnresolvedName(node, ctx));

/** How much of a `$props()` type a diagnostic quotes, in characters. An inline one can run to thousands. */
const PROPS_TYPE_TEXT_MAX = 80;

/**
 * The props anchor of a component with a `$props()` declaration. It is `undefined` when the
 * declaration has no type, such as an undestructured `let props = $props()`, or when the checker
 * throws on the type.
 *
 * A type that the checker throws on is reported as `svelte_prop_failed`, and so is one that has no
 * properties to read because a name in it doesn't resolve. An `any` that the author wrote isn't.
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
	let unresolved = false;
	try {
		// not `getTypeAtLocation`, which gives an error type for JSDoc-only syntax (`*`, `!Props`)
		type = ctx.checker.getTypeFromTypeNode(typeNode);
		unresolved = isUnresolvedPropsType(type, typeNode, ctx);
	} catch (_) {
		// reported below when there is no type
	}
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
 * When the render mode or the `props` value isn't recognized, or the author's `$$Props` has no props
 * because a name in it doesn't resolve, no prop is documented, and each exported one is reported as
 * `svelte_prop_failed`.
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
	const reportProps = (reason: string): void => {
		for (const prop of props) {
			ctx.diagnostics.push({
				kind: 'svelte_prop_failed',
				file: diagnosticFile,
				line: lineOfOffset(svelteSource, instanceScript.tag.start + prop.pos),
				message: `Failed to extract prop "${prop.name}" in ${componentName}: ${reason}`,
				severity: 'warning',
				componentName,
				propName: prop.name
			});
		}
	};
	if (!legacyAnchor) {
		reportProps(
			'the svelte2tsx output has no recognized props type for its legacy export let syntax. svelte2tsx may not have read the instance script, or its version may be incompatible.'
		);
		return undefined;
	}
	if (legacyAnchor.kind === 'authored') {
		let unresolved = false;
		try {
			unresolved = isUnresolvedPropsType(
				legacyAnchor.type,
				legacyAnchor.node,
				ctx,
				(name) => !accessors.has(name)
			);
		} catch (_) {
			// the props are read as usual
		}
		if (unresolved) {
			reportProps(
				'the checker could not resolve $$Props. A name in it may not exist, or its import may not resolve.'
			);
		}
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
 * A prop whose type the checker throws on is usually typed `any`, with a `svelte_prop_failed`
 * warning. One whose type doesn't resolve, such as a missing import, gets the warning too, and is
 * typed as the checker prints it. A type with a missing name inside it (`Missing[]`) gets none, and
 * neither does a required prop written as just a class or enum of the script, as in `{b: B}`
 * (`isScriptClassOrEnum`).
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

	// on the unfiltered props type, so that a package type's `children` counts
	const acceptsChildren = detectChildrenSnippet(
		propsType,
		propsTypeNode,
		ctx,
		componentName,
		diagnosticFile
	);

	// No `hasExtractableProperties` gate, unlike the type-alias path, so that a union of package
	// types (`HTMLButtonAttributes | HTMLAnchorAttributes`) still gets `externalTypes`.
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

	// The declaration that represents a prop is the one in the component's own file, when there is
	// one. In `HTMLAttributes<HTMLElement> & {onclick?: …}` the symbol merges both declarations, and
	// the package's would give the wrong order, doc, annotation scope, and position.
	//
	// Props are sorted by file path, then position, since `getPropertiesOfType` doesn't keep source
	// order. One without a declaration goes last, by name.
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
	// then the admitted external props, in `scriptNames` order
	const scriptOrder = new Map(anchor.scriptNames.map((name, i) => [name, i]));
	const admittedInOrder = admitted.sort(
		(a, b) => scriptOrder.get(a.name)! - scriptOrder.get(b.name)!
	);
	let orderedProperties = [...sortedProperties, ...admittedInOrder];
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

		let typeString = 'any';
		let typeInfo: TypeJson | undefined;
		let callableParams: Array<ParameterJsonInput> | undefined;
		let callbackReturn: SignatureReturnTarget | undefined;
		const reportProp = (message: string): void => {
			// a prop declared outside the virtual, as in an imported props type, has no position here
			let position: { line: number; column: number } | undefined;
			if (propDecl) {
				const propSource = propDecl.getSourceFile();
				if (propSource.fileName === virtualSource.fileName) {
					position = mapVirtualPosition(propDecl, propSource, sourceMap);
				}
			}
			diagnostics.push({
				kind: 'svelte_prop_failed',
				file: diagnosticFile,
				line: position?.line,
				column: position?.column,
				message,
				severity: 'warning',
				componentName,
				propName: prop.name
			});
		};
		try {
			const propType = checker.getTypeOfSymbolAtLocation(prop, propsTypeNode);
			if (
				isErrorType(propType) &&
				!(
					propDecl?.getSourceFile() === ownFile &&
					isScriptClassOrEnum(propType, propsTypeNode, checker)
				)
			) {
				reportProp(
					`The checker could not resolve the type of prop "${prop.name}" in ${componentName}. A name in it may not exist, or its import may not resolve.`
				);
			}
			// a legacy JS prop made optional by its initializer is stripped the same way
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

			// without `null` and `undefined`, since a union around the `Snippet` hides its type arguments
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
			reportProp(
				`Failed to resolve type for prop "${prop.name}" in ${componentName}, falling back to 'any': ${toErrorMessage(err)}`
			);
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
 * The component's own declaration comes first (`ComponentDeclarationJson`). The exports follow,
 * read from the virtual as a TypeScript module's are (`analyzeExports`), without what svelte2tsx
 * generates. An exported snippet becomes a `'snippet'`. Their lines are mapped back to the original
 * source.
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
		const name = d.declaration.name;
		if (name === undefined || isSvelte2tsxGeneratedExport(name)) continue;
		if (strayTypedefNames.has(name)) continue;

		reclassifySnippetDeclaration(d.declaration);

		moduleDeclarations.push(d);
	}

	// 2b. Remap source lines for module-level exports using source map.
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
	const moduleScript = scriptTags.find((tag) => isModuleScript(tag.attributes));
	const moduleScriptSource = moduleScript ? parseScriptContent(moduleScript.content) : undefined;
	for (const [tag, script] of [
		[moduleScript, moduleScriptSource],
		[instanceScript, instanceScriptSource]
	] as const) {
		if (tag && script) {
			reportScriptError(tag, script, sourceFile.content, diagnosticFile, diagnostics);
		}
	}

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
	// the range to look for the tags in: the HTML comment or the JSDoc, or the whole
	// instance script when the JSDoc can't be mapped, as without a source map
	const jsdocRange =
		componentTsdoc?.range &&
		mapVirtualRange(
			componentTsdoc.range,
			virtualTsSource,
			sourceFile.content,
			virtualFile.sourceMap
		);
	const [docStart, docEnd] =
		componentTsdoc?.source === 'script'
			? (jsdocRange ??
				(instanceScript
					? [instanceScript.start, instanceScript.start + instanceScript.content.length]
					: [0, 0]))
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
	const scriptModuleComment = moduleScriptSource
		? extractModuleComment(moduleScriptSource)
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

	// only the component's, since `analyzeExports` resolved the module declarations'
	applyThrowsTypeInfo([componentDecl], ctx);
	// 5. The component first, then the `<script module>` exports. `@nodocs` is read from the doc
	// comment that won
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
