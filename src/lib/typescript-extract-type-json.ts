/**
 * Structured type extraction — builds `TypeJson` trees from checker types.
 *
 * Also the home of the checker-policy primitives the sibling extractors
 * consume: `optionalWideningTarget` (the one owner of the optional-widening
 * strip — `getTypeSignature` and `getNonOptionalType` in
 * `typescript-extract-shared.ts` select through it, so the flat string, the
 * tree, and the structural queries can't drift), `referenceSymbolName` (the
 * named-generic-instantiation predicate, shared with `isSnippetType` in
 * `svelte.ts`), and `tupleElements`/`tupleElementName`/`restElementForms` (the
 * one tuple-element walk, naming rule, and rest-element projection, shared
 * with `extractSnippetParameters`). `resolveTypeInfo` builds the
 * tree and applies the `TypeJson` absence contract — returning `undefined`
 * when the node carries no structure beyond the flat string. It also owns
 * name recovery for types whose alias TypeScript dropped (an alias over an
 * indexed access or conditional — `z.infer<typeof S>`, valibot's
 * `InferOutput`), through two composed channels consulted only at nameless
 * positions: written-name recovery (a caller-supplied annotation node feeds a
 * type-identity map, `buildWrittenNameMap`) and the identity-keyed alias
 * registry (`AliasRegistry`, built by `buildAliasRegistry` in
 * `typescript-alias-registry.ts` over the analyzed set's exported lost
 * aliases). Where either names the type, the tree emits
 * `{kind: 'reference', name}` instead of the structure the checker would
 * print. The written channel wins when both match; the registry is
 * additionally suppressed at the root of a type-alias declaration's own site
 * (the self-skip — a lost alias carries no `aliasSymbol`, so without it the
 * declaration's own `typeInfo` would collapse to a self-reference, or under
 * ambiguity a reference to its twin; nested self-hits stay live and terminate
 * recursive types with a name). The same annotation node orders union
 * members as written (`writtenUnionMemberTypes`), behind an aliased union's
 * own declaration, and those written unions name a lost union written as one
 * of their members, which the checker flattens past identity match
 * (`orderByWrittenUnion`). Expansion, alias, ordering, and normalization policy live
 * on the `TypeJson` schema doc in `types.ts`.
 *
 * svelte2tsx-generated aliases (`$$ComponentProps`,
 * `__sveltets_2_PropsWithChildren`) count as no alias at all, here and in the
 * registry pre-pass — every alias read goes through `linkableAliasSymbol`.
 *
 * @internal Used by the extractors — not part of the public barrel export.
 *
 * @module
 */

import ts from 'typescript';

import { isSvelte2tsxInternal, isSvelteVirtualPath } from './source.ts';
import { readTags } from './tsdoc.ts';
import { isSvelteShimPath } from './typescript-program.ts';
import type { TupleElementJson, TypeJson } from './types.ts';

/**
 * A type-alias declaration in either language: TypeScript's
 * `type A = …`, or a JSDoc `@typedef` / `@callback` tag, which declares the
 * same alias symbol (`ts.SymbolFlags.TypeAlias`) in a JS file. Every alias
 * path tests `isTypeAliasLike` and reads the parts through
 * `typeAliasTypeNode` and `typeAliasTypeParameters`, so a typedef documents
 * like its TypeScript twin. A JSDoc `@enum` tag declares an alias too, but
 * documents as `kind: 'enum'` over its value, so it isn't alias-like here.
 * TypeScript binds these tags in JS files only: a `@typedef` in a `.ts` file
 * declares nothing, so it never reaches an alias path.
 */
export type TypeAliasLike = ts.TypeAliasDeclaration | ts.JSDocTypedefTag | ts.JSDocCallbackTag;

/** Whether a node is a type-alias declaration in either language (`TypeAliasLike`). */
export const isTypeAliasLike = (node: ts.Node): node is TypeAliasLike =>
	ts.isTypeAliasDeclaration(node) || ts.isJSDocTypedefTag(node) || ts.isJSDocCallbackTag(node);

/**
 * The written right-hand side of a type alias: `type A = <this>`, a
 * typedef's braced type (`@typedef {<this>} A`), the `JSDocTypeLiteral` a
 * `@typedef {object} A` (or an untyped `@typedef A`) builds from its
 * `@property` tags, or a `@callback`'s `JSDocSignature`. `undefined` for a
 * bare `@typedef A` that writes neither a type nor properties.
 */
export const typeAliasTypeNode = (node: TypeAliasLike): ts.TypeNode | undefined => {
	if (ts.isTypeAliasDeclaration(node)) return node.type;
	const expression = node.typeExpression;
	if (expression === undefined) return undefined;
	return ts.isJSDocTypeExpression(expression) ? expression.type : expression;
};

/**
 * A type alias's type parameters: a TypeScript alias's own, or the
 * `@template` tags in a typedef's JSDoc block (`@template T` beside
 * `@typedef {{a: T}} A`), the checker's reading
 * (`ts.getEffectiveTypeParameterDeclarations`).
 */
export const typeAliasTypeParameters = (
	node: TypeAliasLike
): ReadonlyArray<ts.TypeParameterDeclaration> =>
	ts.isTypeAliasDeclaration(node)
		? (node.typeParameters ?? [])
		: ts.getEffectiveTypeParameterDeclarations(node);

/**
 * Whether a node was parsed as JS — a `.js` file, or a Svelte virtual
 * with `ScriptKind.JS`. TypeScript reads JSDoc types as annotations only there.
 */
export const isJavaScriptNode = (node: ts.Node): boolean =>
	(node.flags & ts.NodeFlags.JavaScriptFile) !== 0;

/**
 * The written type annotation of a declaration, the checker's reading
 * (TypeScript's internal `getEffectiveTypeAnnotationNode`): its own `type`,
 * or in JS its JSDoc type — a `@param`/`@property` tag's braced
 * type, or the `@type` tag's (`ts.getJSDocType`). In a `.ts` file JSDoc
 * types annotate nothing, so they're never read. Every variable, parameter,
 * property, and property-tag site reads its `writtenNode` through it, so a
 * JSDoc-annotated JS site gets written-name recovery and written union order
 * like its TypeScript twin.
 */
export const writtenTypeAnnotation = (
	node:
		| ts.ParameterDeclaration
		| ts.VariableDeclaration
		| ts.PropertyDeclaration
		| ts.PropertySignature
		| ts.JSDocPropertyLikeTag
): ts.TypeNode | undefined => {
	if (!isJavaScriptNode(node)) return ts.isJSDocPropertyLikeTag(node) ? undefined : node.type;
	if (ts.isJSDocPropertyLikeTag(node)) return node.typeExpression?.type;
	return node.type ?? ts.getJSDocType(node);
};

/**
 * The written return type of a signature declaration, the checker's reading
 * (TypeScript's internal `getEffectiveReturnTypeNode`) outside JSDoc
 * signatures, which `applyReturnType` reads itself: its own `type`, or in
 * JS the `@returns` tag's type, else the return type of a function
 * type its `@type` tag writes (`ts.getJSDocReturnType`).
 */
export const writtenReturnTypeNode = (decl: ts.SignatureDeclaration): ts.TypeNode | undefined => {
	if (decl.type) return decl.type;
	return isJavaScriptNode(decl) ? ts.getJSDocReturnType(decl) : undefined;
};

/**
 * The written type of a getter, the checker's reading: in JS a
 * `@type {A}` tag on the getter wins, typing the accessor `A`, then the
 * written return type (`writtenReturnTypeNode`).
 */
export const writtenGetterTypeNode = (getter: ts.GetAccessorDeclaration): ts.TypeNode | undefined =>
	(isJavaScriptNode(getter) ? ts.getJSDocType(getter) : undefined) ?? writtenReturnTypeNode(getter);

/**
 * Recursion cap for `TypeJson` trees; nodes at the cap degrade to
 * `{kind: 'other', text}`. Bounds pathological nesting and terminates the one
 * unbounded walk a recursive alias can produce (`type Json = string | Json[]`
 * cycles through union members and array elements).
 */
const MAX_TYPE_JSON_DEPTH = 5;

/**
 * Size budget for a terminal node's `text`, the companion bound to
 * `MAX_TYPE_JSON_DEPTH`. Depth bounds how *far* a tree walks; this bounds how
 * *wide* one node gets — and a terminal node routes around the depth cap
 * entirely, since its whole payload is one string.
 *
 * The budget exists because a type whose alias TypeScript dropped prints its
 * full structure: an alias whose right-hand side is an indexed access or
 * conditional (`z.infer<typeof S>`, valibot's `InferOutput`) carries no
 * `aliasSymbol`, so the checker expands it everywhere. A few such nodes can hold
 * most of a project's terminal text, each far longer than its flat sibling. Nodes
 * under the budget
 * are unaffected, which is the great majority: the band this preserves
 * (160–1000 chars) is what opting out of the checker's ~160-char default was
 * for in the first place.
 */
const MAX_TERMINAL_TEXT = 1000;

/**
 * Terminal `text` fields are load-bearing (the node has no other content), so
 * they opt out of the checker's default ~160-char truncation — up to
 * `MAX_TERMINAL_TEXT`. Past it the checker's own elided rendering is used, so
 * `text` is always a well-formed type string rather than a hand-sliced prefix
 * (the printer offers no middle setting — the flag swaps a 160-char budget for
 * an effectively unlimited one, so the fallback is a step down to 160, not to
 * the budget). The flat type strings keep the default throughout — they are
 * the checker's canonical rendering.
 */
const printType = (type: ts.Type, checker: ts.TypeChecker, strip = true): string => {
	// a generated alias's default rendering is its dead name, so expand it
	if (hasGeneratedAlias(type)) return printAliasedType(type, checker);
	const full = printTypeText(type, checker, { noTruncation: true, strip });
	return full.length <= MAX_TERMINAL_TEXT
		? full
		: printTypeText(type, checker, { checkerDefaults: true, strip });
};

/**
 * Checkers whose program sets `exactOptionalPropertyTypes`, where an optional
 * property's `undefined` is author-written and the printer keeps it (see
 * `optionalWidened` in `typescript-extract-shared.ts`). `createExtractContext`,
 * which owns the option read, registers them; an unregistered checker prints
 * with the strip, the compiler's default mode.
 */
const exactOptionalCheckers = new WeakSet<ts.TypeChecker>();

/** Record that a checker's program sets `exactOptionalPropertyTypes` (see `exactOptionalCheckers`). */
export const registerExactOptionalChecker = (checker: ts.TypeChecker): void => {
	exactOptionalCheckers.add(checker);
};

const TEXT_PRINTER = ts.createPrinter({ removeComments: true });
const PRINT_SOURCE_FILE = ts.createSourceFile('print.ts', '', ts.ScriptTarget.Latest);

/** The checker's own cut for text printed without `NoTruncation` (twice `defaultMaximumTruncationLength`). */
const DEFAULT_PRINT_CUT = 320;

/**
 * `checker.typeToString` with the optional widening stripped at every
 * position inside the text, as the tree strips it: an optional property's,
 * parameter's, or tuple element's `| undefined` goes (properties only when
 * the checker widened them, so not under `exactOptionalPropertyTypes`).
 * Builds the node as `typeToString` does (`typeToTypeNode` with the
 * matching builder flags; `checkerDefaults` for the flags `typeToString`
 * applies when given none) and prints it with comments removed, so the text
 * is otherwise the same, the checker's structural elision (`... N more ...`)
 * and its cut of text printed without `noTruncation` included (the cut
 * doesn't read `noErrorTruncation`, which the checker's does). `strip: false`
 * prints the checker's text, for comparisons against a flat string.
 */
const printTypeText = (
	type: ts.Type,
	checker: ts.TypeChecker,
	options: {
		noTruncation?: boolean;
		inTypeAlias?: boolean;
		checkerDefaults?: boolean;
		strip?: boolean;
	} = {}
): string => {
	const { noTruncation = false, inTypeAlias = false, checkerDefaults = false } = options;
	let builderFlags = ts.NodeBuilderFlags.IgnoreErrors;
	let formatFlags = ts.TypeFormatFlags.None;
	if (noTruncation) {
		builderFlags |= ts.NodeBuilderFlags.NoTruncation;
		formatFlags |= ts.TypeFormatFlags.NoTruncation;
	}
	if (inTypeAlias) {
		builderFlags |= ts.NodeBuilderFlags.InTypeAlias;
		formatFlags |= ts.TypeFormatFlags.InTypeAlias;
	}
	if (checkerDefaults) {
		builderFlags |=
			ts.NodeBuilderFlags.AllowUniqueESSymbolType |
			ts.NodeBuilderFlags.UseAliasDefinedOutsideCurrentScope;
		formatFlags |=
			ts.TypeFormatFlags.AllowUniqueESSymbolType |
			ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
	}
	const node = checker.typeToTypeNode(type, undefined, builderFlags);
	if (!node || options.strip === false) return checker.typeToString(type, undefined, formatFlags);
	const stripped = stripOptionalWidening(node, !exactOptionalCheckers.has(checker));
	const text = TEXT_PRINTER.printNode(ts.EmitHint.Unspecified, stripped, PRINT_SOURCE_FILE);
	return !noTruncation && text.length >= DEFAULT_PRINT_CUT
		? text.slice(0, DEFAULT_PRINT_CUT - 3) + '...'
		: text;
};

/**
 * A printed type node without the optional-widening `undefined`: the
 * `UndefinedKeyword` member leaves the union typing an optional parameter,
 * named tuple member, or optional tuple element, and an optional property
 * unless `stripProperties` is off. A union left with one member becomes that
 * member, unparenthesized except as an optional tuple element (`(() => void)?`).
 */
const stripOptionalWidening = (root: ts.TypeNode, stripProperties: boolean): ts.TypeNode => {
	const { factory } = ts;
	const withoutUndefined = (type: ts.TypeNode, keepParens: boolean): ts.TypeNode => {
		if (!ts.isUnionTypeNode(type)) return type;
		const kept = type.types.filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword);
		if (kept.length === type.types.length || kept.length === 0) return type;
		if (kept.length > 1) return factory.updateUnionTypeNode(type, factory.createNodeArray(kept));
		const only = kept[0]!;
		return !keepParens && ts.isParenthesizedTypeNode(only) ? only.type : only;
	};
	const transformer: ts.TransformerFactory<ts.TypeNode> = (context) => {
		const visit = (node: ts.Node): ts.Node => {
			const n = ts.visitEachChild(node, visit, context);
			if (ts.isPropertySignature(n) && n.questionToken && n.type && stripProperties) {
				const type = withoutUndefined(n.type, false);
				return type === n.type
					? n
					: factory.updatePropertySignature(n, n.modifiers, n.name, n.questionToken, type);
			}
			if (ts.isParameter(n) && n.questionToken && n.type) {
				const type = withoutUndefined(n.type, false);
				return type === n.type
					? n
					: factory.updateParameterDeclaration(
							n,
							n.modifiers,
							n.dotDotDotToken,
							n.name,
							n.questionToken,
							type,
							n.initializer
						);
			}
			if (ts.isNamedTupleMember(n) && n.questionToken) {
				const type = withoutUndefined(n.type, false);
				return type === n.type
					? n
					: factory.updateNamedTupleMember(n, n.dotDotDotToken, n.name, n.questionToken, type);
			}
			if (ts.isOptionalTypeNode(n)) {
				const inner = ts.isParenthesizedTypeNode(n.type) ? n.type.type : n.type;
				const type = withoutUndefined(inner, true);
				return type === inner ? n : factory.updateOptionalTypeNode(n, type);
			}
			return n;
		};
		return (node) => visit(node) as ts.TypeNode;
	};
	const result = ts.transform(root, [transformer]);
	const [transformed] = result.transformed;
	result.dispose();
	return transformed ?? root;
};

