/**
 * Extracts a class: its heritage, type parameters, and members.
 *
 * @see `typescript-extract-shared.ts` for the helpers the extractors share
 *
 * @internal
 * @module
 */

import ts from 'typescript';

import type { MemberKind, DeclarationModifier } from './types.ts';
import type { DeclarationJsonBuild, MemberJsonBuild } from './declaration-build.ts';
import { toErrorMessage } from './error.ts';
import {
	parseComment,
	applyToDeclaration,
	hasDocContent,
	jsdocOverloadSignatures,
	type TsdocParsedComment
} from './tsdoc.ts';
import {
	isJavaScriptNode,
	resolveTypeInfo,
	writtenGetterTypeNode,
	writtenTypeAnnotation
} from './typescript-extract-type-json.ts';
import {
	applyHeritageExternalTypes,
	detectReactivity,
	extractModifiers,
	getNodeLocation,
	getNonOptionalType,
	getTypeSignature,
	isPrivateMemberDeclaration,
	memberNameText,
	optionalWidened,
	heritageTypeInfo,
	parseGenericParam,
	populateCallableMember,
	signatureTypeParameters,
	type ExtractContext
} from './typescript-extract-shared.ts';

/**
 * Extract a class onto its declaration. Any other node is left alone. Decorators aren't modeled.
 *
 * A JS class documents like the TypeScript class that says the same. JSDoc modifier tags count
 * (`extractModifiers`, `isPrivateMemberDeclaration`), and so do `@extends` and `@implements` tags
 * (`classExtendsType`, `classImplementsTypes`). A `this.x = …` assignment declares a member
 * (`collectThisAssignedMembers`).
 *
 * @mutates ctx.diagnostics - adds a `class_member_failed` warning for a member the checker fails on
 */
