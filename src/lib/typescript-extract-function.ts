/**
 * Extracts functions and variables.
 *
 * @see `typescript-extract-shared.ts` for the helpers the extractors share
 *
 * @internal
 * @module
 */

import ts from 'typescript';

import type { DeclarationJsonBuild } from './declaration-build.ts';
import { toErrorMessage } from './error.ts';
import { functionInitializer, type TsdocParsedComment } from './tsdoc.ts';
import { resolveTypeInfo, writtenTypeAnnotation } from './typescript-extract-type-json.ts';
import {
	detectReactivity,
	getNodeLocation,
	parseGenericParam,
	populateCallableMember,
	signatureTypeParameters,
	type ExtractContext
} from './typescript-extract-shared.ts';

/**
 * Extract a function, or a variable that holds one, onto its declaration: its signatures and type
 * parameters.
 *
 * @param tsdoc - the function's parsed comment, for the descriptions of its parameters and return
 * @mutates ctx.diagnostics - adds a `signature_analysis_failed` warning when the checker fails. The
 *   declaration is then `partial`
 */
export const extractFunctionInfo = (
	node: ts.Node,
	symbol: ts.Symbol,
	declaration: DeclarationJsonBuild,
	tsdoc: TsdocParsedComment | undefined,
	ctx: ExtractContext
): void => {
	try {
		const type = ctx.checker.getTypeOfSymbolAtLocation(symbol, node);
		const signatures = type.getCallSignatures();
		populateCallableMember(declaration, signatures, ctx, tsdoc, node, symbol.name);
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(node);
		ctx.diagnostics.push({
			kind: 'signature_analysis_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to analyze signature for "${symbol.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			functionName: symbol.name
		});
	}

	// Extract generic type parameters, the checker's reading
	// (`signatureTypeParameters`), so a JS function's `@template` tags count
	// like `<T>`. A JS function with `@overload` tags is documented by its
	// overloads, so its generics are its first overload's, as a TypeScript
	// function's are, and the implementation's `@template` tags are hidden
	let typeParameters: ReadonlyArray<ts.TypeParameterDeclaration> | undefined;
	if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
		typeParameters = signatureTypeParameters(node);
	} else if (ts.isVariableDeclaration(node)) {
		const annotation = writtenTypeAnnotation(node);
		if (annotation && ts.isFunctionTypeNode(annotation)) {
			// `export const fn: <T>(x: T) => T = (x) => x` (or a JS `@type` writing
			// it) — generics on the type annotation. Annotation wins over
			// initializer when both carry generics: it's the public type.
			typeParameters = annotation.typeParameters;
		} else {
			// `export const foo = <T>(x: T) => x` — generics live on the initializer,
			// not the variable. In JS the statement's `@template` tags are the
			// initializer's
			const initializer = functionInitializer(node);
			if (initializer) typeParameters = signatureTypeParameters(initializer);
		}
	}
	if (typeParameters?.length) {
		declaration.genericParams = typeParameters.map((param) => parseGenericParam(param, ctx));
	}
};

/**
 * Extract a variable onto its declaration: its type, and the rune it's initialized with.
 *
 * @mutates ctx.diagnostics - adds a `type_extraction_failed` warning when the checker fails. The
 *   declaration is then `partial`
 */
export const extractVariableInfo = (
	node: ts.Node,
	symbol: ts.Symbol,
	declaration: DeclarationJsonBuild,
	ctx: ExtractContext
): void => {
	const { checker } = ctx;
	try {
		const type = checker.getTypeOfSymbolAtLocation(symbol, node);
		declaration.typeSignature = checker.typeToString(type);
		const annotation = ts.isVariableDeclaration(node) ? writtenTypeAnnotation(node) : undefined;
		const typeInfo = resolveTypeInfo(type, checker, ctx.aliasRegistry, false, {
			writtenNode: annotation
		});
		if (typeInfo) declaration.typeInfo = typeInfo;
	} catch (err) {
		declaration.partial = true;
		const loc = getNodeLocation(node);
		ctx.diagnostics.push({
			kind: 'type_extraction_failed',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `Failed to extract type for variable "${symbol.name}": ${toErrorMessage(err)}`,
			severity: 'warning',
			symbolName: symbol.name
		});
	}

	// Outside the try so reactivity is still captured if type extraction throws.
	if (ts.isVariableDeclaration(node)) {
		const reactivity = detectReactivity(node.initializer);
		if (reactivity) declaration.reactivity = reactivity;
	}
};
