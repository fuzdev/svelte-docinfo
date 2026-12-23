/**
 * Builds the `TypeJson` trees that go beside the flat type strings.
 *
 * `resolveTypeInfo` gives the tree for a type at a declaration, and `resolveWrittenTypeInfo` the
 * tree for a type node as written. `buildTypeJson` walks the checker's type. Two things the checker
 * loses are put back: a name it dropped (`recoveredReference`), and the order a union was written
 * in (`writtenUnionMemberTypes`). Where a site has an annotation, the tree follows it instead of
 * what the checker computes from it (`followWrittenAnnotation`). What a tree means to its reader is
 * on `TypeJson` in `types.ts`.
 *
 * The flat strings have to read a type the way the trees do, so the rules that both need are here,
 * and the other extractors import them: `optionalWideningTarget`, `referenceSymbolName`,
 * `tupleElements`, and `specifierExportedName`.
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
 * A type-alias declaration: TypeScript's `type A = …`, or the `@typedef` or `@callback` tag that
 * declares one in a JS file. Read its parts through `typeAliasTypeNode` and
 * `typeAliasTypeParameters`, which take either.
 *
 * A JSDoc `@enum` tag declares an alias too but isn't one here, since it documents as
 * `kind: 'enum'`.
 */
export type TypeAliasLike = ts.TypeAliasDeclaration | ts.JSDocTypedefTag | ts.JSDocCallbackTag;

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
 * The type annotation written on a declaration, as the checker reads it: its own `type`, or in a JS
 * file its JSDoc type, from a `@type`, `@param`, or `@property` tag. A JSDoc type in a `.ts` file
 * annotates nothing, so it's ignored.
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
 * The return type written on a signature, as the checker reads it: its own `type`, or in a JS file
 * the `@returns` tag's, else the return type of a function type in its `@type` tag.
 *
 * Don't pass a `JSDocSignature`, which `getDeclaration()` can return though its type doesn't say
 * so: its `type` is a tag, not a type.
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
 * The depth at which a `TypeJson` tree stops, its root being 0. A type `buildTypeJson` reaches this
 * deep is `{kind: 'other', text}`, unless `recoveredReference` names it. The cap also ends a
 * recursive alias (`type Json = string | Json[]`), which the walk would otherwise expand forever.
 *
 * A node read from the annotation, such as a written type argument or array element, starts a count
 * of its own, so a whole tree can go deeper.
 */
const MAX_TYPE_JSON_DEPTH = 5;

/**
 * The most characters a terminal node's `text` has before `printType` takes the checker's elided
 * rendering instead. The depth cap doesn't bound `text`, and a type whose alias TypeScript dropped
 * (`recoveredReference`) prints its whole structure wherever it's used.
 *
 * Text taken from the source isn't bounded (`writtenLiteralNode`, `opaqueWrittenText`).
 */
const MAX_TERMINAL_TEXT = 1000;

/**
 * A terminal node's `text`: the type in full up to `MAX_TERMINAL_TEXT`, else as the checker prints
 * it by default. That rendering elides (`... 50 more ...`) from around 160 characters, and is cut
 * at `DEFAULT_PRINT_CUT`, so it can end mid-token in `...`. The printer's public flags offer
 * nothing between the two.
 *
 * @param strip - `false` keeps the optional widening, to compare with a flat string. A generated
 * alias is expanded and stripped either way, where the flat string prints its name.
 */
const printType = (type: ts.Type, checker: ts.TypeChecker, strip = true): string => {
	// a generated alias's default rendering is its dead name, so expand it
	if (hasGeneratedAlias(type)) return printAliasedType(type, checker);
	const full = printTypeText(type, checker, { noTruncation: true, strip });
	return full.length <= MAX_TERMINAL_TEXT
		? full
		: printTypeText(type, checker, { checkerDefaults: true, strip });
};

/** The checkers marked by `registerExactOptionalChecker`. */
const exactOptionalCheckers = new WeakSet<ts.TypeChecker>();

/**
 * Marks a checker whose program sets `exactOptionalPropertyTypes`, so that terminal `text` keeps
 * the `undefined` written on an optional property.
 */
export const registerExactOptionalChecker = (checker: ts.TypeChecker): void => {
	exactOptionalCheckers.add(checker);
};

const TEXT_PRINTER = ts.createPrinter({ removeComments: true });
const PRINT_SOURCE_FILE = ts.createSourceFile('print.ts', '', ts.ScriptTarget.Latest);

/** The checker's own cut for text printed without `NoTruncation` (twice `defaultMaximumTruncationLength`). */
const DEFAULT_PRINT_CUT = 320;

/**
 * `checker.typeToString`, without the `undefined` that the checker adds at an optional position
 * anywhere inside the text: a property's, parameter's, or tuple element's. A property's stays under
 * `exactOptionalPropertyTypes`, where the author wrote it.
 *
 * The rest of the text has to match `typeToString`'s, so this mirrors it: the same flags, comments
 * removed, and the same cut (`DEFAULT_PRINT_CUT`). One difference is deliberate: where the checker
 * stops inside a type, as at a recursive type's repeat, the text has `...` with `noTruncation` too,
 * and `typeToString` prints `any`. The checker lifts its elision and its cut under
 * `noErrorTruncation`, which isn't read here.
 *
 * @param options.checkerDefaults - use the flags `typeToString` has when given none
 * @param options.strip - `false` returns `typeToString`'s own text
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
 *
 * The placeholder that the checker writes under `NoTruncation` where it stops inside a type, an
 * `any` with the comment `elided`, becomes the `...` of its default rendering.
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
			// other comments aren't a placeholder's: an unresolved type is `any` with one too
			if (
				node.kind === ts.SyntaxKind.AnyKeyword &&
				ts.getSyntheticLeadingComments(node)?.some((c) => c.text === 'elided')
			) {
				return factory.createTypeReferenceNode('...');
			}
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
 * `printType` for a type that prints as only its alias's name: one at that alias's own declaration,
 * or one whose alias is generated. `InTypeAlias` prints what the alias stands for.
 */
const printAliasedType = (type: ts.Type, checker: ts.TypeChecker): string => {
	const full = printTypeText(type, checker, { noTruncation: true, inTypeAlias: true });
	return full.length <= MAX_TERMINAL_TEXT
		? full
		: printTypeText(type, checker, { inTypeAlias: true });
};

/**
 * Whether svelte2tsx generated an alias: an `isSvelte2tsxInternal` name declared in a Svelte
 * virtual (`$$ComponentProps`, for a component whose props type has no name) or in svelte2tsx's
 * shims (`__sveltets_2_PropsWithChildren`, for the props of a legacy component with slots). A
 * legacy component's own `type $$Props` counts too, since nothing outside the component can import
 * it.
 *
 * The file is checked because a `.ts` module can declare an alias with a name like these.
 */
const isSvelte2tsxGeneratedAlias = (symbol: ts.Symbol): boolean =>
	isSvelte2tsxInternal(symbol.name) &&
	(symbol.declarations?.some((d) => {
		const { fileName } = d.getSourceFile();
		return isSvelteVirtualPath(fileName) || isSvelteShimPath(fileName);
	}) ?? false);