/**
 * `printType` for a type standing at its own alias's declaration, where the
 * default rendering is the alias name itself. `InTypeAlias` is the printer flag
 * for exactly this position — it writes what the alias expands to. Budgeted
 * like `printType`; the fallback keeps `InTypeAlias` so an over-budget alias
 * root still expands rather than printing its own name.
 */
const printAliasedType = (type: ts.Type, checker: ts.TypeChecker): string => {
	const full = printTypeText(type, checker, { noTruncation: true, inTypeAlias: true });
	return full.length <= MAX_TERMINAL_TEXT
		? full
		: printTypeText(type, checker, { inTypeAlias: true });
};

/**
 * Whether an alias symbol is one svelte2tsx generated: an
 * `isSvelte2tsxInternal` name declared in a Svelte virtual or in the shims
 * analysis roots (`isSvelteShimPath`).
 *
 * - **In a virtual** — in practice that's `$$ComponentProps`, the alias
 *   svelte2tsx writes for props without a name of their own (an inline
 *   `$props()` annotation, or a JS component's JSDoc), which the component's
 *   type then carries (`Component<$$ComponentProps, {}, "">`). A legacy
 *   component's author-written `type $$Props` counts too: svelte2tsx reads it
 *   by that reserved name, and like the generated alias it's local to the
 *   component and never exported.
 * - **In the shims** — `__sveltets_2_PropsWithChildren`, the props of a legacy
 *   component with slots (`ComponentProps<Legacy>`).
 *
 * Requiring one of those files keeps a project's own `$$`- or
 * `__sveltets_`-named alias in a `.ts` module a name. The shims' unprefixed
 * globals (`Expand`, `KeysMatching`) stay names too: a project can write them.
 */
const isSvelte2tsxGeneratedAlias = (symbol: ts.Symbol): boolean =>
	isSvelte2tsxInternal(symbol.name) &&
	(symbol.declarations?.some((d) => {
		const { fileName } = d.getSourceFile();
		return isSvelteVirtualPath(fileName) || isSvelteShimPath(fileName);
	}) ?? false);

/** Whether a type's alias symbol is svelte2tsx-generated (`isSvelte2tsxGeneratedAlias`). */
const hasGeneratedAlias = (type: ts.Type): boolean =>
	type.aliasSymbol !== undefined && isSvelte2tsxGeneratedAlias(type.aliasSymbol);

/**
 * Whether a flat string prints a generated alias (`hasGeneratedAlias`) bare,
 * or as an array or tuple element at any depth the tree reaches (`$$ComponentProps[]`,
 * `readonly [first: $$ComponentProps]`), where no other node would carry the
 * structure the name hides. Other containers need no help: a union,
 * intersection, or generic reference over the alias already qualifies as
 * structure, and a terminal `text` node prints it nested (see
 * `isSvelte2tsxInternal`). The walk looks through a union only for an optional
 * tuple element, whose type carries the widening `undefined`
 * (`[$$ComponentProps?]`); at a root the union is already structure, so the
 * answer there never matters.
 *
 * The walk stops at a project alias, which prints its own name, so a
 * recursive array or tuple alias (`type R = R[]`) can't recur forever, and at
 * the tree's depth cap, past which there's no structure left to keep.
 */
const printsGeneratedAlias = (type: ts.Type, checker: ts.TypeChecker, depth = 0): boolean => {
	if (hasGeneratedAlias(type)) return true;
	if (type.aliasSymbol !== undefined || depth >= MAX_TYPE_JSON_DEPTH) return false;
	if (type.isUnion()) return type.types.some((t) => printsGeneratedAlias(t, checker, depth + 1));
	return (
		(checker.isArrayType(type) || checker.isTupleType(type)) &&
		checker
			.getTypeArguments(type as ts.TypeReference)
			.some((t) => printsGeneratedAlias(t, checker, depth + 1))
	);
};

/**
 * The alias symbol a type may be named by: `type.aliasSymbol`, except a
 * svelte2tsx-generated one (`isSvelte2tsxGeneratedAlias`), which counts as no
 * alias at all. Every alias read in the tree builder and in name recovery goes
 * through it, so a generated alias is nameless throughout:
 *
 * - it never surfaces as a `reference` name or a union/intersection `alias`,
 *   since nothing exports it and it would be a dead lookup key
 * - it doesn't pre-empt recovery: a project alias over it
 *   (`type P = ComponentProps<typeof Button>`) is alias-lost
 *   (`isAliasLostType`), so it registers, recovers at use sites through
 *   either channel, and warns `alias_lost` when neither can
 * - what nothing recovers prints its structure (`printType` expands the
 *   alias), and a root whose flat string is the generated name keeps that
 *   structure (`resolveTypeInfo`)
 *
 * The flat strings are the checker's rendering and keep the generated name.
 */
export const linkableAliasSymbol = (type: ts.Type): ts.Symbol | undefined =>
	hasGeneratedAlias(type) ? undefined : type.aliasSymbol;

/** Whether the type is `null` or a union with a `null` member. */
const hasNullMember = (type: ts.Type): boolean =>
	type.isUnion()
		? type.types.some((t) => !!(t.flags & ts.TypeFlags.Null))
		: !!(type.flags & ts.TypeFlags.Null);

/**
 * The single owner of the optional-widening strip, shared with
 * `getTypeSignature` and `getNonOptionalType` (in
 * `typescript-extract-shared.ts`) so the flat string, the tree, and the
 * structural queries can't drift. Owns the `optional` gate too — a
 * non-`optional` position passes through, so call sites hand over the flag
 * rather than branching around the call. For a type at an `optional`-flagged
 * position (a `?`-marked or otherwise omittable declaration, or a tuple element):
 *
 * - a non-union carries no separate widening member to strip, so it passes
 *   through. Three shapes land here: `x?: undefined` (the written type and the
 *   widening coincide), and `x?: unknown` / `x?: any` (both absorb
 *   `undefined`). `getNonNullableType` must not run on any of them — it
 *   answers `{}` for `unknown`, which would report `x?: unknown` as `"{}"`
 * - a `null`-bearing union keeps its shape and reports `dropUndefined` — the
 *   walk drops only the widening member (so the alias survives) and the
 *   printer trims the printed suffix
 * - a union left with exactly one member after dropping `undefined` takes that
 *   member directly — it *is* the annotated type. Matters for a bare
 *   unconstrained type parameter (`c?: E`), where `getNonNullableType` can
 *   only answer `NonNullable<E>`
 * - every other union takes `getNonNullableType`, which rebuilds the union
 *   rather than picking a member (so a union of callables keeps its combined
 *   call signature) and preserves the alias symbol
 *
 * Under `exactOptionalPropertyTypes` the checker widens optional *properties*
 * not at all, so property sites gate `optional` off via `optionalWidened`
 * (in `typescript-extract-shared.ts`) and never reach the strip; optional
 * parameters and tuple elements widen under both modes and keep passing
 * `optional` unconditionally.
 */
export const optionalWideningTarget = (
	type: ts.Type,
	checker: ts.TypeChecker,
	optional: boolean
): { target: ts.Type; dropUndefined: boolean } => {
	if (!optional || !type.isUnion()) return { target: type, dropUndefined: false };
	if (hasNullMember(type)) return { target: type, dropUndefined: true };
	const nonUndefined = type.types.filter((t) => !(t.flags & ts.TypeFlags.Undefined));
	if (nonUndefined.length === 1) return { target: nonUndefined[0]!, dropUndefined: false };
	return { target: checker.getNonNullableType(type), dropUndefined: false };
};

/**
 * The type's non-anonymous symbol name (`__type`/`__object`/`__function` mark
 * anonymous shapes). The one anonymity rule shared by the recovery gate here,
 * the alias-lost predicate (`isAliasLostType`), and the registry's safety-gate
 * walk (`typescript-alias-registry.ts`) — never `ObjectFlags.Anonymous`, which
 * real inferred schema outputs (zod's and valibot's are `Mapped | Instantiated`)
 * don't carry.
 */
export const namedSymbolName = (type: ts.Type): string | undefined => {
	const name = type.symbol?.name;
	return name && !name.startsWith('__') ? name : undefined;
};

/**
 * Whether a type is a module object — `typeof import("./dep.ts")`, from an
 * `import()` expression or `typeof` over a namespace import. Mirrors the
 * checker's own external-module test: the `ValueModule` flag plus a quoted
 * symbol name (a source file's symbol is named by its quoted specifier; a
 * `namespace Foo {}` symbol carries the flag with a plain name and stays out).
 */
const isModuleObjectType = (type: ts.Type): boolean => {
	const symbol: ts.Symbol | undefined = type.symbol;
	return (
		symbol !== undefined &&
		(symbol.flags & ts.SymbolFlags.ValueModule) !== 0 &&
		symbol.name.startsWith('"')
	);
};

/**
 * Whether a type is the value side of a class, enum, or namespace
 * (`typeof A`): the symbol's own value type, which the checker prints as
 * `typeof A`, never the type the name `A` references (a class's instances, an
 * enum's members).
 */
const isValueSideType = (type: ts.Type, checker: ts.TypeChecker): boolean => {
	const symbol: ts.Symbol | undefined = type.symbol;
	return (
		symbol !== undefined &&
		(symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Enum | ts.SymbolFlags.ValueModule)) !==
			0 &&
		checker.getTypeOfSymbol(symbol) === type
	);
};

/**
 * Whether the checker kept no name for a type-alias declaration's resolved
 * type: no alias symbol (the checker still prints `type A = B` as `B`), no
 * nominal symbol (interfaces/classes/enums print their own name), and not an
 * interned terminal (`type A = string` and `type A = 'x'` carry no alias
 * symbol either but print fine). True for the expansion-prone class the alias
 * registry targets and the `alias_lost` diagnostic reports —
 * indexed-access and conditional right-hand sides (`z.infer<typeof S>` et
 * al.), whose resolution lands on a pre-existing interned type that TypeScript
 * never retroactively stamps an alias symbol on.
 *
 * An alias whose only alias symbol is svelte2tsx-generated counts as lost
 * (`linkableAliasSymbol`): `type P = ComponentProps<typeof Button>` over inline
 * props prints as `$$ComponentProps`, a name no consumer can look up.
 *
 * The exception is a lost alias over an array root: `namedSymbolName` names it
 * `Array`, so the predicate is false and it never registers.
 */
export const isAliasLostType = (type: ts.Type): boolean =>
	linkableAliasSymbol(type) === undefined &&
	namedSymbolName(type) === undefined &&
	!(type.flags & (INTRINSIC_FLAGS | ts.TypeFlags.Literal));

/**
 * Whether a type is a union of literals only (`z.enum` outputs — a lost alias
 * over one degrades mildly and readably, so the `alias_lost` diagnostic
 * excludes it). Enum-member literals match too.
 */
export const isLiteralOnlyUnion = (type: ts.Type): boolean =>
	type.isUnion() && type.types.every((t) => !!(t.flags & ts.TypeFlags.Literal));

/**
 * Whether a type is an intersection carrying an intrinsic or literal member —
 * the `.brand()` shape (`string & BRAND<'x'>`). Such aliases are lost but
 * unrecoverable, readable, and author-unfixable, so the `alias_lost`
 * diagnostic excludes them.
 */
export const isBrandLikeIntersection = (type: ts.Type): boolean =>
	type.isIntersection() &&
	type.types.some((t) => !!(t.flags & (INTRINSIC_FLAGS | ts.TypeFlags.Literal)));

/**
 * Whether a type is a brand the checker names by a generic's instantiation
 * (`Branded<string, "Uuid">`, `Flavored<string, "Id">`): a brand-like
 * intersection whose alias takes type arguments. The generic is the schema or
 * brand library's, so the name says nothing of which brand it is; a
 * non-generic alias (`type FactHash = string & Brand<'FactHash'>`) is the
 * brand's own name, which the checker already prints and recovery never
 * overrides.
 */
export const isGenericallyNamedBrand = (type: ts.Type): boolean =>
	isBrandLikeIntersection(type) && (type.aliasTypeArguments?.length ?? 0) > 0;

/**
 * Whether a type alias names a brand the checker prints by its generic
 * (`isGenericallyNamedBrand`): `type Uuid = Infer<typeof Uuid>` over a schema
 * `brand(…)` computes to `Branded<string, "Uuid">`, so `Uuid` is nowhere in
 * output. Not alias-lost (`isAliasLostType`), since the type has an alias;
 * the registry takes it anyway. Only the alias whose name is the brand's own
 * (a string-literal type argument equal to it) counts, so an alias of the
 * brand under another name (`type MemberId = Infer<typeof MemberId>` over
 * `meta(Uuid, …)`, the same type) never claims the brand's uses. An
 * instantiation is one type per argument list, so the identity match claims
 * exactly that brand.
 *
 * @param name - the alias's exported name
 */
export const isRenamedBrand = (type: ts.Type, name: string): boolean =>
	isGenericallyNamedBrand(type) &&
	type.aliasTypeArguments!.some((arg) => arg.isStringLiteral() && arg.value === name);

/** A name registered for an alias-lost type — see `buildAliasRegistry` in `typescript-alias-registry.ts`. */
export interface AliasRegistryEntry {
	/** The alias's importable name. */
	name: string;
	/** The `ModuleJson.path` of the module declaring the alias. */
	module: string;
}

/**
 * Identity-keyed registry of exported alias-lost type aliases, consulted by
 * the tree builder at nameless positions behind written-name recovery. Built
 * per analysis cycle by `buildAliasRegistry` (`typescript-alias-registry.ts`);
 * `undefined` wherever no pre-pass ran (registry recovery disabled, written
 * recovery unaffected).
 *
 * Registry hits must be linkable: identity-exact matches against aliases the
 * output documents. That's why `@nodocs` aliases and aliases in gated modules
 * (`internal/`) never register, and why package aliases never do ("never name
 * what the project didn't declare").
 */
export interface AliasRegistry {
	/** Checker type identity → the winning alias (`compareStrings` name-then-module tie-break). */
	byType: Map<ts.Type, AliasRegistryEntry>;
	/**
	 * Union member-set key (`unionMemberSetKey`) → the winning alias, for
	 * registered unions only. Consulted at optional-widened positions, where a
	 * `null`-bearing union flattens with the widening `undefined` into a type
	 * object the identity lookup can never match — the registered members
	 * survive by identity inside the widened union, so the set matches exactly.
	 */
	byMemberSet: Map<string, AliasRegistryEntry>;
	/**
	 * Alias declarations the `alias_lost` warning has fired for this cycle.
	 * Re-export synthesis re-analyzes canonical declarations
	 * (`synthesizeCrossFileAlias`, within-file renames), so one declaration can
	 * reach `warnAliasLost` from several analyzing sites in a cycle — this set
	 * dedupes to one warning per declaration. It rides on the registry because
	 * the registry is the one cycle-scoped object every warn site already holds
	 * (the warning is gated on a registry being in hand).
	 */
	warnedAliasLost: Set<TypeAliasLike>;
}

