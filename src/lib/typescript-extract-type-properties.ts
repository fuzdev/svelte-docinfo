/**
 * Extracts the members of a type that has no declaration listing them: a type alias's, and the ones
 * an interface gets from a computed `extends` entry such as `Omit<Base, 'a'>`. Both read a type the
 * same way.
 *
 * @see `typescript-extract-type.ts` for the rest of a type alias or interface
 * @see `typescript-extract-shared.ts` for the helpers the extractors share
 *
 * @internal
 * @module
 */

import ts from 'typescript';

import type { DeclarationModifier } from './types.ts';
import type { DeclarationJsonBuild, MemberJsonBuild } from './declaration-build.ts';
import { toErrorMessage } from './error.ts';
import { parseComment } from './tsdoc.ts';
import {
	resolveTypeInfo,
	typeAliasTypeNode,
	writtenTypeAnnotation,
	type TypeAliasLike
} from './typescript-extract-type-json.ts';
import { type IsExternalFile } from './typescript-program.ts';
import {
	emitCallOrConstructSignature,
	filterDocumentedProperties,
	getNodeLocation,
	isExternalIndexInfo,
	isExternalSignature,
	populatePropertyMember,
	type ExtractContext
} from './typescript-extract-shared.ts';

/**
 * Whether a type is an object type whose members describe it, such as an object literal, an
 * intersection, a mapped type, a function type, or a generic interface of the project's own.
 *
 * It isn't for a union or a primitive, and not for a tuple or a package's generic type, such as
 * `Array<T>` or `Promise<T>`, whose members are its library methods.
 */
const hasExtractableProperties = (type: ts.Type, isExternalFile: IsExternalFile): boolean => {
	// Intersections: checker merges properties from all branches
	if (type.isIntersection()) return true;

	// Unions: ambiguous property set (different branches have different shapes)
	if (type.isUnion()) return false;

	// Must be an object type
	if (!(type.flags & ts.TypeFlags.Object)) return false;

	const objFlags = (type as ts.ObjectType).objectFlags;

	// Tuples give array prototype methods — not useful
	if (objFlags & ts.ObjectFlags.Tuple) return false;

	// Generic type references give prototype methods when the target is a lib
	// or external type (Array<T>, Promise<T>, Set<T>) — but an instantiation of
	// a *project-local* generic interface or class is the author's own shape,
	// with instantiated members worth documenting. Mapped types can also have
	// Reference when instantiated (Partial<T>, Pick<T,K>), so Reference is
	// allowed when Mapped is also set.
	if (objFlags & ts.ObjectFlags.Reference && !(objFlags & ts.ObjectFlags.Mapped)) {
		const targetDecls = (type as ts.TypeReference).target.symbol?.getDeclarations();
		return !!targetDecls?.length && targetDecls.every((d) => !isExternalFile(d.getSourceFile()));
	}

	return true;
};

/**
 * The index signature of a type for one key kind, unless a package declares it. A signature that a
 * local interface inherits from a package's counts as the package's.
 *
 * One with no declaration is kept. The checker makes those for mapped types such as
 * `Record<string, X>`, where the content is the project's.
 *
 * Of an intersection, the first member with such a signature gives it. The members are asked one by
 * one, since the merged signature has no declaration to tell where it's from.
 */
const extractLocalIndexInfo = (
	nodeType: ts.Type,
	checker: ts.TypeChecker,
	isExternalFile: IsExternalFile,
	indexKind: ts.IndexKind
): ts.IndexInfo | undefined => {
	// one candidate for a plain type, one per constituent for an intersection —
	// the same "first local info wins" rule either way
	const candidates = nodeType.isIntersection() ? nodeType.types : [nodeType];
	for (const candidate of candidates) {
		const info = checker.getIndexInfoOfType(candidate, indexKind);
		if (info && !isExternalIndexInfo(info, isExternalFile)) return info;
	}
	return undefined;
};

/**
 * Emit a type's index signature for one key kind, named `[key: string]` or `[key: number]`, if it
 * has one of the project's own (`extractLocalIndexInfo`).
 */