const hasGeneratedAlias = (type: ts.Type): boolean =>
	type.aliasSymbol !== undefined && isSvelte2tsxGeneratedAlias(type.aliasSymbol);

/**
 * Whether a flat string prints a generated alias (`isSvelte2tsxGeneratedAlias`) bare, or inside
 * arrays and tuples (`$$ComponentProps[]`). `resolveTypeInfo` keeps the tree there, since nothing
 * else has the structure behind the name. A union, intersection, or reference over the alias keeps
 * its tree anyway.
 *
 * The union case is for an optional tuple element (`[$$ComponentProps?]`), whose type includes
 * `undefined`. The walk stops at any other alias, so a recursive one (`type R = R[]`) ends.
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
 * The alias a type can be named by: its `aliasSymbol`, unless svelte2tsx generated it
 * (`isSvelte2tsxGeneratedAlias`). Name a type through this and not `aliasSymbol`. Nothing exports a
 * generated name, so it can't be a tree's `name` or `alias`, and it mustn't hide the type from name
 * recovery, which may find a project alias (`type P = ComponentProps<typeof Button>`). Where
 * recovery finds none, the tree has the type's structure.
 *
 * Flat strings still print the generated name.
 */
export const linkableAliasSymbol = (type: ts.Type): ts.Symbol | undefined =>
	hasGeneratedAlias(type) ? undefined : type.aliasSymbol;

/** Whether the type is `null` or a union with a `null` member. */
const hasNullMember = (type: ts.Type): boolean =>
	type.isUnion()
		? type.types.some((t) => !!(t.flags & ts.TypeFlags.Null))
		: !!(type.flags & ts.TypeFlags.Null);

/**
 * The type of an `optional` position without the `undefined` that the checker adds for its `?`. The
 * flat strings (`getTypeSignature`), the trees, and the structural queries (`getNonOptionalType`)
 * all select through this, so they agree. When `optional` is false the type passes through.
 *
 * - **Not a union**: unchanged, since it has no `undefined` member to drop, as for `x?: undefined`,
 *   `x?: unknown`, and `x?: any`. `getNonNullableType` would make `unknown` `{}`.
 * - **A union with `null`**: unchanged, and `dropUndefined` tells the caller to leave the
 *   `undefined` out of what it builds or prints. `getNonNullableType` would drop the `null` too.
 * - **One member besides `undefined`**: that member. `getNonNullableType` would make a bare type
 *   parameter (`c?: E`) `NonNullable<E>`.
 * - **Any other union**: `getNonNullableType`, which usually keeps the alias, and keeps a union of
 *   functions callable. It makes a type parameter that allows `null` or `undefined`
 *   `NonNullable<E>`.
 *
 * Under `exactOptionalPropertyTypes` the checker adds nothing to an optional property, so a site
 * that prints a property's type or builds its tree passes its flag through `optionalWidened`.
 * Parameters and tuple elements are widened in either mode.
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
 * A symbol's name as its declaration writes it. TypeScript names the symbol of a class or interface
 * declared with `export default` `default`, though it prints the declaration's name. A class
 * declared without a name stays `default`.
 */
const declaredSymbolName = (symbol: ts.Symbol): string => {
	if (symbol.name !== 'default') return symbol.name;
	for (const declaration of symbol.declarations ?? []) {
		const name = ts.getNameOfDeclaration(declaration);
		if (name && ts.isIdentifier(name)) return name.text;
	}
	return symbol.name;
};

/**
 * The name of the type's symbol (`declaredSymbolName`), or `undefined` when it has none, or one that
 * TypeScript gives an anonymous shape (`__type`, `__object`, `__function`), or a `__` name that
 * svelte2tsx generates. Test for an anonymous shape with this and not `ObjectFlags.Anonymous`, which
 * a mapped type doesn't have.
 */
export const namedSymbolName = (type: ts.Type): string | undefined => {
	const symbol: ts.Symbol | undefined = type.symbol;
	if (!symbol?.name) return undefined;
	// TypeScript escapes a declared `__Foo` as `___Foo`, which tells it from its own `__type`
	if (
		symbol.name.startsWith('__') &&
		(!symbol.escapedName.toString().startsWith('___') || isSvelte2tsxInternal(symbol.name))
	) {
		return undefined;
	}
	return declaredSymbolName(symbol);
};

/**
 * Whether a type is a module object, `typeof import("./dep.ts")`. A module's symbol is named by its
 * path in quotes, which tells it from a `namespace Foo {}`, a `ValueModule` too.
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
 * Whether TypeScript dropped the alias of a type-alias declaration, given the declared type. It
 * drops one when the right-hand side computes to a type that exists without it, as an indexed
 * access or a conditional type does (`type Foo = Infer<typeof Foo>`). The checker then prints the
 * type's structure wherever `Foo` is used.
 *
 * - A type with a name of its own (`type A = B`, `namedSymbolName`) isn't lost, nor is a built-in
 *   or literal type.
 * - An alias that svelte2tsx generated doesn't count as a name (`linkableAliasSymbol`).
 * - A dropped alias over an array reads as not lost, because the array's symbol is named `Array`.
 *   So it never enters the alias registry, and no `alias_lost` reports it.
 */
export const isAliasLostType = (type: ts.Type): boolean =>
	linkableAliasSymbol(type) === undefined &&
	namedSymbolName(type) === undefined &&
	!(type.flags & (INTRINSIC_FLAGS | ts.TypeFlags.Literal));

/**
 * Whether a type is a union of literals only, enum members included. `alias_lost` leaves these out,
 * since the expanded union reads well enough.
 */
export const isLiteralOnlyUnion = (type: ts.Type): boolean =>
	type.isUnion() && type.types.every((t) => !!(t.flags & ts.TypeFlags.Literal));

/**
 * Whether a type is an intersection with a built-in or literal member, the shape of a branded type
 * (`string & Brand<'Uuid'>`). `alias_lost` leaves these out, since the expansion reads well enough.
 */
export const isBrandLikeIntersection = (type: ts.Type): boolean =>
	type.isIntersection() &&
	type.types.some((t) => !!(t.flags & (INTRINSIC_FLAGS | ts.TypeFlags.Literal)));

/**
 * Whether the checker names a brand by the generic that made it (`Branded<string, "Uuid">`), which
 * isn't the name the project gave it. Name recovery replaces such a name, where it keeps every
 * other name the checker has. A brand under an alias of its own
 * (`type FactHash = string & Brand<'FactHash'>`) isn't one of these.
 */
export const isGenericallyNamedBrand = (type: ts.Type): boolean =>
	isBrandLikeIntersection(type) && (type.aliasTypeArguments?.length ?? 0) > 0;

/**
 * Whether an alias is the project's name for a brand that the checker names by its generic
 * (`isGenericallyNamedBrand`): `Uuid` names `Branded<string, "Uuid">`, because one of its type
 * arguments is the string literal `"Uuid"`. The alias registry takes these though the type isn't
 * alias-lost (`isAliasLostType`). Another alias of the type
 * (`type MemberId = Infer<typeof MemberId>` over the same brand) isn't one, so the registry never
 * gives its name to the brand's uses.
 *
 * @param name - the alias's exported name
 */
