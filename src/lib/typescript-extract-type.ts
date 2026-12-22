/**
 * Per-declaration extractors for TypeScript type aliases, interfaces, and enums.
 *
 * `extractTypeInfo` handles type aliases and interfaces (including index/method/
 * call/construct signatures, intersection filtering, and the members an
 * interface's computed heritage contributes). `extractEnumInfo`
 * handles regular and const enums. Both mutate a `DeclarationJsonBuild` with
 * rich metadata derived from the TypeScript checker. Called by
 * `analyzeDeclaration` in `typescript-exports.ts` once kind dispatch is
 * settled.
 *
 * Type-alias property walking (named properties, index/call/construct
 * signatures) lives in `typescript-extract-type-properties.ts` to keep this
 * module focused on top-level dispatch.
 *
 * @see `typescript-extract-shared.ts` for shared helpers
 * @see `typescript-extract-type-properties.ts` for type-alias property walking
 *
 * @internal
 *
 * @module
 */

import ts from 'typescript';

import type { DeclarationJsonBuild, MemberJsonBuild } from './declaration-build.ts';
import { toErrorMessage } from './error.ts';
import { parseComment, applyToDeclaration } from './tsdoc.ts';
import {
	applyHeritageExternalTypes,
	emitCallOrConstructSignature,
	extractModifiers,
	getNodeLocation,
	getNonOptionalType,
	memberNameText,
	heritageTypeInfo,
	parseGenericParam,
	populateCallableMember,
	populatePropertyMember,
	type ExtractContext
} from './typescript-extract-shared.ts';
import {
	isTypeAliasLike,
	resolveTypeInfo,
	typeAliasTypeNode,
	typeAliasTypeParameters
} from './typescript-extract-type-json.ts';
import {
	extractComputedHeritageMembers,
	extractTypeAliasProperties
} from './typescript-extract-type-properties.ts';

/**
 * Extract type/interface information with rich property metadata.
 *
 * @internal Used by `analyzeDeclaration` — not part of the public barrel export.
 *
 * @param node - the declaration AST node
 * @param declaration - the declaration to populate
 * @param ctx - the extraction pass's context
 * @mutates declaration - adds typeSignature, genericParams, extends, externalTypes, members (and `partial: true` on extraction failure)
 * @mutates ctx.diagnostics - adds `type_extraction_failed` / `signature_analysis_failed` diagnostics on checker errors
 */