/** `ts.Type` with the internal `id` field (absent from the public declarations). */
interface TypeWithId extends ts.Type {
	id?: number;
}

/**
 * The member-set key of a union — sorted internal type ids, `undefined`
 * filtered — or `undefined` when unusable (an internal-API `id` missing, or
 * fewer than two non-`undefined` members, a set no widened-union lookup can
 * produce). One function for both sides so registration and lookup can't
 * drift. Identity safety carries over from the ids: two unions share a key
 * only when they share their non-`undefined` members by object identity.
 */
export const unionMemberSetKey = (type: ts.UnionType): string | undefined => {
	const ids: Array<number> = [];
	for (const t of type.types) {
		if (t.flags & ts.TypeFlags.Undefined) continue;
		const id = (t as TypeWithId).id;
		if (typeof id !== 'number') return undefined;
		ids.push(id);
	}
	if (ids.length < 2) return undefined;
	ids.sort((a, b) => a - b);
	return ids.join(',');
};

/**
 * Lookup from checker type identity to the name the written annotation used
 * for it — the recovery channel for aliases TypeScript dropped. Produced by
 * `createWrittenNameLookup`; `undefined` at call sites with no written
 * annotation to read.
 */
type WrittenNameLookup = (type: ts.Type) => string | undefined;

/**
 * The name a module exports an aliased symbol under, or `undefined` when the
 * alias names no export (a default or namespace import, a star re-export).
 *
 * The one rule shared by both name-recovery channels — this file's written-name
 * lookup and `externalTypeRefText`'s textual substitution
 * (`typescript-extract-shared.ts`). Both specifier kinds carry the name, on
 * opposite sides of their own `as`: an `ImportSpecifier` takes the module's
 * side, its `propertyName` (`import type {Bag as B}` → `Bag`, `B` being this
 * file's private spelling), while an `ExportSpecifier` *is* the module's side,
 * so its `name` is what it publishes (`export {Internal as Public}` → `Public`,
 * `Internal` being the other module's). Unrenamed, both collapse to the one
 * name written.
 *
 * Stopping at a specifier rather than resolving the whole alias chain is what
 * makes the result importable: the chain ends at the *declaration's* name,
 * which a module renaming on the way out never exports — recovering `Internal`
 * there names something no consumer of that module can reach.
 */
export const specifierExportedName = (symbol: ts.Symbol): string | undefined => {
	if (!(symbol.flags & ts.SymbolFlags.Alias)) return undefined;
	const decls = symbol.getDeclarations();
	if (!decls) return undefined;
	// an import binding is the nearer hop when a symbol carries both, and the
	// only one whose local spelling can differ from what it names
	const imported = decls.find(ts.isImportSpecifier);
	if (imported) return (imported.propertyName ?? imported.name).text;
	return decls.find(ts.isExportSpecifier)?.name.text;
};

/**
 * The importable name a written type reference resolves to — through import
 * aliases (`import {Original as Renamed}` yields `Original`), so the recovered
 * name is the one a consumer can look up, not a file-local spelling.
 *
 * A specifier stops the walk at the name its module exports
 * (`specifierExportedName`), whether the reference reaches it through an import
 * binding or namespace-qualified through the re-export itself. Only an alias
 * naming no export — a default or namespace import — falls through to the whole
 * chain, where the declaration's own name is the only name there is.
 */
const referenceNodeName = (
	node: ts.TypeReferenceNode,
	checker: ts.TypeChecker
): string | undefined => {
	const symbol = checker.getSymbolAtLocation(node.typeName);
	if (!symbol) return undefined;
	const exported = specifierExportedName(symbol);
	if (exported !== undefined) return exported;
	return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol).name : symbol.name;
};

/**
 * The name a written type reference contributes to written-name recovery, or
 * `undefined` when it names nothing recoverable — the eligibility rule
 * `buildWrittenNameMap` documents, shared with the lost-union grouping in
 * `orderByWrittenUnion`. `type` is the checker's reading of `node`.
 */
const writtenReferenceName = (
	node: ts.TypeNode,
	type: ts.Type,
	checker: ts.TypeChecker
): string | undefined => {
	if (!ts.isTypeReferenceNode(node) || node.typeArguments?.length) return undefined;
	if (type.flags & (INTRINSIC_FLAGS | ts.TypeFlags.Literal | ts.TypeFlags.TypeParameter)) {
		return undefined;
	}
	const name = referenceNodeName(node, checker);
	// a written generated alias (svelte2tsx's own annotations) names nothing
	if (hasGeneratedAlias(type) && name === type.aliasSymbol?.name) return undefined;
	return name;
};

/**
 * Map each bare type reference in a written annotation to its resolved name,
 * keyed by checker type identity. Identity holds at arbitrary depth and is
 * order-independent, so no positional correspondence between written and
 * checker type arguments is needed — the union walk reorders members and the
 * checker collapses `Array<X>` to `X[]` without breaking the lookup.
 *
 * Only argument-less `TypeReferenceNode`s enter the map: `typeof x`
 * (`TypeQueryNode`), `import('…').X` (`ImportTypeNode`), and inline type
 * literals are excluded by node kind, and a written instantiation
 * (`z.infer<typeof S>`, `Extract<D, …>`) is excluded because its bare symbol
 * name misrepresents it — dropping the arguments would emit
 * `{kind: 'reference', name: 'infer'}`. A reference resolving to a type
 * parameter is excluded (a written `T` names nothing recoverable), as is one
 * resolving to an interned type — intrinsics and literals are shared
 * program-wide, so a name for one would claim every unrelated occurrence in
 * the tree, and their canonical rendering is already the simplest truth
 * (`type A = Box['s']` over a `string` property stays `string`). The
 * first-written name wins when two references resolve to one type.
 */
const buildWrittenNameMap = (node: ts.TypeNode, checker: ts.TypeChecker): Map<ts.Type, string> => {
	const map = new Map<ts.Type, string>();
	const walk = (n: ts.Node): void => {
		if (ts.isTypeReferenceNode(n) && !n.typeArguments?.length) {
			try {
				const type = checker.getTypeFromTypeNode(n);
				if (!map.has(type)) {
					const name = writtenReferenceName(n, type, checker);
					if (name !== undefined) map.set(type, name);
				}
			} catch {
				// a malformed or unresolved annotation contributes no entry
			}
		}
		// the callback must return undefined — `ts.forEachChild` short-circuits
		// on a truthy return and would silently visit only the first child
		ts.forEachChild(n, walk);
	};
	walk(node);
	return map;
};

/**
 * A `WrittenNameLookup` over an annotation node, or `undefined` without one.
 * The map builds lazily on first lookup — most trees never reach a nameless
 * node (or are absent entirely), so most annotations are never walked.
 */
const createWrittenNameLookup = (
	node: ts.TypeNode | undefined,
	checker: ts.TypeChecker
): WrittenNameLookup | undefined => {
	if (!node) return undefined;
	let map: Map<ts.Type, string> | undefined;
	return (type) => (map ??= buildWrittenNameMap(node, checker)).get(type);
};

/** Unwrap any parentheses around a written type node (`('a' | 'b')`). */
const unwrapParenthesizedType = (node: ts.TypeNode): ts.TypeNode => {
	let inner = node;
	while (ts.isParenthesizedTypeNode(inner)) inner = inner.type;
	return inner;
};

/**
 * Lookup from a checker union to the written union node it was built from at
 * this site — the source of written member order (`writtenUnionMemberTypes`).
 * Produced by `createWrittenUnionLookup`; `undefined` at call sites with no
 * written annotation to read.
 */
type WrittenUnionLookup = (type: ts.UnionType) => WrittenUnionEntry | undefined;

/**
 * A written union node for a member set, `ambiguous` when another written
 * union with other text shares the set: it may order the members it borrows,
 * but its members aren't followed (`followWrittenMember`), since they may not
 * be the ones written at the position being built.
 */
interface WrittenUnionEntry {
	node: ts.UnionTypeNode;
	ambiguous: boolean;
}

/**
 * The key a written union and a checker union share: the member set
 * (`unionMemberSetKey`), or for a union of one member besides `undefined`
 * (`X | undefined`, whose member set is too small for that key), the member's
 * own identity.
 */
const writtenUnionKey = (type: ts.UnionType): string | undefined => {
	const key = unionMemberSetKey(type);
	if (key !== undefined) return key;
	const others = type.types.filter((t) => !(t.flags & ts.TypeFlags.Undefined));
	const id = others.length === 1 ? (others[0] as TypeWithId).id : undefined;
	return typeof id === 'number' && others.length < type.types.length ? `only:${id}` : undefined;
};

/**
 * Map each outermost union node in a written annotation to its member-set key
 * (`unionMemberSetKey`). Outermost because a union nested directly in a union
 * is flattened into it by the checker (parentheses don't count as nesting), so
 * only the outer node has a checker union of its own; a union under another
 * kind of node (`M<'a' | 'b'>`, `['a' | 'b']`) is outermost in its own right.
 *
 * Keyed by member set rather than identity so the lookup survives the
 * rebuilds between the written node and the type the tree walks: the
 * optional-widening `undefined` (filtered from the key) and
 * `getNonNullableType`, which builds a new union over the same members. The
 * cost is that two written unions over one member set share the first one
 * written, so a later one takes the first one's order and its lost-union
 * grouping (`[Lost | null, 'a' | 'b' | null]` names both positions `Lost`), the
 * same identity borrow `buildWrittenNameMap` has.
 */
const buildWrittenUnionMap = (
	node: ts.TypeNode,
	checker: ts.TypeChecker
): Map<string, WrittenUnionEntry> => {
	const map = new Map<string, WrittenUnionEntry>();
	const walk = (n: ts.Node): void => {
		if (ts.isUnionTypeNode(n) && !isNestedInUnion(n)) {
			try {
				const type = checker.getTypeFromTypeNode(n);
				const key = type.isUnion() ? writtenUnionKey(type) : undefined;
				const incumbent = key === undefined ? undefined : map.get(key);
				if (key === undefined) {
					// no key, no entry
				} else if (!incumbent) {
					map.set(key, { node: n, ambiguous: false });
				} else if (incumbent.node.getText() !== n.getText()) {
					incumbent.ambiguous = true;
				}
			} catch {
				// a malformed or unresolved annotation contributes no entry
			}
		}
		// the callback must return undefined — see `buildWrittenNameMap`
		ts.forEachChild(n, walk);
	};
	walk(node);
	return map;
};

/** Whether a union node sits directly in another union, parentheses aside. */
const isNestedInUnion = (node: ts.UnionTypeNode): boolean => {
	let parent = node.parent;
	while (parent !== undefined && ts.isParenthesizedTypeNode(parent)) parent = parent.parent;
	return parent !== undefined && ts.isUnionTypeNode(parent);
};

/**
 * A `WrittenUnionLookup` over an annotation node, or `undefined` without one.
 * Lazy like `createWrittenNameLookup`: the map builds on the first union the
 * tree meets.
 */
const createWrittenUnionLookup = (
	node: ts.TypeNode | undefined,
	checker: ts.TypeChecker
): WrittenUnionLookup | undefined => {
	if (!node) return undefined;
	let map: Map<string, WrittenUnionEntry> | undefined;
	return (type) => {
		const key = writtenUnionKey(type);
		return key === undefined ? undefined : (map ??= buildWrittenUnionMap(node, checker)).get(key);
	};
};

/**
 * What a tree build reads off the written annotation at its site — the two
 * name-recovery channels plus the self-skip flag, and the written unions that
 * order union members. Constructed once per
 * `resolveTypeInfo`/`restElementForms` call.
 */
interface NameRecovery {
	/** Names from the written annotation at this site, when one exists. */
	written: WrittenNameLookup | undefined;
	/** Written union nodes from the annotation at this site, when one exists. */
	writtenUnions: WrittenUnionLookup | undefined;
	/** Names from the analyzed set's exported lost aliases, when a pre-pass ran. */
	registry: AliasRegistry | undefined;
	/**
	 * Suppress registry hits for the root node — set at a type-alias
	 * declaration's own site, where a lost declared type is (or ties with) its
	 * own registry entry and a hit would collapse the declaration's structural
	 * tree to a self- or twin-reference. Root-only by position, not identity:
	 * nested self-hits stay live so a recursive lost type terminates with a
	 * name instead of elided text.
	 */
	suppressRegistryAtRoot: boolean;
	/**
	 * Written tuple nodes from the annotation at this site, when one exists
	 * and members follow (`followMembers`).
	 */
	writtenTuples: WrittenTupleLookup | undefined;
	/**
	 * Whether union members and tuple elements with a written node follow it
	 * (`followWrittenMember`). Off at a type-alias declaration's own site, which
	 * documents its definition.
	 */
	followMembers: boolean;
	/**
	 * Set once a member or element took its followed node: the tree then says
	 * what its flat string doesn't (`[keyof A]` printed as the expansion), so
	 * `resolveTypeInfo` keeps it however little structure it has.
	 */
	followed: boolean;
}

/** The one `NameRecovery` constructor — see the interface for field semantics. */
const createNameRecovery = (
	writtenNode: ts.TypeNode | undefined,
	checker: ts.TypeChecker,
	registry: AliasRegistry | undefined,
	suppressRegistryAtRoot = false,
	followMembers = !suppressRegistryAtRoot
): NameRecovery => ({
	written: createWrittenNameLookup(writtenNode, checker),
	writtenUnions: createWrittenUnionLookup(writtenNode, checker),
	registry,
	suppressRegistryAtRoot,
	writtenTuples: followMembers ? createWrittenTupleLookup(writtenNode, checker) : undefined,
	followMembers,
	followed: false
});

/**
 * Lookup from a checker tuple to the written tuple node it was read from at
 * this site. Produced by `createWrittenTupleLookup`.
 */
type WrittenTupleLookup = (type: ts.Type) => ts.TupleTypeNode | undefined;

/**
 * A `WrittenTupleLookup` over an annotation node, or `undefined` without one.
 * Keyed by type identity, built lazily like `createWrittenNameLookup`. Tuple
 * types are interned, so two written tuples can share one type; when their
 * text differs neither is returned, since either may not be the one written
 * at the position being built.
 */
const createWrittenTupleLookup = (
	node: ts.TypeNode | undefined,
	checker: ts.TypeChecker
): WrittenTupleLookup | undefined => {
	if (!node) return undefined;
	// `null` marks a tuple type written two ways, whose elements never follow
	let map: Map<ts.Type, ts.TupleTypeNode | null> | undefined;
	const build = (): Map<ts.Type, ts.TupleTypeNode | null> => {
		const built = new Map<ts.Type, ts.TupleTypeNode | null>();
		const walk = (n: ts.Node): void => {
			if (ts.isTupleTypeNode(n)) {
				try {
					const type = checker.getTypeFromTypeNode(n);
					const incumbent = built.get(type);
					if (incumbent === undefined) built.set(type, n);
					else if (incumbent !== null && incumbent.getText() !== n.getText()) built.set(type, null);
				} catch {
					// a malformed or unresolved annotation contributes no entry
				}
			}
			// the callback must return undefined — see `buildWrittenNameMap`
			ts.forEachChild(n, walk);
		};
		walk(node);
		return built;
	};
	return (type) => (map ??= build()).get(type) ?? undefined;
};