export const isRenamedBrand = (type: ts.Type, name: string): boolean =>
	isGenericallyNamedBrand(type) &&
	type.aliasTypeArguments!.some((arg) => arg.isStringLiteral() && arg.value === name);

/**
 * An exported alias, as the name for a type the checker has no name for (see `buildAliasRegistry`
 * in `typescript-alias-registry.ts`).
 */
export interface AliasRegistryEntry {
	/** The alias's importable name. */
	name: string;
	/** The `ModuleJson.path` of the module declaring the alias. */
	module: string;
}

/**
 * The project's exported aliases for types the checker has no name for, by type identity. The tree
 * builder names a type from it where the site's annotation doesn't (`recoveredReference`).
 * `buildAliasRegistry` (`typescript-alias-registry.ts`) builds one for each analysis cycle.
 *
 * A hit becomes a link, so only aliases that the output documents are in it: none that is
 * `@nodocs`, from a package, or in a module that emits nothing.
 */
export interface AliasRegistry {
	/** Checker type identity → the winning alias (`compareStrings` name-then-module tie-break). */
	byType: Map<ts.Type, AliasRegistryEntry>;
	/**
	 * The same entries by member set (`unionMemberSetKey`), unions only. It's for an optional
	 * position over a dropped alias whose union has a `null`. The `undefined` the checker adds
	 * there makes a new flattened union, which `byType` can't match.
	 */
	byMemberSet: Map<string, AliasRegistryEntry>;
	/**
	 * The alias declarations that have warned `alias_lost` in this cycle. A re-export analyzes the
	 * canonical declaration again, so one can reach the warning several times. The set is here
	 * because the registry lives for exactly one cycle.
	 */
	warnedAliasLost: Set<TypeAliasLike>;
}

/** `ts.Type` with the internal `id` field (absent from the public declarations). */
interface TypeWithId extends ts.Type {
	id?: number;
}

/**
 * A key that two unions share only when their members are the same type objects, `undefined` aside.
 * `undefined` when fewer than two members are left without it, or when TypeScript's internal type
 * `id` is missing.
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

const isSameUnionBesidesUndefined = (a: ts.Type, b: ts.Type): boolean => {
	if (!a.isUnion() || !b.isUnion()) return false;
	const key = unionMemberSetKey(a);
	return key !== undefined && key === unionMemberSetKey(b);
};

/** The name that the annotation at a site gives a type (`buildWrittenNameMap`). */
type WrittenNameLookup = (type: ts.Type) => string | undefined;

/**
 * The name under which a module exports an imported or re-exported symbol, the one another file can
 * import: `Bag` for `import {Bag as B}`, and `Public` for `export {Internal as Public}`.
 * `undefined` when no import or export specifier declares the symbol, as for a default or namespace
 * import, and when the name is `default`, as for `import {default as X}`.
 *
 * It stops at the specifier and doesn't follow the alias to the declaration, whose own name
 * (`Internal`) the module may not export.
 */
export const specifierExportedName = (symbol: ts.Symbol): string | undefined => {
	if (!(symbol.flags & ts.SymbolFlags.Alias)) return undefined;
	const decls = symbol.getDeclarations();
	if (!decls) return undefined;
	// an import binding is the nearer hop when a symbol carries both, and the
	// only one whose local spelling can differ from what it names
	const imported = decls.find(ts.isImportSpecifier);
	const name = imported
		? (imported.propertyName ?? imported.name).text
		: decls.find(ts.isExportSpecifier)?.name.text;
	return name === 'default' ? undefined : name;
};

/**
 * The name a written type reference is recovered under: the one its module exports
 * (`specifierExportedName`), else the declaration's own, through a default or namespace import too.
 * A component imported by default has the local name, since its declaration's is svelte2tsx's.
 */
const referenceNodeName = (
	node: ts.TypeReferenceNode,
	checker: ts.TypeChecker
): string | undefined => {
	const symbol = checker.getSymbolAtLocation(node.typeName);
	if (!symbol) return undefined;
	const exported = specifierExportedName(symbol);
	if (exported !== undefined) return exported;
	if (!(symbol.flags & ts.SymbolFlags.Alias)) return symbol.name;
	const { name } = checker.getAliasedSymbol(symbol);
	if (!isSvelte2tsxInternal(name)) return name;
	return ts.isIdentifier(node.typeName) ? node.typeName.text : undefined;
};

/**
 * The name a written type node gives its type for name recovery, or `undefined` when it gives none.
 * Only a type reference without type arguments gives one, since a bare `Infer` would misname
 * `Infer<typeof S>`. An import type (`import('./a.ts').A`) gives none. Some types take no name:
 *
 * - A built-in or literal type is one object for the whole program, so a name for it would claim
 *   every other use of it in the tree.
 * - A type parameter names nothing a reader can look up, and neither does an alias svelte2tsx
 *   generated.
 *
 * @param type - the checker's reading of `node`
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
 * Whether a written type reference names `own`, directly or through an import or a re-export. Not by
 * the name's text, since another module's alias can have the same one.
 */
const referencesSymbol = (
	node: ts.TypeReferenceNode,
	own: ts.Symbol,
	checker: ts.TypeChecker
): boolean => {
	const symbol = checker.getSymbolAtLocation(node.typeName);
	if (!symbol) return false;
	return (
		symbol === own ||
		((symbol.flags & ts.SymbolFlags.Alias) !== 0 && checker.getAliasedSymbol(symbol) === own)
	);
};

/**
 * The names that a written annotation gives its types (`writtenReferenceName`), by type identity,
 * so one is found at any depth and in any order. When two references name one type, the first
 * written wins.
 *
 * @param skipOwnAlias - leave out the references to the type alias that `node` defines
 */
