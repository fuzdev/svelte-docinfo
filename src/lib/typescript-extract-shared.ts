/**
 * What the extractors of declarations share: the context of a pass, the choice of the declaration
 * and kind that document a symbol, the reading of signatures and properties, and the filtering of
 * external and private members.
 *
 * @internal
 *
 * @module
 */

import ts from 'typescript';

import type {
	GenericParamJsonInput,
	GenericParamModifier,
	ReturnPredicateJsonInput,
	ThrowsJsonInput,
	DeclarationKind,
	DeclarationModifier,
	MemberKind,
	ParameterJson,
	OverloadJsonInput,
	Reactivity,
	TypeJson
} from './types.ts';
import type { DeclarationJsonBuild, MemberJsonBuild } from './declaration-build.ts';
import { type Diagnostic, type MisplacedTagDiagnostic } from './diagnostics.ts';
import { toErrorMessage } from './error.ts';
import {
	SVELTE_COMPONENT_ALIAS_SUFFIX,
	SVELTE_VIRTUAL_SUFFIX,
	stripVirtualSuffix
} from './source.ts';
import {
	applyToDeclaration,
	firstJSDocOverloadSignature,
	functionInitializer,
	jsdocOverloadSignatures,
	hasDocContent,
	isArrayPatternParamTag,
	jsdocParamTagDefault,
	paramTagName,
	parseComment,
	parseHiddenJSDocImplementationComment,
	readParameterTags,
	readTags,
	throwsTypeNodes,
	type TsdocParsedComment
} from './tsdoc.ts';
import {
	isTypeAliasLike,
	resolveWrittenTypeInfo,
	specifierExportedName,
	optionalWideningTarget,
	writtenReturnTypeNode,
	writtenTypeAnnotation,
	resolveTypeInfo,
	isJavaScriptNode,
	typeAliasTypeNode,
	typeAliasTypeParameters,
	registerExactOptionalChecker,
	type AliasRegistry
} from './typescript-extract-type-json.ts';
import { createIsExternalFile, type IsExternalFile } from './typescript-program.ts';
import { isSource, type ModuleSourceOptions } from './source-config.ts';

/**
 * What one pass over a module hands to the extractors. A field belongs here when it is constant for
 * the pass and several extractors read it. What varies by declaration (its nodes, symbol, and
 * parsed TSDoc) is passed beside it.
 *
 * `createExtractContext` builds it.
 */
export interface ExtractContext {
	checker: ts.TypeChecker;
	/** Accumulator for non-fatal issues — mutated via `Array.push` throughout the pass. */
	diagnostics: Array<Diagnostic>;
	/** Whether a file is external to the project, as `createIsExternalFile` defines it. */
	isExternalFile: IsExternalFile;
	/**
	 * The analyzed modules' exported aliases that TypeScript forgets, by type identity
	 * (`buildAliasRegistry`). When `undefined`, such a name is recovered only from a written
	 * annotation.
	 */
	aliasRegistry: AliasRegistry | undefined;
	/**
	 * The `exactOptionalPropertyTypes` option of the program, not of its tsconfig, so that a
	 * session's override counts. `optionalWidened` says what it decides.
	 */
	exactOptionalPropertyTypes: boolean;
	/** Whether a file emits a module this pass (see `IsEmittedFile`). */
	isEmittedFile: IsEmittedFile;
	/** What the pass can see of a `.svelte` file (see `SvelteFileStatus`). */
	svelteFileStatus: (file: string) => SvelteFileStatus;
}

/**
 * What a pass can see of the `.svelte` file at an absolute POSIX path, which decides how a relative
 * re-export of it reads:
 *
 * - `'virtual'`: the program has its svelte2tsx virtual, so it resolves like any module
 * - `'virtualless'`: the file exists, in memory or on disk, and has no virtual, because its
 *   transform failed or it was never supplied
 * - `'missing'`: there is neither, as for a mistyped specifier
 *
 * It is asked by path, since resolution can't tell (`virtuallessSvelteReExport` in
 * `typescript-exports.ts`).
 */
export type SvelteFileStatus = 'virtual' | 'virtualless' | 'missing';

/** Whether a path exists for an analysis pass — owned in-memory content or disk. */
export type FileExists = (file: string) => boolean;

/**
 * Whether the file at an absolute POSIX path emits a module in this pass. A re-export of something
 * from such a file links to its module. From any other project file, it is documented where it is
 * re-exported, since a link would point at a module the output lacks.
 *
 * This isn't `isSource`. A file can pass that and emit nothing because it isn't one of the analyzed
 * inputs, such as a source file that `package.json` `exports` leaves out.
 */
export type IsEmittedFile = (file: string) => boolean;

/**
 * Build the `ExtractContext` of a pass over one module.
 *
 * Give it the same `options` as the rest of the pass, since `analyzeExports` derives its own check
 * for external paths from them, and the two must agree.
 *
 * Under `exactOptionalPropertyTypes` it also registers the checker with the printer of `TypeJson`
 * text (`registerExactOptionalChecker`), which a context built by hand doesn't do.
 *
 * @param isEmittedFile - defaults to `isSource`, for a caller that has no set of inputs to answer
 *   from
 * @param fileExists - defaults to the disk, which misses a file that is only in memory
 */
export const createExtractContext = (
	program: ts.Program,
	checker: ts.TypeChecker,
	options: ModuleSourceOptions,
	diagnostics: Array<Diagnostic>,
	aliasRegistry: AliasRegistry | undefined,
	isEmittedFile: IsEmittedFile = (file) => isSource(file, options),
	fileExists: FileExists = ts.sys.fileExists
): ExtractContext => {
	const exactOptionalPropertyTypes = !!program.getCompilerOptions().exactOptionalPropertyTypes;
	if (exactOptionalPropertyTypes) registerExactOptionalChecker(checker);
	return {
		checker,
		diagnostics,
		isExternalFile: createIsExternalFile(options),
		aliasRegistry,
		exactOptionalPropertyTypes,
		isEmittedFile,
		svelteFileStatus: (file) =>
			program.getSourceFile(file + SVELTE_VIRTUAL_SUFFIX)
				? 'virtual'
				: fileExists(file)
					? 'virtualless'
					: 'missing'
	};
};

/**
 * Whether the checker added an `undefined` to an optional property's type, which the output then
 * strips. Under `exactOptionalPropertyTypes` it adds none. An `undefined` there is the author's
 * own, and `x?: T | undefined` is a different type from `x?: T`.
 *
 * This is for the types of properties only. Optional parameters and tuple elements get an
 * `undefined` under either setting, so for those the strip takes `optional` itself.
 */
export const optionalWidened = (ctx: ExtractContext, optional: boolean): boolean =>
	optional && !ctx.exactOptionalPropertyTypes;

/**
 * Whether any of a symbol's declarations is in `fileName`, a path without the virtual suffix. A
 * merged symbol can have declarations in several files, in an order that depends on binding, so
 * checking only one could miss the local one. A symbol with no declarations counts as declared
 * here.
 */
export const isDeclaredInFile = (symbol: ts.Symbol, fileName: string): boolean => {
	const decls = symbol.declarations;
	if (!decls?.length) return true;
	return decls.some((d) => stripVirtualSuffix(d.getSourceFile().fileName) === fileName);
};

/**
 * The export in `sourceFile` that an export symbol comes from: its `ExportSpecifier`, or the
 * `NamespaceExport` of `export * as ns`, and the `ExportDeclaration` around it. For
 * `export default x`, both are the `ExportAssignment`.
 *
 * It is `undefined` for a symbol that its own declaration exports (`export const a`). It is also
 * `undefined` when the symbol's first declaration is in another file, as a merged symbol's can be,
 * since the JSDoc and position there are that file's.
 */
export const getLocalExportStatement = (
	exportSymbol: ts.Symbol,
	sourceFile: ts.SourceFile
):
	| { node: ts.ExportSpecifier | ts.NamespaceExport; statement: ts.ExportDeclaration }
	| { node: ts.ExportAssignment; statement: ts.ExportAssignment }
	| undefined => {
	const node = exportSymbol.declarations?.[0];
	if (!node) return undefined;
	if (ts.isExportAssignment(node)) {
		if (node.getSourceFile() !== sourceFile) return undefined;
		return { node, statement: node };
	}
	if (ts.isExportSpecifier(node)) {
		const statement = node.parent.parent;
		if (statement.getSourceFile() !== sourceFile) return undefined;
		return { node, statement };
	}
	if (ts.isNamespaceExport(node)) {
		const statement = node.parent;
		if (statement.getSourceFile() !== sourceFile) return undefined;
		return { node, statement };
	}
	return undefined;
};

/**
 * The kind a symbol documents as. A variable initialized with an arrow function or function
 * expression is a `'function'`. In JS, a `@typedef` or `@callback` is a `'type'` and an `@enum`
 * const an `'enum'`. A standalone `namespace A {}` falls through to `'variable'`.
 *
 * For a symbol that merges several meanings the order of the flag checks decides.
 * `selectDeclarationNode` repeats that order, so the two change together.
 *
 * A namespace re-export (`export * as ns from './x'`) has to be caught before this
 * (`classifyNamespaceReExport` in `typescript-exports.ts`). Here it would be a `'variable'`.
 */
export const inferDeclarationKind = (symbol: ts.Symbol, node: ts.Node): DeclarationKind => {
	if (symbol.flags & ts.SymbolFlags.Class) return 'class';
	if (symbol.flags & ts.SymbolFlags.Function) return 'function';
	if (symbol.flags & ts.SymbolFlags.Interface) return 'interface';
	if (isJSDocEnumSymbol(symbol)) return 'enum';
	if (symbol.flags & ts.SymbolFlags.TypeAlias) return 'type';
	if (symbol.flags & ts.SymbolFlags.Enum) return 'enum';
	if (symbol.flags & ts.SymbolFlags.ConstEnum) return 'enum';

	if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))
		return 'function';
	if (ts.isClassDeclaration(node)) return 'class';
	if (ts.isInterfaceDeclaration(node)) return 'interface';
	if (isTypeAliasLike(node)) return 'type';
	if (ts.isEnumDeclaration(node)) return 'enum';
	if (ts.isVariableDeclaration(node)) return functionInitializer(node) ? 'function' : 'variable';

	return 'variable';
};

/**
 * Whether a symbol is a JS `@enum` const. The checker reads the tag as a type alias merged with the
 * const.
 */
export const isJSDocEnumSymbol = (symbol: ts.Symbol): boolean =>
	!!(symbol.flags & ts.SymbolFlags.TypeAlias) && !!symbol.declarations?.some(ts.isJSDocEnumTag);