export const extractClassInfo = (
	node: ts.Node,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	if (!ts.isClassDeclaration(node)) return;
	const { checker, diagnostics } = ctx;

	const extendsType = classExtendsType(node);
	if (extendsType) {
		declaration.extends = [extendsType.getText()];
		declaration.extendsInfo = heritageTypeInfo([extendsType], ctx);
		// members are own-only, so external content inherited through the
		// extends chain is never enumerated — record its contributors like the
		// interface path does. `implements` adds no members and contributes
		// nothing here
		applyHeritageExternalTypes(declaration, [extendsType], ctx);
	}
	const implementsTypes = classImplementsTypes(node);
	if (implementsTypes.length) {
		declaration.implements = implementsTypes.map((t) => t.getText());
		declaration.implementsInfo = heritageTypeInfo(implementsTypes, ctx);
	}

	// the checker's reading, so a JS class's `@template` tags count like `<T>`
	const typeParameters = ts.getEffectiveTypeParameterDeclarations(node);
	if (typeParameters.length) {
		declaration.genericParams = typeParameters.map((param) => parseGenericParam(param, ctx));
	}

	// Extract members with full metadata
	// Track processed constructors and methods to deduplicate overloads
	let constructorProcessed = false;
	const processedMethods: Set<string> = new Set();
	// JS `this.x = …` members, slotted in just ahead of the constructor, where
	// a TypeScript twin declares its fields, else after the written members
	let thisAssigned: Array<ThisAssignedMember> | null = collectThisAssignedMembers(node, checker);
	const pushThisAssigned = (): void => {
		for (const entry of thisAssigned ?? []) {
			(declaration.members ??= []).push(buildThisAssignedMember(entry, node, ctx));
		}
		thisAssigned = null;
	};

	// ahead of the constructor too, a private one's included. Only the
	// constructor with a body can declare them, not an overload
	let parameterPropertiesPushed = false;
	const pushParameterProperties = (): void => {
		if (parameterPropertiesPushed) return;
		parameterPropertiesPushed = true;
		const ctor = node.members.find((m) => ts.isConstructorDeclaration(m) && !!m.body);
		if (!ctor || !ts.isConstructorDeclaration(ctor)) return;
		for (const param of ctor.parameters) {
			if (!ts.isParameterPropertyDeclaration(param, ctor)) continue;
			// a destructured one is an error in TypeScript, and declares no property
			if (!ts.isIdentifier(param.name) || isPrivateMemberDeclaration(param)) continue;
			(declaration.members ??= []).push(buildParameterPropertyMember(param, node, ctx));
		}
	};

	for (const member of node.members) {
		if (ts.isIndexSignatureDeclaration(member)) {
			const indexMember = buildIndexSignatureMember(member, node, ctx);
			if (indexMember) (declaration.members ??= []).push(indexMember);
			continue;
		}
		if (ts.isConstructorDeclaration(member)) {
			pushThisAssigned();
			pushParameterProperties();
		}
		if (
			ts.isPropertyDeclaration(member) ||
			ts.isMethodDeclaration(member) ||
			ts.isConstructorDeclaration(member)
		) {
			const isConstructor = ts.isConstructorDeclaration(member);
			// literal names unquoted like the structural paths; computed names keep
			// their written text (`[Symbol.iterator]`)
			const memberName = isConstructor
				? 'constructor'
				: (memberNameText(member.name) ?? member.name.getText());
			if (!memberName) continue;

			// `#` fields and `private` members are the class's own business —
			// protected stays, as part of the extension API
			if (isPrivateMemberDeclaration(member)) continue;

			// Skip duplicate overload declarations — only process first occurrence
			if (isConstructor) {
				if (constructorProcessed) continue;
				constructorProcessed = true;
			} else if (ts.isMethodDeclaration(member)) {
				// a static and an instance method of one name are two members
				const methodKey = memberKey(member, memberName);
				if (processedMethods.has(methodKey)) continue;
				processedMethods.add(methodKey);
			}

			const memberKind: MemberKind = isConstructor
				? 'constructor'
				: ts.isMethodDeclaration(member)
					? 'function'
					: 'variable';

			const memberDeclaration: MemberJsonBuild = {
				name: memberName,
				kind: memberKind
			};

			if (
				(ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) &&
				member.questionToken
			) {
				memberDeclaration.optional = true;
			}

			const modifierFlags = extractModifiers(member);
			if (modifierFlags.length > 0) {
				memberDeclaration.modifiers = modifierFlags;
			}

			// Extract TSDoc (see `applyToDeclaration` for the fields it sets)
			const memberTsdoc = parseComment(member, node.getSourceFile());
			applyToDeclaration(memberDeclaration, memberTsdoc, true);

			// Extract type information and parameters for methods and constructors
			try {
				if (ts.isPropertyDeclaration(member)) {
					// Checker-backed for annotated and inferred fields alike; the
					// annotation feeds `typeInfo` name recovery, and the optional strip
					// pairs the widening with `optional` like every checker-backed site.
					const memberSymbol = checker.getSymbolAtLocation(member.name);
					if (memberSymbol) {
						const t = checker.getTypeOfSymbolAtLocation(memberSymbol, member);
						// `optionalWidened`: under `exactOptionalPropertyTypes` there's no
						// widening to strip and a written `| undefined` survives
						const widened = optionalWidened(ctx, !!member.questionToken);
						memberDeclaration.typeSignature = getTypeSignature(t, checker, widened);
						const typeInfo = resolveTypeInfo(t, checker, ctx.aliasRegistry, widened, {
							writtenNode: writtenTypeAnnotation(member)
						});
						if (typeInfo) memberDeclaration.typeInfo = typeInfo;
					}
				} else if (ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member)) {
					let signatures: ReadonlyArray<ts.Signature> = [];

					if (isConstructor) {
						// Direct AST→signature path. Mirrors how methods (below) operate via
						// the member node, but constructors lack a `member.name` to detour
						// through. Works for both named and anonymous classes (the previous
						// `getSymbolAtLocation(node.name)` detour silently dropped signatures
						// for `export default class { ... }`).
						const ctorDecls = node.members.filter(ts.isConstructorDeclaration);
						// When overload signatures (no body) exist, only those count as
						// public signatures — the implementation is hidden, and so is a
						// JS constructor's behind its `@overload` tags. Mirrors what
						// `getConstructSignatures()` returns on the class type.
						const overloadDecls = ctorDecls.filter((c) => !c.body);
						const ctorsToUse: Array<ts.ConstructorDeclaration | ts.JSDocSignature> =
							overloadDecls.length > 0
								? overloadDecls
								: ctorDecls.flatMap((c): Array<ts.ConstructorDeclaration | ts.JSDocSignature> => {
										const jsdocOverloads = jsdocOverloadSignatures(c);
										return jsdocOverloads.length > 0 ? jsdocOverloads : [c];
									});
						// the checker's `getSignatureFromDeclaration` takes a JSDoc
						// signature too, though its public signature doesn't name one
						signatures = ctorsToUse
							.map((c) => checker.getSignatureFromDeclaration(c as ts.SignatureDeclaration))
							.filter((s): s is ts.Signature => s !== undefined);
					} else {
						// For methods, get call signatures from the method symbol
						const memberSymbol = checker.getSymbolAtLocation(member.name);
						if (memberSymbol) {
							const memberType = checker.getTypeOfSymbolAtLocation(memberSymbol, member);
							// an optional method (`m?(): void {}`) resolves to a union with
							// `undefined`, which reports no call signatures — strip it before
							// asking, like the interface-method site. No `optionalWidened`
							// gate: method syntax can't write `| undefined`, so under
							// `exactOptionalPropertyTypes` this is identity
							const callableType = getNonOptionalType(memberType, checker, !!member.questionToken);
							signatures = callableType.getCallSignatures();
						}
					}

					populateCallableMember(
						memberDeclaration,
						signatures,
						ctx,
						memberTsdoc,
						member,
						memberName,
						!isConstructor
					);

					// a method's own generics, as on interface methods; an overloaded
					// method's are its first overload's, like a function's
					if (!isConstructor) {
						const typeParams = signatureTypeParameters(member);
						if (typeParams?.length) {
							memberDeclaration.genericParams = typeParams.map((param) =>
								parseGenericParam(param, ctx)
							);
						}
					}
				}
			} catch (err) {
				memberDeclaration.partial = true;
				warnMemberFailed(member, memberName, node, err, ctx);
			}

			// Outside the try so reactivity is still captured if type extraction throws.
			if (ts.isPropertyDeclaration(member)) {
				const reactivity = detectReactivity(member.initializer);
				if (reactivity) memberDeclaration.reactivity = reactivity;
			}

			(declaration.members ??= []).push(memberDeclaration);
		}
	}

	pushThisAssigned();

	// Extract accessors (getters/setters) - group by name to merge pairs
	const accessors: Map<
		string,
		{
			name: string;
			getter: ts.GetAccessorDeclaration | null;
			setter: ts.SetAccessorDeclaration | null;
		}
	> = new Map();
	// a pair with either side private is dropped whole, as on a type alias over
	// the class, where the merged property is private when any declaration is
	// (`isPrivateProperty`)
	const privateAccessors: Set<string> = new Set();

	for (const member of node.members) {
		if (ts.isGetAccessor(member) || ts.isSetAccessor(member)) {
			const accessorName = memberNameText(member.name) ?? member.name.getText();
			if (!accessorName) continue;
			// a static and an instance accessor of one name are two members
			const accessorKey = memberKey(member, accessorName);

			if (isPrivateMemberDeclaration(member)) {
				privateAccessors.add(accessorKey);
				continue;
			}

			const existing = accessors.get(accessorKey) ?? {
				name: accessorName,
				getter: null,
				setter: null
			};
			if (ts.isGetAccessor(member)) {
				existing.getter = member;
			} else {
				existing.setter = member;
			}
			accessors.set(accessorKey, existing);
		}
	}

	// Create declarations for accessor pairs
	for (const [accessorKey, { name: accessorName, getter, setter }] of accessors) {
		if (privateAccessors.has(accessorKey)) continue;
		const accessorDeclaration: MemberJsonBuild = {
			name: accessorName,
			kind: 'variable'
		};

		// Build modifiers: getter/setter indicators + other modifiers (static, etc.)
		const accessorModifiers: Array<DeclarationModifier> = [];
		if (getter) accessorModifiers.push('getter');
		if (setter) accessorModifiers.push('setter');

		// Extract other modifiers from getter (or setter if no getter)
		const primaryAccessor = getter ?? setter!;
		const otherModifiers = extractModifiers(primaryAccessor);
		accessorModifiers.push(...otherModifiers);

		if (accessorModifiers.length > 0) {
			accessorDeclaration.modifiers = accessorModifiers;
		}

		// Extract TSDoc - prefer getter's, fall back to setter's
		const getterTsdoc = getter ? parseComment(getter, node.getSourceFile()) : undefined;
		const setterTsdoc = setter ? parseComment(setter, node.getSourceFile()) : undefined;
		const accessorTsdoc = getterTsdoc ?? setterTsdoc;
		applyToDeclaration(accessorDeclaration, accessorTsdoc, true);

		// Extract type signature from getter's return type
		try {
			if (getter) {
				const getterSymbol = checker.getSymbolAtLocation(getter.name);
				if (getterSymbol) {
					const getterType = checker.getTypeOfSymbolAtLocation(getterSymbol, getter);
					accessorDeclaration.typeSignature = checker.typeToString(getterType);
					const typeInfo = resolveTypeInfo(getterType, checker, ctx.aliasRegistry, false, {
						writtenNode: writtenGetterTypeNode(getter)
					});
					if (typeInfo) accessorDeclaration.typeInfo = typeInfo;
				}
			} else if (setter) {
				// Setter-only: the accessor symbol's type is the setter's parameter
				// type — checker-backed like the getter path, with the written
				// parameter annotation feeding `typeInfo` name recovery
				const setterSymbol = checker.getSymbolAtLocation(setter.name);
				if (setterSymbol) {
					const setterType = checker.getTypeOfSymbolAtLocation(setterSymbol, setter);
					accessorDeclaration.typeSignature = checker.typeToString(setterType);
					const typeInfo = resolveTypeInfo(setterType, checker, ctx.aliasRegistry, false, {
						writtenNode: setter.parameters[0] && writtenTypeAnnotation(setter.parameters[0])
					});
					if (typeInfo) accessorDeclaration.typeInfo = typeInfo;
				}
			}
		} catch (err) {
			accessorDeclaration.partial = true;
			const loc = getNodeLocation(primaryAccessor);
			const className = node.name?.text ?? '<anonymous>';
			diagnostics.push({
				kind: 'class_member_failed',
				file: loc.file,
				line: loc.line,
				column: loc.column,
				message: `Failed to analyze accessor "${accessorName}" in class "${className}": ${toErrorMessage(err)}`,
				severity: 'warning',
				className,
				memberName: accessorName
			});
		}

		(declaration.members ??= []).push(accessorDeclaration);
	}
};