/**
 * The reference node recovered for a type the checker has no name for, or
 * `undefined`. Fires only at nameless positions — a type carrying an alias
 * symbol or a non-anonymous symbol is the checker's to name (never
 * overridden, except a brand's alias when it is a generic's instantiation,
 * which names the library's generic rather than the brand:
 * `isGenericallyNamedBrand`), and recovery substitutes the whole node rather than grafting a
 * recovered name onto checker structure: where the checker dropped the alias
 * it expands the structure into the flat string anyway, so the tree's
 * contribution is the name the string lost.
 *
 * Channel order: written annotation first (the author's spelling at this
 * site), then the alias registry by type identity, then — only at
 * optional-widened union positions (`memberSetEligible`, the sibling of
 * `dropUndefined`) — the registry's member-set side index, which is what
 * recovers a `null`-bearing lost union that the widening flattened past
 * identity match.
 *
 * Registry hits carry `module` — the winning entry's declaring
 * `ModuleJson.path`, always an emitted module since gated modules never
 * register — so renderers can link collision-exactly. Written hits
 * deliberately don't: the written name is whatever the author spelled at this
 * site (possibly not the registry's winner), and resolving its module would
 * need source-options threading the written channel doesn't have.
 */
const recoveredReference = (
	type: ts.Type,
	recovery: NameRecovery,
	depth: number,
	memberSetEligible = false
): TypeJson | undefined => {
	if (recovery.written === undefined && recovery.registry === undefined) return undefined;
	if (namedSymbolName(type) !== undefined) return undefined;
	// a brand the checker names by its generic's instantiation recovers
	// (`isGenericallyNamedBrand`)
	if (linkableAliasSymbol(type) !== undefined && !isGenericallyNamedBrand(type)) return undefined;
	const written = recovery.written?.(type);
	if (written !== undefined) return { kind: 'reference', name: written };
	const { registry } = recovery;
	if (registry === undefined) return undefined;
	if (depth === 0 && recovery.suppressRegistryAtRoot) return undefined;
	let entry = registry.byType.get(type);
	if (entry === undefined && memberSetEligible && type.isUnion()) {
		const key = unionMemberSetKey(type);
		if (key !== undefined) entry = registry.byMemberSet.get(key);
	}
	if (entry === undefined) return undefined;
	return { kind: 'reference', name: entry.name, module: entry.module };
};

/**
 * The symbol name of a named generic instantiation (`Snippet<[a: string]>`,
 * `Map<string, B>`) — checker `Reference`-flagged, non-anonymous symbol,
 * carrying type arguments — or `undefined` for everything else. One predicate
 * for the two decisions that must agree: the callable-classification
 * exception (such a type is a `reference` node even when it has call
 * signatures) and the object branch's reference emission. Tuples never match
 * (their references carry no symbol); bare and aliased signatures are
 * `Anonymous`-flagged; non-generic callable interfaces either aren't
 * `Reference`-flagged (thisless) or carry no type arguments (the declared
 * type of a `this`-referencing interface or a class is its own `Reference`
 * with an empty argument list) — all of these stay `function` nodes.
 */