/**
 * The declaration that documents a symbol, of the kind `inferDeclarationKind` gives.
 *
 * When a name is both a type and a value, like a schema and its type (`const Foo` beside
 * `type Foo`, or beside a JS `@typedef`), it is the type's, since the type is what a reader looks
 * up. The value's own type then isn't in the output. A class or a function is the exception: it
 * wins over the type merged with it.
 *
 * Of several merged `interface` blocks it is the first. For a JS `@enum` it is the const, which
 * holds the members. It is `undefined` for a symbol with no declarations.
 */
export const selectDeclarationNode = (symbol: ts.Symbol): ts.Declaration | undefined => {
	// Class/Function flags win in inferDeclarationKind, so only a flag set
	// resolving type-space redirects selection
	if (!(symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Function))) {
		let matches: ((node: ts.Node) => boolean) | undefined;
		if (symbol.flags & ts.SymbolFlags.Interface) {
			matches = ts.isInterfaceDeclaration;
		} else if (symbol.flags & ts.SymbolFlags.TypeAlias && !isJSDocEnumSymbol(symbol)) {
			matches = isTypeAliasLike;
		} else if (symbol.flags & (ts.SymbolFlags.Enum | ts.SymbolFlags.ConstEnum)) {
			matches = ts.isEnumDeclaration;
		}
		const typeNode = matches && symbol.declarations?.find(matches);
		if (typeNode) return typeNode;
	}
	return symbol.valueDeclaration ?? symbol.declarations?.[0];
};

/**
 * Whether a `@typedef` or `@callback` tag comes from a component's HTML `@component` comment.
 * svelte2tsx copies that comment as JSDoc onto the component const it generates
 * (`<Name>__SvelteComponent_`, or `$$Component` when it gets no filename), where the tag declares a
 * type that no script wrote.
 *
 * The tag is recognized by that place alone. If svelte2tsx moves the copy, these typedefs are
 * documented again.
 */
const isStrayComponentTypedefTag = (node: ts.Node): boolean => {
	if (!ts.isJSDocTypedefTag(node) && !ts.isJSDocCallbackTag(node)) return false;
	const host = node.parent.parent;
	return (
		ts.isVariableStatement(host) &&
		host.declarationList.declarations.some(
			(d) =>
				ts.isIdentifier(d.name) &&
				(d.name.text.endsWith(SVELTE_COMPONENT_ALIAS_SUFFIX) || d.name.text === '$$Component')
		)
	);
};

/**
 * Whether an export of a Svelte virtual is declared only by typedefs in the component's HTML
 * comment, so that it documents nothing. A name that a `<script module>` declares too isn't stray.
 */
export const isStrayComponentTypedef = (symbol: ts.Symbol): boolean =>
	!!symbol.declarations?.length && symbol.declarations.every(isStrayComponentTypedefTag);

/** Separator the TypeScript printer emits before a top-level `undefined` union member. */
const UNDEFINED_UNION_SUFFIX = ' | undefined';

/**
 * A type as the checker prints it, without the `undefined` that an optional position adds.
 * `optionalWideningTarget` decides what is stripped, here and in the `TypeJson` tree.
 *
 * Only the top level is stripped, so an `undefined` the checker adds inside, as to a nested
 * `{ c?: boolean }`, stays.
 *
 * @param optional - for a property, what `optionalWidened` returns
 */
export const getTypeSignature = (
	type: ts.Type,
	checker: ts.TypeChecker,
	optional: boolean
): string => {
	const { target, dropUndefined } = optionalWideningTarget(type, checker, optional);
	const printed = checker.typeToString(target);
	// a union with a `null` is printed whole and trimmed, since joining its printed members would drop
	// the alias and a function's parentheses. Without `strictNullChecks` there is nothing to trim
	return dropUndefined && printed.endsWith(UNDEFINED_UNION_SUFFIX)
		? printed.slice(0, -UNDEFINED_UNION_SUFFIX.length)
		: printed;
};

/**
 * The type to ask for call signatures at an optional position. A union with `undefined` has none,
 * so `fn?: () => void` reads as a function only without it.
 *
 * Pass whether the position is optional, not what `optionalWidened` returns. A written
 * `fn?: (() => void) | undefined` is callable too, since `optional` in the output already covers
 * the `undefined`.
 *
 * A union with a `null` comes back whole, so `fn?: (() => void) | null` isn't callable. Neither is
 * a required `fn: (() => void) | undefined`.
 */
export const getNonOptionalType = (
	type: ts.Type,
	checker: ts.TypeChecker,
	optional: boolean
): ts.Type => optionalWideningTarget(type, checker, optional).target;

/**
 * A signature's parameters, described by their `@param` tags. A declared `this` isn't one of them
 * (`applyReturnType`).
 *
 * `validateParamKeys` needs these same objects, not copies, since the tag that documents a
 * destructured parameter is recorded against the object (`paramDocNames`).
 *
 * @param tsdocParams - the `@param` texts by name, dotted names included
 *   (`TsdocParsedComment.params`)
 */
export const extractSignatureParameters = (
	sig: ts.Signature,
	ctx: ExtractContext,
	tsdocParams: Record<string, string> | undefined
): Array<ParameterJson> => {
	const { checker, aliasRegistry } = ctx;
	return sig.parameters.map((param) => {
		const paramDecl = param.valueDeclaration;
		// a `@callback`'s or an `@overload`'s parameters are declared by its
		// `@param` tags, which read like the `@param` tags of a JS function's
		// parameters: `{...T}` is the rest form, and a bracket or `{T=}` makes
		// the tag omittable
		const paramTag = paramDecl && isSignatureParameterTag(paramDecl) ? paramDecl : undefined;
		const rest = paramTag
			? !!paramTag.typeExpression && ts.isJSDocVariadicType(paramTag.typeExpression.type)
			: !!(paramDecl && ts.isParameter(paramDecl) && paramDecl.dotDotDotToken);
		// whether a caller may omit the argument, the checker's own reading: a `?`,
		// an initializer with no required parameter after it, and in JS a
		// bracketed `@param {T} [b]` or `@param {T=} b`; never a rest parameter,
		// which the checker reads as optional under a bracketed `@param [rest]`.
		// The checker's `isOptionalParameter` takes a `@param` tag too, though
		// its public signature names only `ParameterDeclaration`
		const optional =
			!rest &&
			!!(
				paramDecl &&
				(ts.isParameter(paramDecl) || paramTag) &&
				checker.isOptionalParameter(paramDecl as ts.ParameterDeclaration)
			);

		// An optional parameter is widened to include `undefined` like an optional
		// property, and is stripped the same way so `optional` carries it alone.
		// An initializer isn't widened, so there the strip removes only an
		// `undefined` the type already holds (written `b: T | undefined = x`, or
		// inferred, `b = this.maybe`): passing it and omitting the argument both
		// run the default.
		let typeString = 'unknown';
		let typeInfo: TypeJson | undefined;
		if (paramDecl) {
			const paramType = checker.getTypeOfSymbolAtLocation(param, paramDecl);
			typeString = getTypeSignature(paramType, checker, optional);
			// a `@callback` parameter's written type is part of the alias's own
			// right-hand side, like a property tag's, and an `@overload`
			// parameter's is its signature's annotation
			const annotation = ts.isParameter(paramDecl)
				? writtenTypeAnnotation(paramDecl)
				: paramTag && writtenTypeAnnotation(paramTag);
			typeInfo = resolveTypeInfo(paramType, checker, aliasRegistry, optional, {
				writtenNode: annotation
			});
		} else {
			const paramType = checker.getDeclaredTypeOfSymbol(param);
			typeString = checker.typeToString(paramType);
			typeInfo = resolveTypeInfo(paramType, checker, aliasRegistry, false);
		}

		// Get TSDoc description for this parameter. A destructured one has only
		// the positional name `__0`, so its tag is the one TS matches by position.
		// A JSDoc function type's parameter (`function(string)`) has no name node
		const pattern =
			paramDecl &&
			ts.isParameter(paramDecl) &&
			(paramDecl.name as ts.BindingName | undefined) &&
			!ts.isIdentifier(paramDecl.name)
				? paramDecl.name
				: undefined;
		const isArrayBinding = !!pattern && ts.isArrayBindingPattern(pattern);
		const docTag = pattern && destructuredParamTag(paramDecl as ts.ParameterDeclaration);
		const docName = pattern ? docTag && paramTagName(docTag) : param.name;
		const description = docName === undefined ? undefined : tsdocParams?.[docName];

		// Collect dotted `@param obj.prop` descriptions for object/destructured
		// parameters, keyed by the sub-path relative to this parameter
		// (`obj.prop` → `prop`, `obj.a.b` → `a.b`, an array element's
		// `arr[].prop` → `[].prop`).
		let propertyDescriptions: Record<string, string> | undefined;
		if (tsdocParams && docName) {
			for (const [key, value] of Object.entries(tsdocParams)) {
				if (paramKeyRoot(key) === docName && key !== docName) {
					// Null-prototype map: the sub-path comes from source, and a plain object
					// would lose a `__proto__` key.
					const subPath = key.slice(docName.length).replace(/^\./, '');
					(propertyDescriptions ??= Object.create(null))[subPath] = value;
				}
			}
		}

		// the initializer's text, else the default a bracketed `@param [b=0]` writes
		// when the parameter is omittable (a bracket on a required one is ignored).
		// Only identifier-named tags count: TS matches a binding-pattern parameter's
		// tags by position, counting some dotted tags as positions
		// (`destructuredParamTag`), so a dotted tag's default would land on the wrong parameter.
		let defaultValue: string | undefined;
		if (paramTag) {
			if (optional) defaultValue = jsdocParamTagDefault(paramTag);
		} else if (paramDecl && ts.isParameter(paramDecl)) {
			if (paramDecl.initializer) {
				defaultValue = paramDecl.initializer.getText();
			} else if (optional) {
				defaultValue = readParameterTags(paramDecl)
					.filter(
						(tag) => ts.isIdentifier(tag.name) && !(isArrayBinding && isArrayPatternParamTag(tag))
					)
					.map((tag) => jsdocParamTagDefault(tag))
					.find((value) => value !== undefined);
			}
		}

		const parameter: ParameterJson = {
			name: param.name,
			// a destructured parameter has no name but the positional one
			// TypeScript gives it, so its pattern rides beside that
			pattern: pattern && printBindingPattern(pattern),
			// the tag's name, unless it is bracketed over an array binding (`[a, b]`),
			// where it is an element's
			docName: docTag && !(docTag.isBracketed && isArrayBinding) ? docName : undefined,
			type: typeString,
			optional,
			rest,
			description,
			defaultValue,
			propertyDescriptions
		};
		if (typeInfo) parameter.typeInfo = typeInfo;
		if (docName !== undefined && docName !== param.name) paramDocNames.set(parameter, docName);
		return parameter;
	});
};

/**
 * The name of the `@param` tag that documents each destructured parameter, so that
 * `validateParamKeys` accepts it. The parameter's own `name` is the `__0` TypeScript gives it by
 * position.
 */