/** Warn that the checker failed on a member, which the caller marks `partial`. */
const warnMemberFailed = (
	member: ts.Node,
	memberName: string,
	node: ts.ClassDeclaration,
	err: unknown,
	ctx: ExtractContext
): void => {
	const loc = getNodeLocation(member);
	const className = node.name?.text ?? '<anonymous>';
	ctx.diagnostics.push({
		kind: 'class_member_failed',
		file: loc.file,
		line: loc.line,
		column: loc.column,
		message: `Failed to analyze member "${memberName}" in class "${className}": ${toErrorMessage(err)}`,
		severity: 'warning',
		className,
		memberName
	});
};

/**
 * Build the member that a parameter property declares (`constructor(readonly x: string)`), as the
 * field it stands for. Its docs are the comment on the parameter. A `@param` on the constructor
 * documents the parameter only.
 */
const buildParameterPropertyMember = (
	param: ts.ParameterPropertyDeclaration,
	node: ts.ClassDeclaration,
	ctx: ExtractContext
): MemberJsonBuild => {
	const { checker } = ctx;
	const memberName = param.name.text;
	const member: MemberJsonBuild = { name: memberName, kind: 'variable' };
	const optional = !!param.questionToken;
	if (optional) member.optional = true;
	const modifiers = extractModifiers(param);
	if (modifiers.length > 0) member.modifiers = modifiers;
	applyToDeclaration(member, parseComment(param, node.getSourceFile()), true);
	try {
		// the declaration has two symbols, the parameter's and the property's
		const symbol = checker
			.getSymbolsOfParameterPropertyDeclaration(param, memberName)
			.find((s) => s.flags & ts.SymbolFlags.Property);
		if (symbol) {
			const t = checker.getTypeOfSymbolAtLocation(symbol, param);
			const widened = optionalWidened(ctx, optional);
			member.typeSignature = getTypeSignature(t, checker, widened);
			const typeInfo = resolveTypeInfo(t, checker, ctx.aliasRegistry, widened, {
				writtenNode: writtenTypeAnnotation(param)
			});
			if (typeInfo) member.typeInfo = typeInfo;
		}
	} catch (err) {
		member.partial = true;
		warnMemberFailed(param, memberName, node, err, ctx);
	}
	return member;
};