export const referenceSymbolName = (type: ts.Type, checker: ts.TypeChecker): string | undefined => {
	if (!(type.flags & ts.TypeFlags.Object)) return undefined;
	if (!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return undefined;
	const name = namedSymbolName(type);
	if (name === undefined) return undefined;
	return checker.getTypeArguments(type as ts.TypeReference).length > 0 ? name : undefined;
};

/**
 * Type flags rendered as a terminal `{kind: 'intrinsic'}` node. `Boolean` is
 * included so the check runs before the union branch — the `boolean` type is
 * itself a union (`true | false`) and would otherwise expand.
 */
const INTRINSIC_FLAGS =
	ts.TypeFlags.Any |
	ts.TypeFlags.Unknown |
	ts.TypeFlags.String |
	ts.TypeFlags.Number |
	ts.TypeFlags.BigInt |
	ts.TypeFlags.Boolean |
	ts.TypeFlags.ESSymbol |
	ts.TypeFlags.UniqueESSymbol |
	ts.TypeFlags.Void |
	ts.TypeFlags.Undefined |
	ts.TypeFlags.Null |
	ts.TypeFlags.Never |
	ts.TypeFlags.NonPrimitive;

/** The `{value, text}` node for a literal type, or `undefined` when not a literal. */
const literalNode = (type: ts.Type, checker: ts.TypeChecker): TypeJson | undefined => {
	// string/number literals cover enum members too — an enum member is a literal
	// with the EnumLiteral flag, and `typeToString` prints its qualified name
	// (`MyEnum.FOO`) while `value` stays the runtime value
	if (type.isStringLiteral()) {
		return { kind: 'literal', value: type.value, text: printType(type, checker) };
	}
	if (type.isNumberLiteral()) {
		// a non-finite number (`1e999`, or an enum member initialized to `1 / 0` or
		// `0 / 0`) has no JSON form, so `value` carries its `String()` rendering,
		// like a bigint; `text` can't stand in, since an enum member prints its name
		const { value } = type;
		return {
			kind: 'literal',
			value: Number.isFinite(value) ? value : String(value),
			text: printType(type, checker)
		};
	}
	if (type.flags & ts.TypeFlags.BooleanLiteral) {
		const text = printType(type, checker);
		return { kind: 'literal', value: text === 'true', text };
	}
	if (type.flags & ts.TypeFlags.BigIntLiteral) {
		// pseudo-bigint has no JSON-representable value; the printed text carries both roles
		const text = printType(type, checker);
		return { kind: 'literal', value: text, text };
	}
	return undefined;
};

/** Alias name for a union node — the alias symbol, or the enum symbol for enum-member unions. */
const unionAlias = (type: ts.Type): string | undefined =>
	linkableAliasSymbol(type)?.name ??
	(type.flags & ts.TypeFlags.EnumLiteral ? type.symbol?.name : undefined);

/** `ts.UnionType` with the internal `origin` field the printer reads (absent from the public declarations). */
interface UnionTypeWithOrigin extends ts.UnionType {
	origin?: ts.Type;
}

/** Recursively expand nested unions, mirroring the checker's flattening. */
const flattenUnionMembers = (types: ReadonlyArray<ts.Type>, out: Array<ts.Type>): void => {
	for (const t of types) {
		if (t.isUnion()) flattenUnionMembers(t.types, out);
		else out.push(t);
	}
};

/**
 * A union's members in the checker's order, with its grouping kept — the
 * *slots* `writtenUnionMemberTypes` reorders, and the order the tree falls
 * back to. `ts.UnionType.types` is the checker's normalized list: flattened
 * and sorted by internal type id, which is type-creation order, so it follows
 * no written order (`'a' | 'b' | null` normalizes to `null, "a", "b"`) and can
 * shift with what was created first elsewhere in the program. The union's
 * `origin` — the denormalized union the flat strings are printed from — keeps
 * the grouping but not the written order: its entries are sorted by type id
 * too, so a member written as a named sub-union survives as its own
 * alias-carrying entry (`E | null` keeps `E` instead of flattening to enum
 * literals), wherever its id lands it (`Size | 'x'` and `'x' | Size` both
 * print in one order).
 *
 * `origin` is internal API, so the access is typed locally and validated
 * before use: flattening the origin's nested unions must reproduce the
 * normalized list exactly (same length, same member identities), else fall
 * back to the normalized list. The check guards API drift and any
 * normalization `origin` doesn't mirror (e.g. subtype reduction —
 * `'a' | string` normalizes to `string`, and the walk must not resurrect the
 * dropped literal).
 */
const unionMemberTypes = (type: ts.UnionType): ReadonlyArray<ts.Type> => {
	const origin = (type as UnionTypeWithOrigin).origin;
	if (!origin?.isUnion()) return type.types;
	const flattened: Array<ts.Type> = [];
	flattenUnionMembers(origin.types, flattened);
	if (flattened.length !== type.types.length) return type.types;
	const normalized = new Set<ts.Type>(type.types);
	if (!flattened.every((t) => normalized.has(t))) return type.types;
	return origin.types;
};

/**
 * The written union node an aliased union was declared with: the alias
 * declaration's right-hand side (a typedef's included: `@typedef {'b' | 'a'} A`
 * orders like `type A = 'b' | 'a'`), for a non-generic alias whose right-hand
 * side is a union. A generic alias declines — its declaration's members are written
 * over the type parameters, not the instantiation's arguments. An alias local
 * to a generic scope passes this gate (no type arguments of its own) but
 * writes the outer type parameters; `orderByWrittenUnion`'s validation
 * rejects it.
 */
const aliasUnionNode = (type: ts.Type): ts.UnionTypeNode | undefined => {
	const alias = type.aliasSymbol;
	if (alias === undefined || type.aliasTypeArguments?.length) return undefined;
	const declaration = alias.declarations?.find(isTypeAliasLike);
	if (declaration === undefined || typeAliasTypeParameters(declaration).length) return undefined;
	const written = typeAliasTypeNode(declaration);
	const rhs = written && unwrapParenthesizedType(written);
	return rhs && ts.isUnionTypeNode(rhs) ? rhs : undefined;
};

/**
 * A union's members in written order (`writtenUnionMemberTypes`). A member
 * keyed in `groupNames` is an alias-lost union written whole at that position
 * (see `orderByWrittenUnion`): it stands for its leaves, and `buildUnion`
 * emits it as `{kind: 'reference', name}` with the mapped name.
 */
interface WrittenUnionOrder {
	members: ReadonlyArray<ts.Type>;
	groupNames: ReadonlyMap<ts.Type, string>;
	/** The written node of each member written as itself, for `followWrittenMember`. */
	writtenNodes: ReadonlyMap<ts.Type, ts.TypeNode>;
}

/**
 * Reorder `slots` (`unionMemberTypes`) by a written union node, or
 * `undefined` when the written node doesn't account for every slot.
 *
 * Each slot is a leaf member or a named sub-union the checker kept whole, and
 * every leaf maps to the slot that holds it. The walk visits the written
 * members in order and places a member's slot at its first appearance, so a
 * duplicate written member places once. A written member that isn't its own
 * slot is a sub-union the checker flattened:
 *
 * - a reference to an alias-lost union (`LostUnion | null`, where `LostUnion`
 *   is over an indexed access) places as one group at its written position,
 *   named as written-name recovery would name it (`writtenReferenceName`, so
 *   through import renames) — the checker keeps no trace of the nameless
 *   sub-union, so the written reference is the only signal left. It groups
 *   only when it covers whole slots none of which is placed yet; a leaf
 *   subtype reduction absorbed (`LostUnion | string`) or one an earlier member
 *   placed (`'a' | LostUnion`) falls back to the next case, as does an
 *   `undefined` leaf the optional-widening strip removed (`x?: LostU | 'z'`
 *   where `LostU` includes `undefined`) — the member-set match can't tell that
 *   strip from a type operator removing `undefined` (`Exclude<LostU, undefined>`)
 * - anything else (`boolean`, an alias the slots lost, a lost union that can't
 *   group) places its leaves in its own written order (its alias
 *   declaration's, recursively), then any leaves left in the checker's order
 *
 * A written member matching no slot (one subtype reduction absorbed, like
 * `'a'` beside `string`, or `never`) is skipped.
 *
 * Validation: every slot except `undefined` must be placed, else the caller
 * falls back to the checker's order. An unplaced `undefined` is the optional
 * widening, which no written node carries; it appends, and
 * `sinkNullishLast` moves it to the end anyway.
 */
const orderByWrittenUnion = (
	unionNode: ts.UnionTypeNode,
	slots: ReadonlyArray<ts.Type>,
	checker: ts.TypeChecker
): WrittenUnionOrder | undefined => {
	const slotOf = new Map<ts.Type, ts.Type>();
	for (const slot of slots) {
		slotOf.set(slot, slot);
		if (slot.isUnion()) {
			const leaves: Array<ts.Type> = [];
			flattenUnionMembers(slot.types, leaves);
			for (const leaf of leaves) slotOf.set(leaf, slot);
		}
	}
	const ordered: Array<ts.Type> = [];
	const placed = new Set<ts.Type>();
	const groupNames = new Map<ts.Type, string>();
	const writtenNodes = new Map<ts.Type, ts.TypeNode>();
	const place = (type: ts.Type, node?: ts.TypeNode): boolean => {
		const slot = slotOf.get(type);
		if (slot === undefined) return false;
		if (!placed.has(slot)) {
			placed.add(slot);
			ordered.push(slot);
			// a member written as its own slot can follow its written node
			if (node !== undefined && slot === type) writtenNodes.set(slot, node);
		}
		return true;
	};
	// places a written alias-lost union as one named group, or declines
	const placeGroup = (node: ts.TypeNode, type: ts.UnionType): boolean => {
		if (unionAlias(type) !== undefined) return false;
		const name = writtenReferenceName(node, type, checker);
		if (name === undefined) return false;
		const leaves: Array<ts.Type> = [];
		flattenUnionMembers(type.types, leaves);
		const covered = new Set<ts.Type>();
		for (const leaf of leaves) {
			const slot = slotOf.get(leaf);
			if (slot === undefined || placed.has(slot)) return false;
			covered.add(slot);
		}
		// a named sub-union slot must lie wholly inside the group (a leaf maps to
		// one slot only — overlapping named slots fail `unionMemberTypes`'s origin
		// validation)
		const leafSet = new Set(leaves);
		for (const slot of covered) {
			if (slot.isUnion() && !slot.types.every((t) => leafSet.has(t))) return false;
		}
		for (const slot of covered) placed.add(slot);
		ordered.push(type);
		groupNames.set(type, name);
		return true;
	};
	// guards a recursive alias against revisiting its own declaration
	const visitedAliasNodes = new Set<ts.UnionTypeNode>();
	// `follow` is off inside an alias's right-hand side, whose members order
	// the union but aren't the site's written annotation
	const visit = (written: ts.TypeNode, follow = true): void => {
		const node = unwrapParenthesizedType(written);
		if (ts.isUnionTypeNode(node)) {
			for (const member of node.types) visit(member, follow);
			return;
		}
		let type: ts.Type;
		try {
			type = checker.getTypeFromTypeNode(node);
		} catch {
			return;
		}
		if (place(type, follow ? node : undefined) || !type.isUnion() || placeGroup(node, type)) {
			return;
		}
		const aliasNode = aliasUnionNode(type);
		if (aliasNode !== undefined && !visitedAliasNodes.has(aliasNode)) {
			visitedAliasNodes.add(aliasNode);
			visit(aliasNode, false);
		}
		const leaves: Array<ts.Type> = [];
		flattenUnionMembers(sinkNullishLast(unionMemberTypes(type)), leaves);
		for (const leaf of leaves) place(leaf);
	};
	visit(unionNode);
	for (const slot of slots) {
		if (placed.has(slot)) continue;
		if (!(slot.flags & ts.TypeFlags.Undefined)) return undefined;
		ordered.push(slot);
	}
	return { members: ordered, groupNames, writtenNodes };
};

/**
 * A union's members in written order, or `undefined` when no written union
 * node is recoverable (or none accounts for every member), leaving the
 * checker's order. Two sources, in precedence order:
 *
 * 1. the alias declaration's right-hand side, for a non-generic aliased union
 *    (`aliasUnionNode`) — the author's order for that union at every use,
 *    inferred positions included
 * 2. the union written in the annotation at this site (`WrittenUnionLookup`),
 *    matched by member set
 *
 * Either source can group a written alias-lost union into one named member
 * (`orderByWrittenUnion`), so an aliased union recovers its lost members at
 * every use too. A source that fails validation falls through to the next.
 */
const writtenUnionMemberTypes = (
	type: ts.UnionType,
	checker: ts.TypeChecker,
	recovery: NameRecovery
): WrittenUnionOrder | undefined => {
	const aliasNode = aliasUnionNode(type);
	if (aliasNode !== undefined) {
		const ordered = orderByWrittenUnion(aliasNode, unionMemberTypes(type), checker);
		// an alias's right-hand side orders its members, but only a site's own
		// annotation is followed (`followWrittenMember`)
		if (ordered !== undefined) return { ...ordered, writtenNodes: new Map() };
	}
	// consulted only past the alias source, so the site map stays unbuilt
	// wherever aliases answer
	const site = recovery.writtenUnions?.(type);
	if (site === undefined) return undefined;
	const ordered = orderByWrittenUnion(site.node, unionMemberTypes(type), checker);
	return ordered && site.ambiguous ? { ...ordered, writtenNodes: new Map() } : ordered;
};

/**
 * Sink `null` then `undefined` to the end, everything else keeping its list
 * order — the printer's convention for whatever list it prints from (a written
 * `null | string` prints as `"string | null"`, and `origin` stores nullish
 * members *first*), applied to the tree's order too, written or not.
 */
const sinkNullishLast = (types: ReadonlyArray<ts.Type>): ReadonlyArray<ts.Type> => {
	const rest: Array<ts.Type> = [];
	const nulls: Array<ts.Type> = [];
	const undefineds: Array<ts.Type> = [];
	for (const t of types) {
		if (t.flags & ts.TypeFlags.Undefined) undefineds.push(t);
		else if (t.flags & ts.TypeFlags.Null) nulls.push(t);
		else rest.push(t);
	}
	if (nulls.length === 0 && undefineds.length === 0) return types;
	return rest.concat(nulls, undefineds);
};

/**
 * Positional build options. `dropUndefined` applies wherever the tree meets a
 * sibling `optional` flag — the root call and tuple elements; `skipAliasName`
 * is root-only. Recursive calls otherwise never pass options.
 */
interface BuildTypeJsonOptions {
	/** Filter the optional-widening `undefined` member from the union at an `optional`-flagged position. */
	dropUndefined?: boolean;
	/**
	 * The declaration's own name at a type-alias declaration site — the object
	 * branch skips alias-first referencing for it, so `type A = Map<string, B>`
	 * surfaces the `Map` structure instead of a self-reference (which the
	 * absence contract would drop). Union/intersection nodes keep the alias
	 * regardless: there it labels the members, not a substitute for them.
	 */
	skipAliasName?: string;
}

const NO_OPTIONS: BuildTypeJsonOptions = {};

const buildUnion = (
	type: ts.UnionType,
	checker: ts.TypeChecker,
	depth: number,
	dropUndefined: boolean,
	recovery: NameRecovery
): TypeJson => {
	const written = writtenUnionMemberTypes(type, checker, recovery);
	let memberTypes: ReadonlyArray<ts.Type> = sinkNullishLast(
		written?.members ?? unionMemberTypes(type)
	);
	if (dropUndefined) {
		memberTypes = memberTypes.filter((t) => !(t.flags & ts.TypeFlags.Undefined));
	}

	// Collapse the checker's boolean expansion (`true | false`) back to `boolean`,
	// at the position of the first literal. Without this an optional `boolean`
	// prop would surface as a `'true' | 'false'` literal union after the
	// widening strip. A lone boolean literal stays a literal. Neither slot list
	// keeps `boolean` whole (it isn't a named union, so even an `origin` lists
	// `false` and `true` as separate entries); a written `boolean` places both
	// literals together, so the collapse lands at its written position.
	const booleanLiterals = memberTypes.filter((t) => !!(t.flags & ts.TypeFlags.BooleanLiteral));
	const collapseBoolean = booleanLiterals.length >= 2;

	const members: Array<TypeJson> = [];
	let booleanEmitted = false;
	for (const memberType of memberTypes) {
		if (collapseBoolean && memberType.flags & ts.TypeFlags.BooleanLiteral) {
			if (!booleanEmitted) {
				members.push({ kind: 'intrinsic', text: 'boolean' });
				booleanEmitted = true;
			}
			continue;
		}
		// a written alias-lost union, recovered as written (so no `module`, like
		// every written-channel hit)
		const groupName = written?.groupNames.get(memberType);
		if (groupName !== undefined) {
			members.push({ kind: 'reference', name: groupName });
			continue;
		}
		const writtenMember = recovery.followMembers
			? written?.writtenNodes.get(memberType)
			: undefined;
		const built = buildTypeJson(memberType, checker, depth + 1, recovery);
		members.push(
			(writtenMember && followedOver(built, writtenMember, memberType, checker, recovery)) ?? built
		);
	}

	if (members.length === 0) return { kind: 'other', text: printType(type, checker) };
	if (members.length === 1) return members[0]!;

	const alias = unionAlias(type);
	return alias === undefined ? { kind: 'union', members } : { kind: 'union', alias, members };
};

/** Per-element checker metadata from `tupleElements` — one walk, projected per consumer. */
export interface TupleTypeElement {
	/** The element's type argument; widened with `undefined` when `optional`. */
	type: ts.Type;
	/** The written label declaration, when the tuple has one for this slot. */
	label: ts.NamedTupleMember | ts.ParameterDeclaration | undefined;
	/** Whether the element carries a `?` marker. */
	optional: boolean;
	/** Whether the element is a rest element (`...boolean[]`; `type` is the array *element* type). */
	rest: boolean;
	/** Whether the element is an unresolved variadic spread (`...T`; `type` is the spread type). */
	variadic: boolean;
}

/**
 * The per-index element metadata of a tuple reference — the one place the
 * `typeArguments`/`elementFlags`/`labeledElementDeclarations` triple is read,
 * consumed by `buildTuple` here and `extractSnippetParameters` in `svelte.ts`.
 */
export const tupleElements = (
	type: ts.TypeReference,
	checker: ts.TypeChecker
): Array<TupleTypeElement> => {
	const target = type.target as ts.TupleType;
	return checker.getTypeArguments(type).map((elementType, i) => {
		const flags = target.elementFlags[i]!;
		return {
			type: elementType,
			label: target.labeledElementDeclarations?.[i],
			optional: !!(flags & ts.ElementFlags.Optional),
			rest: !!(flags & ts.ElementFlags.Rest),
			variadic: !!(flags & ts.ElementFlags.Variadic)
		};
	});
};

/**
 * The written element label as an output name: a `NamedTupleMember`'s
 * identifier, or a parameter-derived label's (`Parameters<F>` tuples) — the
 * identifier guard is defensive, since binding-pattern parameters produce no
 * label declaration at all. The one naming rule for both `tupleElements`
 * consumers, so `parameters` and the `typeInfo` tree can't disagree on names.
 */
export const tupleElementName = (el: TupleTypeElement): string | undefined =>
	el.label && ts.isIdentifier(el.label.name) ? el.label.name.text : undefined;

/** `ts.TypeChecker` with the internal `createArrayType` factory (absent from the public declarations). */
interface CheckerWithCreateArrayType extends ts.TypeChecker {
	createArrayType?(elementType: ts.Type): ts.Type;
}

/** The printed array form of a rest element's type — see `restElementForms`. */
const printRestElementType = (elementType: ts.Type, checker: ts.TypeChecker): string => {
	const { createArrayType } = checker as CheckerWithCreateArrayType;
	if (createArrayType) return checker.typeToString(createArrayType.call(checker, elementType));
	const text = checker.typeToString(elementType);
	return /^[\w$]+(\.[\w$]+)*$/.test(text) ? `${text}[]` : `(${text})[]`;
};

/**
 * Both output forms of a rest tuple element, which present it as the array it
 * collects (`...rest: B[]` carries `"B[]"` and an array node) — the
 * flat/structured counterpart of `buildTuple`'s array rewrap, for
 * `extractSnippetParameters`. Paired in one function so the two can't be half
 * applied: a printed array beside a non-array tree would describe two
 * different types.
 *
 * The string prints through the checker's internal `createArrayType` so
 * parenthesization is the printer's own — hand rules get the edges wrong (a
 * `readonly B[]` element *must* parenthesize or `readonly B[][]` denotes a
 * different type, a bare union needs parens, a `unique symbol` prints as a
 * `typeof` query). If the internal factory disappears, the fallback
 * parenthesizes everything but bare identifier paths — sometimes
 * over-parenthesized, never a different type. The tree is presence-gated like
 * any array node (present when the element is a reference or carries
 * structure). `writtenNode` and `aliasRegistry` feed name recovery (and
 * `writtenNode` union member order) like `resolveTypeInfo`'s — the caller
 * passes the same annotation and registry it hands the sibling tree, so the
 * two projections of one element can't disagree on a recovered name.
 */
export const restElementForms = (
	elementType: ts.Type,
	checker: ts.TypeChecker,
	aliasRegistry: AliasRegistry | undefined,
	writtenNode?: ts.TypeNode
): { type: string; typeInfo: TypeJson | undefined } => {
	// depth 1: the element sits under the implicit array root, matching what a
	// signature-path `B[]` parameter would build (one level shallower than the
	// same element inside the prop-level tree, so the depth caps differ by one)
	const node: TypeJson = {
		kind: 'array',
		element: buildTypeJson(
			elementType,
			checker,
			1,
			createNameRecovery(writtenNode, checker, aliasRegistry)
		)
	};
	return {
		type: printRestElementType(elementType, checker),
		typeInfo: hasTypeStructure(node) ? node : undefined
	};
};

/**
 * Build a tuple node with structured elements; `elements` is omitted for the
 * empty tuple, and a `readonly [...]` tuple marks `readonly`. See
 * `TupleElementJson` in `types.ts` for the emitted policy; mechanically, an
 * optional element strips the widening like an optional root, and a rest
 * element rewraps as an array node to match the printed form (the checker
 * flattens concrete tuple spreads, so only unresolved variadics survive
 * as-is).
 */
const buildTuple = (
	type: ts.TypeReference,
	checker: ts.TypeChecker,
	depth: number,
	recovery: NameRecovery
): TypeJson => {
	const isReadonly = (type.target as ts.TupleType).readonly;
	const walked = tupleElements(type, checker);
	if (walked.length === 0) {
		return isReadonly ? { kind: 'tuple', readonly: true } : { kind: 'tuple' };
	}
	// a written tuple whose elements line up one to one (no rest or variadic
	// element) lets each element follow its written node
	const writtenTuple = recovery.writtenTuples?.(type);
	const writtenElements =
		writtenTuple &&
		writtenTuple.elements.length === walked.length &&
		!walked.some((el) => el.rest || el.variadic)
			? writtenTuple.elements
			: undefined;
	const elements = walked.map((el, i): TupleElementJson => {
		const { target, dropUndefined } = optionalWideningTarget(el.type, checker, el.optional);
		const writtenElement = writtenElements && writtenTupleElementType(writtenElements[i]!);
		const usual = buildTypeJson(target, checker, depth + 1, recovery, { dropUndefined });
		const built =
			(writtenElement && followedOver(usual, writtenElement, target, checker, recovery)) ?? usual;
		const node: TypeJson = el.rest ? { kind: 'array', element: built } : built;
		// `name` leads the literal so the wire keys read name-first
		const name = tupleElementName(el);
		const element: TupleElementJson = name === undefined ? { type: node } : { name, type: node };
		if (el.optional) element.optional = true;
		if (el.rest || el.variadic) element.rest = true;
		return element;
	});
	return isReadonly ? { kind: 'tuple', elements, readonly: true } : { kind: 'tuple', elements };
};

/**
 * Build a `TypeJson` node for a type. `recovery` threads through the whole
 * walk (recovery can fire at any depth); `options` are positional — see
 * `BuildTypeJsonOptions`.
 */
const buildTypeJson = (
	type: ts.Type,
	checker: ts.TypeChecker,
	depth: number,
	recovery: NameRecovery,
	options: BuildTypeJsonOptions = NO_OPTIONS
): TypeJson => {
	// recovery still applies at the cap — a ~40 B reference beats elided text,
	// and neither channel can misfire here: the written map excludes interned
	// types (intrinsics, literals, type parameters) at build, the registry
	// excludes them at registration, and lookup is by type identity
	if (depth >= MAX_TYPE_JSON_DEPTH) {
		return (
			recoveredReference(type, recovery, depth) ?? { kind: 'other', text: printType(type, checker) }
		);
	}

	if (type.flags & INTRINSIC_FLAGS) return { kind: 'intrinsic', text: printType(type, checker) };

	const literal = literalNode(type, checker);
	if (literal) return literal;

	// recovery precedes union/intersection expansion: an alias-lost union
	// (`z.infer` over a discriminated union) has no alias to label its members
	// with, so a recovered name replaces the expansion outright. The
	// member-set channel is eligible exactly where `dropUndefined` applies —
	// an optional-widened position, the one place a registered `null`-bearing
	// union arrives flattened past identity match
	if (type.isUnion()) {
		const dropUndefined = options.dropUndefined ?? false;
		return (
			recoveredReference(type, recovery, depth, dropUndefined) ??
			buildUnion(type, checker, depth, dropUndefined, recovery)
		);
	}

	if (type.isIntersection()) {
		const recovered = recoveredReference(type, recovery, depth);
		if (recovered) return recovered;
		const members = type.types.map((t) => buildTypeJson(t, checker, depth + 1, recovery));
		const alias = linkableAliasSymbol(type)?.name;
		return alias === undefined
			? { kind: 'intersection', members }
			: { kind: 'intersection', alias, members };
	}

	// after union/intersection so a union of callables keeps its members; a
	// named generic instantiation falls through to the object branch's
	// reference emission even when callable, so `Snippet<[...]>` keeps its type
	// args (`refName` is checked first — flag/symbol reads plus resolved type
	// arguments, while `getCallSignatures` instantiates the type's whole
	// member table). Recovery consults before the terminal `function` node —
	// anonymous callables are exactly the shapes that blow the text budget, and
	// an aliased function type (`Handler`) declines via the nameless gate, so
	// callability stays the classification for everything a checker can name
	const refName = referenceSymbolName(type, checker);
	if (refName === undefined && type.getCallSignatures().length > 0) {
		return (
			recoveredReference(type, recovery, depth) ?? {
				kind: 'function',
				text: printType(type, checker)
			}
		);
	}

	if (type.flags & ts.TypeFlags.Object) {
		// aliased shapes reference by the alias name — the alias is the linkable
		// identity, and its own declaration carries the structure (`type Foo =
		// {...}` nested surfaces as `{kind: 'reference', name: 'Foo'}`)
		// (a svelte2tsx-generated alias is no alias here — see `linkableAliasSymbol`
		// — so its shape falls through to recovery and the structural branches)
		const aliasSymbol = linkableAliasSymbol(type);
		if (aliasSymbol && aliasSymbol.name !== options.skipAliasName) {
			const aliasArgs = withoutDefaultTypeArgs(
				type.aliasTypeArguments ?? [],
				checker.getDeclaredTypeOfSymbol(aliasSymbol).aliasTypeArguments,
				checker
			);
			if (aliasArgs.length) {
				return {
					kind: 'reference',
					name: aliasSymbol.name,
					typeArgs: aliasArgs.map((t) => buildTypeJson(t, checker, depth + 1, recovery))
				};
			}
			return { kind: 'reference', name: aliasSymbol.name };
		}

		// one consult for every nameless object shape, tuples included — tuple
		// references carry no symbol and recover at the cap, so consulting here
		// keeps sub-cap tuples consistent with capped ones. Arrays and named
		// instantiations decline via the nameless gate (`Array`/`ReadonlyArray`/
		// the instantiation's own symbol), so their structural branches below
		// still run
		const recovered = recoveredReference(type, recovery, depth);
		if (recovered) return recovered;

		if (checker.isArrayType(type)) {
			const elementType = checker.getTypeArguments(type as ts.TypeReference)[0];
			if (elementType) {
				const element = buildTypeJson(elementType, checker, depth + 1, recovery);
				// `isArrayType` matches `ReadonlyArray` references too (`readonly T[]`)
				return namedSymbolName(type) === 'ReadonlyArray'
					? { kind: 'array', element, readonly: true }
					: { kind: 'array', element };
			}
		}

		if (checker.isTupleType(type)) {
			return buildTuple(type as ts.TypeReference, checker, depth, recovery);
		}

		if (refName !== undefined) {
			// `refName` guarantees type arguments (the instantiation gate), though
			// every one may be its parameter's default
			const typeArgs = withoutDefaultTypeArgs(
				checker.getTypeArguments(type as ts.TypeReference),
				(type as ts.TypeReference).target.typeParameters,
				checker
			);
			return typeArgs.length
				? {
						kind: 'reference',
						name: refName,
						typeArgs: typeArgs.map((t) => buildTypeJson(t, checker, depth + 1, recovery))
					}
				: { kind: 'reference', name: refName };
		}

		const symbolName = namedSymbolName(type);
		if (symbolName !== undefined) {
			// a module object is not a named type reference — its symbol name is
			// the quoted specifier, which would ride into `name` quotes and all —
			// and a class's, enum's, or namespace's value side (`typeof A`) is not
			// the type its name references, so both stay terminal, printing the
			// flat string's `typeof import(…)` or `typeof A`
			return isModuleObjectType(type) || isValueSideType(type, checker)
				? { kind: 'other', text: printType(type, checker) }
				: { kind: 'reference', name: symbolName };
		}

		return { kind: 'object', text: printType(type, checker) };
	}

	// type parameters, index/conditional types, non-literal enums
	return (
		recoveredReference(type, recovery, depth) ?? { kind: 'other', text: printType(type, checker) }
	);
};

/**
 * A reference's type arguments without the trailing ones that are their
 * parameter's default, which the checker fills in whether or not the source
 * wrote them (`x: Action` reads as `Action<ActionSpecUnion>`). An argument
 * written equal to its default drops too: the type is the same. Arguments
 * and parameters that don't line up one to one are kept whole.
 *
 * @param params - the generic's own type parameters, in order
 */
const withoutDefaultTypeArgs = (
	args: ReadonlyArray<ts.Type>,
	params: ReadonlyArray<ts.TypeParameter> | undefined,
	checker: ts.TypeChecker
): ReadonlyArray<ts.Type> => {
	if (!params || params.length !== args.length) return args;
	let end = args.length;
	while (end > 0 && checker.getDefaultFromTypeParameter(params[end - 1]!) === args[end - 1]) {
		end--;
	}
	return end === args.length ? args : args.slice(0, end);
};

/**
 * The element rule shared by arrays and tuples: an element makes its container
 * qualify when it is a reference (`Tome[]` is linkable, `string[]` is not) or
 * carries structure of its own.
 */
const elementQualifies = (node: TypeJson): boolean =>
	node.kind === 'reference' || hasTypeStructure(node);

/**
 * Whether a node says anything at all beyond its `kind` — the empty tuple
 * (`{kind: 'tuple'}`) is the one `TypeJson` shape with no `text`, `name`,
 * `element`, `members`, or `elements` to say it with. (`readonly` doesn't
 * count: it's a modifier on nothing, and the flat string carries it.)
 */
const carriesPayload = (node: TypeJson): boolean =>
	node.kind !== 'tuple' || node.elements !== undefined;

/**
 * Whether a node carries structure the flat type string can't — the presence
 * test behind the `TypeJson` absence contract. Union/intersection members
 * always qualify; arrays and tuples qualify when an element does
 * (`elementQualifies`); a reference qualifies on any type argument that says
 * something (`carriesPayload`), which is every instantiation except one over
 * the empty tuple — `Snippet<[]>` prints itself in full, so its tree would be
 * a wrapper around nothing.
 */
const hasTypeStructure = (node: TypeJson): boolean => {
	switch (node.kind) {
		case 'union':
		case 'intersection':
			return true;
		case 'reference':
			return node.typeArgs?.some(carriesPayload) ?? false;
		case 'array':
			return elementQualifies(node.element);
		case 'tuple':
			return node.elements?.some((el) => elementQualifies(el.type)) ?? false;
		default:
			return false;
	}
};

/**
 * Node kinds whose content the type-alias declaration already publishes through
 * its own `members` — an object literal's properties and a callable's `(call)`
 * signature both extract as members, so emitting the printed text beside them
 * is pure duplication. Every other kind is worth emitting at a self-named root.
 */
const REDUNDANT_WITH_MEMBERS = new Set<TypeJson['kind']>(['object', 'function']);

/** Declaration-site context for `resolveTypeInfo` — see its param doc. */
export interface ResolveTypeInfoOptions {
	/** At a type-alias declaration site, the alias's own name. */
	ownAliasName?: string;
	/** The declaration's written type annotation, when one exists. */
	writtenNode?: ts.TypeNode;
	/**
	 * Emit the node whatever its shape, for a position that has to carry one:
	 * a heritage entry, whose trees align by index with the text entries.
	 */
	always?: boolean;
	/**
	 * Whether the tree follows `writtenNode` where the checker's reading would
	 * say something other than what was written (`followWrittenAnnotation`).
	 * Defaults to true; `resolveWrittenTypeInfo` turns it off for its own
	 * reading of the node, and a type-alias declaration root (`ownAliasName`)
	 * never follows, so the alias documents its definition.
	 */
	followWritten?: boolean;
}

/**
 * The structured type for an output field, or `undefined` when the flat
 * string is the whole story (the `TypeJson` absence contract).
 *
 * Matches `getTypeSignature`'s optional handling by construction — both
 * select through `optionalWideningTarget` (see there for the case split);
 * `x?: undefined` stays terminal. What's specific to the tree: union members
 * walk the union's `origin` (see `unionMemberTypes`), so a `null`-bearing
 * optional alias survives: dropping the widening from the origin list leaves
 * the alias-carrying union as the sole member, which the 1-member collapse
 * promotes to the root (`a?: A` where `A` is nullable yields the `A` union,
 * matching the flat string's printed-string surgery). When no usable `origin`
 * exists both degrade together, bounded: alias lost. Members then take the
 * written order where a written union node is recoverable
 * (`writtenUnionMemberTypes`), so they can list in a different order from the
 * flat string, which always prints in the checker's.
 *
 * **Self-named alias roots relax the contract.** `checker.typeToString` prints
 * a type carrying an alias symbol as that alias's bare name, so a type alias's
 * own `typeSignature` reads `"StrArr"`, not `"string[]"` — there is no
 * descriptive flat sibling for the tree to defer to, and the usual gate would
 * leave `type StrArr = string[]` and `type Pair = [string, number]` with no
 * type information at all. When the type reports `ownAliasName` as its alias
 * the node is emitted regardless, except for the kinds `members` already
 * covers (`REDUNDANT_WITH_MEMBERS`). Interned types (intrinsics, literals)
 * never carry the alias symbol, so `type Str = string` still prints
 * structurally and stays absent.
 *
 * **Recovered roots relax it too.** When `writtenNode` or `aliasRegistry`
 * names a nameless type, the tree emits `{kind: 'reference', name}` (see
 * `buildWrittenNameMap` / `recoveredReference`) — and at the root that node is
 * emitted even though a bare reference normally stays absent: a checker-named
 * bare reference defers to a flat sibling printing the same name, while a
 * recovered one stands against a flat sibling printing the anonymous
 * expansion, so the name exists only in the tree.
 *
 * **Generated-alias roots relax it too.** A type whose alias is
 * svelte2tsx-generated (`linkableAliasSymbol`) prints as that name in the flat
 * string (`$$ComponentProps`), which nothing exports, so the node is emitted
 * with the structure expanded — and so is an array or tuple over one
 * (`$$ComponentProps[]`), whose expanded object element wouldn't otherwise
 * qualify (`printsGeneratedAlias`). At a type-alias declaration the
 * `REDUNDANT_WITH_MEMBERS` kinds still stay absent, since `members` carries
 * them.
 *
 * @param type - the checker type the flat string was printed from
 * @param checker - TypeScript type checker
 * @param aliasRegistry - the analyzed set's alias registry, or `undefined` when no pre-pass ran; required so a call site can't silently opt out of registry recovery
 * @param optional - whether the declaration site carries a `?` token (pairs the widening strip, like `getTypeSignature`)
 * @param options - the declaration-site context: `ownAliasName` at a type-alias declaration (see `BuildTypeJsonOptions.skipAliasName`; also suppresses registry hits at the root — the self-skip), `writtenNode` wherever a written annotation exists (the name-recovery source for aliases TypeScript dropped, and the written order for union members)
 */
export const resolveTypeInfo = (
	type: ts.Type,
	checker: ts.TypeChecker,
	aliasRegistry: AliasRegistry | undefined,
	optional: boolean,
	options?: ResolveTypeInfoOptions
): TypeJson | undefined => {
	const ownAliasName = options?.ownAliasName;
	const writtenNode = options?.writtenNode;
	if (writtenNode && ownAliasName === undefined && options.followWritten !== false) {
		const followed = followWrittenAnnotation(writtenNode, type, checker, aliasRegistry, optional);
		if (followed !== NOT_FOLLOWED) return followed;
	}
	const recovery = createNameRecovery(
		options?.writtenNode,
		checker,
		aliasRegistry,
		ownAliasName !== undefined
	);
	const { target, dropUndefined } = optionalWideningTarget(type, checker, optional);
	const node = buildTypeJson(target, checker, 0, recovery, {
		dropUndefined,
		skipAliasName: ownAliasName
	});
	if (options?.always || hasTypeStructure(node) || recovery.followed) return node;
	// a recovered bare reference at the root carries the name the flat string
	// lost — re-derived with root semantics (depth 0, member-set eligibility
	// matching the build) so this check can't disagree with the build above
	if (
		node.kind === 'reference' &&
		recoveredReference(target, recovery, 0, dropUndefined) !== undefined
	) {
		return node;
	}
	// a reference whose type arguments were all its defaults (`withoutDefaultTypeArgs`)
	// stands against a flat string printing them, so the bare name says less
	// (an empty-tuple default, `Snippet<[]>`, aside: every `children` prop has one)
	if (node.kind === 'reference' && !node.typeArgs && ownAliasName === undefined) {
		const printed = printType(target, checker, false);
		if (printed.startsWith(node.name + '<') && !printed.endsWith('<[]>')) return node;
	}
	// the flat string prints svelte2tsx's generated alias name, which nothing
	// can look up, so the tree is the only place the structure shows
	if (printsGeneratedAlias(target, checker)) {
		return ownAliasName !== undefined && REDUNDANT_WITH_MEMBERS.has(node.kind) ? undefined : node;
	}
	// the flat string is the bare alias name, so absence would say nothing
	if (ownAliasName !== undefined && type.aliasSymbol?.name === ownAliasName) {
		if (REDUNDANT_WITH_MEMBERS.has(node.kind)) return undefined;
		// a terminal node printed at this root would repeat the alias name
		// (`type A<T> = T extends string ? 'a' : 'b'` prints as `A<T>`), so
		// reprint with the flag that expands what the alias stands for
		return 'text' in node ? { ...node, text: printAliasedType(type, checker) } : node;
	}
	return undefined;
};

/** What `resolveWrittenTypeInfo` reads: a subset of `ExtractContext`. */
export interface WrittenTypeContext {
	checker: ts.TypeChecker;
	aliasRegistry: AliasRegistry | undefined;
}

/**
 * The structured type of a written type node whose flat sibling is its source
 * text: a generic's constraint or default, a heritage entry, a braced
 * `@throws` type. The tree follows what was written, so it says no more than
 * the text beside it:
 *
 * - A reference keeps the written type arguments, each read the same way,
 *   never the checker's defaulted or expanded ones (`Base` stays bare, not
 *   `Base<unknown>`), and the name written, as exported (an import rename
 *   reads as the name its module exports). Where the checker already names
 *   the written entity, its node stays (a recovered alias with its `module`,
 *   an alias over a union written without arguments, with its members, since
 *   a union node can't carry them); where it looked through or lost
 *   a type alias, interface, or class (`L<B>` read as `Base<B, B>`, a generic
 *   lost alias like `SchemaKeys<T>`, a callable alias or interface read as
 *   `function`), the node is a `reference` to the name written. A reference
 *   through an import type (`import('./a.ts').A<B>`) reads the same way.
 * - Array syntax and `Array<A>`/`ReadonlyArray<A>` are `array` nodes over the
 *   written element type.
 * - A type operator, query, or computed type (`keyof A`, `typeof a`,
 *   `typeof import('./a.ts')`, `A['b']`, a conditional, mapped, or template
 *   literal type) is opaque: the checker would print what it computes to
 *   (`keyof A` as the union of keys, `typeof a` as the value's whole type). At
 *   the root it has no tree, so a renderer links the flat text; nested, or
 *   with `always`, it is `{kind: 'other', text}` over its verbatim source
 *   text, local names included.
 * - Nested or with `always`, an object or function type literal losing a
 *   written name in the checker's printing is `writtenLiteralNode`'s text.
 * - Anything else (a union, intersection, tuple, or literal) is the checker's
 *   reading of the node, name recovery included, so a reference inside one
 *   reads as everywhere else in `typeInfo`, and a union's members and a
 *   tuple's elements follow their written nodes (`followWrittenMember`).
 *
 * Each written type argument starts a fresh tree, so the depth cap applies
 * per argument and a written chain is bounded by its source text instead.
 *
 * @param always - emit a node whatever its shape (`ResolveTypeInfoOptions.always`)
 * @returns `undefined` under the absence contract, and when the checker can't
 * resolve the node at all (an unknown name, or a throw)
 */
export const resolveWrittenTypeInfo = (
	node: ts.TypeNode,
	ctx: WrittenTypeContext,
	always = false
): TypeJson | undefined => {
	const written = skipParentheses(node);
	if (isOpaqueWrittenType(written)) {
		return always ? { kind: 'other', text: opaqueWrittenText(written, ctx.checker) } : undefined;
	}
	try {
		const { checker } = ctx;
		const type = checker.getTypeFromTypeNode(node);
		// an unresolvable name reads as the error type, which prints as `any`
		if ((type as { intrinsicName?: string }).intrinsicName === 'error') return undefined;
		// a nested object or function literal (a type argument, an array
		// element) keeps a name its checker printing loses; at a root the flat
		// sibling is already the source text
		if (always && isWrittenLiteral(written)) {
			const literal = writtenLiteralNode(written, type, ctx);
			if (literal) return literal;
		}
		const typeInfo = resolveTypeInfo(type, checker, ctx.aliasRegistry, false, {
			writtenNode: node,
			always,
			followWritten: false
		});
		const arrayElement = writtenArrayElement(written);
		if (arrayElement) {
			// present where the checker's reading is (`string[]` has no tree),
			// and where the element alone has one (`C<typeof a>[]`)
			const element = resolveWrittenTypeInfo(arrayElement, ctx, always);
			if (!element && !typeInfo) return undefined;
			return written === arrayElement.parent
				? { kind: 'array', element: element ?? writtenTypeArgInfo(arrayElement, ctx) }
				: {
						kind: 'array',
						element: element ?? writtenTypeArgInfo(arrayElement, ctx),
						readonly: true
					};
		}
		if (!isWrittenReference(written)) return typeInfo;
		const entity = writtenEntitySymbol(written, checker);
		if (!entity) return typeInfo;
		const writtenArgs = written.typeArguments ?? [];
		const args = (): Array<TypeJson> => writtenArgs.map((arg) => writtenTypeArgInfo(arg, ctx));
		if (
			writtenArgs.length === 1 &&
			(entity.name === 'Array' || entity.name === 'ReadonlyArray') &&
			(typeInfo === undefined || typeInfo.kind === 'array')
		) {
			const element = resolveWrittenTypeInfo(writtenArgs[0]!, ctx, always);
			if (!element && !typeInfo) return undefined;
			const node: TypeJson = {
				kind: 'array',
				element: element ?? writtenTypeArgInfo(writtenArgs[0]!, ctx)
			};
			return entity.name === 'ReadonlyArray' ? { ...node, readonly: true } : node;
		}
		const name = writtenExportedName(written, entity, checker);
		if (
			typeInfo?.kind === 'reference' &&
			(entity === (type.aliasSymbol ?? type.symbol) || typeInfo.name === name)
		) {
			// the written name where the checker's is the declaration's own (a
			// default import's local name over a component's svelte2tsx class)
			const named =
				typeInfo.module === undefined && typeInfo.name !== name ? { ...typeInfo, name } : typeInfo;
			if (writtenArgs.length > 0) return { ...named, typeArgs: args() };
			if (!named.typeArgs) return named;
			if (!always) return undefined;
			const { typeArgs: _, ...bare } = named;
			return bare;
		}
		// a lost alias declared without `export` and recovered by the registry
		// keeps the name its module exports it as
		if (
			typeInfo?.kind === 'reference' &&
			typeInfo.module !== undefined &&
			writtenArgs.length === 0 &&
			!type.aliasSymbol &&
			!entity.declarations?.some((d) => ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Export)
		) {
			return typeInfo;
		}
		// an alias the checker names (a union or intersection carrying `alias`)
		// keeps its members, unless written with arguments, which those nodes
		// can't carry
		const aliasNamed =
			type.aliasSymbol === entity &&
			writtenArgs.length === 0 &&
			(typeInfo?.kind === 'union' || typeInfo?.kind === 'intersection');
		if (entity.flags & WRITTEN_NAMED_FLAGS && !aliasNamed && isLinkableEntity(entity)) {
			if (writtenArgs.length > 0) return { kind: 'reference', name, typeArgs: args() };
			return always ? { kind: 'reference', name } : undefined;
		}
		// a component's svelte2tsx class name never shows; the written one does
		if (
			typeInfo?.kind === 'reference' &&
			isSvelte2tsxInternal(typeInfo.name) &&
			!isSvelte2tsxInternal(name)
		) {
			return { ...typeInfo, name };
		}
		return typeInfo;
	} catch (_) {
		return undefined;
	}
};

/**
 * Whether a written reference's name is one a reader can look up: exported
 * from its module (a JSDoc typedef always is) and not `@nodocs`, a Svelte
 * component, or declared outside the project, and never a name svelte2tsx
 * generates (a library's `Pick`, a package's type). A module-private alias the
 * checker looked through reads as the checker's reading instead, since its
 * name links nowhere.
 */
const isLinkableEntity = (entity: ts.Symbol): boolean =>
	!isSvelte2tsxInternal(entity.name) &&
	!!entity.declarations?.some((decl) => {
		const file = decl.getSourceFile();
		if (readTags(ts.getJSDocTags(decl)).some((tag) => tag.tagName.text === 'nodocs')) {
			return false;
		}
		return (
			file.isDeclarationFile ||
			file.fileName.includes('/node_modules/') ||
			// a component's class, documented by its filename whatever svelte2tsx
			// names it
			isSvelteVirtualPath(file.fileName) ||
			ts.isJSDocTypedefTag(decl) ||
			ts.isJSDocCallbackTag(decl) ||
			(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export) !== 0
		);
	});

/** The declarations a written reference keeps by name whatever the checker reads it as. */
const WRITTEN_NAMED_FLAGS =
	ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class;

/**
 * A computed written type's source text, a `typeof` query's head written as
 * the name its module exports where an import renamed it
 * (`typeof local_name` as `typeof exported_name`, `specifierExportedName`),
 * as a written reference reads. Otherwise verbatim.
 */
const opaqueWrittenText = (node: ts.TypeNode, checker: ts.TypeChecker): string => {
	const text = node.getText();
	if (!ts.isTypeQueryNode(node)) return text;
	let head: ts.EntityName = node.exprName;
	while (ts.isQualifiedName(head)) head = head.left;
	const symbol = checker.getSymbolAtLocation(head);
	const exported = symbol && specifierExportedName(symbol);
	// `{default as x}` and a string-named import have no name a query can spell
	if (
		exported === undefined ||
		exported === head.text ||
		exported === 'default' ||
		!/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(exported)
	) {
		return text;
	}
	const offset = head.getStart() - node.getStart();
	return text.slice(0, offset) + exported + text.slice(offset + head.text.length);
};

/** A written type argument's tree, a terminal node over its text where it has none. */
const writtenTypeArgInfo = (node: ts.TypeNode, ctx: WrittenTypeContext): TypeJson =>
	resolveWrittenTypeInfo(node, ctx, true) ?? { kind: 'other', text: node.getText() };

const skipParentheses = (node: ts.TypeNode): ts.TypeNode =>
	ts.isParenthesizedTypeNode(node) ? skipParentheses(node.type) : node;

/** The element type of written array syntax, `A[]` or `readonly A[]`. */
const writtenArrayElement = (node: ts.TypeNode): ts.TypeNode | undefined => {
	if (ts.isArrayTypeNode(node)) return node.elementType;
	if (
		ts.isTypeOperatorNode(node) &&
		node.operator === ts.SyntaxKind.ReadonlyKeyword &&
		ts.isArrayTypeNode(skipParentheses(node.type))
	) {
		return (skipParentheses(node.type) as ts.ArrayTypeNode).elementType;
	}
	return undefined;
};

type WrittenReference = ts.TypeReferenceNode | ts.ExpressionWithTypeArguments | ts.ImportTypeNode;

const isWrittenReference = (node: ts.TypeNode): node is WrittenReference =>
	ts.isTypeReferenceNode(node) ||
	ts.isExpressionWithTypeArguments(node) ||
	(ts.isImportTypeNode(node) && !node.isTypeOf && node.qualifier !== undefined);

/**
 * Whether a written type is one the checker reads as what it computes to,
 * not as written. `readonly A[]` and `unique symbol` are type operators too,
 * but the checker reads them as written.
 */
const isOpaqueWrittenType = (node: ts.TypeNode): boolean =>
	(ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.KeyOfKeyword) ||
	ts.isTypeQueryNode(node) ||
	(ts.isImportTypeNode(node) && node.isTypeOf) ||
	ts.isIndexedAccessTypeNode(node) ||
	ts.isConditionalTypeNode(node) ||
	ts.isMappedTypeNode(node) ||
	ts.isTemplateLiteralTypeNode(node);

/** The identifier a written reference ends in, `B` in `a.B` or `import('./a.ts').B`. */
const writtenNameNode = (node: WrittenReference): ts.Node | undefined => {
	const name = ts.isTypeReferenceNode(node)
		? node.typeName
		: ts.isExpressionWithTypeArguments(node)
			? node.expression
			: node.qualifier;
	if (!name) return undefined;
	return ts.isQualifiedName(name)
		? name.right
		: ts.isPropertyAccessExpression(name)
			? name.name
			: name;
};

/**
 * The symbol a written reference names, import aliases resolved, or
 * `undefined` when it names none (an expression base).
 */
const writtenEntitySymbol = (
	node: WrittenReference,
	checker: ts.TypeChecker
): ts.Symbol | undefined => {
	const nameNode = writtenNameNode(node);
	const symbol = nameNode && checker.getSymbolAtLocation(nameNode);
	return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
};

/**
 * The name a written reference reads as: the name its module exports where an
 * import or export specifier stands between (`specifierExportedName`), else
 * the declaration's own.
 */
const writtenExportedName = (
	node: WrittenReference,
	entity: ts.Symbol,
	checker: ts.TypeChecker
): string => {
	const nameNode = writtenNameNode(node);
	const symbol = nameNode && checker.getSymbolAtLocation(nameNode);
	if (!symbol) return entity.name;
	// a default import names nothing its module exports by name (a Svelte
	// component's class is svelte2tsx's), so it reads as written
	if (symbol.declarations?.some(ts.isImportClause) && nameNode && ts.isIdentifier(nameNode)) {
		return nameNode.text;
	}
	return specifierExportedName(symbol) ?? entity.name;
};

const NOT_FOLLOWED: unique symbol = Symbol('not followed');

/** A flat string that is a bare, possibly qualified, name. */
const FLAT_NAME_MATCHER =
	/^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u;

/** Names JSDoc reads as other types than the ones they name. */
const JSDOC_REMAPPED_NAMES: ReadonlySet<string> = new Set([
	'Object',
	'String',
	'Number',
	'Boolean',
	'Symbol',
	'BigInt',
	'Array',
	'Function',
	'Promise'
]);

/** Whether a tree's root carries a name: a reference, or a composite's `alias`. */
const isNamedReading = (node: TypeJson | undefined): boolean =>
	node?.kind === 'reference' ||
	((node?.kind === 'union' || node?.kind === 'intersection') && node.alias !== undefined);

/**
 * The tree for an annotated site where the written annotation says more than
 * the checker's reading, else `NOT_FOLLOWED` for `resolveTypeInfo`'s usual
 * reading. Annotations follow the rules of `resolveWrittenTypeInfo`, with the
 * differences a site that has a flat sibling printing the checker's text
 * needs:
 *
 * - A computed type (`keyof A`, `typeof a`, `A['b']`, …) is
 *   `{kind: 'other', text}` over its source text even at the root, since the
 *   flat sibling prints what it computes to (`keyof A` as the union of keys).
 *   A `typeof` over a value declared outside the project keeps the checker's
 *   reading, the only place its type is spelled out.
 * - A reference or array syntax reads through `resolveWrittenTypeInfo`, so it
 *   keeps the written type arguments and name.
 * - A written intersection the checker distributed over a union member
 *   (`A & {b: 1}` with `A` a union, read as a union of intersections) is an
 *   `intersection` over the written members.
 * - An object or function type literal whose checker printing loses a written
 *   name is `writtenLiteralNode`'s text, root included.
 * - Anything else (a union, tuple, or literal) reads as the checker's, with
 *   the written node feeding name recovery and union order, and its members
 *   and elements following their own written nodes (`followWrittenMember`).
 *
 * The optional widening never needs stripping here: the written node has no
 * `| undefined` the site's `?` added.
 */
const followWrittenAnnotation = (
	node: ts.TypeNode,
	type: ts.Type,
	checker: ts.TypeChecker,
	aliasRegistry: AliasRegistry | undefined,
	optional: boolean,
	member = false
): TypeJson | undefined | typeof NOT_FOLLOWED => {
	// some sites pass an enclosing annotation as a name-recovery source (a
	// snippet's parameters, its `Snippet<[…]>`); only the site's own type follows
	const { target } = optionalWideningTarget(type, checker, optional);
	const nodeType = checker.getTypeFromTypeNode(node);
	if (nodeType !== type && nodeType !== target) return NOT_FOLLOWED;
	const written = skipParentheses(node);
	const ctx: WrittenTypeContext = { checker, aliasRegistry };
	// a written `X | undefined` the optional widening strip reduced to `X`
	// (`o?: X | undefined`) follows its `X`
	if (ts.isUnionTypeNode(written) && !target.isUnion() && target !== type) {
		const only = written.types.find(
			(t) => t.kind !== ts.SyntaxKind.UndefinedKeyword && checker.getTypeFromTypeNode(t) === target
		);
		if (only) return followWrittenAnnotation(only, target, checker, aliasRegistry, false, member);
	}
	// the reading the site gets without following, a name it already carries
	// included (a checker alias, a registry hit)
	const reading = (): TypeJson | undefined =>
		resolveTypeInfo(type, checker, aliasRegistry, optional, {
			writtenNode: node,
			followWritten: false
		});
	if (isOpaqueWrittenType(written)) {
		if (queriesExternalValue(written, checker)) return NOT_FOLLOWED;
		// svelte2tsx annotates a legacy component's props `typeof <binding>`
		// itself, and a query it wrote can't be told from the author's, so no
		// query in a component's script follows
		if (ts.isTypeQueryNode(written) && isSvelteVirtualPath(written.getSourceFile().fileName)) {
			return NOT_FOLLOWED;
		}
		// a member has no flat sibling of its own to defer to
		if (printsAsWritten(target, written, checker)) {
			return member ? { kind: 'other', text: opaqueWrittenText(written, checker) } : undefined;
		}
		// a name the reading already carries (`A['b']` read as the alias
		// `B`) says more than the computed text
		const named = reading();
		if (isNamedReading(named)) return named;
		// the flat sibling already prints a name (`SvelteHTMLElements['a']` as
		// `HTMLAnchorAttributes`), which the absent tree defers to
		if (!named && FLAT_NAME_MATCHER.test(printType(target, checker, false))) return undefined;
		return { kind: 'other', text: opaqueWrittenText(written, checker) };
	}
	if (isWrittenReference(written) || writtenArrayElement(written)) {
		const nameNode = isWrittenReference(written) ? writtenNameNode(written) : undefined;
		if (nameNode && isSvelte2tsxInternal(nameNode.getText())) return NOT_FOLLOWED;
		// JSDoc remaps these names (`{Object<K, V>}` is an index signature,
		// `{String}` is `string`), so the written name isn't the type
		if (
			nameNode &&
			(written.flags & ts.NodeFlags.JSDoc) !== 0 &&
			JSDOC_REMAPPED_NAMES.has(nameNode.getText())
		) {
			return NOT_FOLLOWED;
		}
		// a registry hit names the project's own alias for the type, where the
		// written form is a generic over it (`Infer<typeof S>` read as `SOutput`)
		const named = reading();
		if (named?.kind === 'reference' && named.module !== undefined) return named;
		const info = resolveWrittenTypeInfo(node, ctx);
		const flat = printType(target, checker, false).replace(/<\[\]>$/, '');
		if (info?.kind === 'reference' && !info.typeArgs && info.name === flat) return undefined;
		if (info || printsAsWritten(target, written, checker)) return info;
		// a bare reference the flat sibling prints otherwise (`x: A` as
		// `A<string>`, its default filled in) carries its node, as does an
		// array of a computed type (`Array<typeof a>`); an array the flat
		// sibling only spells differently (`Array<string>` as `string[]`) says
		// nothing more, so stays absent
		const bare = resolveWrittenTypeInfo(node, ctx, true);
		if (bare?.kind === 'reference') return bare;
		const element =
			writtenArrayElement(written) ??
			(isWrittenReference(written) ? written.typeArguments?.[0] : undefined);
		return bare?.kind === 'array' && element && isOpaqueWrittenType(skipParentheses(element))
			? bare
			: undefined;
	}
	if (isWrittenLiteral(written)) return writtenLiteralNode(written, target, ctx) ?? NOT_FOLLOWED;
	if (ts.isIntersectionTypeNode(written)) {
		if (target.isUnion()) {
			return {
				kind: 'intersection',
				members: written.types.map((member) => writtenTypeArgInfo(member, ctx))
			};
		}
	}
	return NOT_FOLLOWED;
};

/**
 * A union member's or tuple element's tree where its written node says more
 * than the checker's reading (`followWrittenAnnotation`, as for an annotated
 * site), else `undefined` for the caller's usual build: `keyof A | null`
 * keeps `keyof A` as written, `Uuid | null` keeps `Uuid`.
 */
const followWrittenMember = (
	node: ts.TypeNode,
	type: ts.Type,
	checker: ts.TypeChecker,
	recovery: NameRecovery
): TypeJson | undefined => {
	// a recursive alias's members are its own written nodes again
	// (`type R = string | Array<R>`), and a followed member starts its own
	// depth count, so a node already being followed builds as usual instead
	if (followingMembers.has(node)) return undefined;
	followingMembers.add(node);
	try {
		const followed = followWrittenAnnotation(node, type, checker, recovery.registry, false, true);
		return followed === NOT_FOLLOWED ? undefined : followed;
	} finally {
		followingMembers.delete(node);
	}
};

/** The written member nodes `followWrittenMember` is inside, its re-entry guard. */
const followingMembers = new Set<ts.TypeNode>();

/**
 * A member's followed tree where it reads differently from the usual build
 * `built`, else `undefined`. A followed node naming the same thing at its top
 * (the same kind and name, alias, or text) defers to `built`, which counts
 * depth from the enclosing tree, where a followed one starts its own.
 */
const followedOver = (
	built: TypeJson,
	node: ts.TypeNode,
	type: ts.Type,
	checker: ts.TypeChecker,
	recovery: NameRecovery
): TypeJson | undefined => {
	const followed = followWrittenMember(node, type, checker, recovery);
	if (followed === undefined || topName(followed) === topName(built)) return undefined;
	recovery.followed = true;
	return followed;
};

/**
 * What a node names, a key comparing two readings of one type: names and
 * aliases stop the walk, nameless structure recurses, and the depth-capped
 * `other` text a tree ends in doesn't count past a name.
 */
const topName = (node: TypeJson): string => {
	switch (node.kind) {
		case 'reference':
			return `reference:${node.name}<${(node.typeArgs ?? []).map(topName).join(',')}>`;
		case 'union':
		case 'intersection':
			return `${node.kind}:${node.alias ?? node.members.map(topName).join('|')}`;
		case 'array':
			return `array:${topName(node.element)}`;
		case 'tuple':
			return `tuple:${(node.elements ?? []).map((el) => topName(el.type)).join(',')}`;
		default:
			return `${node.kind}:${'text' in node ? node.text : ''}`;
	}
};

/** A written tuple element's type node, or `undefined` for a rest element. */
const writtenTupleElementType = (element: ts.TypeNode): ts.TypeNode | undefined => {
	if (ts.isRestTypeNode(element)) return undefined;
	if (ts.isNamedTupleMember(element)) return element.dotDotDotToken ? undefined : element.type;
	return ts.isOptionalTypeNode(element) ? element.type : element;
};

/** Whether a written type is an object or function type literal. */
const isWrittenLiteral = (node: ts.TypeNode): boolean =>
	ts.isTypeLiteralNode(node) || ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node);