const emitLocalIndexSignature = (
	declaration: DeclarationJsonBuild,
	nodeType: ts.Type,
	node: ts.Node,
	ctx: ExtractContext,
	kind: 'string' | 'number'
): void => {
	const { checker, diagnostics } = ctx;
	const indexKind = kind === 'string' ? ts.IndexKind.String : ts.IndexKind.Number;
	try {
		const indexInfo = extractLocalIndexInfo(nodeType, checker, ctx.isExternalFile, indexKind);
		if (indexInfo) {
			const member: MemberJsonBuild = {
				name: `[key: ${kind}]`,
				kind: 'variable',
				// no optional strip on either output — `optional` is N/A for index signatures
				typeSignature: checker.typeToString(indexInfo.type)
			};
			// `readonly [key: string]: T` carries the modifier like a property
			if (indexInfo.isReadonly) member.modifiers = ['readonly'];
			const typeInfo = resolveTypeInfo(indexInfo.type, checker, ctx.aliasRegistry, false, {
				writtenNode: indexInfo.declaration?.type
			});
			if (typeInfo) member.typeInfo = typeInfo;
			(declaration.members ??= []).push(member);
		}
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(node);
		diagnostics.push({
			kind: 'type_extraction_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to extract ${kind} index signature for type "${declaration.name ?? '<default export>'}": ${toErrorMessage(err)}`,
			severity: 'warning',
			symbolName: declaration.name ?? '<default export>'
		});
	}
};

/** Whether a property is readonly, by one of its declarations or by the mapped type it's from. */
const isReadonlyProperty = (prop: ts.Symbol, mappedReadonly: boolean): boolean => {
	const decls = prop.getDeclarations();
	if (decls) {
		for (const decl of decls) {
			// a JS class's `@readonly` field or `this.x` too, as on the class itself
			// (`extractModifiers`)
			if (ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Readonly) return true;
		}
	}
	return mappedReadonly;
};

/** Whether a mapped type has a `readonly` token, as `Readonly<T>` does. */
const isReadonlyMappedType = (type: ts.Type): boolean => {
	if (!(type.flags & ts.TypeFlags.Object)) return false;
	if (!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Mapped)) return false;
	// ts.MappedType is not in the public API, but the `declaration` property
	// exists at runtime on mapped types and holds the MappedTypeNode AST node
	const mappedDecl = (type as ts.ObjectType & { declaration?: ts.MappedTypeNode }).declaration;
	return !!mappedDecl?.readonlyToken;
};

/**
 * Emit a member for each property of a type. A property keyed by a symbol is skipped, and one whose
 * type the checker fails on is dropped.
 *
 * @param properties - `ownerType`'s, with the ones not to document already filtered out
 * @param location - the node to read each property's type at
 */
const emitPropertyMembers = (
	properties: ReadonlyArray<ts.Symbol>,
	ownerType: ts.Type,
	location: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	const { checker } = ctx;
	const mappedReadonly = isReadonlyMappedType(ownerType);
	for (const prop of properties) {
		// Skip internal TypeScript symbols
		if (prop.getName().startsWith('__@')) continue;

		const optional = (prop.flags & ts.SymbolFlags.Optional) !== 0;
		const readonly = isReadonlyProperty(prop, mappedReadonly);

		let propType: ts.Type;
		try {
			propType = checker.getTypeOfSymbolAtLocation(prop, location);
		} catch {
			continue;
		}

		const member: MemberJsonBuild = {
			name: prop.getName(),
			kind: 'variable'
		};

		if (optional) member.optional = true;

		// Modifiers
		const modifiers: Array<DeclarationModifier> = [];
		if (readonly) modifiers.push('readonly');
		if (modifiers.length > 0) member.modifiers = modifiers;

		// Parse TSDoc from the property's declaration if available
		const decls = prop.getDeclarations();
		const propDecl = decls?.[0];
		const propTsdoc = propDecl ? parseComment(propDecl, propDecl.getSourceFile()) : undefined;

		const annotation =
			propDecl &&
			(ts.isPropertySignature(propDecl) ||
				ts.isPropertyDeclaration(propDecl) ||
				ts.isJSDocPropertyTag(propDecl))
				? writtenTypeAnnotation(propDecl)
				: undefined;
		// owns the TSDoc application too — `@default` gates on the settled kind
		populatePropertyMember(
			member,
			propType,
			ctx,
			optional,
			propTsdoc,
			propDecl ?? location,
			prop.getName(),
			annotation,
			// a method wherever any declaration says so; a property with none
			// (a mapped type's) is a property
			!!decls?.some((decl) => ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))
		);

		(declaration.members ??= []).push(member);
	}
};