/**
 * Build the member for a class's index signature, named as it's written (`[k: string]`), as an
 * interface's is.
 */
const buildIndexSignatureMember = (
	signature: ts.IndexSignatureDeclaration,
	node: ts.ClassDeclaration,
	ctx: ExtractContext
): MemberJsonBuild | undefined => {
	const { checker } = ctx;
	const param = signature.parameters[0];
	if (!param?.type || !ts.isIdentifier(param.name)) return undefined;
	const memberName = `[${param.name.text}: ${param.type.getText()}]`;
	const member: MemberJsonBuild = { name: memberName, kind: 'variable' };
	const modifiers = extractModifiers(signature);
	if (modifiers.length > 0) member.modifiers = modifiers;
	applyToDeclaration(member, parseComment(signature, node.getSourceFile()), true);
	try {
		const t = checker.getTypeFromTypeNode(signature.type);
		member.typeSignature = checker.typeToString(t);
		const typeInfo = resolveTypeInfo(t, checker, ctx.aliasRegistry, false, {
			writtenNode: signature.type
		});
		if (typeInfo) member.typeInfo = typeInfo;
	} catch (err) {
		member.partial = true;
		warnMemberFailed(signature, memberName, node, err, ctx);
	}
	return member;
};

/** A member of a JS class that only `this.x = …` assignments declare. */
interface ThisAssignedMember {
	symbol: ts.Symbol;
	/**
	 * The assignment that gives the member its place in the order, its `reactivity`, and the
	 * location of a failure: the first in the constructor, else the first.
	 */
	primary: ts.BinaryExpression;
	/**
	 * The assignment whose JSDoc modifier tags the member carries. It is the checker's declaration
	 * of the property (its `valueDeclaration`, the first assignment in source order), else the
	 * first in the constructor, else the first.
	 */
	modified: ts.BinaryExpression;
	/** The `@type` that the checker types the member by (`firstWrittenType`). */
	writtenNode: ts.TypeNode | undefined;
	tsdoc: TsdocParsedComment | undefined;
	/**
	 * Whether it's assigned in a static method, block, or field, and so is a member of the class
	 * itself.
	 */
	isStatic: boolean;
}