const buildWrittenNameMap = (
	node: ts.TypeNode,
	checker: ts.TypeChecker,
	skipOwnAlias: boolean
): Map<ts.Type, string> => {
	const alias = skipOwnAlias ? ts.findAncestor(node, isTypeAliasLike) : undefined;
	const own = alias?.name && checker.getSymbolAtLocation(alias.name);
	const map = new Map<ts.Type, string>();
	const walk = (n: ts.Node): void => {
		if (ts.isTypeReferenceNode(n) && !n.typeArguments?.length) {
			try {
				const type = checker.getTypeFromTypeNode(n);
				if (!map.has(type) && !(own && referencesSymbol(n, own, checker))) {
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
 * A `WrittenNameLookup` over an annotation. It builds its map on first use, since most trees have
 * no node that needs a name.
 */
const createWrittenNameLookup = (
	node: ts.TypeNode | undefined,
	checker: ts.TypeChecker,
	skipOwnAlias = false
): WrittenNameLookup | undefined => {
	if (!node) return undefined;
	let map: Map<ts.Type, string> | undefined;
	return (type) => (map ??= buildWrittenNameMap(node, checker, skipOwnAlias)).get(type);
};

const unwrapParenthesizedType = (node: ts.TypeNode): ts.TypeNode => {
	let inner = node;
	while (ts.isParenthesizedTypeNode(inner)) inner = inner.type;
	return inner;
};

/** The union that the annotation at a site writes for a checker union (`buildWrittenUnionMap`). */
type WrittenUnionLookup = (type: ts.UnionType) => WrittenUnionEntry | undefined;

/**
 * A written union, as the source of a member set's order. It's `ambiguous` when the annotation
 * writes the same set another way elsewhere. The entry may then not be the one written at the
 * position being built, so its members aren't followed (`followWrittenMember`).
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
 * The unions in a written annotation, by member set (`writtenUnionKey`). Type identity wouldn't do:
 * an optional position's `undefined` and `getNonNullableType` each make a new union of the same
 * members. Only outermost unions are in it, since the checker flattens a union nested directly in
 * another.
 *
 * Two written unions with one member set share the first one's entry, so the second takes its order
 * and its recovered names. In `[Lost | null, 'a' | 'b' | null]`, with `Lost` a dropped alias of
 * `'a' | 'b'`, both elements read `Lost | null`.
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

/** A `WrittenUnionLookup` over an annotation, built on first use like `createWrittenNameLookup`'s. */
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
 * What one tree build takes from outside the checker's type: the annotation at its site, and the
 * alias registry.
 */
interface NameRecovery {
	written: WrittenNameLookup | undefined;
	writtenUnions: WrittenUnionLookup | undefined;
	registry: AliasRegistry | undefined;
	/**
	 * Ignore a registry hit for the root node. Set at a type alias's own declaration, where a hit
	 * would replace the definition with a reference to the alias itself, or to another alias of the
	 * type. A hit below the root stays, and ends a recursive type with its name.
	 */
	suppressRegistryAtRoot: boolean;
	/**
	 * `written` for the root node. At an alias's declaration it leaves out the references to the
	 * alias itself, which would replace the definition of a recursive one
	 * (`type Rec = {v: {a: Rec | null}}['v']`).
	 */
	writtenAtRoot: WrittenNameLookup | undefined;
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
	 * Set once a member or element took its followed node. `resolveTypeInfo` then keeps the tree
	 * however little structure it has, since it can say what the flat string doesn't.
	 */
	followed: boolean;
}

const createNameRecovery = (
	writtenNode: ts.TypeNode | undefined,
	checker: ts.TypeChecker,
	registry: AliasRegistry | undefined,
	ownAliasName?: string
): NameRecovery => {
	const isAliasDefinition = ownAliasName !== undefined;
	return {
		written: createWrittenNameLookup(writtenNode, checker),
		writtenUnions: createWrittenUnionLookup(writtenNode, checker),
		registry,
		suppressRegistryAtRoot: isAliasDefinition,
		writtenAtRoot: createWrittenNameLookup(writtenNode, checker, isAliasDefinition),
		writtenTuples: isAliasDefinition ? undefined : createWrittenTupleLookup(writtenNode, checker),
		followMembers: !isAliasDefinition,
		followed: false
	};
};

/** The tuple that the annotation at a site writes for a checker tuple (`createWrittenTupleLookup`). */
type WrittenTupleLookup = (type: ts.Type) => ts.TupleTypeNode | undefined;

/**
 * A `WrittenTupleLookup` over an annotation, by type identity, built on first use like
 * `createWrittenNameLookup`'s. Two written tuples can have one type. When their text differs it
 * finds neither, since either could be the wrong one for the position being built.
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
 * The reference node for a type whose name the checker lost, or `undefined`. A name the checker has
 * is kept, except a brand's generic one (`isGenericallyNamedBrand`).
 *
 * The annotation at the site is asked first, then the alias registry by type identity, then, with
 * `memberSetEligible`, the registry by member set (`AliasRegistry.byMemberSet`).
 *
 * Only a registry hit has a `module`, and it's always one the output emits. A name from the
 * annotation has none, since it's the one the author wrote, which may not be the alias the registry
 * chose for the type.
 *
 * @param memberSetEligible - whether the position is a union with `null` that also has the
 * `undefined` of its `?` (`dropUndefined` of `optionalWideningTarget`)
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
	const written = (depth === 0 ? recovery.writtenAtRoot : recovery.written)?.(type);
	if (written !== undefined) {
		return { kind: 'reference', name: written };
	}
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
 * The name of a generic instantiation (`Map` for `Map<string, B>`, `Array` for `B[]`, `Snippet` for
 * `Snippet<[a: string]>`), or `undefined` for a type that has no name of its own or no type
 * arguments, such as a tuple or a non-generic interface.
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
 * A union's members in the checker's order, with a member written as a named union kept whole:
 * `E | null` has the member `E`, not its literals. The order follows TypeScript's internal type
 * ids, so it isn't the order written, and an unrelated edit can change it.
 *
 * The grouping comes from the internal `origin`, the union the checker prints from. It's used only
 * when it flattens to exactly the members in `type.types`, else those are the result.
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
 * The union that an aliased union's declaration writes, in a JSDoc typedef too, or `undefined` when
 * the right-hand side isn't one. `undefined` for a generic alias as well, whose members are written
 * over its type parameters. An alias inside a generic function can be written over the function's
 * parameters, which isn't checked here: `orderByWrittenUnion` finds that the members don't match.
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
 * A union's members in written order. A member in `groups` is a union whose alias the checker
 * dropped, written whole at that position. `buildUnion` emits the mapped reference for it.
 */
interface WrittenUnionOrder {
	members: ReadonlyArray<ts.Type>;
	groups: ReadonlyMap<ts.Type, TypeJson>;
	/** The written node of each member written as itself, for `followWrittenMember`. */
	writtenNodes: ReadonlyMap<ts.Type, ts.TypeNode>;
}

/**
 * Puts `slots`, a union's members from `unionMemberTypes`, in the order of a written union.
 * `undefined` when a slot isn't in the written union, unless the slot is `undefined`, which an
 * optional position adds.
 *
 * A written union that isn't itself a slot is one the checker flattened:
 *
 * - **A bare reference to a union whose alias was dropped** (`Lost | null`) is placed whole, under
 *   the name `writtenReferenceName` gives it. A written form that gives none, such as an import type
 *   (`import('./a.ts').Lost | null`) or a generic with arguments, has the alias registry's name, or
 *   isn't grouped where the registry has none. All its members have to be slots that aren't placed
 *   yet, so it isn't grouped when `string` absorbed one of them, when a member before it has one
 *   (`'a' | Lost | 'c'`), or when an optional position dropped its own `undefined`.
 * - **Any other union** places its members one by one, in the order its alias writes, else in the
 *   checker's.
 *
 * Any other written member that matches no slot is skipped, such as `'a'` beside `string`.
 */
const orderByWrittenUnion = (
	unionNode: ts.UnionTypeNode,
	slots: ReadonlyArray<ts.Type>,
	checker: ts.TypeChecker,
	registry: AliasRegistry | undefined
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
	const groups = new Map<ts.Type, TypeJson>();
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
		// a written form that gives no name (such as an import type or a generic
		// with arguments) has the registry's, as in `recoveredReference`
		const written = writtenReferenceName(node, type, checker);
		const entry = written === undefined ? registry?.byType.get(type) : undefined;
		const name = written ?? entry?.name;
		if (name === undefined) return false;
		const group: TypeJson = entry
			? { kind: 'reference', name, module: entry.module }
			: { kind: 'reference', name };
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
		groups.set(type, group);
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
	return { members: ordered, groups, writtenNodes };
};

/**
 * A union's members in written order, or `undefined` to keep the checker's. The definition of the
 * union's own alias comes first (`aliasUnionNode`), so it orders every use, inferred ones included.
 * Next is the union written in the annotation at the site. One that doesn't account for every
 * member is passed over (`orderByWrittenUnion`), and so is one that is a single group: that would
 * name the whole union, where `type A = Lost | never` has to keep `A`.
 */
const writtenUnionMemberTypes = (
	type: ts.UnionType,
	checker: ts.TypeChecker,
	recovery: NameRecovery
): WrittenUnionOrder | undefined => {
	const aliasNode = aliasUnionNode(type);
	if (aliasNode !== undefined) {
		const ordered = orderByWrittenUnion(
			aliasNode,
			unionMemberTypes(type),
			checker,
			recovery.registry
		);
		// an alias's right-hand side orders its members, but only a site's own
		// annotation is followed (`followWrittenMember`)
		if (ordered !== undefined && ordered.members.length > 1) {
			return { ...ordered, writtenNodes: new Map() };
		}
	}
	// consulted only past the alias source, so the site map stays unbuilt
	// wherever aliases answer
	const site = recovery.writtenUnions?.(type);
	if (site === undefined) return undefined;
	const ordered = orderByWrittenUnion(
		site.node,
		unionMemberTypes(type),
		checker,
		recovery.registry
	);
	if (ordered === undefined || ordered.members.length === 1) return undefined;
	return site.ambiguous ? { ...ordered, writtenNodes: new Map() } : ordered;
};

/** Moves `null`, then `undefined`, to the end, where the checker prints them. */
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

/** Options for the one node being built. The nodes under it don't inherit them. */
interface BuildTypeJsonOptions {
	/** Leave out a union's `undefined` member, as `optionalWideningTarget` says to. */
	dropUndefined?: boolean;
	/**
	 * The alias's own name, at a type alias's declaration, so that `type A = Map<string, B>` gives
	 * the `Map` reference and not one to `A`. A union or intersection keeps its `alias` there.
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

	// Collapse the checker's boolean expansion (`true | false`) back to
	// `boolean`, at the position of the first literal. Without this
	// `boolean | null` would list both literals beside `null`. A lone boolean
	// literal stays a literal. Neither slot list keeps `boolean` whole (it
	// isn't a named union, so even an `origin` lists `false` and `true` as
	// separate entries); a written `boolean` places both literals together, so
	// the collapse lands at its written position.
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
		const group = written?.groups.get(memberType);
		if (group !== undefined) {
			members.push(group);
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

export interface TupleTypeElement {
	/** The element's type argument; widened with `undefined` when `optional`. */
	type: ts.Type;
	/** The written label declaration, when the tuple has one for this slot. */
	label: ts.NamedTupleMember | ts.ParameterDeclaration | undefined;
	optional: boolean;
	/** Whether the element is a rest element (`...boolean[]`; `type` is the array *element* type). */
	rest: boolean;
	/** Whether the element is an unresolved variadic spread (`...T`; `type` is the spread type). */
	variadic: boolean;
}

/**
 * The elements of a tuple type, which `checker.isTupleType` has to accept: any other reference with
 * type arguments throws.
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
 * The label written on a tuple element (`a` in `[a: string]`), or `undefined` without one. A tuple
 * of a function's parameters (`Parameters<F>`) is labeled with their names.
 */
export const tupleElementName = (el: TupleTypeElement): string | undefined =>
	el.label && ts.isIdentifier(el.label.name) ? el.label.name.text : undefined;

/** `ts.TypeChecker` with the internal `createArrayType` factory (absent from the public declarations). */
interface CheckerWithCreateArrayType extends ts.TypeChecker {
	createArrayType?(elementType: ts.Type): ts.Type;
}

/**
 * The array type that a rest element prints as. TypeScript's internal `createArrayType` leaves the
 * parentheses to its printer. The fallback without it parenthesizes everything but a dotted name,
 * since `(readonly B[])[]` without its parentheses is another type.
 */
const printRestElementType = (elementType: ts.Type, checker: ts.TypeChecker): string => {
	const { createArrayType } = checker as CheckerWithCreateArrayType;
	if (createArrayType) return checker.typeToString(createArrayType.call(checker, elementType));
	const text = checker.typeToString(elementType);
	return /^[\w$]+(\.[\w$]+)*$/.test(text) ? `${text}[]` : `(${text})[]`;
};

/**
 * The flat string and the tree of a rest tuple element, both as the array it collects (`B[]` for
 * `...rest: B[]`). They come from one function so that neither can be left as the bare element
 * type. `typeInfo` is `undefined` unless the element is a reference or has structure of its own.
 *
 * @param elementType - the type of one element, not of the array
 * @param writtenNode - the annotation the tuple came from, for recovered names and union order.
 * Pass the one that the enclosing type's tree gets, so that the two agree.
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
 * Builds a tuple node. The checker gives the type of a rest element without its array, so the
 * element is wrapped back into one, as the flat string prints it.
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
			(writtenElement &&
				followedOver(usual, writtenElement, target, checker, recovery, dropUndefined)) ??
			usual;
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
 * Builds the node for a type, and the nodes under it. `recovery` is for the whole tree, and
 * `options` for this node only.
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
	// with, so a recovered name replaces the expansion outright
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

	// after unions and intersections, so a union of callables keeps its members.
	// A generic interface or class is a reference even when callable, so
	// `Snippet<[...]>` keeps its type arguments. Any other callable is a
	// `function`, unless recovery names it, which it does only where the checker
	// has no name (`Handler` has one). `refName` is tested first because
	// `getCallSignatures` costs more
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
		// the alias is what a reader can link, and its own declaration has the
		// structure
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

		// before the tuple branch, since a tuple has no name. An array or a
		// named instantiation has one, so it isn't recovered and reaches its
		// branch below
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
 * and parameters that don't line up one to one are kept whole. A default that is an earlier
 * parameter (`V = T`) is that parameter's argument. One built from a parameter (`V = T[]`) isn't
 * recognized.
 *
 * @param params - the generic's own type parameters, in order
 */
const withoutDefaultTypeArgs = (
	args: ReadonlyArray<ts.Type>,
	params: ReadonlyArray<ts.TypeParameter> | undefined,
	checker: ts.TypeChecker
): ReadonlyArray<ts.Type> => {
	if (!params || params.length !== args.length) return args;
	const defaultArg = (i: number): ts.Type | undefined => {
		const type = checker.getDefaultFromTypeParameter(params[i]!);
		const earlier = type ? params.indexOf(type) : -1;
		return earlier === -1 ? type : args[earlier];
	};
	let end = args.length;
	while (end > 0 && defaultArg(end - 1) === args[end - 1]) end--;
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
 * Whether a node says anything beyond its `kind`, as every node but the empty tuple does. A
 * `readonly` on one doesn't count, since the flat string has it.
 */
const carriesPayload = (node: TypeJson): boolean =>
	node.kind !== 'tuple' || node.elements !== undefined;

/**
 * Whether a node has structure that its flat string can't give, the test behind the `TypeJson`
 * absence contract. `resolveTypeInfo` keeps some nodes without it. A reference needs a type
 * argument that says something, so `Snippet<[]>` has none (`carriesPayload`).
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
 * The node kinds that a type alias's `members` already cover: an object's properties, and a
 * function's signature as `(call)`.
 */
const REDUNDANT_WITH_MEMBERS = new Set<TypeJson['kind']>(['object', 'function']);

export interface ResolveTypeInfoOptions {
	/**
	 * The alias's own name, at a type alias's declaration. The tree then doesn't follow
	 * `writtenNode`, and its root takes no name from the alias registry, nor the alias's own.
	 */
	ownAliasName?: string;
	/**
	 * The declaration's written annotation, when it has one. The tree follows it, and takes a
	 * dropped name and a union's order from it.
	 */
	writtenNode?: ts.TypeNode;
	/**
	 * Emit the node whatever its shape, for a position that has to carry one, such as a heritage
	 * entry, whose trees align by index with the text entries. A followed
	 * annotation can still give `undefined`, so pass `followWritten: false` with a `writtenNode`.
	 */
	always?: boolean;
	/**
	 * Whether the tree follows `writtenNode` where it says something other than the checker's
	 * reading (`followWrittenAnnotation`). With `false` the root doesn't, though union members and
	 * tuple elements still do (`followWrittenMember`).
	 * @default true
	 */
	followWritten?: boolean;
}

/**
 * The tree for a type at a declaration, or `undefined` when the flat string says as much (the
 * absence contract of `TypeJson`). Where there is an annotation that says more than the checker's
 * type, the tree is of the annotation (`followWrittenAnnotation`). Otherwise it's of `type`, and is
 * returned when it has structure (`hasTypeStructure`) or when the flat string says less than the
 * tree:
 *
 * - A union member or tuple element followed its written node.
 * - The root's name was recovered (`recoveredReference`), and the flat string prints its structure.
 * - The root is a reference whose type arguments are all defaults, which the flat string prints
 *   (`Base<unknown>` for `Base`). `Snippet<[]>` is left out.
 * - The flat string prints a name that svelte2tsx generated (`printsGeneratedAlias`).
 * - The type is the definition of `ownAliasName`, and the flat string is only that name (`StrArr`
 *   for `type StrArr = string[]`).
 *
 * In the last two, an object or function at an alias's declaration is still absent, since the
 * alias's `members` have it.
 *
 * @param type - the type the flat string was printed from
 * @param aliasRegistry - `undefined` when none was built. It's required so that a call site can't
 * leave it out by accident.
 * @param optional - whether the position is optional, as for `optionalWideningTarget`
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
	const recovery = createNameRecovery(options?.writtenNode, checker, aliasRegistry, ownAliasName);
	const { target, dropUndefined } = optionalWideningTarget(type, checker, optional);
	const node = buildTypeJson(target, checker, 0, recovery, {
		dropUndefined,
		skipAliasName: ownAliasName
	});
	if (options?.always || hasTypeStructure(node) || recovery.followed) return node;
	// derived again as the build derived it at the root, so the two agree
	if (
		node.kind === 'reference' &&
		recoveredReference(target, recovery, 0, dropUndefined) !== undefined
	) {
		return node;
	}
	// `Snippet<[]>` aside, since every `children` prop has one
	if (node.kind === 'reference' && !node.typeArgs && ownAliasName === undefined) {
		const printed = printType(target, checker, false);
		if (printed.startsWith(node.name + '<') && !printed.endsWith('<[]>')) return node;
	}
	if (printsGeneratedAlias(target, checker)) {
		return ownAliasName !== undefined && REDUNDANT_WITH_MEMBERS.has(node.kind) ? undefined : node;
	}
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
 * The tree for a type node, for a field whose flat string is the node's source text: a generic's
 * constraint or default, a heritage entry, a braced `@throws` type. It also finds the name of the
 * function type that a callable property is written with, which its flat string expands.
 *
 * - **A reference** has the name and the type arguments written, each argument read this way too,
 *   and never the defaults the checker fills in. A name imported under another is given as
 *   exported. An alias of a union or intersection, written without arguments, is that union or
 *   intersection with its members where the checker names the type by that alias, and else a
 *   reference. Where the checker read through a name that no reader could look up
 *   (`isLinkableEntity`), its reading stands.
 * - **An array**, however it's spelled, has the element written.
 * - **A computed type** (`isOpaqueWrittenType`: `keyof A`, `typeof a`, `A['b']`) is
 *   `{kind: 'other'}` over its source text under `always`, and otherwise absent.
 * - **An object or function type** is `writtenLiteralNode`'s under `always`, where the checker's
 *   printing loses a name.
 * - **Anything else** is the checker's reading. A union's members and a tuple's elements follow
 *   their own written nodes (`followWrittenMember`).
 *
 * @param always - return a node where the absence contract has none
 * (`ResolveTypeInfoOptions.always`)
 * @returns `undefined` under the absence contract, and, `always` or not, when the checker can't
 * resolve the type. A computed type isn't resolved, so under `always` it always has a node.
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
		// an unresolvable name reads as the error type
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
			// and where the written element is a reference or has structure
			// (`Name[]`, `C<typeof a>[]`)
			const element = resolveWrittenTypeInfo(arrayElement, ctx, true);
			if (!typeInfo && !always && !(element && elementQualifies(element))) return undefined;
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
			const element = resolveWrittenTypeInfo(writtenArgs[0]!, ctx, true);
			if (!typeInfo && !always && !(element && elementQualifies(element))) return undefined;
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
		if (
			entity.flags & WRITTEN_NAMED_FLAGS &&
			!aliasNamed &&
			isLinkableEntity(entity, name, checker)
		) {
			if (writtenArgs.length > 0) {
				const reference: TypeJson = { kind: 'reference', name, typeArgs: args() };
				return always || hasTypeStructure(reference) ? reference : undefined;
			}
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
 * Whether a written name is one a reader can look up: its declaration has `export`, is a JSDoc
 * typedef or callback, or is in a Svelte file, a package, or a `.d.ts`, or its module exports it in
 * a separate `export {A}` or `export default A` (`isExportedSeparately`). A `@nodocs` declaration or
 * export statement doesn't count, nor does a name svelte2tsx generates.
 *
 * @param name - the name the output would show, which differs from the declaration's after
 * `export {A as B}`
 */
const isLinkableEntity = (entity: ts.Symbol, name: string, checker: ts.TypeChecker): boolean =>
	!isSvelte2tsxInternal(entity.name) &&
	!!entity.declarations?.some((decl) => {
		const file = decl.getSourceFile();
		if (hasNodocsTag(decl)) return false;
		return (
			file.isDeclarationFile ||
			file.fileName.includes('/node_modules/') ||
			// a component's class, documented by its filename whatever svelte2tsx
			// names it
			isSvelteVirtualPath(file.fileName) ||
			ts.isJSDocTypedefTag(decl) ||
			ts.isJSDocCallbackTag(decl) ||
			(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Export) !== 0 ||
			isExportedSeparately(entity, name, file, checker)
		);
	});

const hasNodocsTag = (node: ts.Node): boolean =>
	readTags(ts.getJSDocTags(node)).some((tag) => tag.tagName.text === 'nodocs');

/**
 * Whether a file exports `entity` from an `export {…}` or `export default A` statement without
 * `@nodocs`. Under the
 * declaration's own name, only an export by that name or as `default` counts. Any other name came
 * through an import, which may be of another module's re-export, so every export counts.
 */
const isExportedSeparately = (
	entity: ts.Symbol,
	name: string,
	file: ts.SourceFile,
	checker: ts.TypeChecker
): boolean => {
	const exports = checker.getSymbolAtLocation(file)?.exports;
	if (!exports) return false;
	for (const [key, symbol] of exports) {
		const exported = ts.unescapeLeadingUnderscores(key);
		if (name === entity.name && exported !== name && exported !== 'default') continue;
		// `export default 1 + 1` is an export assignment too, but not an alias
		if (!(symbol.flags & ts.SymbolFlags.Alias)) continue;
		const statement = symbol.declarations
			?.map((d) =>
				ts.isExportSpecifier(d) ? d.parent.parent : ts.isExportAssignment(d) ? d : undefined
			)
			.find((d) => d !== undefined);
		if (statement && !hasNodocsTag(statement) && checker.getAliasedSymbol(symbol) === entity) {
			return true;
		}
	}
	return false;
};

/**
 * The kinds of declaration that a written reference names even where the checker reads through
 * them.
 */
const WRITTEN_NAMED_FLAGS =
	ts.SymbolFlags.TypeAlias | ts.SymbolFlags.Interface | ts.SymbolFlags.Class;

/**
 * A computed type's source text. It's verbatim, except that a `typeof` anywhere in it, of a value
 * imported under another name, has the name its module exports (`specifierExportedName`). A type
 * imported under another name keeps the local one (`keyof B`).
 */
const opaqueWrittenText = (node: ts.TypeNode, checker: ts.TypeChecker): string => {
	const source = node.getText();
	const start = node.getStart();
	let text = '';
	let end = 0;
	const walk = (n: ts.Node): void => {
		if (ts.isTypeQueryNode(n)) {
			let head: ts.EntityName = n.exprName;
			while (ts.isQualifiedName(head)) head = head.left;
			const symbol = checker.getSymbolAtLocation(head);
			const exported = symbol && specifierExportedName(symbol);
			// a string-named import has no name a query can spell
			if (exported !== undefined && /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(exported)) {
				text += source.slice(end, head.getStart() - start) + exported;
				end = head.getEnd() - start;
			}
		}
		// the callback must return undefined — see `buildWrittenNameMap`
		ts.forEachChild(n, walk);
	};
	walk(node);
	return text + source.slice(end);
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

/**
 * Whether a written array is, at any depth, one of a computed type (`Array<typeof a>`) or of an
 * object or function type whose checker printing loses a name (`writtenLiteralNode`).
 */
const isArrayOfLostText = (node: ts.TypeNode, ctx: WrittenTypeContext): boolean => {
	const elementNode =
		writtenArrayElement(node) ??
		(isWrittenReference(node) && SPELLING_ONLY_NAMES.has(writtenNameNode(node)?.getText() ?? '')
			? node.typeArguments?.[0]
			: undefined);
	if (!elementNode) return false;
	const element = skipParentheses(elementNode);
	if (isOpaqueWrittenType(element)) return true;
	return isWrittenLiteral(element)
		? writtenLiteralNode(element, ctx.checker.getTypeFromTypeNode(element), ctx) !== undefined
		: isArrayOfLostText(element, ctx);
};

type WrittenReference = ts.TypeReferenceNode | ts.ExpressionWithTypeArguments | ts.ImportTypeNode;

const isWrittenReference = (node: ts.TypeNode): node is WrittenReference =>
	ts.isTypeReferenceNode(node) ||
	ts.isExpressionWithTypeArguments(node) ||
	(ts.isImportTypeNode(node) && !node.isTypeOf && node.qualifier !== undefined);

/**
 * Whether a written type is one the checker may read as what it computes to,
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

/** Whether a declaration is `import X from` or `import {default as X} from`. */
const isDefaultImport = (decl: ts.Declaration): boolean =>
	ts.isImportClause(decl) || (ts.isImportSpecifier(decl) && decl.propertyName?.text === 'default');

/**
 * The name a written reference is given: the one its module exports (`specifierExportedName`), the
 * local name of a default import, else the declaration's own.
 */
const writtenExportedName = (
	node: WrittenReference,
	entity: ts.Symbol,
	checker: ts.TypeChecker
): string => {
	const nameNode = writtenNameNode(node);
	const symbol = nameNode && checker.getSymbolAtLocation(nameNode);
	if (!symbol) return declaredSymbolName(entity);
	// a default import names nothing its module exports by name (a Svelte
	// component's class is svelte2tsx's), so it reads as written
	if (symbol.declarations?.some(isDefaultImport) && nameNode && ts.isIdentifier(nameNode)) {
		return nameNode.text;
	}
	return specifierExportedName(symbol) ?? declaredSymbolName(entity);
};

const NOT_FOLLOWED: unique symbol = Symbol('not followed');

/** A flat string that is a bare, possibly qualified, name. */
const FLAT_NAME_MATCHER =
	/^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u;

/**
 * Names that `followWrittenAnnotation` and `writtenLiteralNode` don't follow in JSDoc, which reads
 * some as another type: `String` as `string`, `Object<string, V>` as an index signature.
 */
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
 * The tree for a site from its annotation, or `NOT_FOLLOWED` where the checker's reading stands.
 * `undefined` means the site has no tree, since the flat string says as much.
 *
 * A reference or an array reads as in `resolveWrittenTypeInfo`. The rest differs, because this
 * site's flat string is the checker's text and not the source's:
 *
 * - **A computed type** (`isOpaqueWrittenType`: `keyof A`, `typeof a`, `A['b']`) is
 *   `{kind: 'other'}` over its source text at the root too, unless the checker prints it as
 *   written.
 * - **A name the checker prints**, a built-in type's included, wins over a computed type's text
 *   (`A['b']` reads as the alias `B`, or as `string`), and one from the alias registry wins over a
 *   written generic (`Infer<typeof S>` reads as `SOutput`).
 * - **An intersection over a union** (`A & {b: 1}`) is an `intersection` of the written members,
 *   where the checker makes a union of intersections.
 * - **An object or function type** is `writtenLiteralNode`'s where it has one, at the root too.
 * - **Any other type** isn't followed as a whole: a union's members and a tuple's elements follow
 *   their own nodes (`followWrittenMember`).
 *
 * An annotation that doesn't have the site's own type isn't followed, such as the `Snippet<[…]>`
 * that a snippet's parameters are given. Neither is a `typeof` of a name from a package or a
 * `.d.ts` (`queriesExternalValue`), since the docs don't have that value.
 *
 * @param member - whether `node` is a union member or tuple element. It has no flat string of its
 * own, so a computed type that the checker prints as written keeps its node.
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
	const widened = optionalWideningTarget(type, checker, optional);
	const nodeType = checker.getTypeFromTypeNode(node);
	// a union with `null` keeps the widening in `widened.target`, so the site's
	// own type is the one written with the same members
	const target =
		widened.dropUndefined && isSameUnionBesidesUndefined(nodeType, type)
			? nodeType
			: widened.target;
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
		// JSDoc reads some of these names as other types, so the written name may
		// not be the type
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
		const printed = printType(target, checker, false);
		const flat = printed.replace(/<\[\]>$/, '');
		if (info?.kind === 'reference' && !info.typeArgs && info.name === flat) return undefined;
		if (info || printsAsWritten(target, written, checker)) return info;
		// a bare reference the flat sibling prints otherwise (`x: A` as
		// `A<string>`, its default filled in) carries its node. One whose node is the
		// flat sibling's name (a private alias, an import rename, a qualified name)
		// has none. An array carries its node when the flat sibling expands its element
		// (`isArrayOfLostText`); one it only spells differently (`Array<string>` as
		// `string[]`) says nothing more, so stays absent
		const bare = resolveWrittenTypeInfo(node, ctx, true);
		// (a written `Snippet<[]>` aside, which the flat sibling says as much as)
		if (bare?.kind === 'reference') {
			const saysAsMuch = bare.typeArgs
				? printed !== flat && bare.name === flat
				: bare.name === printed;
			return saysAsMuch && !member ? undefined : bare;
		}
		return bare?.kind === 'array' && isArrayOfLostText(written, ctx) ? bare : undefined;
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
 * The tree for a union member or tuple element from its written node, as `followWrittenAnnotation`
 * reads a site's (`keyof A | null` keeps `keyof A`), or `undefined` to keep the usual build.
 *
 * A computed type whose union the checker flattened into the one around it (`A['b'] | null`, where
 * `A['b']` is `'x' | 'y'`) has no member of its own to follow.
 */
const followWrittenMember = (
	node: ts.TypeNode,
	type: ts.Type,
	checker: ts.TypeChecker,
	recovery: NameRecovery,
	optional: boolean
): TypeJson | undefined => {
	if (followingMembers.has(node)) return undefined;
	followingMembers.add(node);
	try {
		const followed = followWrittenAnnotation(
			node,
			type,
			checker,
			recovery.registry,
			optional,
			true
		);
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
	recovery: NameRecovery,
	optional = false
): TypeJson | undefined => {
	const followed = followWrittenMember(node, type, checker, recovery, optional);
	if (followed === undefined || topName(followed) === topName(built)) return undefined;
	recovery.followed = true;
	return followed;
};

/**
 * A key for comparing two readings of one type, the same when both name the same thing. A name or
 * an `alias` stands for the members or structure under it. A reference's type arguments count too.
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
 * The terminal node for a written object or function type, when the checker's printing loses a name
 * that the source has. A dropped alias is lost that way (`{ theme: Theme }` prints all of `Theme`),
 * and so is a computed type. `undefined` when no name is lost.
 *
 * The text is the source's, reprinted without comments or the `undefined` of optional positions
 * (as in `printTypeText`). Names are as their modules export them. A computed type that the checker
 * names, or a generic that the alias registry names, has that name, as in
 * `followWrittenAnnotation`. `MAX_TERMINAL_TEXT` applies to the checker's text for a computed type,
 * not to the whole.
 *
 * `undefined` also when the text would have a name that a reader can't look up: a private type or
 * value that the checker prints another way, a name svelte2tsx generated, or a `typeof` in a Svelte
 * component's script, which may be svelte2tsx's. JSDoc-only syntax, or in JSDoc a name in
 * `JSDOC_REMAPPED_NAMES`, makes it `undefined` too.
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
						!isLinkableEntity(entity, (symbol && specifierExportedName(symbol)) ?? id.text, checker)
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
	// a written name, or the declaration's own for the `default` of a module
	const spelledName = (id: ts.Identifier): string => {
		const symbol = id.text === 'default' ? checker.getSymbolAtLocation(id) : undefined;
		if (!symbol) return id.text;
		return declaredSymbolName(
			symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
		);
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
			? printType(subType, checker)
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
				const name = spelledName(ts.isQualifiedName(n.qualifier) ? n.qualifier.right : n.qualifier);
				if (isSvelte2tsxInternal(name)) {
					declined = true;
					return n;
				}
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
				const text = spelledName(nameNode);
				const symbol = checker.getSymbolAtLocation(nameNode);
				const entity =
					symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
				const exported =
					symbol && ts.isIdentifier(n.typeName) ? specifierExportedName(symbol) : undefined;
				const name = exported ?? text;
				if (
					isSvelte2tsxInternal(text) ||
					(isJsdoc && JSDOC_REMAPPED_NAMES.has(text)) ||
					// a string-named import has no name a type can spell
					!FLAT_NAME_MATCHER.test(name)
				) {
					declined = true;
					return n;
				}
				if (!SPELLING_ONLY_NAMES.has(name) && !printsName(n, name)) {
					lost.push(name);
					if (
						entity &&
						entity.flags & WRITTEN_NAMED_FLAGS &&
						!isLinkableEntity(entity, name, checker)
					) {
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
			if (ts.isTupleTypeNode(visited)) {
				return ts.setEmitFlags(
					factory.createTupleTypeNode(visited.elements),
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
	return { kind: type.getCallSignatures().length > 0 ? 'function' : 'object', text };
};

/**
 * Whether the checker prints a type as its annotation writes it, spacing and quotes aside. It
 * compares the full text up to `MAX_TERMINAL_TEXT`, where the flat string beside it may be elided.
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
 * Whether a written `typeof` of a name (`typeof a.b`, `typeof import('pkg').v`) queries a value
 * declared outside the project (a package or a `.d.ts`), whose name a reader can't look up in the
 * docs. `typeof import('pkg')` isn't one, since it names no value.
 */
const queriesExternalValue = (node: ts.TypeNode, checker: ts.TypeChecker): boolean => {
	const queried = ts.isTypeQueryNode(node)
		? node.exprName
		: ts.isImportTypeNode(node) && node.isTypeOf
			? node.qualifier
			: undefined;
	if (!queried) return false;
	// the leftmost name (`a` in `typeof a.b.c`) is the declaration queried into
	let name: ts.EntityName = queried;
	while (ts.isQualifiedName(name)) name = name.left;
	let symbol = checker.getSymbolAtLocation(name);
	if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	const file = symbol?.declarations?.[0]?.getSourceFile();
	// an unresolved name (an import that resolves nowhere) counts as external:
	// the checker's `any` is all there is to say
	return !file || file.isDeclarationFile || file.fileName.includes('/node_modules/');
};