const paramDocNames: WeakMap<object, string> = new WeakMap();

/**
 * The `@param` tag that documents a destructured parameter. TypeScript matches it by position among
 * the comment's `@param` tags. A dotted tag counts as a position too, unless TypeScript nests it in
 * its parent's tag, as it does directly after a parent typed `{object}`. A dotted tag in the
 * parameter's position documents a property, so the result is then `undefined`.
 */
const destructuredParamTag = (
	paramDecl: ts.ParameterDeclaration
): ts.JSDocParameterTag | undefined => {
	const tag = readParameterTags(paramDecl)[0] ?? callablePropertyParamTag(paramDecl);
	return tag && ts.isIdentifier(tag.name) ? tag : undefined;
};

/**
 * The `@param` tag, matched by position, for a parameter of a function type that a property is
 * written with (`m: ({a}: O) => void`). The tags are the property's, since TypeScript gives the
 * function type no JSDoc of its own.
 */
const callablePropertyParamTag = (
	paramDecl: ts.ParameterDeclaration
): ts.JSDocParameterTag | undefined => {
	const signature = paramDecl.parent;
	if (!ts.isFunctionTypeNode(signature) && !ts.isConstructorTypeNode(signature)) return undefined;
	let owner: ts.Node = signature.parent;
	while (ts.isParenthesizedTypeNode(owner) || ts.isUnionTypeNode(owner)) owner = owner.parent;
	if (!ts.isPropertySignature(owner) && !ts.isPropertyDeclaration(owner)) return undefined;
	const tags = readTags(ts.getJSDocTags(owner)).filter(ts.isJSDocParameterTag);
	return tags[signature.parameters.indexOf(paramDecl)];
};

const bindingPatternPrinter = ts.createPrinter({ removeComments: true });

/**
 * A binding pattern on one line, defaults kept and comments dropped, however
 * the source lays it out. A string or template default that spans lines keeps
 * its line breaks.
 */
const printBindingPattern = (pattern: ts.BindingPattern): string => {
	const printed = bindingPatternPrinter.printNode(
		ts.EmitHint.Unspecified,
		pattern,
		pattern.getSourceFile()
	);
	// join the lines, leaving a string or template default's own line breaks
	// alone: the alternation consumes each literal whole, escapes included
	return printed.replace(
		/'(?:[^'\\]|\\[\s\S])*'|"(?:[^"\\]|\\[\s\S])*"|`(?:[^`\\]|\\[\s\S])*`|\s*\n\s*/g,
		(match) => (/^['"`]/.test(match) ? match : ' ')
	);
};

/**
 * Whether a declaration is a `@param` tag declaring a `@callback`'s or an
 * `@overload`'s parameter (its parent is the tag's `JSDocSignature`), rather
 * than documenting a function's own parameter.
 */
const isSignatureParameterTag = (node: ts.Node): node is ts.JSDocParameterTag => {
	if (!ts.isJSDocParameterTag(node)) return false;
	// typed as the enclosing `JSDoc`, but a signature's parameter tags sit under the signature
	const parent: ts.Node = node.parent;
	return ts.isJSDocSignature(parent);
};

/**
 * The parameter a `@param` key documents: the segment before the first `.`
 * or `[` (`obj.a.b` → `obj`, `arr[].prop` → `arr`), else the whole key.
 */