/**
 * The members that a JS class declares only by assignment, as the checker reads them. Each
 * `this.x = …` or `this['x'] = …` counts, in the constructor, a method, an accessor, a static
 * block, or a field's initializer, and in an arrow function inside one. The member documents like
 * the field that a TypeScript class would write.
 *
 * What the member takes from its assignments:
 *
 * - **Type**: the checker's, from the first `@type` in source order, else from the assigned values,
 *   where the constructor's take precedence.
 * - **Modifiers** (`@readonly`, `@protected`): from the JSDoc of the first assignment in source
 *   order, as the checker enforces them. That can be in a method above the constructor. A
 *   `@private` there hides the member.
 * - **Docs**: from the first documented assignment in the constructor, or for a static member in a
 *   static block, else from the first documented one anywhere. An editor hover joins them all, but
 *   `docComment` is one statement by the author.
 *
 * What isn't a member here:
 *
 * - A name that the class also writes as a member, which the written one lists.
 * - A name that a base class declares, so `this.name = …` in an `Error` subclass lists nothing.
 *   That is how a TypeScript class reads that assigns it without declaring it, though the checker
 *   takes one that the constructor assigns as the class's own. To document it on the subclass,
 *   write a field.
 * - An assignment outside the class (`A.prototype.x = …`, `A.x = …`), or with a key that isn't a
 *   literal (`this[k] = …`).
 *
 * Those that the constructor assigns come first, and each group is in source order.
 * `extractClassInfo` lists them just before the constructor, where a TypeScript class would declare
 * them, or after the fields and methods when there is no constructor.
 */