/** Written names that read as the checker's own spelling, never a name it lost. */
const SPELLING_ONLY_NAMES: ReadonlySet<string> = new Set(['Array', 'ReadonlyArray']);

/**
 * The terminal node for a written object or function type literal whose
 * checker printing loses a name the source wrote, or `undefined` where the
 * checker's text names everything written. A lost alias expands wherever the
 * checker prints it (fuz_css's `Theme` inside `{ theme: Theme }`), and so
 * does a computed type (`keyof A` as its keys), so the text then follows the
 * source, printed as the checker prints (one line, comments dropped, the
 * optional widening stripped as `printTypeText` strips it), with:
 *
 * - each name written as the name its module exports (`specifierExportedName`)
 * - a computed subtype the checker names (`SvelteHTMLElements['li']` read as
 *   `HTMLLiAttributes`) printed by that name, and a written generic the
 *   alias registry names (`Infer<typeof S>` as `SOutput`) by the registry's,
 *   the rule `followWrittenAnnotation` applies at a site's root
 *
 * - an import type by the name its module exports (`import('./a.ts').A` as
 *   `A`), and a namespace import's member by its own (`ns.A` as `A`)
 *
 * Declines where the written text would name what nothing links: a
 * module-private type or value the checker printed otherwise (a lost
 * alias, or one inside a computed subtype), svelte2tsx's names, a `typeof`
 * in a Svelte component's script (svelte2tsx writes its own), and JSDoc-only
 * syntax or JSDoc's remapped names (`{Object}`).
 */