export const extractTypeInfo = (
	node: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	const { checker, diagnostics } = ctx;
	let nodeType: ts.Type | undefined;
	try {
		nodeType = checker.getTypeAtLocation(node);
		declaration.typeSignature = checker.typeToString(nodeType);
		// structured type on type aliases only — an interface is an object shape,
		// terminal by the `TypeJson` absence contract, and its variant has no field.
		// The right-hand side is the written node: an alias *over* an alias-lost
		// name recovers it (`type B = Inferred` references `Inferred`).
		// `ownAliasName` also skips a registry hit at the root (`ResolveTypeInfoOptions.ownAliasName`).
		// A JSDoc typedef or callback is a type alias too (`isTypeAliasLike`)
		if (isTypeAliasLike(node)) {
			const typeInfo = resolveTypeInfo(nodeType, checker, ctx.aliasRegistry, false, {
				ownAliasName: node.name?.text,
				writtenNode: typeAliasTypeNode(node)
			});
			if (typeInfo) declaration.typeInfo = typeInfo;
		}
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(node);
		diagnostics.push({
			kind: 'type_extraction_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to extract type for "${declaration.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			symbolName: declaration.name ?? '<default export>'
		});
	}

	const typeParams = isTypeAliasLike(node)
		? typeAliasTypeParameters(node)
		: ts.isInterfaceDeclaration(node)
			? node.typeParameters
			: undefined;
	if (typeParams?.length) {
		declaration.genericParams = typeParams.map((param) => parseGenericParam(param, ctx));
	}

	if (isTypeAliasLike(node) && nodeType) {
		extractTypeAliasProperties(node, nodeType, declaration, ctx);
	}

	if (ts.isInterfaceDeclaration(node)) {
		const heritageTypes = (node.heritageClauses ?? [])
			.filter((hc) => hc.token === ts.SyntaxKind.ExtendsKeyword)
			.flatMap((hc) => hc.types);
		if (node.heritageClauses) {
			declaration.extends = heritageTypes.map((t) => t.getText());
			if (heritageTypes.length) declaration.extendsInfo = heritageTypeInfo(heritageTypes, ctx);
			// no member enumerates an external type the heritage composition reaches
			// (a named bag isn't enumerated, a computed entry's external properties
			// are filtered) — record them like the alias/component paths record
			// what filtering drops
			applyHeritageExternalTypes(declaration, heritageTypes, ctx);
		}

		// Extract properties and method signatures with full metadata
		const processedMethods: Set<string> = new Set();

		for (const member of node.members) {
			if (ts.isPropertySignature(member)) {
				// `memberNameText` covers identifier and string/numeric-literal names
				// (`'data-foo': string`, `42: boolean`) like the symbol-based type-alias
				// path; computed names stay skipped (runtime-dependent)
				const propName = memberNameText(member.name);
				if (propName === undefined) continue;
				const propDeclaration: MemberJsonBuild = {
					name: propName,
					kind: 'variable'
				};

				const optional = !!member.questionToken;
				if (optional) {
					propDeclaration.optional = true;
				}

				// Extract modifiers
				const modifierFlags = extractModifiers(member);
				if (modifierFlags.length > 0) {
					propDeclaration.modifiers = modifierFlags;
				}

				const propTsdoc = parseComment(member, node.getSourceFile());

				// Resolve the type through the checker like the type-alias property
				// path — discovery stays on `node.members` (own members only), typing
				// doesn't; the written annotation feeds `typeInfo` name recovery.
				// `populatePropertyMember` owns the TSDoc application (the `@default`
				// gate reads the settled kind), so the paths where it never ran
				// apply the docs themselves.
				try {
					const propSymbol = checker.getSymbolAtLocation(member.name);
					if (propSymbol) {
						const propType = checker.getTypeOfSymbolAtLocation(propSymbol, member);
						populatePropertyMember(
							propDeclaration,
							propType,
							ctx,
							optional,
							propTsdoc,
							member,
							propName,
							member.type
						);
					} else {
						applyToDeclaration(propDeclaration, propTsdoc, true);
					}
				} catch (err) {
					propDeclaration.partial = true;
					applyToDeclaration(propDeclaration, propTsdoc, true);
					const loc = getNodeLocation(member);
					diagnostics.push({
						kind: 'type_extraction_failed',
						file: loc.file,
						line: loc.line,
						column: loc.column,
						message: `Failed to extract type for interface property "${propName}" in "${declaration.name}": ${toErrorMessage(err)}`,
						severity: 'warning',
						symbolName: propName
					});
				}

				(declaration.members ??= []).push(propDeclaration);
			} else if (ts.isMethodSignature(member) && member.name) {
				// literal names unquoted like the property path; computed names keep
				// their written text (`[Symbol.iterator]`)
				const methodName = memberNameText(member.name) ?? member.name.getText();
				if (!methodName || processedMethods.has(methodName)) continue;
				processedMethods.add(methodName);

				const methodDeclaration: MemberJsonBuild = {
					name: methodName,
					kind: 'function'
				};

				if (member.questionToken) {
					methodDeclaration.optional = true;
				}

				// Extract modifiers
				const modifierFlags = extractModifiers(member);
				if (modifierFlags.length > 0) {
					methodDeclaration.modifiers = modifierFlags;
				}

				// Extract generic type parameters
				if (member.typeParameters?.length) {
					methodDeclaration.genericParams = member.typeParameters.map((param) =>
						parseGenericParam(param, ctx)
					);
				}

				// Extract TSDoc
				const methodTsdoc = parseComment(member, node.getSourceFile());
				applyToDeclaration(methodDeclaration, methodTsdoc, true);

				// Extract signatures via type checker
				try {
					const memberSymbol = checker.getSymbolAtLocation(member.name);
					if (memberSymbol) {
						const memberType = checker.getTypeOfSymbolAtLocation(memberSymbol, member);
						// an optional method resolves to a union with `undefined`, which
						// reports no call signatures — strip it before asking. Deliberately
						// not gated on `optionalWidened`: method syntax can't write
						// `| undefined`, so under `exactOptionalPropertyTypes` the type is
						// already the bare function type and the strip is identity
						const callableType = getNonOptionalType(memberType, checker, !!member.questionToken);
						populateCallableMember(
							methodDeclaration,
							callableType.getCallSignatures(),
							ctx,
							methodTsdoc,
							member,
							methodName
						);
					}
				} catch (err) {
					methodDeclaration.partial = true;
					const loc = getNodeLocation(member);
					diagnostics.push({
						kind: 'signature_analysis_failed',
						file: loc.file,
						line: loc.line,
						column: loc.column,
						message: `Failed to analyze interface method "${methodName}": ${toErrorMessage(err)}`,
						severity: 'warning',
						functionName: methodName
					});
				}

				(declaration.members ??= []).push(methodDeclaration);
			} else if (ts.isIndexSignatureDeclaration(member)) {
				const param = member.parameters[0];
				if (param && ts.isIdentifier(param.name) && param.type) {
					const keyType = param.type.getText();
					const name = `[${param.name.text}: ${keyType}]`;
					const indexDeclaration: MemberJsonBuild = { name, kind: 'variable' };

					// `readonly [key: string]: T` carries the modifier like a property
					const indexModifiers = extractModifiers(member);
					if (indexModifiers.length > 0) {
						indexDeclaration.modifiers = indexModifiers;
					}

					if (member.type) {
						// checker-render the value type from the own-member node (the
						// merged type's index info could carry inherited signatures)
						try {
							const indexType = checker.getTypeFromTypeNode(member.type);
							// no optional strip on either output — `optional` is N/A for index signatures
							indexDeclaration.typeSignature = checker.typeToString(indexType);
							const typeInfo = resolveTypeInfo(indexType, checker, ctx.aliasRegistry, false, {
								writtenNode: member.type
							});
							if (typeInfo) indexDeclaration.typeInfo = typeInfo;
						} catch (err) {
							indexDeclaration.partial = true;
							const loc = getNodeLocation(member);
							diagnostics.push({
								kind: 'type_extraction_failed',
								file: loc.file,
								line: loc.line,
								column: loc.column,
								message: `Failed to extract type for index signature "${name}" in "${declaration.name}": ${toErrorMessage(err)}`,
								severity: 'warning',
								symbolName: name
							});
						}
					}
					const indexTsdoc = parseComment(member, node.getSourceFile());
					applyToDeclaration(indexDeclaration, indexTsdoc, true);
					(declaration.members ??= []).push(indexDeclaration);
				}
			}
		}

		// the members a computed `extends` entry contributes, after the own ones —
		// policy in the `extractComputedHeritageMembers` TSDoc
		const contributed = extractComputedHeritageMembers(node, heritageTypes, declaration, ctx);

		// Extract call and construct signatures from the interface type, keeping
		// the own and the computed heritage's, like every other interface member
		// kind: `getCallSignatures()` resolves every inherited signature, own
		// first, then each base's in heritage order (TypeScript concatenates
		// them), so a named base's `(call)` — local base or external bag alike —
		// would otherwise be the one member enumerating named inheritance. A
		// signature is own when its declaration sits in any declaration of this
		// interface symbol (merged blocks included), and contributed when a
		// computed entry claims its declaration, which survives instantiation.
		// Each declaration is listed once (two entries reaching one signature
		// each bring a copy; distinct instantiations of one generic declaration
		// collapse too, see Not Supported in CLAUDE.md).
		//
		// That guarantee is what lets TSDoc resolve through the signature's own
		// declaration, exactly like the type-alias path: the node can't be a
		// named base's, so it is the right doc source even when the signature
		// lives in a merged block other than the one being processed, or in the
		// computed type's written signature.
		const interfaceType = nodeType ?? checker.getTypeAtLocation(node);
		const ownDecls: Set<ts.Node> = new Set(
			checker.getSymbolAtLocation(node.name)?.getDeclarations() ?? [node]
		);
		const keptSignatures = (
			sigs: ReadonlyArray<ts.Signature>,
			contributedDecls: ReadonlySet<ts.Node>
		): ReadonlyArray<ts.Signature> => {
			const listed: Set<ts.Node> = new Set();
			return sigs.filter((sig) => {
				const decl: ts.SignatureDeclaration | undefined = sig.getDeclaration();
				if (decl === undefined || listed.has(decl)) return false;
				if (!ownDecls.has(decl.parent) && !contributedDecls.has(decl)) return false;
				listed.add(decl);
				return true;
			});
		};
		const errorContext = { node, kindLabel: 'interface' };

		emitCallOrConstructSignature(
			() => keptSignatures(interfaceType.getCallSignatures(), contributed.call),
			'call',
			(sig) => sig.getDeclaration(),
			node,
			declaration,
			ctx,
			errorContext
		);

		emitCallOrConstructSignature(
			() => keptSignatures(interfaceType.getConstructSignatures(), contributed.construct),
			'construct',
			(sig) => sig.getDeclaration(),
			node,
			declaration,
			ctx,
			errorContext
		);
	}
};