const collectThisAssignedMembers = (
	node: ts.ClassDeclaration,
	checker: ts.TypeChecker
): Array<ThisAssignedMember> => {
	if (!isJavaScriptNode(node)) return [];
	const classSymbol = checker.getTypeAtLocation(node).getSymbol();
	if (!classSymbol) return [];
	const sourceFile = node.getSourceFile();
	const instanceType = checker.getDeclaredTypeOfSymbol(classSymbol);
	const staticType = checker.getTypeOfSymbol(classSymbol);
	// the bases' own properties: `getPropertyOfType` would add the global
	// `Object`'s and `Function`'s, which a base-less class lists as its own
	const propertyNames = (types: ReadonlyArray<ts.Type>): Set<ts.__String> =>
		new Set(types.flatMap((t) => checker.getPropertiesOfType(t).map((p) => p.escapedName)));
	const inheritedInstanceNames = propertyNames(
		instanceType.isClassOrInterface() ? checker.getBaseTypes(instanceType) : []
	);
	const extendsExpression = node.heritageClauses?.find(
		(hc) => hc.token === ts.SyntaxKind.ExtendsKeyword
	)?.types[0]?.expression;
	const inheritedStaticNames = propertyNames(
		extendsExpression ? [checker.getTypeAtLocation(extendsExpression)] : []
	);
	const documented = (a: ts.BinaryExpression): TsdocParsedComment | undefined => {
		const parsed = parseComment(a, sourceFile);
		return parsed && hasDocContent(parsed) ? parsed : undefined;
	};
	const found: Array<ThisAssignedMember & { inConstructor: boolean }> = [];
	const collect = (table: ts.SymbolTable | undefined, isStatic: boolean): void => {
		table?.forEach((symbol) => {
			const decls = symbol.getDeclarations() ?? [];
			const assignments = decls.filter(
				(d): d is ts.BinaryExpression => ts.isBinaryExpression(d) && isThisAssignmentIn(d, node)
			);
			if (!assignments.length) return;
			// the written member lists it, even when an assignment above it bound first
			if (decls.some((d) => ts.isClassElement(d) && d.parent === node)) return;
			// an inherited name is the base's property
			if ((isStatic ? inheritedStaticNames : inheritedInstanceNames).has(symbol.escapedName)) {
				return;
			}
			const inConstructor = assignments.filter((a) => isInConstructorOf(a, node));
			// where docs are looked for first: the constructor, or for a static a static block
			const preferredDocSites = isStatic
				? assignments.filter((a) => isInStaticBlockOf(a, node))
				: inConstructor;
			const resolved = checker.getPropertyOfType(
				isStatic ? staticType : instanceType,
				symbol.getName()
			);
			// the checker's own declaration, when it reads the property as the class's
			const checkerDeclared = assignments.find((a) => a === resolved?.valueDeclaration);
			// the checker's own property, so a non-literal key (`this[k] = …`, its
			// `__computed`) and anything it reads as another declaration's drop
			const resolvedDecls = resolved?.getDeclarations();
			if (!assignments.some((a) => resolvedDecls?.includes(a))) return;
			const modified = checkerDeclared ?? inConstructor[0] ?? assignments[0]!;
			// hidden by the declaration the checker enforces, as modifiers are read
			if (isPrivateMemberDeclaration(modified)) return;
			const primary = inConstructor[0] ?? assignments[0]!;
			let tsdoc: TsdocParsedComment | undefined;
			for (const a of [...preferredDocSites, ...assignments]) {
				if ((tsdoc = documented(a))) break;
			}
			found.push({
				symbol,
				primary,
				modified,
				writtenNode: firstWrittenType(decls),
				tsdoc,
				isStatic,
				inConstructor: inConstructor.length > 0
			});
		});
	};
	collect(classSymbol.members, false);
	collect(classSymbol.exports, true);
	return found
		.sort(
			(a, b) => Number(b.inConstructor) - Number(a.inConstructor) || a.primary.pos - b.primary.pos
		)
		.map(({ inConstructor: _, ...member }) => member);
};