const writtenLiteralNode = (
	node: ts.TypeNode,
	type: ts.Type,
	ctx: WrittenTypeContext
): TypeJson | undefined => {
	const { checker, aliasRegistry } = ctx;
	const { factory } = ts;
	const sourceFile = node.getSourceFile();
	const inVirtual = isSvelteVirtualPath(sourceFile.fileName);
	const isJsdoc = (node.flags & ts.NodeFlags.JSDoc) !== 0;
	let declined = false;
	// what the checker's printing loses: names it prints otherwise, and
	// computed subtypes it expands
	const lost: Array<string> = [];
	// whether the checker prints a written reference by the name written
	// (`Name` or `Name<…>`, possibly qualified)
	const printsName = (ref: ts.TypeNode, name: string): boolean => {
		let refType: ts.Type;
		try {
			refType = checker.getTypeFromTypeNode(ref);
		} catch {
			return true;
		}
		const printed = printType(refType, checker, false);
		const unqualified = printed.replace(/^(?:[\p{ID_Start}_$][\p{ID_Continue}$]*\.)+/u, '');
		return unqualified === name || unqualified.startsWith(name + '<');
	};
	// whether a written subtree names a module-private type or value
	const namesUnlinkable = (sub: ts.Node): boolean => {
		let found = false;
		const walk = (n: ts.Node): void => {
			if (found) return;
			const name = ts.isTypeReferenceNode(n)
				? n.typeName
				: ts.isTypeQueryNode(n)
					? n.exprName
					: undefined;
			if (name) {
				let leftmost: ts.EntityName = name;
				while (ts.isQualifiedName(leftmost)) leftmost = leftmost.left;
				const right = ts.isQualifiedName(name) ? name.right : name;
				for (const id of [leftmost, right]) {
					const symbol = checker.getSymbolAtLocation(id);
					const entity =
						symbol && symbol.flags & ts.SymbolFlags.Alias
							? checker.getAliasedSymbol(symbol)
							: symbol;
					if (
						entity &&
						entity.flags & (WRITTEN_NAMED_FLAGS | ts.SymbolFlags.Value) &&
						!(entity.flags & ts.SymbolFlags.TypeParameter) &&
						!isLinkableEntity(entity)
					) {
						found = true;
					}
				}
			}
			// the callback must return undefined — see `buildWrittenNameMap`
			ts.forEachChild(n, walk);
		};
		walk(sub);
		return found;
	};
	// whether an entity name is a namespace import (`import * as ns`)
	const isNamespaceImport = (entity: ts.EntityName): boolean => {
		if (!ts.isIdentifier(entity)) return false;
		const symbol = checker.getSymbolAtLocation(entity);
		return !!symbol?.declarations?.some(ts.isNamespaceImport);
	};
	// the name the checker gives a computed subtype, when it prints one
	const checkerName = (sub: ts.TypeNode): string | undefined => {
		let subType: ts.Type;
		try {
			subType = checker.getTypeFromTypeNode(sub);
		} catch {
			return undefined;
		}
		if (isModuleObjectType(subType) || isValueSideType(subType, checker)) return undefined;
		const printed = printType(subType, checker, false);
		const alias = linkableAliasSymbol(subType);
		return FLAT_NAME_MATCHER.test(printed) ||
			(alias !== undefined && printed.startsWith(alias.name + '<'))
			? printed
			: undefined;
	};
	const transformer: ts.TransformerFactory<ts.TypeNode> = (context) => {
		const visit = (n: ts.Node): ts.Node => {
			if (declined) return n;
			if (n.kind >= ts.SyntaxKind.FirstJSDocNode && n.kind <= ts.SyntaxKind.LastJSDocNode) {
				declined = true;
				return n;
			}
			if (ts.isTypeQueryNode(n) && inVirtual) {
				declined = true;
				return n;
			}
			if (n !== node && ts.isTypeNode(n) && isOpaqueWrittenType(n)) {
				const named = checkerName(n);
				if (named !== undefined) return factory.createTypeReferenceNode(named);
				// the checker prints what it computes to (`keyof A` as its keys);
				// written text naming a module-private type would link nowhere
				if (namesUnlinkable(n)) {
					declined = true;
					return n;
				}
				lost.push(n.getText());
				if (ts.isTypeQueryNode(n)) {
					const text = opaqueWrittenText(n, checker);
					if (text !== n.getText()) return factory.createTypeReferenceNode(text);
				}
			}
			// an import type reads as the name its module exports, as a reference
			// does (`import('./a.ts').A` as `A`), never by its relative path
			if (ts.isImportTypeNode(n) && !n.isTypeOf && n.qualifier) {
				const name = ts.isQualifiedName(n.qualifier) ? n.qualifier.right.text : n.qualifier.text;
				if (!printsName(n, name)) lost.push(name);
				const visited = ts.visitEachChild(n, visit, context);
				return factory.createTypeReferenceNode(name, visited.typeArguments);
			}
			if (ts.isTypeReferenceNode(n)) {
				if (n.typeArguments?.length && aliasRegistry) {
					let refType: ts.Type | undefined;
					try {
						refType = checker.getTypeFromTypeNode(n);
					} catch {
						refType = undefined;
					}
					const hit = refType && aliasRegistry.byType.get(refType);
					if (hit) {
						lost.push(hit.name);
						return factory.createTypeReferenceNode(hit.name);
					}
				}
				const nameNode = ts.isQualifiedName(n.typeName) ? n.typeName.right : n.typeName;
				const text = nameNode.text;
				if (isSvelte2tsxInternal(text) || (isJsdoc && JSDOC_REMAPPED_NAMES.has(text))) {
					declined = true;
					return n;
				}
				const symbol = checker.getSymbolAtLocation(nameNode);
				const entity =
					symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
				const exported =
					symbol && ts.isIdentifier(n.typeName) ? specifierExportedName(symbol) : undefined;
				const name = exported ?? text;
				if (!SPELLING_ONLY_NAMES.has(name) && !printsName(n, name)) {
					lost.push(name);
					if (entity && entity.flags & WRITTEN_NAMED_FLAGS && !isLinkableEntity(entity)) {
						declined = true;
						return n;
					}
				}
				const visited = ts.visitEachChild(n, visit, context);
				// a namespace import's member reads as its own name, as a
				// reference to it does (`ns.A` as `A`)
				if (ts.isQualifiedName(n.typeName) && isNamespaceImport(n.typeName.left)) {
					return factory.updateTypeReferenceNode(
						visited,
						factory.createIdentifier(text),
						visited.typeArguments
					);
				}
				return exported !== undefined && exported !== text
					? factory.updateTypeReferenceNode(
							visited,
							factory.createIdentifier(exported),
							visited.typeArguments
						)
					: visited;
			}
			// string literals in the checker's double quotes, as the rest of the
			// output prints them
			// (`NoAsciiEscaping`, as the checker's node builder sets it, so `'é'`
			// prints `"é"`, not a `\u` escape)
			if (ts.isStringLiteral(n) && ts.isLiteralTypeNode(n.parent)) {
				return ts.setEmitFlags(factory.createStringLiteral(n.text), ts.EmitFlags.NoAsciiEscaping);
			}
			const visited = ts.visitEachChild(n, visit, context);
			if (ts.isTypeLiteralNode(visited)) {
				return ts.setEmitFlags(
					factory.createTypeLiteralNode(visited.members),
					ts.EmitFlags.SingleLine
				);
			}
			if (ts.isMappedTypeNode(visited)) {
				return ts.setEmitFlags(
					factory.createMappedTypeNode(
						visited.readonlyToken,
						visited.typeParameter,
						visited.nameType,
						visited.questionToken,
						visited.type,
						visited.members
					),
					ts.EmitFlags.SingleLine
				);
			}
			return visited;
		};
		return (root) => visit(root) as ts.TypeNode;
	};
	const result = ts.transform(node, [transformer]);
	const transformed = result.transformed[0];
	result.dispose();
	if (declined || !transformed) return undefined;
	if (lost.length === 0) return undefined;
	const text = TEXT_PRINTER.printNode(
		ts.EmitHint.Unspecified,
		stripOptionalWidening(transformed, !exactOptionalCheckers.has(checker)),
		sourceFile
	);
	const kind =
		ts.isTypeLiteralNode(node) && type.getCallSignatures().length === 0 ? 'object' : 'function';
	return { kind, text };
};