const paramKeyRoot = (key: string): string => {
	const end = key.search(/[.[]/);
	return end === -1 ? key : key.slice(0, end);
};

/**
 * Warn `unknown_param` for each `@param` that names no parameter, such as a typo or a leftover from
 * a rename. Its text is in no output, so nothing else would show it. A dotted name counts by its
 * first segment.
 *
 * @param declNode - where the warning points
 */
const validateParamKeys = (
	tsdocParams: Record<string, string> | undefined,
	parameters: ReadonlyArray<{ name: string }>,
	declNode: ts.Node,
	functionName: string,
	diagnostics: Array<Diagnostic>
): void => {
	if (!tsdocParams) return;
	const known = new Set(parameters.flatMap((p) => [p.name, paramDocNames.get(p) ?? p.name]));
	for (const key of Object.keys(tsdocParams)) {
		if (!known.has(key) && !known.has(paramKeyRoot(key))) {
			const loc = getNodeLocation(declNode);
			diagnostics.push({
				kind: 'unknown_param',
				file: loc.file,
				line: loc.line,
				column: loc.column,
				message: `@param "${key}" on "${functionName}" doesn't match any parameter (typo or stale doc?)`,
				severity: 'warning',
				paramName: key,
				functionName
			});
		}
	}
};

/**
 * The tags in an overload's comment that describe the whole function (see
 * `MisplacedTagDiagnostic`).
 */
const collectSymbolScopeTags = (
	tsdoc: TsdocParsedComment
): Array<MisplacedTagDiagnostic['tagName']> => {
	const found: Array<MisplacedTagDiagnostic['tagName']> = [];
	if (tsdoc.examples?.length) found.push('example');
	if (tsdoc.deprecatedMessage !== undefined) found.push('deprecated');
	if (tsdoc.internalMessage !== undefined) found.push('internal');
	if (tsdoc.since) found.push('since');
	if (tsdoc.seeAlso?.length) found.push('see');
	if (tsdoc.throws?.length) found.push('throws');
	if (tsdoc.mutates && Object.keys(tsdoc.mutates).length > 0) found.push('mutates');
	if (tsdoc.defaultValue !== undefined) found.push('default');
	if (tsdoc.nodocs) found.push('nodocs');
	return found;
};

/**
 * Set what a signature says beyond its parameters: its return type, its type predicate or
 * assertion, and its declared `this`. `returnDescription` comes from the docs, so it is left to the
 * caller.
 */
export const applyReturnType = (
	target: SignatureReturnTarget,
	sig: ts.Signature,
	ctx: ExtractContext
): void => {
	const { checker } = ctx;
	const returnType = checker.getReturnTypeOfSignature(sig);
	target.returnType = checker.typeToString(returnType);
	// a JSDoc signature's `type` is a return *tag*, not a TypeNode. A
	// `@callback`'s `@returns {T}` is part of the alias's own right-hand side,
	// and an `@overload`'s is its signature's annotation, so its written type
	// feeds recovery like a TypeScript function type's
	const decl = sig.declaration;
	const returnNode =
		decl && ts.isJSDocSignature(decl)
			? decl.type?.typeExpression?.type
			: decl && writtenReturnTypeNode(decl);
	const returnTypeInfo = resolveTypeInfo(returnType, checker, ctx.aliasRegistry, false, {
		writtenNode: returnNode
	});
	if (returnTypeInfo) target.returnTypeInfo = returnTypeInfo;

	// a type predicate or assertion, which the return type (`boolean`, `void`)
	// doesn't show. Its written type is the predicate node's own
	const predicate = checker.getTypePredicateOfSignature(sig);
	if (predicate) {
		const returnPredicate: ReturnPredicateJsonInput = {
			parameterName:
				predicate.kind === ts.TypePredicateKind.This ||
				predicate.kind === ts.TypePredicateKind.AssertsThis
					? 'this'
					: predicate.parameterName
		};
		if (
			predicate.kind === ts.TypePredicateKind.AssertsThis ||
			predicate.kind === ts.TypePredicateKind.AssertsIdentifier
		) {
			returnPredicate.asserts = true;
		}
		if (predicate.type) {
			returnPredicate.type = checker.typeToString(predicate.type);
			const typeInfo = resolveTypeInfo(predicate.type, checker, ctx.aliasRegistry, false, {
				writtenNode: returnNode && ts.isTypePredicateNode(returnNode) ? returnNode.type : undefined
			});
			if (typeInfo) returnPredicate.typeInfo = typeInfo;
		}
		target.returnPredicate = returnPredicate;
	}

	// a declared `this` parameter, which `sig.parameters` leaves out: a
	// TypeScript `this: A`, or a JS `@this {A}` tag, whose parameter the
	// checker synthesizes with no declaration
	const thisParam = sig.thisParameter;
	if (thisParam) {
		const thisDecl = thisParam.valueDeclaration;
		const thisType = thisDecl
			? checker.getTypeOfSymbolAtLocation(thisParam, thisDecl)
			: checker.getTypeOfSymbol(thisParam);
		target.thisType = checker.typeToString(thisType);
		const thisTypeInfo = resolveTypeInfo(thisType, checker, ctx.aliasRegistry, false, {
			writtenNode:
				thisDecl && ts.isParameter(thisDecl)
					? writtenTypeAnnotation(thisDecl)
					: decl && ts.getJSDocThisTag(decl)?.typeExpression.type
		});
		if (thisTypeInfo) target.thisTypeInfo = thisTypeInfo;
	}
};

/** The fields `applyReturnType` sets. */
export interface SignatureReturnTarget {
	returnType?: string;
	returnTypeInfo?: TypeJson;
	returnPredicate?: ReturnPredicateJsonInput;
	thisType?: string;
	thisTypeInfo?: TypeJson;
}

/**
 * The type parameters a signature declares, by `<T>` or in JS by `@template` tags.
 *
 * - An `@overload` has its block's tags, so several overloads in one block share them.
 * - A JS implementation with `@overload` tags has its first overload's, and its own are hidden.
 * - A `@callback` has none, since its tags belong to the alias (`typeAliasTypeParameters`).
 */
export const signatureTypeParameters = (
	decl: ts.Node | undefined
): ReadonlyArray<ts.TypeParameterDeclaration> | undefined => {
	if (!decl) return undefined;
	if (ts.isJSDocSignature(decl)) {
		return ts.isJSDocOverloadTag(decl.parent)
			? ts.getEffectiveTypeParameterDeclarations(decl)
			: undefined;
	}
	if (!ts.isFunctionLike(decl)) return undefined;
	const overload = firstJSDocOverloadSignature(decl);
	return ts.getEffectiveTypeParameterDeclarations(overload ?? decl);
};

/**
 * The type parameters a signature still has, as its declaration writes them. A signature whose type
 * gives them arguments (`typeof f<string>`) has none, though its declaration does.
 */
export const openTypeParameters = (
	sig: ts.Signature
): ReadonlyArray<ts.TypeParameterDeclaration> | undefined =>
	sig.getTypeParameters()?.length ? signatureTypeParameters(sig.getDeclaration()) : undefined;

/**
 * A function's, method's, or constructor's public signatures, each with its own JSDoc: the prose,
 * and the `@param` and `@returns` texts.
 *
 * A tag that describes the whole function belongs on the primary overload, the one whose docs the
 * parent takes. On another overload it is dropped with a `misplaced_tag` warning
 * (`MisplacedTagDiagnostic`). The primary is known by its declaration, not by its prose, which
 * another overload can repeat, nor by being first, since an interface merged ahead of a class puts
 * its signatures first. JS overloads in one block share its docs, so they are all primary or none
 * is.
 *
 * @param primaryDecl - the declaration whose docs the parent takes. `undefined` when the signatures
 *   come from the parent's type, borrowed (`m: typeof g`) or written in it (`m: {(a: A): B}`). Those
 *   aren't checked, so such a tag is dropped with no warning
 */
const extractOverloads = (
	signatures: ReadonlyArray<ts.Signature>,
	ctx: ExtractContext,
	parentName: string,
	primaryDecl: ts.Node | undefined
): Array<OverloadJsonInput> => {
	const { checker, diagnostics } = ctx;
	return signatures.map((sig) => {
		const decl = sig.getDeclaration();
		const sourceFile = decl.getSourceFile();
		const tsdoc = parseComment(decl, sourceFile);

		const typeSignature = checker.signatureToString(sig);
		const parameters = extractSignatureParameters(sig, ctx, tsdoc?.params);

		validateParamKeys(tsdoc?.params, parameters, decl, parentName, diagnostics);

		const overload: OverloadJsonInput = { typeSignature, parameters };
		applyReturnType(overload, sig, ctx);

		if (tsdoc?.text) {
			overload.docComment = tsdoc.text;
		}
		if (tsdoc?.returns) {
			overload.returnDescription = tsdoc.returns;
		}

		const typeParams = openTypeParameters(sig);
		if (typeParams?.length)
			overload.genericParams = typeParams.map((param) => parseGenericParam(param, ctx));

		// `getDeclaration()`'s type omits the `JSDocSignature` an `@overload` declares
		const sigDecl = sig.declaration;
		const isPrimary =
			sigDecl && primaryDecl && ts.isJSDocSignature(sigDecl) && ts.isJSDocSignature(primaryDecl)
				? sigDecl.parent.parent === primaryDecl.parent.parent
				: sigDecl === primaryDecl;
		if (primaryDecl && !isPrimary && tsdoc) {
			const misplaced = collectSymbolScopeTags(tsdoc);
			if (misplaced.length > 0) {
				const loc = getNodeLocation(decl);
				for (const tagName of misplaced) {
					diagnostics.push({
						kind: 'misplaced_tag',
						file: loc.file,
						line: loc.line,
						column: loc.column,
						message: `@${tagName} on non-primary overload of "${parentName}" — place it on the primary signature's JSDoc instead (symbol-scope tags describe the function as a whole)`,
						severity: 'warning',
						tagName,
						functionName: parentName
					});
				}
			}
		}

		return overload;
	});
};

/**
 * Fill in a function, method, or constructor from its signatures. The first supplies the
 * `typeSignature`, the parameters, and the return type. When there are several, `overloads` lists
 * them all. `genericParams` is left to the caller (`openTypeParameters`, or
 * `signatureTypeParameters` for a declaration's own). With no signatures it does nothing. An error
 * the checker throws is left to the caller.
 *
 * @param tsdoc - read here only for its `@param` and `@returns` texts. The caller applies the rest
 *   (`applyToDeclaration`)
 * @param paramValidationNode - the declaration that `tsdoc` is from. Besides placing the warnings,
 *   it decides which overload is the primary, and whether the signatures are its own
 *   (`ownsSignatureDeclarations`)
 * @param includeReturn - `false` for a constructor, which has no return fields
 * @mutates ctx.diagnostics - warns about the JSDoc: `unknown_param`, `misplaced_tag`,
 *   `implementation_doc_hidden`
 */
export const populateCallableMember = (
	target: DeclarationJsonBuild | MemberJsonBuild,
	signatures: ReadonlyArray<ts.Signature>,
	ctx: ExtractContext,
	tsdoc: TsdocParsedComment | undefined,
	paramValidationNode: ts.Node,
	name: string,
	includeReturn = true
): void => {
	if (signatures.length === 0) return;
	const sig = signatures[0]!;

	target.typeSignature = ctx.checker.signatureToString(sig);

	if (includeReturn) {
		applyReturnType(target, sig, ctx);
		if (tsdoc?.returns) target.returnDescription = tsdoc.returns;
	}

	target.parameters = extractSignatureParameters(sig, ctx, tsdoc?.params);
	validateParamKeys(tsdoc?.params, target.parameters, paramValidationNode, name, ctx.diagnostics);

	const owns = ownsSignatureDeclarations(paramValidationNode, sig, ctx.checker);
	if (signatures.length > 1) {
		// the parent's docs are `paramValidationNode`'s, or its first
		// `@overload`'s when it has them
		const primaryDecl = owns
			? (firstJSDocOverloadSignature(paramValidationNode) ?? paramValidationNode)
			: undefined;
		target.overloads = extractOverloads(signatures, ctx, name, primaryDecl);
	}
	if (owns) warnHiddenImplementationDoc(paramValidationNode, ctx, name);
};

/**
 * Warn `implementation_doc_hidden` when the implementation of an overloaded function, method, or
 * constructor has docs. Only the overloads are public, so the output leaves those docs out, as
 * TypeScript does, tags such as `@nodocs` included.
 *
 * @param node - the declaration whose docs the symbol takes
 */
const warnHiddenImplementationDoc = (node: ts.Node, ctx: ExtractContext, name: string): void => {
	let implementation: ts.Node | undefined;
	if (parseHiddenJSDocImplementationComment(node)) {
		implementation = node;
	} else if (ts.isFunctionLike(node) && !hasBody(node)) {
		// same kind and parent, so a class method's interface-merged twin doesn't count
		implementation = overloadSiblings(node, ctx.checker).find(
			(d) => d.kind === node.kind && d.parent === node.parent && hasBody(d)
		);
		const tsdoc = implementation && parseComment(implementation);
		if (!tsdoc || !hasDocContent(tsdoc)) implementation = undefined;
	}
	if (!implementation) return;
	const loc = getNodeLocation(implementation);
	ctx.diagnostics.push({
		kind: 'implementation_doc_hidden',
		file: loc.file,
		line: loc.line,
		column: loc.column,
		message: `JSDoc on the implementation of overloaded "${name}" is hidden — move it to the first overload's JSDoc (only overload signatures are public)`,
		severity: 'warning',
		functionName: name
	});
};

const hasBody = (node: ts.Node): boolean => 'body' in node && !!node.body;

/**
 * The declarations that overload `node`, itself included: all of its symbol's, or for a nameless
 * one (a constructor, an `export default function`) its nameless siblings of the same kind.
 */
const overloadSiblings = (node: ts.Node, checker: ts.TypeChecker): ReadonlyArray<ts.Node> => {
	const name = ts.getNameOfDeclaration(node as ts.Declaration);
	if (name) return checker.getSymbolAtLocation(name)?.declarations ?? [];
	const container: ReadonlyArray<ts.Node> = ts.isClassLike(node.parent)
		? node.parent.members
		: ts.isSourceFile(node.parent) || ts.isModuleBlock(node.parent)
			? node.parent.statements
			: [];
	return container.filter(
		(d) => d.kind === node.kind && !ts.getNameOfDeclaration(d as ts.Declaration)
	);
};

/**
 * Whether `node` declares a signature itself, in one of its overloads, so that its JSDoc is the
 * signature's. For `m: typeof g` it is `false`, since `g` declares the signature.
 */
const ownsSignatureDeclarations = (
	node: ts.Node,
	sig: ts.Signature,
	checker: ts.TypeChecker
): boolean => {
	// `getDeclaration()`'s type omits the `JSDocSignature` an `@overload` declares
	const decl = sig.declaration;
	if (!decl) return false;
	if (ts.isJSDocSignature(decl)) return jsdocOverloadSignatures(node).includes(decl);
	// every caller's `node` is the parent declaration (`paramValidationNode`)
	return overloadSiblings(node, checker).includes(decl);
};

/**
 * The text of a member's name written as an identifier or as a string or numeric literal, without
 * quotes or brackets (`['a']` is `a`). It is `undefined` for any other name.
 */
export const memberNameText = (name: ts.PropertyName): string | undefined => {
	if (ts.isIdentifier(name)) return name.text;
	const literal = ts.isComputedPropertyName(name) ? name.expression : name;
	return ts.isStringLiteralLike(literal) || ts.isNumericLiteral(literal) ? literal.text : undefined;
};

/**
 * Fill in a property of an interface or type alias from its type, and apply its docs. With a call
 * signature that the project declares it is a `'function'`, and otherwise a `'variable'`.
 *
 * So a property typed by a package's function (`run?: typeof spawn`) is a `'variable'`, which keeps
 * the package's overloads and docs out of the output. Class fields don't come through here, since a
 * field that holds a function is a `'variable'` too.
 *
 * @param optional - whether the property is optional, not what `optionalWidened` returns
 * @param annotation - the written type, which gives the tree the names the checker loses
 * @param isMethod - whether it is written with method syntax, so that `property` isn't set
 * @mutates ctx.diagnostics - warns about the JSDoc, as `populateCallableMember` does
 */
export const populatePropertyMember = (
	member: MemberJsonBuild,
	propType: ts.Type,
	ctx: ExtractContext,
	optional: boolean,
	tsdoc: TsdocParsedComment | undefined,
	paramValidationNode: ts.Node,
	name: string,
	annotation: ts.TypeNode | undefined,
	isMethod = false
): void => {
	const { checker } = ctx;
	// callable whether or not an `undefined` is written (`getNonOptionalType`), where
	// the printed type keeps a written one (`optionalWidened`)
	const widened = optionalWidened(ctx, optional);
	const callableType = getNonOptionalType(propType, checker, optional);
	// a mix of local and package signatures keeps the local ones
	const callSigs = callableType
		.getCallSignatures()
		.filter((sig) => !isExternalSignature(sig, ctx.isExternalFile));
	if (callSigs.length > 0) {
		member.kind = 'function';
		if (!isMethod) member.property = true;
		populateCallableMember(member, callSigs, ctx, tsdoc, paramValidationNode, name);
		// generic signatures carry genericParams like method signatures and
		// (call) members do — read from the primary signature's declaration
		const typeParams = openTypeParameters(callSigs[0]!);
		if (typeParams?.length)
			member.genericParams = typeParams.map((param) => parseGenericParam(param, ctx));
		// a property typed by a named function type (`handler: Handler`) keeps
		// the name its signature expands
		if (!isMethod && annotation) {
			const typeInfo = resolveWrittenTypeInfo(annotation, ctx, true);
			if (typeInfo?.kind === 'reference') member.typeInfo = typeInfo;
		}
	} else {
		member.typeSignature = getTypeSignature(propType, checker, widened);
		const typeInfo = resolveTypeInfo(propType, checker, ctx.aliasRegistry, widened, {
			writtenNode: annotation
		});
		if (typeInfo) member.typeInfo = typeInfo;
	}
	applyToDeclaration(member, tsdoc, true);
};

/**
 * Whether part of a type (a property, an index signature, a call or construct signature) comes from
 * an external file: it has declarations, and all of them are external.
 *
 * A part the checker synthesized has no declaration and counts as local, except on a package's
 * class (`externalClassOrigin`).
 */
const originIsExternal = (
	decls: ReadonlyArray<ts.Declaration> | undefined,
	isExternalFile: IsExternalFile
): boolean => !!decls?.length && decls.every((d) => isExternalFile(d.getSourceFile()));

/** Origin declarations of an index signature — empty when the checker synthesized it. */
const indexInfoOrigin = (info: ts.IndexInfo): ReadonlyArray<ts.Declaration> =>
	info.declaration ? [info.declaration] : [];

/**
 * The declarations of a package's class, which stand in for what the checker synthesizes on the
 * class's value with no declaration: its `prototype`, and its construct signature when neither it
 * nor a base writes a constructor. Empty for a class of the project.
 */
const externalClassOrigin = (
	instanceType: ts.Type,
	isExternalFile: IsExternalFile
): ReadonlyArray<ts.Declaration> => {
	// absent on a type with no symbol, though typed non-optional
	const symbol: ts.Symbol | undefined = instanceType.symbol;
	const decls = symbol?.declarations?.filter(ts.isClassLike) ?? [];
	return originIsExternal(decls, isExternalFile) ? decls : [];
};

/** Origin declarations of a property, empty when the checker synthesized it (`externalClassOrigin`). */
const propertyOrigin = (
	prop: ts.Symbol,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile
): ReadonlyArray<ts.Declaration> => {
	const decls = prop.getDeclarations();
	if (decls?.length) return decls;
	// a mapped type's `prototype` has no `Prototype` flag, and under `Partial` an `undefined`
	return prop.name === 'prototype'
		? externalClassOrigin(checker.getNonNullableType(checker.getTypeOfSymbol(prop)), isExternalFile)
		: [];
};

/**
 * Origin declarations of a call or construct signature, empty when the checker synthesized it
 * (`externalClassOrigin`). `getDeclaration()` is typed non-optional by the TypeScript API but is
 * absent on synthesized signatures, so the widening lives here rather than at each call site.
 */
const signatureOrigin = (
	sig: ts.Signature,
	isExternalFile: IsExternalFile
): ReadonlyArray<ts.Declaration> => {
	const decl: ts.SignatureDeclaration | undefined = sig.getDeclaration();
	return decl ? [decl] : externalClassOrigin(sig.getReturnType(), isExternalFile);
};

const isExternalProperty = (
	prop: ts.Symbol,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile
): boolean => originIsExternal(propertyOrigin(prop, checker, isExternalFile), isExternalFile);

/**
 * Whether a declaration makes a class member private: a `#` name, a `private` modifier, or in JS a
 * `@private` tag. A class and a type alias over it both go by this rule. A `protected` member
 * isn't private, since a subclass can use it.
 *
 * As for the checker, a `@private` tag does nothing in a `.ts` file or on an object literal's
 * member. On an assignment outside the class (`A.prototype.x = …`) it does nothing here either,
 * though the checker enforces it there.
 */
export const isPrivateMemberDeclaration = (decl: ts.Declaration): boolean => {
	const { name } = decl as ts.NamedDeclaration;
	if (name !== undefined && ts.isPrivateIdentifier(name)) return true;
	const isClassMember = ts.isClassElement(decl)
		? ts.isClassLike(decl.parent)
		: ts.isParameter(decl) || ts.isBinaryExpression(decl) || isThisAccess(decl);
	if (!isClassMember) return false;
	return (ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Private) !== 0;
};

/**
 * Whether a node is `this.a`, which in JS declares a member with no assignment when its statement
 * has a `@type` tag. So does `this['a']`, but TypeScript reads no `@private` tag there.
 */
const isThisAccess = (node: ts.Node): boolean =>
	ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword;

/**
 * Whether a property is private to its class, from its symbol (`isPrivateMemberDeclaration`).
 *
 * In JS the checker takes a property's modifiers from its `valueDeclaration` alone, so that one
 * decides. Of several `this.x = …` assignments it is the first in the source. An accessor pair is
 * private when either side is.
 */
const isPrivateProperty = (prop: ts.Symbol, checker: ts.TypeChecker): boolean => {
	const declarations = prop.getDeclarations();
	// a synthetic property (`Readonly<A>`'s) has no `valueDeclaration`, so read
	// the source property's through its first declaration
	const declared = prop.valueDeclaration ?? sourceValueDeclaration(declarations?.[0], checker);
	// a mapped or intersection property has no `Accessor` flag, so a pair shows in its declarations
	const decls =
		declared && isJavaScriptNode(declared) && !declarations?.some(ts.isAccessor)
			? [declared]
			: declarations;
	return decls?.some(isPrivateMemberDeclaration) ?? false;
};

/**
 * The `valueDeclaration` of the property `decl` declares, read back through its
 * name, else `decl` itself.
 */
const sourceValueDeclaration = (
	decl: ts.Declaration | undefined,
	checker: ts.TypeChecker
): ts.Declaration | undefined => {
	if (!decl) return undefined;
	const name = ts.getNameOfDeclaration(decl);
	return (name && checker.getSymbolAtLocation(name)?.valueDeclaration) ?? decl;
};

/**
 * Whether an index signature comes from an external file (`originIsExternal`). An inherited one
 * keeps its declaration, so a package's is external.
 */
export const isExternalIndexInfo = (info: ts.IndexInfo, isExternalFile: IsExternalFile): boolean =>
	originIsExternal(indexInfoOrigin(info), isExternalFile);

/**
 * Whether a call or construct signature comes from an external file (`originIsExternal`). A class
 * has a construct signature with no declaration when neither it nor a base writes a constructor.
 * It comes from where the class does.
 */
export const isExternalSignature = (sig: ts.Signature, isExternalFile: IsExternalFile): boolean =>
	originIsExternal(signatureOrigin(sig, isExternalFile), isExternalFile);

/**
 * The declarations of each property, index signature, and call or construct signature of a type. An
 * empty entry is one the checker synthesized, unless on a package's class (`externalClassOrigin`).
 */
const contributionOrigins = (
	type: ts.Type,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile
): Array<ReadonlyArray<ts.Declaration>> => [
	...type.getProperties().map((prop) => propertyOrigin(prop, checker, isExternalFile)),
	...checker.getIndexInfosOfType(type).map(indexInfoOrigin),
	...type.getCallSignatures().map((sig) => signatureOrigin(sig, isExternalFile)),
	...type.getConstructSignatures().map((sig) => signatureOrigin(sig, isExternalFile))
];

/**
 * Whether a type is an external "bag": it has properties or signatures declared in external files,
 * and none declared in the project.
 *
 * The filters of `members` drop exactly those parts (`isExternalProperty`, `isExternalIndexInfo`,
 * `isExternalSignature`), so `externalTypes` names the type in their place. A part with no
 * declaration is kept by the filters and doesn't count here, unless it is on a package's class
 * (`externalClassOrigin`): `Partial<Bag>` is a bag even when its index signature is synthesized.
 */
const typeContributesOnlyExternal = (
	type: ts.Type,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile
): boolean => {
	let hasExternal = false;
	for (const origin of contributionOrigins(type, checker, isExternalFile)) {
		if (!origin.length) continue; // synthesized — membership keeps it, so it is neutral
		if (originIsExternal(origin, isExternalFile)) hasExternal = true;
		else return false;
	}
	return hasExternal;
};

/**
 * Whether the type that a node refers to is an external bag (`typeContributesOnlyExternal`) that
 * the walk is after (`ExternalTypeWalk.wanted`).
 */
const isExternalTypeRefNode = (node: ts.TypeNode, walk: ExternalTypeWalk): boolean => {
	const { checker, isExternalFile, wanted } = walk;
	if (!typeContributesOnlyExternal(checker.getTypeAtLocation(node), checker, isExternalFile)) {
		return false;
	}
	return !wanted || externalDeclarations(node, walk).size > 0;
};

/**
 * The external declarations of the parts of the type that a node refers to, or of each member of a
 * union. Under `ExternalTypeWalk.wanted`, only the ones in it.
 */
const externalDeclarations = (node: ts.TypeNode, walk: ExternalTypeWalk): Set<ts.Declaration> => {
	const { checker, isExternalFile, wanted } = walk;
	const type = checker.getTypeAtLocation(node);
	const found: Set<ts.Declaration> = new Set();
	for (const part of type.isUnion() ? type.types : [type]) {
		for (const origin of contributionOrigins(part, checker, isExternalFile)) {
			if (!originIsExternal(origin, isExternalFile)) continue;
			for (const decl of origin) if (!wanted || wanted.has(decl)) found.add(decl);
		}
	}
	return found;
};

/**
 * Append an external type's text unless it is already listed, since two project types can both
 * reach one bag.
 */
const pushExternalTypeRef = (out: Array<string>, text: string): void => {
	if (!out.includes(text)) out.push(text);
};

/**
 * The exported name of an identifier that a file imports under another: `Bag` for `B` after
 * `import type {Bag as B}`. It is `undefined` when the written name stands, such as one that is
 * already the exported name, a default import's (`{default as X}` too), or one that isn't imported.
 */
const importedNameOf = (symbol: ts.Symbol, writtenText: string): string | undefined => {
	const name = specifierExportedName(symbol);
	return name === undefined || name === writtenText ? undefined : name;
};

/** The type argument for a type parameter of the declaration being walked. */
interface TypeParamSubstitution {
	/** Its text, with import renames and outer type parameters already replaced. */
	text: string;
	/** The argument as written, which is never itself a type parameter with a substitution. */
	node: ts.TypeNode;
	/** The substitutions in scope at `node`. */
	subst: TypeParamSubstitutions | undefined;
	/** The declarations on the path at `node` (`ExternalTypeWalk.seen`), which a walk of it needs. */
	seen: ReadonlySet<ts.Declaration>;
}

type TypeParamSubstitutions = ReadonlyMap<ts.TypeParameterDeclaration, TypeParamSubstitution>;

/** What a walk for `externalTypes` carries (`collectExternalTypeRefs`). */
interface ExternalTypeWalk {
	checker: ts.TypeChecker;
	isExternalFile: IsExternalFile;
	/**
	 * The declarations on the current path, which stops a cycle. Each is removed once it is walked,
	 * so that two branches can both go through it.
	 */
	seen: Set<ts.Declaration>;
	/**
	 * Set while walking the type arguments of a reference: the external declarations that its type
	 * has. An argument that gives it none of them isn't listed.
	 */
	wanted?: ReadonlySet<ts.Declaration>;
	/**
	 * The external declarations that the last reference outside any generic declaration has. They
	 * stand in for `wanted` at a reference inside one, like `Omit<T, 'a'>`, whose own type has none
	 * until `T` is known.
	 */
	reached?: ReadonlySet<ts.Declaration>;
}

/**
 * The source text of a reference, made to read right outside the file it is written in. An import
 * rename becomes the exported name (`importedNameOf`). A type parameter of the declaration being
 * walked becomes its argument, so `ExtG<T>` behind `A<string>` is `ExtG<string>`, in parentheses
 * where it needs them (`T[]` as `(string | number)[]`).
 *
 * It edits the text instead of printing the type, since the checker loses the written arguments and
 * forms like `X['k']`.
 */
const externalTypeRefText = (
	node: ts.Node,
	walk: ExternalTypeWalk,
	subst: TypeParamSubstitutions | undefined
): string => {
	const text = node.getText();
	const offset = node.getStart();
	// collected in source order, applied back to front so earlier edits keep
	// their offsets
	const edits: Array<{ start: number; end: number; name: string }> = [];
	const visit = (n: ts.Node): void => {
		if (ts.isIdentifier(n)) {
			// one symbol lookup decides both edit kinds — an identifier is either
			// a type-parameter reference or an import binding, never both
			const symbol = walk.checker.getSymbolAtLocation(n);
			const arg = symbol && substitutionFor(symbol, subst);
			const name = arg
				? needsParentheses(arg.node, n.parent)
					? `(${arg.text})`
					: arg.text
				: symbol && importedNameOf(symbol, n.text);
			if (name !== undefined) {
				edits.push({ start: n.getStart() - offset, end: n.getEnd() - offset, name });
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(node);
	if (edits.length === 0) return text;
	let out = text;
	for (let i = edits.length - 1; i >= 0; i--) {
		const edit = edits[i]!;
		out = out.slice(0, edit.start) + edit.name + out.slice(edit.end);
	}
	return out;
};

/** The argument for a symbol that is a type parameter in `subst`, else `undefined`. */
const substitutionFor = (
	symbol: ts.Symbol,
	subst: TypeParamSubstitutions | undefined
): TypeParamSubstitution | undefined => {
	if (!subst?.size) return undefined;
	const paramDecl = symbol.getDeclarations()?.find(ts.isTypeParameterDeclaration);
	return paramDecl && subst.get(paramDecl);
};

/** The argument for a node that is only the name of a type parameter in `subst`. */
const substitutionForNode = (
	node: ts.TypeNode,
	checker: ts.TypeChecker,
	subst: TypeParamSubstitutions | undefined
): TypeParamSubstitution | undefined => {
	if (!subst?.size || !ts.isTypeReferenceNode(node)) return undefined;
	const symbol = checker.getSymbolAtLocation(node.typeName);
	return symbol && substitutionFor(symbol, subst);
};

/**
 * Whether the type arguments of `ref` name a type parameter in `subst` that gives `ref` external
 * members through its constraint, while its argument declares something in the project. The checker
 * reads the parameter as its constraint, so the reference's own type can look external.
 *
 * When that argument names an outer type parameter, the same test applies to that one inside the
 * argument.
 */
const hasLocalSubstitution = (
	ref: ts.TypeNode,
	typeArgs: ReadonlyArray<ts.TypeNode>,
	walk: ExternalTypeWalk,
	subst: TypeParamSubstitutions | undefined
): boolean => {
	const { checker, isExternalFile } = walk;
	const all: ExternalTypeWalk = { ...walk, wanted: undefined };
	const isLocal = (node: ts.TypeNode): boolean => {
		const type = checker.getTypeAtLocation(node);
		return (type.isUnion() ? type.types : [type]).some((part) =>
			contributionOrigins(part, checker, isExternalFile).some(
				(origin) => origin.length > 0 && !originIsExternal(origin, isExternalFile)
			)
		);
	};
	// `within` has the external declarations of the type that `n` is written in
	// TODO: a parameter with no package type in its constraint isn't seen, so `Omit<T & Bag, 'x'>` is
	// named with the argument of `T` in it
	const visit = (
		n: ts.Node,
		scope: TypeParamSubstitutions | undefined,
		within: ReadonlySet<ts.Declaration>
	): boolean => {
		if (!scope?.size) return false;
		if (ts.isTypeNode(n)) {
			const arg = substitutionForNode(n, checker, scope);
			if (arg) {
				// `T` gives `Omit<Attrs<T>, 'id'>` no members, so that type reads right as it is
				if (![...externalDeclarations(n, all)].some((decl) => within.has(decl))) return false;
				return isLocal(arg.node) || visit(arg.node, arg.subst, externalDeclarations(arg.node, all));
			}
		}
		return ts.forEachChild(n, (child) => visit(child, scope, within)) ?? false;
	};
	const refDecls = externalDeclarations(ref, all);
	return typeArgs.some((typeArg) => visit(typeArg, subst, refDecls));
};

/** Whether a type needs parentheses to stand where the reference `ref` is written. */
const needsParentheses = (type: ts.TypeNode, ref: ts.Node): boolean =>
	bindingStrength(type) < requiredStrength(ref);

/** How tightly a type's own syntax binds, from a function type (0) to a name or `A[]` (4). */
const bindingStrength = (type: ts.TypeNode): number => {
	if (
		ts.isFunctionTypeNode(type) ||
		ts.isConstructorTypeNode(type) ||
		ts.isConditionalTypeNode(type)
	) {
		return 0;
	}
	if (ts.isUnionTypeNode(type)) return 1;
	if (ts.isIntersectionTypeNode(type)) return 2;
	if (ts.isTypeOperatorNode(type)) return 3;
	return 4;
};

/** The least `bindingStrength` that reads as one type in the position of `ref`. */
const requiredStrength = (ref: ts.Node): number => {
	const { parent } = ref;
	if (ts.isArrayTypeNode(parent) || ts.isOptionalTypeNode(parent)) return 4;
	if (ts.isIndexedAccessTypeNode(parent)) return parent.objectType === ref ? 4 : 0;
	if (ts.isTypeOperatorNode(parent)) return 3;
	if (ts.isIntersectionTypeNode(parent)) return 2;
	if (ts.isUnionTypeNode(parent)) return 1;
	if (ts.isConditionalTypeNode(parent)) {
		return parent.checkType === ref || parent.extendsType === ref ? 1 : 0;
	}
	return 0;
};

/**
 * The substitutions for walking into a generic declaration from a reference to it. An argument's
 * text is taken with the outer substitutions applied, so that a chain of generics composes. A
 * parameter without an argument takes its default, which can name the parameters before it. One
 * with neither is left out (`referencesTypeParamBoundInDescent`).
 *
 * Call it before adding `owner`, the declaration, to `walk.seen`, since an argument is outside it.
 */
const buildParamSubstitutions = (
	owner: ts.Declaration | undefined,
	typeParams: ReadonlyArray<ts.TypeParameterDeclaration> | undefined,
	typeArgs: ReadonlyArray<ts.TypeNode> | undefined,
	walk: ExternalTypeWalk,
	outerSubst: TypeParamSubstitutions | undefined
): TypeParamSubstitutions | undefined => {
	if (!typeParams?.length) return undefined;
	const map: Map<ts.TypeParameterDeclaration, TypeParamSubstitution> = new Map();
	const substitution = (
		node: ts.TypeNode,
		subst: TypeParamSubstitutions | undefined,
		seen: ReadonlySet<ts.Declaration>
	): TypeParamSubstitution =>
		substitutionForNode(node, walk.checker, subst) ?? {
			// a union over several lines can start with a `|`, which reads only at its own start
			text: externalTypeRefText(node, walk, subst).replace(/^[|&]\s*/, ''),
			node,
			subst,
			seen
		};
	const outerSeen: ReadonlySet<ts.Declaration> = new Set(walk.seen);
	for (let i = 0; i < typeParams.length; i++) {
		const param = typeParams[i]!;
		const arg = typeArgs?.[i];
		if (arg) {
			map.set(param, substitution(arg, outerSubst, outerSeen));
		} else if (param.default) {
			// a default is inside the declaration, and can name it. TypeScript rejects two that do so
			// through each other, but walking back in through them would take exponential time
			const seen = owner ? new Set([...outerSeen, owner]) : outerSeen;
			// a copy, so that a default naming itself or a later parameter, which is an error, ends
			map.set(param, substitution(param.default, new Map(map), seen));
		}
	}
	return map;
};

/**
 * Whether a node's text names a type parameter that belongs to a declaration on the current path
 * and has no substitution. The name means nothing at the documented type, so the walk then leaves
 * the reference out. This is a backstop, since a valid reference gives each parameter an argument
 * or a default.
 *
 * Any other type parameter is fine. A generic component's own `T` in `HTMLAttributes<T>` is in
 * scope at the documented type.
 */
const referencesTypeParamBoundInDescent = (
	node: ts.Node,
	walk: ExternalTypeWalk,
	subst: TypeParamSubstitutions | undefined
): boolean => {
	const { checker, seen } = walk;
	if (seen.size === 0) return false;
	let found = false;
	const visit = (n: ts.Node): void => {
		if (found) return;
		if (ts.isIdentifier(n)) {
			const paramDecl = checker
				.getSymbolAtLocation(n)
				?.getDeclarations()
				?.find(ts.isTypeParameterDeclaration);
			const owner = paramDecl && typeParameterOwner(paramDecl);
			if (
				owner &&
				paramDecl &&
				!subst?.has(paramDecl) &&
				(ts.isInterfaceDeclaration(owner) ||
					isTypeAliasLike(owner) ||
					ts.isClassDeclaration(owner)) &&
				seen.has(owner)
			) {
				found = true;
				return;
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(node);
	return found;
};

/**
 * The declaration a type parameter belongs to: its parent, or for a JSDoc
 * `@template` the typedef or callback its block declares (the block's other
 * tags are the parameter's siblings, so the parent is only the template tag).
 */
const typeParameterOwner = (param: ts.TypeParameterDeclaration): ts.Node | undefined => {
	const parent = param.parent;
	if (!ts.isJSDocTemplateTag(parent)) return parent;
	return ts.isJSDoc(parent.parent) ? parent.parent.tags?.find(isTypeAliasLike) : undefined;
};

/**
 * How many declarations deep `collectFromLocalComposition` still follows a reference. `seen` stops
 * cycles, and this bounds a long chain of distinct aliases.
 */
const MAX_COMPOSITION_DEPTH = 10;

/**
 * Collect the external types behind the name of a project type: through the `extends` entries of an
 * interface, in every merged block, through the base of a class, and through the right-hand side of
 * an alias. A class's `implements` is skipped, since it adds no members.
 *
 * It collects nothing behind an external name or past `MAX_COMPOSITION_DEPTH`. The caller then
 * falls back to the reference itself (`collectExternalTypeRefs`).
 *
 * Each declaration is walked with substitutions of its own, since the outer type parameters aren't
 * in scope in its text.
 */
const collectFromLocalComposition = (
	node: ts.TypeNode,
	walk: ExternalTypeWalk,
	out: Array<string>,
	depth: number,
	subst: TypeParamSubstitutions | undefined
): void => {
	if (depth > MAX_COMPOSITION_DEPTH) return;
	if (ts.isIndexedAccessTypeNode(node)) {
		collectFromLocalIndexedAccess(node, walk, out, depth, subst);
		return;
	}
	const { checker, isExternalFile, seen } = walk;
	// a type reference names its type through `typeName` and a heritage entry
	// through `expression`
	const nameNode = ts.isTypeReferenceNode(node)
		? node.typeName
		: ts.isExpressionWithTypeArguments(node)
			? node.expression
			: undefined;
	if (!nameNode) return;
	// an imported name resolves to its `ImportSpecifier` first — follow the alias
	// so the declaration inspected below is the type's own, in its own file
	let symbol = checker.getSymbolAtLocation(nameNode);
	if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	const decls = symbol?.getDeclarations();
	if (!decls) return;
	const typeArgs =
		ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)
			? node.typeArguments
			: undefined;

	for (const decl of decls) {
		if (isExternalFile(decl.getSourceFile()) || seen.has(decl)) continue;
		if (
			!isTypeAliasLike(decl) &&
			!ts.isInterfaceDeclaration(decl) &&
			!ts.isClassDeclaration(decl)
		) {
			continue;
		}
		const typeParams = isTypeAliasLike(decl)
			? typeAliasTypeParameters(decl)
			: ts.getEffectiveTypeParameterDeclarations(decl);
		const inner = buildParamSubstitutions(decl, typeParams, typeArgs, walk, subst);
		seen.add(decl);
		if (isTypeAliasLike(decl)) {
			const rhs = typeAliasTypeNode(decl);
			if (rhs) collectExternalTypeRefs(rhs, walk, out, depth + 1, inner);
		} else {
			for (const clause of decl.heritageClauses ?? []) {
				if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
				for (const base of clause.types) {
					collectExternalTypeRefs(base, walk, out, depth + 1, inner);
				}
			}
		}
		seen.delete(decl);
	}
};

/**
 * Collect the external types behind an indexed access into a project type. For `LocalMap['a']` they
 * are the ones in the written type of the property `a`, which can be inherited.
 *
 * It collects nothing when the container is external or isn't a type's name, when the index's type
 * isn't a single string or number literal, or when the property is declared in an external file.
 */
const collectFromLocalIndexedAccess = (
	node: ts.IndexedAccessTypeNode,
	walk: ExternalTypeWalk,
	out: Array<string>,
	depth: number,
	subst: TypeParamSubstitutions | undefined
): void => {
	const { checker, isExternalFile, seen } = walk;
	if (!ts.isTypeReferenceNode(node.objectType)) return;
	const indexType = checker.getTypeAtLocation(
		substitutionForNode(node.indexType, checker, subst)?.node ?? node.indexType
	);
	if (!indexType.isStringLiteral() && !indexType.isNumberLiteral()) return;
	const propName = String(indexType.value);

	let containerSymbol = checker.getSymbolAtLocation(node.objectType.typeName);
	if (containerSymbol && containerSymbol.flags & ts.SymbolFlags.Alias) {
		containerSymbol = checker.getAliasedSymbol(containerSymbol);
	}
	const containerDecls = containerSymbol?.getDeclarations();
	if (!containerDecls?.length) return;
	if (containerDecls.some((d) => isExternalFile(d.getSourceFile()))) return;

	const prop = checker.getTypeAtLocation(node.objectType).getProperty(propName);
	if (!prop) return;
	for (const propDecl of prop.getDeclarations() ?? []) {
		if (isExternalFile(propDecl.getSourceFile()) || seen.has(propDecl)) continue;
		if ((ts.isPropertySignature(propDecl) || ts.isPropertyDeclaration(propDecl)) && propDecl.type) {
			// the property's annotation lives inside the container's declaration —
			// hold both on the path so a self-referential annotation terminates and
			// container type params substitute (or degrade) instead of dangling.
			// Containment is positional: an alias container's property sits in a
			// type literal, not directly under the declaration node
			const container = containerDecls.find(
				(d) =>
					d.getSourceFile() === propDecl.getSourceFile() &&
					d.pos <= propDecl.pos &&
					propDecl.end <= d.end
			);
			const containerParams =
				container && (ts.isInterfaceDeclaration(container) || ts.isClassDeclaration(container))
					? ts.getEffectiveTypeParameterDeclarations(container)
					: container && isTypeAliasLike(container)
						? typeAliasTypeParameters(container)
						: undefined;
			const inner = buildParamSubstitutions(
				container,
				containerParams,
				node.objectType.typeArguments,
				walk,
				subst
			);
			// release only what this frame added — an outer frame already holding
			// the container keeps it for the rest of its own walk
			const heldContainer = container && !seen.has(container) ? container : undefined;
			if (heldContainer) seen.add(heldContainer);
			seen.add(propDecl);
			collectExternalTypeRefs(propDecl.type, walk, out, depth + 1, inner);
			seen.delete(propDecl);
			if (heldContainer) seen.delete(heldContainer);
		}
	}
};

/**
 * Collect the text of the external types that a written type is composed of, in source order. These
 * are the `externalTypes`, which name what the filters drop from `members`.
 *
 * The walk reads the source, since the checker's type has lost its shape: `(A | B) & C` has become
 * a union, and `X['k']` the type found there. It goes through unions, intersections, and
 * parentheses.
 *
 * A reference first gives what is behind its name (`collectFromLocalComposition`), so for
 * `interface Props extends Bag {}` it gives `Bag`, not the project's own `Props`. When that finds
 * nothing, the reference gives its own text, provided that everything it declares is external
 * (`typeContributesOnlyExternal`). So a package's type is named as written, and so is a project's
 * mapped or conditional type over one, which the walk can't see into.
 *
 * A reference that also declares something in the project gives what its type arguments do, so
 * `Omit<Bag & {a: 1}, 'b'>` gives `Bag`. An argument whose members it doesn't have is left out.
 *
 * Inside a generic declaration the checker reads a type parameter as its constraint, so `Partial<T>`
 * with `T extends Bag` looks external whatever `T` is given. When the constraint of `T` gives the
 * reference external members, and the argument declares something in the project, the reference
 * gives what its type arguments do there too. It is then named itself only when it looks external
 * and either has external members that its type arguments lack, or they give nothing.
 *
 * A type parameter of a declaration being walked gives what its argument does, so `WithRef<Bag>`
 * gives `Bag` where `WithRef<T>` is `T & {ref: 1}`.
 */
const collectExternalTypeRefs = (
	node: ts.TypeNode,
	walk: ExternalTypeWalk,
	out: Array<string>,
	depth: number,
	subst: TypeParamSubstitutions | undefined
): void => {
	if (ts.isParenthesizedTypeNode(node)) {
		collectExternalTypeRefs(node.type, walk, out, depth, subst);
	} else if (ts.isIntersectionTypeNode(node) || ts.isUnionTypeNode(node)) {
		for (const branch of node.types) {
			collectExternalTypeRefs(branch, walk, out, depth, subst);
		}
	} else if (
		ts.isTypeReferenceNode(node) ||
		ts.isIndexedAccessTypeNode(node) ||
		ts.isExpressionWithTypeArguments(node)
	) {
		const arg = substitutionForNode(node, walk.checker, subst);
		if (arg) {
			const outer = { ...walk, seen: new Set(arg.seen) };
			collectExternalTypeRefs(arg.node, outer, out, depth, arg.subst);
			return;
		}
		// collected apart from `out` so "the descent found nothing" stays
		// distinguishable from "it found only what a sibling branch already did"
		const descended: Array<string> = [];
		const reached = subst?.size ? walk.reached : externalDeclarations(node, walk);
		collectFromLocalComposition(node, { ...walk, reached }, descended, depth, subst);
		if (descended.length) {
			for (const text of descended) pushExternalTypeRef(out, text);
		} else if (
			!ts.isIndexedAccessTypeNode(node) &&
			node.typeArguments &&
			hasLocalSubstitution(node, node.typeArguments, walk, subst)
		) {
			// outside the generics, the type has nothing external, so there is nothing to name
			if (!reached?.size) return;
			const inArgs: Array<string> = [];
			// the external declarations of the reference that no type argument has
			const own = externalDeclarations(node, { ...walk, wanted: walk.wanted ?? reached });
			for (const typeArg of node.typeArguments) {
				for (const decl of externalDeclarations(typeArg, walk)) {
					own.delete(decl);
				}
				collectExternalTypeRefs(typeArg, { ...walk, wanted: reached }, inArgs, depth, subst);
			}
			if (
				(own.size || !inArgs.length) &&
				isExternalTypeRefNode(node, { ...walk, wanted: walk.wanted ?? reached }) &&
				!referencesTypeParamBoundInDescent(node, walk, subst)
			) {
				// a package's type that has members of its own beside those `T` gives it, like `T & {a: 1}`
				pushExternalTypeRef(out, externalTypeRefText(node, walk, subst));
			} else {
				for (const text of inArgs) pushExternalTypeRef(out, text);
			}
		} else if (isExternalTypeRefNode(node, walk)) {
			if (!referencesTypeParamBoundInDescent(node, walk, subst)) {
				pushExternalTypeRef(out, externalTypeRefText(node, walk, subst));
			}
		} else if (!ts.isIndexedAccessTypeNode(node) && node.typeArguments) {
			let wanted: ReadonlySet<ts.Declaration> | undefined = externalDeclarations(node, walk);
			if (!wanted.size) wanted = reached;
			if (!wanted?.size) return;
			for (const typeArg of node.typeArguments) {
				collectExternalTypeRefs(typeArg, { ...walk, wanted }, out, depth, subst);
			}
		}
	}
	// TODO: an import type (`import('pkg').Bag`) and an inline mapped type give nothing
};

/**
 * The node as a type node, or `undefined` when it isn't one. An alias isn't followed here, which
 * would lose the reference's type arguments, and its name when the walk can't see into the
 * definition.
 */
const resolveAnnotationTypeNode = (typeNode: ts.Node): ts.TypeNode | undefined =>
	ts.isTypeNode(typeNode) ? typeNode : undefined;

/**
 * The properties of a type that are documented, and the external types that the dropped ones come
 * from (`collectExternalTypeRefs`).
 *
 * An external property is dropped. A property keeps its original declaration through `Partial`,
 * `Pick`, and the like, so it is judged by that one. A property private to a class is dropped too,
 * for a type over the class (`type X = LocalClass`), and nothing records it.
 *
 * `admitNames` are external properties to keep, returned in `admitted`, such as the names a
 * component's `$props()` destructures. Their type is still listed in `externalTypes`. A name that
 * matches only an index signature has no property to admit.
 *
 * @param typeNode - the type as written. When it isn't a type node, `externalTypes` is empty
 */
export const filterDocumentedProperties = (
	type: ts.Type,
	typeNode: ts.Node,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile,
	admitNames?: ReadonlySet<string>
): {
	properties: Array<ts.Symbol>;
	admitted: Array<ts.Symbol>;
	externalTypes: Array<string>;
} => {
	const properties: Array<ts.Symbol> = [];
	const admitted: Array<ts.Symbol> = [];
	for (const prop of type.getProperties()) {
		if (isPrivateProperty(prop, checker)) continue;
		if (!isExternalProperty(prop, checker, isExternalFile)) properties.push(prop);
		else if (admitNames?.has(prop.name)) admitted.push(prop);
	}

	const externalTypes: Array<string> = [];
	const annotation = resolveAnnotationTypeNode(typeNode);
	if (annotation) {
		collectExternalTypeRefs(
			annotation,
			{ checker, isExternalFile, seen: new Set() },
			externalTypes,
			0,
			undefined
		);
	}

	return { properties, admitted, externalTypes };
};

/**
 * Set the `externalTypes` of a class or interface to the external types its `extends` entries reach
 * (`collectExternalTypeRefs`), whose members aren't in its `members`.
 *
 * It reads only the entries given. For a merged interface those are the documented block's, while a
 * reference to the interface from another type reaches every block's.
 */
export const applyHeritageExternalTypes = (
	declaration: DeclarationJsonBuild,
	heritageTypes: ReadonlyArray<ts.ExpressionWithTypeArguments>,
	ctx: ExtractContext
): void => {
	const { checker, isExternalFile } = ctx;
	const externalTypes: Array<string> = [];
	const walk: ExternalTypeWalk = { checker, isExternalFile, seen: new Set() };
	for (const entry of heritageTypes) {
		collectExternalTypeRefs(entry, walk, externalTypes, 0, undefined);
	}
	if (externalTypes.length) declaration.externalTypes = externalTypes;
};

/**
 * The rune that an initializer calls, or `undefined` when it calls none of the ones `Reactivity`
 * lists. It reads the syntax, since to the checker a rune's type is only its value's. Casts and
 * parentheses around the call are ignored.
 */
export const detectReactivity = (
	initializer: ts.Expression | undefined
): Reactivity | undefined => {
	let expr: ts.Expression | undefined = initializer;
	while (
		expr &&
		(ts.isParenthesizedExpression(expr) ||
			ts.isAsExpression(expr) ||
			ts.isSatisfiesExpression(expr) ||
			ts.isNonNullExpression(expr) ||
			ts.isTypeAssertionExpression(expr))
	) {
		expr = expr.expression;
	}
	if (!expr || !ts.isCallExpression(expr)) return undefined;
	const callee = expr.expression;

	if (ts.isIdentifier(callee)) {
		if (callee.text === '$state') return '$state';
		if (callee.text === '$derived') return '$derived';
		return undefined;
	}

	if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
		const base = callee.expression.text;
		const prop = callee.name.text;
		if (base === '$state' && prop === 'raw') return '$state.raw';
		if (base === '$derived' && prop === 'by') return '$derived.by';
	}

	return undefined;
};

/**
 * The file, line, and column where a node starts. The line and column are 1-based. In a component's
 * svelte2tsx virtual all three are the virtual's, until `finalizeDiagnostics` maps them.
 */
export const getNodeLocation = (node: ts.Node): { file: string; line: number; column: number } => {
	const sourceFile = node.getSourceFile();
	const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart());
	return {
		file: sourceFile.fileName,
		line: line + 1,
		column: character + 1
	};
};

/**
 * A type parameter as the output has it. A JS `@template {C} T` has its constraint on the tag,
 * where it is the first parameter's only: in `@template {C} T, U`, `U` has none.
 */
export const parseGenericParam = (
	param: ts.TypeParameterDeclaration,
	ctx: ExtractContext
): GenericParamJsonInput => {
	const flags = ts.getCombinedModifierFlags(param);
	// always written, empty included: a defaulted field would have the parse
	// rebuild every object holding the parameter, in schema key order
	const result: GenericParamJsonInput = {
		name: param.name.text,
		modifiers: GENERIC_PARAM_MODIFIERS.filter(([flag]) => flags & flag).map(([, name]) => name)
	};

	const constraint = ts.getEffectiveConstraintOfTypeParameter(param);
	if (constraint) {
		const constraintNode = ts.isJSDocTypeExpression(constraint) ? constraint.type : constraint;
		result.constraint = constraintNode.getText();
		const constraintInfo = resolveWrittenTypeInfo(constraintNode, ctx);
		if (constraintInfo) result.constraintInfo = constraintInfo;
	}

	if (param.default) {
		result.defaultType = param.default.getText();
		const defaultTypeInfo = resolveWrittenTypeInfo(param.default, ctx);
		if (defaultTypeInfo) result.defaultTypeInfo = defaultTypeInfo;
	}

	return result;
};

/** The type-parameter modifiers, each one's flag and output name, in the order TypeScript prints them. */
const GENERIC_PARAM_MODIFIERS: ReadonlyArray<readonly [ts.ModifierFlags, GenericParamModifier]> = [
	[ts.ModifierFlags.Const, 'const'],
	[ts.ModifierFlags.In, 'in'],
	[ts.ModifierFlags.Out, 'out']
];

/**
 * A tree for each heritage entry, at the same index. An entry that has no tree, such as `mixin(B)`,
 * gets an `other` node over its text.
 */
export const heritageTypeInfo = (
	types: ReadonlyArray<ts.ExpressionWithTypeArguments>,
	ctx: ExtractContext
): Array<TypeJson> =>
	types.map(
		(type) => resolveWrittenTypeInfo(type, ctx, true) ?? { kind: 'other', text: type.getText() }
	);

/**
 * Add the `typeInfo` of the braced `@throws` entries on declarations, their members, and their
 * props. Parsing a comment has no checker, so `parseComment` keeps the type nodes
 * (`throwsTypeNodes`), and this runs over a module's finished declarations.
 */
export const applyThrowsTypeInfo = (
	declarations: ReadonlyArray<DeclarationJsonBuild>,
	ctx: ExtractContext
): void => {
	const apply = (target: { throws?: Array<ThrowsJsonInput> }): void => {
		if (!target.throws?.length) return;
		target.throws = target.throws.map((entry) => {
			const node = throwsTypeNodes.get(entry);
			const typeInfo = node && resolveWrittenTypeInfo(node, ctx);
			return typeInfo ? { type: entry.type, typeInfo, description: entry.description } : entry;
		});
	};
	for (const declaration of declarations) {
		apply(declaration);
		declaration.members?.forEach(apply);
		declaration.props?.forEach(apply);
	}
};

/**
 * The modeled modifiers, each one's flag and output name, in the order the output lists them: an
 * accessibility, then `static` or `abstract`, then `readonly`.
 */
const MODELED_MODIFIERS: ReadonlyArray<readonly [ts.ModifierFlags, DeclarationModifier]> = [
	[ts.ModifierFlags.Public, 'public'],
	[ts.ModifierFlags.Protected, 'protected'],
	[ts.ModifierFlags.Static, 'static'],
	[ts.ModifierFlags.Abstract, 'abstract'],
	[ts.ModifierFlags.Readonly, 'readonly']
];

/**
 * A declaration's modifiers, in the order of `MODELED_MODIFIERS`, however they are written. In JS
 * the tags the checker reads count too: `@public`, `@protected`, and `@readonly`. It reads no
 * `@static` or `@abstract`.
 *
 * @param extraFlags - flags the declaration's position implies, like a static `this.x = …` member's
 *   `Static`
 */
export const extractModifiers = (
	node: ts.Declaration,
	extraFlags: ts.ModifierFlags = ts.ModifierFlags.None
): Array<DeclarationModifier> => {
	const flags = ts.getCombinedModifierFlags(node) | extraFlags;
	return MODELED_MODIFIERS.filter(([flag]) => flags & flag).map(([, name]) => name);
};

/**
 * Append a `(call)` or `(construct)` member for a type's signatures, or nothing when there are
 * none. The member describes the first signature and takes its JSDoc. When there are several, its
 * `overloads` lists them all.
 *
 * @param getSignatures - called inside the `try`, so that an error from the checker is reported
 * @param errorContext - the type being documented, for the `signature_analysis_failed` warning
 * @mutates declaration - appends to `members`, or sets `partial` when the checker throws
 */
export const emitCallOrConstructSignature = (
	getSignatures: () => ReadonlyArray<ts.Signature>,
	signatureKind: 'call' | 'construct',
	resolveTsdocNode: (sig: ts.Signature) => ts.Node | undefined,
	paramValidationFallbackNode: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext,
	errorContext: { node: ts.Node; kindLabel: string }
): void => {
	const { checker, diagnostics } = ctx;
	try {
		const signatures = getSignatures();
		if (signatures.length === 0) return;

		const memberName = signatureKind === 'call' ? '(call)' : '(construct)';
		const memberKind: MemberKind = signatureKind === 'call' ? 'function' : 'constructor';
		const member: MemberJsonBuild = { name: memberName, kind: memberKind };

		const sig = signatures[0]!;
		member.typeSignature = checker.signatureToString(sig);
		if (signatureKind === 'call') applyReturnType(member, sig, ctx);

		const tsdocNode = resolveTsdocNode(sig);
		const tsdoc = tsdocNode ? parseComment(tsdocNode, tsdocNode.getSourceFile()) : undefined;
		applyToDeclaration(member, tsdoc, true);
		if (signatureKind === 'call' && tsdoc?.returns) member.returnDescription = tsdoc.returns;

		member.parameters = extractSignatureParameters(sig, ctx, tsdoc?.params);
		validateParamKeys(
			tsdoc?.params,
			member.parameters,
			tsdocNode ?? paramValidationFallbackNode,
			memberName,
			diagnostics
		);

		const typeParams = openTypeParameters(sig);
		if (typeParams?.length)
			member.genericParams = typeParams.map((param) => parseGenericParam(param, ctx));

		if (signatures.length > 1) {
			// a `(call)`/`(construct)` member's JSDoc is its first signature's
			// (`resolveTsdocNode`), so that signature is the primary
			member.overloads = extractOverloads(signatures, ctx, memberName, sig.declaration);
		}

		(declaration.members ??= []).push(member);
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(errorContext.node);
		diagnostics.push({
			kind: 'signature_analysis_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to analyze ${signatureKind} signatures for ${errorContext.kindLabel} "${declaration.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			functionName: declaration.name ?? '<default export>'
		});
	}
};