/**
 * Extract enum member information from an enum declaration.
 *
 * Iterates `node.members` to extract each enum member's name, initializer value,
 * type, and JSDoc. Members are represented as `MemberJson` with kind `'variable'`.
 *
 * A JS `@enum {T}` const (`isJSDocEnumSymbol`) arrives as its variable
 * declaration. Its `typeSignature` is the tag's type, `T`, the type the name
 * means in an annotation (`@param {A} a` takes any `T`), and its members are
 * the value's properties in declaration order, each with its own JSDoc and
 * checker type.
 *
 * @internal Used by `analyzeDeclaration` — not part of the public barrel export.
 *
 * @mutates declaration - adds members and typeSignature
 */
export const extractEnumInfo = (
	node: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	const { checker, diagnostics } = ctx;
	const enumTag = ts.isVariableDeclaration(node) ? ts.getJSDocEnumTag(node) : undefined;
	// Extract type signature
	try {
		const nodeType = checker.getTypeAtLocation(enumTag ?? node);
		declaration.typeSignature = checker.typeToString(nodeType);
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(node);
		diagnostics.push({
			kind: 'type_extraction_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to extract type for "${declaration.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			symbolName: declaration.name ?? '<default export>'
		});
	}

	if (enumTag) {
		extractJSDocEnumMembers(node, declaration, ctx);
		return;
	}
	if (!ts.isEnumDeclaration(node)) return;

	for (const member of node.members) {
		const memberName = ts.isIdentifier(member.name)
			? member.name.text
			: ts.isStringLiteral(member.name)
				? member.name.text
				: member.name.getText();
		if (!memberName) continue;

		const memberDeclaration: MemberJsonBuild = {
			name: memberName,
			kind: 'variable'
		};

		// Extract TSDoc
		const memberTsdoc = parseComment(member, node.getSourceFile());
		applyToDeclaration(memberDeclaration, memberTsdoc, true);

		// Extract type and value via the checker
		try {
			const memberSymbol = checker.getSymbolAtLocation(member.name);
			if (memberSymbol) {
				const memberType = checker.getTypeOfSymbolAtLocation(memberSymbol, member);
				memberDeclaration.typeSignature = checker.typeToString(memberType);
			}
		} catch (err) {
			memberDeclaration.partial = true;
			const loc = getNodeLocation(member);
			diagnostics.push({
				kind: 'type_extraction_failed',
				file: loc.file,
				line: loc.line,
				column: loc.column,
				message: `Failed to extract type for enum member "${memberName}" in "${declaration.name}": ${toErrorMessage(err)}`,
				severity: 'warning',
				symbolName: memberName
			});
		}

		(declaration.members ??= []).push(memberDeclaration);
	}
};