/**
 * Whether the checker prints a type as its annotation is written, spacing and
 * quote style aside, so the flat sibling already says what a tree would.
 */
const printsAsWritten = (type: ts.Type, written: ts.TypeNode, checker: ts.TypeChecker): boolean => {
	const normalize = (text: string): string => text.replace(/\s+/g, '').replace(/'/g, '"');
	// an empty-tuple default (`Snippet` printed `Snippet<[]>`, every `children`
	// prop) says nothing the written name doesn't
	return (
		normalize(printType(type, checker, false)).replace(/<\[\]>$/, '') ===
		normalize(written.getText())
	);
};

/**
 * Whether a written `typeof` queries a value declared outside the project (a
 * package or a `.d.ts`), whose name a reader can't look up in the docs.
 */
const queriesExternalValue = (node: ts.TypeNode, checker: ts.TypeChecker): boolean => {
	if (!ts.isTypeQueryNode(node)) return false;
	// the leftmost name (`a` in `typeof a.b.c`) is the declaration queried into
	let name: ts.EntityName = node.exprName;
	while (ts.isQualifiedName(name)) name = name.left;
	let symbol = checker.getSymbolAtLocation(name);
	if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	const file = symbol?.declarations?.[0]?.getSourceFile();
	// an unresolved name (an import that resolves nowhere) counts as external:
	// the checker's `any` is all there is to say
	return !file || file.isDeclarationFile || file.fileName.includes('/node_modules/');
};