/**
 * Whether an `extends` entry is a named interface or class, or an instantiation of one
 * (`Base<string>`), so that its members are documented with that declaration. An alias of an
 * interface (`type B = Base`) is named too, since the checker reads through it.
 *
 * Everything else an interface can extend is computed: a mapped or conditional type, a utility type
 * (`Omit<Base, 'a'>`), an intersection, or an object type behind an alias.
 */
const isNamedHeritageType = (type: ts.Type): boolean => {
	if (!(type.flags & ts.TypeFlags.Object)) return false;
	const target =
		(type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference
			? (type as ts.TypeReference).target
			: type;
	return target.isClassOrInterface();
};

/**
 * The key kinds, `string` and `number`, that an interface declares index signatures for in any of
 * its blocks. It doesn't inherit one for a kind that it declares.
 */
const ownIndexKinds = (symbol: ts.Symbol | undefined): Set<ts.IndexKind> => {
	const kinds: Set<ts.IndexKind> = new Set();
	for (const decl of symbol?.members?.get(ts.InternalSymbolName.Index)?.getDeclarations() ?? []) {
		if (!ts.isIndexSignatureDeclaration(decl)) continue;
		const keyKind = decl.parameters[0]?.type?.kind;
		if (keyKind === ts.SyntaxKind.StringKeyword) kinds.add(ts.IndexKind.String);
		else if (keyKind === ts.SyntaxKind.NumberKeyword) kinds.add(ts.IndexKind.Number);
	}
	return kinds;
};

/** The signatures that an interface's computed heritage adds, as their declarations. */
export interface ContributedSignatures {
	call: ReadonlySet<ts.Node>;
	construct: ReadonlySet<ts.Node>;
}

/**
 * Emit the members that an interface gets from its computed `extends` entries, after its own.
 *
 * A named base (`isNamedHeritageType`) keeps its members, which its own declaration lists. A
 * computed entry has no declaration to list them. Without this,
 * `interface A extends z.infer<typeof S> {}`, the fix for `alias_lost`, would document no member.
 *
 * A computed entry adds what the same type would list as a type alias
 * (`extractTypeAliasProperties`), so `Partial<Base>` lists the properties of `Base`. That includes
 * an object type behind an alias, even when the alias is documented itself.
 *
 * When several sources have a name, TypeScript's inheritance decides:
 *
 * - One that the interface declares wins, in any of its blocks. Only one block is documented, so a
 *   name that another block declares is listed nowhere.
 * - Then the first `extends` entry that has it, named or computed. When that is a named base or a
 *   package's type, the name isn't listed here.
 *
 * Index signatures follow the same rule by key kind, and call and construct signatures by their
 * declaration.
 *
 * Properties come entry by entry, and the index signatures of all entries after them. Call and
 * construct signatures are returned and not emitted, since they join the interface's own as
 * overloads of one member.
 *
 * @param heritageTypes - the `extends` entries of `node`, the block that is documented
 * @returns the call and construct signatures to add, without a package's
 * @mutates ctx.diagnostics - adds a `type_extraction_failed` warning for an entry the checker fails
 *   on. The declaration is then `partial`
 */
export const extractComputedHeritageMembers = (
	node: ts.InterfaceDeclaration,
	heritageTypes: ReadonlyArray<ts.ExpressionWithTypeArguments>,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): ContributedSignatures => {
	const { checker, isExternalFile } = ctx;
	const symbol = checker.getSymbolAtLocation(node.name);
	const claimed: Set<ts.__String> = new Set(symbol?.members?.keys() ?? []);
	const claimedIndexKinds = ownIndexKinds(symbol);
	const claimedSignatures: Set<ts.Node> = new Set();
	const contributed = { call: new Set<ts.Node>(), construct: new Set<ts.Node>() };
	const indexContributions: Array<{ entryType: ts.Type; entry: ts.Node; kind: ts.IndexKind }> = [];

	for (const entry of heritageTypes) {
		try {
			const entryType = checker.getTypeAtLocation(entry);
			const computed = !isNamedHeritageType(entryType);
			if (computed && hasExtractableProperties(entryType, isExternalFile)) {
				const { properties } = filterDocumentedProperties(
					entryType,
					entry,
					checker,
					isExternalFile
				);
				emitPropertyMembers(
					properties.filter((prop) => !claimed.has(prop.escapedName)),
					entryType,
					entry,
					declaration,
					ctx
				);
			}
			// claim every name the entry has, dropped ones included, so a later entry
			// can't supply what TypeScript took from this one
			for (const prop of entryType.getProperties()) claimed.add(prop.escapedName);
			for (const kind of [ts.IndexKind.String, ts.IndexKind.Number]) {
				if (claimedIndexKinds.has(kind) || !checker.getIndexInfoOfType(entryType, kind)) continue;
				claimedIndexKinds.add(kind);
				if (computed) indexContributions.push({ entryType, entry, kind });
			}
			for (const [kind, out] of [
				[ts.SignatureKind.Call, contributed.call],
				[ts.SignatureKind.Construct, contributed.construct]
			] as const) {
				for (const sig of checker.getSignaturesOfType(entryType, kind)) {
					const decl: ts.SignatureDeclaration | undefined = sig.getDeclaration();
					if (!decl || claimedSignatures.has(decl)) continue;
					claimedSignatures.add(decl);
					if (computed && !isExternalSignature(sig, isExternalFile)) out.add(decl);
				}
			}
		} catch (err) {
			declaration.partial = true;
			const loc = getNodeLocation(entry);
			ctx.diagnostics.push({
				kind: 'type_extraction_failed',
				file: loc.file,
				line: loc.line,
				column: loc.column,
				message: `Failed to extract members of "${entry.getText()}" for interface "${declaration.name}": ${toErrorMessage(err)}`,
				severity: 'warning',
				symbolName: declaration.name ?? '<default export>'
			});
		}
	}

	// after every entry's properties, as the alias path lists index signatures
	// after its properties
	for (const { entryType, entry, kind } of indexContributions) {
		emitLocalIndexSignature(
			declaration,
			entryType,
			entry,
			ctx,
			kind === ts.IndexKind.String ? 'string' : 'number'
		);
	}
	return contributed;
};

/**
 * Extract a type alias's members: its properties, then its index, call, and construct signatures.
 * A type whose members don't describe it has none (`hasExtractableProperties`). What a package
 * declares is left out, and named in `externalTypes`.
 *
 * A JSDoc typedef reads the same way. The `@property` tags of a `@typedef {object}` are its
 * properties, and a `@callback` has a `(call)` member that carries its `@param` and `@returns`
 * text.
 */
export const extractTypeAliasProperties = (
	node: TypeAliasLike,
	nodeType: ts.Type,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	if (!hasExtractableProperties(nodeType, ctx.isExternalFile)) return;
	const { checker, isExternalFile } = ctx;

	// Drop properties contributed by external types (node_modules / declaration
	// files) and surface those external types in the `externalTypes` field. Applies
	// to the property-bearing shapes that pass `hasExtractableProperties` above —
	// intersections, bare references, indexed-access. Unions are gated out here
	// (the Svelte prop path calls `filterDocumentedProperties` directly, so unions
	// still surface `externalTypes` there, just not for plain type aliases).
	const typeNode = typeAliasTypeNode(node);
	const { properties: filteredProperties, externalTypes } = filterDocumentedProperties(
		nodeType,
		typeNode ?? node,
		checker,
		isExternalFile
	);
	if (externalTypes.length) {
		declaration.externalTypes = externalTypes;
	}

	// Extract named properties (external contributions already filtered out)
	emitPropertyMembers(filteredProperties, nodeType, node, declaration, ctx);

	// Extract index signatures. For intersections, only emit signatures contributed
	// by local branches — external branches like `HTMLAttributes<HTMLDivElement>`
	// otherwise leak their string index signature onto the consuming type.
	emitLocalIndexSignature(declaration, nodeType, node, ctx, 'string');
	emitLocalIndexSignature(declaration, nodeType, node, ctx, 'number');

	// Extract call and construct signatures, dropping external contributions by
	// declaration origin like properties and index signatures — an external
	// branch's `(call)` belongs in `externalTypes`, not in `members`. TSDoc
	// resolves through the signature's own declaration — for type aliases,
	// that's typically the inline call/construct signature node the user wrote.
	const errorContext = { node, kindLabel: 'type' };
	const localOnly = (sigs: ReadonlyArray<ts.Signature>): ReadonlyArray<ts.Signature> =>
		sigs.filter((sig) => !isExternalSignature(sig, isExternalFile));

	emitCallOrConstructSignature(
		() => localOnly(nodeType.getCallSignatures()),
		'call',
		(sig) => sig.getDeclaration(),
		node,
		declaration,
		ctx,
		errorContext
	);

	emitCallOrConstructSignature(
		() => localOnly(nodeType.getConstructSignatures()),
		'construct',
		(sig) => sig.getDeclaration(),
		node,
		declaration,
		ctx,
		errorContext
	);
};