/**
 * Members of a JS `@enum` const: the value's properties, read like a type
 * alias's (`extractTypeAliasProperties`) but each kept `kind: 'variable'`, as
 * a TypeScript enum's are. Properties declared only in external files (a
 * string or array initializer's library members) are skipped, and with them
 * the members of an external-typed or external-spread initializer.
 *
 * @mutates declaration - adds members (and `partial: true` on extraction failure)
 * @mutates ctx.diagnostics - adds `type_extraction_failed` on checker errors
 */
const extractJSDocEnumMembers = (
	node: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	const { checker, diagnostics } = ctx;
	try {
		for (const prop of checker.getTypeAtLocation(node).getProperties()) {
			// a computed symbol key (`[Symbol.iterator]`) has no member name
			if (prop.getName().startsWith('__@')) continue;
			// a non-object initializer (`'x'`, `['a']`, a `Map`) has its library
			// type's members, which the author didn't write; a spread from a
			// project object, or `Object.freeze({…})`, keeps its local declarations.
			// The filter is by declaration origin, so an external-typed initializer
			// (`/** @type {S} */ ({a})` with `S` from a package) loses those members,
			// and an external spread (`{...pkgBase, z}`) loses all but `z`
			const propDecls = prop.getDeclarations();
			if (propDecls?.length && propDecls.every((d) => ctx.isExternalFile(d.getSourceFile()))) {
				continue;
			}
			const member: MemberJsonBuild = { name: prop.getName(), kind: 'variable' };
			const propDecl = propDecls?.[0];
			if (propDecl) {
				applyToDeclaration(member, parseComment(propDecl, propDecl.getSourceFile()), true);
			}
			member.typeSignature = checker.typeToString(checker.getTypeOfSymbolAtLocation(prop, node));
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
			message: `Failed to extract members of enum "${declaration.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			symbolName: declaration.name ?? '<default export>'
		});
	}
};