/** Build the member that a `this.x = …` assignment declares (`collectThisAssignedMembers`). */
const buildThisAssignedMember = (
	{ symbol, primary, modified, writtenNode, tsdoc, isStatic }: ThisAssignedMember,
	node: ts.ClassDeclaration,
	ctx: ExtractContext
): MemberJsonBuild => {
	const { checker } = ctx;
	const memberName = symbol.getName();
	const memberDeclaration: MemberJsonBuild = { name: memberName, kind: 'variable' };
	const modifiers = extractModifiers(
		modified,
		isStatic ? ts.ModifierFlags.Static : ts.ModifierFlags.None
	);
	if (modifiers.length > 0) memberDeclaration.modifiers = modifiers;

	applyToDeclaration(memberDeclaration, tsdoc, true);

	try {
		// the checker's reading across every assignment (the first `@type`, else
		// a constructor's win), that `@type` feeding `typeInfo` name recovery
		const t = checker.getTypeOfSymbolAtLocation(symbol, node);
		memberDeclaration.typeSignature = getTypeSignature(t, checker, false);
		const typeInfo = resolveTypeInfo(t, checker, ctx.aliasRegistry, false, { writtenNode });
		if (typeInfo) memberDeclaration.typeInfo = typeInfo;
	} catch (err) {
		memberDeclaration.partial = true;
		warnMemberFailed(primary, memberName, node, err, ctx);
	}

	const reactivity = detectReactivity(primary.right);
	if (reactivity) memberDeclaration.reactivity = reactivity;

	return memberDeclaration;
};

/**
 * The first `@type`, in source order, on the assignments that declare a symbol. The checker takes
 * the symbol's type from it and checks later ones against it.
 */
const firstWrittenType = (decls: ReadonlyArray<ts.Declaration>): ts.TypeNode | undefined => {
	for (const d of decls) {
		const expr = ts.isBinaryExpression(d)
			? d
			: (ts.isPropertyAccessExpression(d) || ts.isElementAccessExpression(d)) &&
				  ts.isBinaryExpression(d.parent)
				? d.parent
				: undefined;
		const typeNode = expr && ts.getJSDocType(expr);
		if (typeNode) return typeNode;
	}
	return undefined;
};

/** Whether `expr` is a `this.x = …` or `this['x'] = …` assignment inside `node`. */
const isThisAssignmentIn = (expr: ts.BinaryExpression, node: ts.ClassDeclaration): boolean => {
	const { left } = expr;
	return (
		(ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) &&
		left.expression.kind === ts.SyntaxKind.ThisKeyword &&
		expr.pos >= node.pos &&
		expr.end <= node.end
	);
};

/**
 * Whether `expr` sits in one of `node`'s static blocks (arrows included, as `this` is the class).
 */
const isInStaticBlockOf = (expr: ts.Node, node: ts.ClassDeclaration): boolean => {
	for (let n = expr.parent; n !== node; n = n.parent) {
		if (ts.isClassStaticBlockDeclaration(n)) return n.parent === node;
	}
	return false;
};

/** Whether `expr` sits in `node`'s constructor (arrows included, as `this` is the instance). */
const isInConstructorOf = (expr: ts.Node, node: ts.ClassDeclaration): boolean => {
	for (let n = expr.parent; n !== node; n = n.parent) {
		if (ts.isConstructorDeclaration(n)) return n.parent === node;
	}
	return false;
};

/**
 * A member's name with its side of the class, since a static and an instance member can share one.
 */
const memberKey = (member: ts.ClassElement, name: string): string =>
	(ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static ? 'static ' : '') + name;

/**
 * What a class extends: the type in its `extends` clause, or in JS the one in an
 * `@extends {Base<T>}` tag beside a clause, since only the tag can write type arguments. A tag
 * without a clause extends nothing, as for the checker.
 */
const classExtendsType = (
	node: ts.ClassDeclaration
): ts.ExpressionWithTypeArguments | undefined => {
	const clauseType = node.heritageClauses?.find((hc) => hc.token === ts.SyntaxKind.ExtendsKeyword)
		?.types[0];
	if (!clauseType || !isJavaScriptNode(node)) return clauseType;
	return ts.getJSDocAugmentsTag(node)?.class ?? clauseType;
};

/**
 * What a class implements: the types in its `implements` clause, and in JS those in its
 * `@implements {A}` tags.
 */
const classImplementsTypes = (
	node: ts.ClassDeclaration
): ReadonlyArray<ts.ExpressionWithTypeArguments> => {
	const clauseTypes = (node.heritageClauses ?? [])
		.filter((hc) => hc.token === ts.SyntaxKind.ImplementsKeyword)
		.flatMap((hc) => hc.types);
	if (!isJavaScriptNode(node)) return clauseTypes;
	return [...clauseTypes, ...ts.getJSDocImplementsTags(node).map((tag) => tag.class)];
};
