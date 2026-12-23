/**
 * Analyzes what a TypeScript file exports: its own declarations, and its re-exports, each encoded
 * by where the original is and what name it's re-exported under.
 *
 * The files `typescript-extract-*.ts` extract each kind of declaration. This module decides which
 * symbol an export stands for, and whose doc comment applies.
 *
 * @see `types.ts` for what the output records of each kind of re-export
 *
 * @module
 */

import { dirname, resolve } from 'node:path';
import ts from 'typescript';

import type {
	DeclarationAnalysis,
	ModuleAnalysis,
	ModuleExportsAnalysis,
	DeclarationJsonBuild
} from './declaration-build.ts';
import type { ReExportJsonInput, ExternalReExportJsonInput } from './types.ts';
import type { Diagnostic, MisplacedTagDiagnostic } from './diagnostics.ts';
import {
	parseComment,
	applyToDeclaration,
	cleanComment,
	hasDocContent,
	hasModuleTag,
	parseModuleComment,
	type TsdocParsedComment
} from './tsdoc.ts';
import {
	type SourceFileInfo,
	isSvelte2tsxGeneratedExport,
	isSvelteVirtualPath,
	stripVirtualSuffix,
	getComponentName
} from './source.ts';
import { type ModuleSourceOptions, extractDependencies, extractPath } from './source-config.ts';
import { createIsExternalPath } from './typescript-program.ts';
import { toPosixPath } from './paths.ts';
import {
	applyThrowsTypeInfo,
	getLocalExportStatement,
	getNodeLocation,
	inferDeclarationKind,
	isDeclaredInFile,
	selectDeclarationNode,
	type ExtractContext,
	type IsEmittedFile
} from './typescript-extract-shared.ts';
import {
	isAliasLostType,
	isBrandLikeIntersection,
	isLiteralOnlyUnion,
	isJavaScriptNode,
	isTypeAliasLike,
	typeAliasTypeNode,
	type TypeAliasLike
} from './typescript-extract-type-json.ts';
import { extractFunctionInfo, extractVariableInfo } from './typescript-extract-function.ts';
import { extractTypeInfo, extractEnumInfo } from './typescript-extract-type.ts';
import { extractClassInfo } from './typescript-extract-class.ts';

/**
 * Analyze a TypeScript file as a module: its exports (`analyzeExports`), with the dependencies and
 * dependents that `sourceFileInfo` carries. For a file of any kind use `analyzeModule`, and for a
 * whole project `analyze`.
 *
 * @param tsSourceFile - the same file in the program
 * @param modulePath - the file's `ModuleJson.path`
 * @param ctx - built from the same `options` (see `createExtractContext`)
 */
export const analyzeTypescriptModule = (
	sourceFileInfo: SourceFileInfo & { dependents?: ReadonlyArray<string> },
	tsSourceFile: ts.SourceFile,
	modulePath: string,
	ctx: ExtractContext,
	options: ModuleSourceOptions
): ModuleAnalysis => {
	const {
		moduleDoc,
		declarations,
		reExports,
		starExports,
		externalReExports,
		externalStarExports
	} = analyzeExports(tsSourceFile, ctx, options);

	const { dependencies, dependents } = extractDependencies(sourceFileInfo, options);

	return {
		path: modulePath,
		moduleDoc,
		declarations,
		dependencies,
		dependents,
		starExports,
		reExports,
		externalReExports,
		externalStarExports
	};
};

/** Whether `symbol` is a local import binding: a default, named, or namespace import. */
const isImportBinding = (symbol: ts.Symbol): boolean => {
	const decl = symbol.declarations?.[0];
	return (
		!!decl && (ts.isImportClause(decl) || ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl))
	);
};

/**
 * The next export behind `symbol`: what its statement takes the name from. `undefined` when it
 * isn't an alias.
 *
 * An import binding is stepped through, since it's only a local name, so an import that is exported
 * again is read as the `export … from` it stands for. Past a namespace import it is the module
 * itself (`isModuleHop`).
 */
const nextExportHop = (symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol | undefined => {
	let hop: ts.Symbol = symbol;
	// bounded: an alias cycle is a type error, but must not hang the walk
	for (let i = 0; i < 64; i++) {
		if ((hop.flags & ts.SymbolFlags.Alias) === 0) return undefined;
		const next = checker.getImmediateAliasedSymbol(hop);
		if (!next || !isImportBinding(next)) return next;
		hop = next;
	}
	return undefined;
};

/**
 * Whether a re-export resolves to a whole module: a file, a `declare module 'x'`, or what either
 * sets with `export =`, wherever that is declared, if it has the `ValueModule` flag. A plain class,
 * function, or object doesn't. A `namespace Foo {}` can, as can anything merged with one, and a
 * function with a property assigned to it (`f.x = 1`). Exported by name, none of them is a module.
 */
const resolvesToModule = (exportSymbol: ts.Symbol, checker: ts.TypeChecker): boolean => {
	const resolved = checker.getAliasedSymbol(exportSymbol);
	if ((resolved.flags & ts.SymbolFlags.ValueModule) === 0) return false;
	const isModuleNode = (d: ts.Declaration): boolean =>
		ts.isSourceFile(d) || (ts.isModuleDeclaration(d) && ts.isStringLiteral(d.name));
	if (resolved.declarations?.some(isModuleNode)) return true;
	let hop: ts.Symbol | undefined = exportSymbol;
	// bounded: an alias cycle is a type error, but must not hang the walk
	for (let i = 0; hop && i < 64; i++) {
		if (hop.escapedName === ts.InternalSymbolName.ExportEquals) return true;
		if ((hop.flags & ts.SymbolFlags.Alias) === 0) return false;
		// `import x = require('./x')` goes straight past the `export =`, as `const x = require('./x')`
		// does in JS
		const decl = hop.declarations?.[0];
		if (
			decl &&
			(ts.isImportEqualsDeclaration(decl)
				? ts.isExternalModuleReference(decl.moduleReference)
				: ts.isVariableDeclaration(decl) &&
					!!decl.initializer &&
					ts.isCallExpression(decl.initializer))
		) {
			return true;
		}
		hop = checker.getImmediateAliasedSymbol(hop);
	}
	return false;
};

/**
 * Whether an export hop is a module itself, as past a namespace import, and not one of its exports.
 * Ask it only of a chain that `resolvesToModule`: a `namespace Foo {}` exported by name passes too.
 */
const isModuleHop = (hop: ts.Symbol): boolean =>
	(hop.flags & ts.SymbolFlags.Alias) === 0 && (hop.flags & ts.SymbolFlags.ValueModule) !== 0;

/**
 * The deepest symbol behind `exportSymbol` that still has its name, following `nextExportHop`. A
 * same-name re-export links to this one. When a rename lies further down the chain, it is the
 * declaration of the renamed alias and not the original.
 *
 * @param stopAt - a declaration to stop at, past which the chain can't be read: the export that
 *   takes its binding from a `.svelte` file with no virtual (see `virtuallessSvelteReExport`)
 */
const walkSameNameCanonical = (
	exportSymbol: ts.Symbol,
	checker: ts.TypeChecker,
	stopAt?: ts.Node
): ts.Symbol => {
	let canonical: ts.Symbol = exportSymbol;
	let next = nextExportHop(exportSymbol, checker);
	while (next && next.name === exportSymbol.name) {
		canonical = next;
		if (stopAt && next.declarations?.[0] === stopAt) break;
		next = nextExportHop(next, checker);
	}
	return canonical;
};

/**
 * What a re-export of a namespace is:
 *
 * - **origination**: this file makes the namespace, with `export * as ns from './x'`, or by
 *   exporting a namespace import.
 * - **same-name**: it forwards another file's namespace under its own name, through any number of
 *   files.
 * - **renamed**: it forwards one under another name.
 *
 * `sourceModule` is the module whose exports the namespace holds. `namespaceDefiningFile` is the
 * one that makes the namespace. `canonicalModule` is the furthest one that has it under the same
 * name, which can itself be a rename. All are `ModuleJson.path`s.
 */
type NamespaceClassification =
	| { kind: 'origination'; sourceModule: string }
	| {
			kind: 'same-name';
			canonicalModule: string;
			sourceModule: string;
			/**
			 * Whether the file of `canonicalModule` is in the project but emits no module. There is
			 * then no declaration to link to, so the caller documents the namespace here and adds
			 * no edge.
			 */
			canonicalGated: boolean;
	  }
	| {
			kind: 'renamed';
			namespaceDefiningFile: string;
			sourceModule: string;
			canonicalName: string;
	  };

/**
 * Classify a re-export of a namespace of the project's. `null` for anything else, a package's
 * namespace included, which the caller handles as an ordinary re-export.
 *
 * It goes by what the alias finally resolves to, a module, and not by the statement: in a chain,
 * the files between only have `export {ns}`.
 *
 * @param starProjected - whether the name comes from an `export *` over a module that emits nothing
 *   (`collectMaterializedStars`), and so is declared in another file
 */
const classifyNamespaceReExport = (
	exportSymbol: ts.Symbol,
	checker: ts.TypeChecker,
	currentFileName: string,
	options: ModuleSourceOptions,
	isExternalPath: (file: string) => boolean,
	isEmittedFile: IsEmittedFile,
	starProjected: boolean
): NamespaceClassification | null => {
	const deeplyAliased = checker.getAliasedSymbol(exportSymbol);
	if (!resolvesToModule(exportSymbol, checker)) return null;

	// Source module = where the deeply-resolved module symbol lives. The gate
	// is externality, not `isSource` — a project-local gated module (the
	// `internal/` convention) still classifies, so `export * as ns from
	// './internal/x.ts'` documents as a namespace instead of falling through
	// to the external arm with a relative path as its "package" specifier.
	// Truly external targets (`export * as ns from 'pkg'`) return null and
	// take the external arm.
	const sourceModuleFile = getPrimaryDeclarationFile(deeplyAliased);
	if (!sourceModuleFile || isExternalPath(sourceModuleFile)) return null;

	// Origination: export's first declaration is itself a NamespaceExport in
	// this file. The caller's locality skip filters star-projected bindings
	// before classification, but merged symbols could put a foreign
	// declaration first — bail rather than misclassify. The one foreign
	// NamespaceExport that does classify is a binding materialized from a
	// star (see `collectMaterializedStars`): this module forwards the
	// namespace under its own name, which is the same-name shape, with the
	// defining file as canonical.
	const exportDecl = exportSymbol.declarations?.[0];
	if (exportDecl && ts.isNamespaceExport(exportDecl)) {
		const definingFile = stripVirtualSuffix(exportDecl.getSourceFile().fileName);
		if (definingFile !== currentFileName) {
			if (!starProjected || isExternalPath(definingFile)) return null;
			return {
				kind: 'same-name',
				canonicalModule: extractPath(definingFile, options),
				sourceModule: extractPath(sourceModuleFile, options),
				canonicalGated: !isEmittedFile(definingFile)
			};
		}
		return { kind: 'origination', sourceModule: extractPath(sourceModuleFile, options) };
	}

	// Re-export specifier (`export {ns ...} from`, or `export {ns}` over an
	// import). Use next-hop name comparison for rename detection — this
	// matches the non-namespace rename semantics and stays correct for chains.
	const immediateAlias = nextExportHop(exportSymbol, checker);
	if (!immediateAlias) return null;

	// A namespace import exported from this file (`import * as ns from './x';
	// export {ns}`, under any name) originates the namespace here, as
	// `export * as ns from './x'` does: the hop past the import is the module
	// itself, not an export of it. Declared in another file, it's a binding
	// materialized from a star, classified like a foreign `NamespaceExport`
	// above.
	if (isModuleHop(immediateAlias)) {
		const definingFile = exportDecl && stripVirtualSuffix(exportDecl.getSourceFile().fileName);
		if (definingFile && definingFile !== currentFileName) {
			if (!starProjected || isExternalPath(definingFile)) return null;
			return {
				kind: 'same-name',
				canonicalModule: extractPath(definingFile, options),
				sourceModule: extractPath(sourceModuleFile, options),
				canonicalGated: !isEmittedFile(definingFile)
			};
		}
		return { kind: 'origination', sourceModule: extractPath(sourceModuleFile, options) };
	}

	if (exportSymbol.name !== immediateAlias.name) {
		// Renamed: walk forward until we hit the canonical — a NamespaceExport,
		// or the export of a namespace import (the hop past it is the module).
		// That's the namespace-defining file (where the binding originates).
		let cursor: ts.Symbol | undefined = immediateAlias;
		let namespaceDefiningFile: string | undefined;
		let canonicalName: string | undefined;
		while (cursor) {
			const decl = cursor.declarations?.[0];
			const next = nextExportHop(cursor, checker);
			if (decl && (ts.isNamespaceExport(decl) || (next && isModuleHop(next)))) {
				namespaceDefiningFile = stripVirtualSuffix(decl.getSourceFile().fileName);
				canonicalName = cursor.name;
				break;
			}
			cursor = next;
		}
		if (!namespaceDefiningFile || !canonicalName) return null;
		if (isExternalPath(namespaceDefiningFile)) return null;
		return {
			kind: 'renamed',
			namespaceDefiningFile: extractPath(namespaceDefiningFile, options),
			sourceModule: extractPath(sourceModuleFile, options),
			canonicalName
		};
	}

	// Same-name: the canonical-for-this-name may be an upstream renamed alias
	// declaration, not the original NamespaceExport.
	const canonical = walkSameNameCanonical(exportSymbol, checker);
	const canonicalDecl = canonical.declarations?.[0];
	if (!canonicalDecl) return null;
	const canonicalFile = stripVirtualSuffix(canonicalDecl.getSourceFile().fileName);
	if (canonicalFile === currentFileName) return null;
	if (isExternalPath(canonicalFile)) return null;
	return {
		kind: 'same-name',
		canonicalModule: extractPath(canonicalFile, options),
		sourceModule: extractPath(sourceModuleFile, options),
		canonicalGated: !isEmittedFile(canonicalFile)
	};
};

/**
 * The file that a symbol belongs to: that of its `valueDeclaration`, else of its first declaration.
 * To ask whether any of its declarations is in a file, use `isDeclaredInFile`.
 */
const getPrimaryDeclarationSourceFile = (symbol: ts.Symbol): ts.SourceFile | undefined =>
	(symbol.valueDeclaration ?? symbol.declarations?.[0])?.getSourceFile();

/** The path of `getPrimaryDeclarationSourceFile`, without a virtual's suffix. */
const getPrimaryDeclarationFile = (symbol: ts.Symbol): string | undefined => {
	const source = getPrimaryDeclarationSourceFile(symbol);
	return source && stripVirtualSuffix(source.fileName);
};

/**
 * Whether an export is type-only, by its statement (`export type {A}`) or its own `type` modifier.
 */
const isTypeOnlyLocalExport = (local: {
	node: ExportNode;
	statement: ts.ExportDeclaration | ts.ExportAssignment;
}): boolean =>
	ts.isExportDeclaration(local.statement) &&
	(local.statement.isTypeOnly || (ts.isExportSpecifier(local.node) && local.node.isTypeOnly));

/**
 * The name that a cross-file re-export documents under: the exported name, except that the default
 * export of a Svelte file is named after the file, as the component itself is.
 *
 * @param canonicalVirtualFileName - the original's file name in the program, which is a virtual's
 *   for a Svelte file
 */
const reExportPublicName = (
	exportName: string,
	canonicalVirtualFileName: string | undefined,
	canonicalFile: string
): string =>
	exportName === 'default' &&
	canonicalVirtualFileName !== undefined &&
	isSvelteVirtualPath(canonicalVirtualFileName)
		? getComponentName(canonicalFile)
		: exportName;

/**
 * The absolute path that a relative `.svelte` specifier names. `undefined` for any other specifier.
 */
const relativeSvelteSpecifierFile = (
	specifier: ts.Expression | undefined,
	currentFileName: string
): string | undefined => {
	if (!specifier || !ts.isStringLiteral(specifier)) return undefined;
	if (!specifier.text.startsWith('.') || !specifier.text.endsWith('.svelte')) return undefined;
	return toPosixPath(resolve(dirname(currentFileName), specifier.text));
};

/** A re-export from a `.svelte` file that has no virtual (see `virtuallessSvelteReExport`). */
interface VirtuallessSvelteReExport {
	/**
	 * The component's file. `undefined` when it's missing or outside the project, to document
	 * nothing.
	 */
	file: string | undefined;
	/** What is taken from it: `'default'`, `'*'` for a namespace, or a `<script module>` name. */
	importedName: string;
	/**
	 * The export that takes the binding straight from the component, in this file or in one further
	 * down the chain. `declaredName` is the name that its file documents it under: the component's
	 * when the component is its default export, else the exported name.
	 */
	declaring: { file: string; node: ExportNode; declaredName: string };
}

/** An export hop's declaration node. */
type ExportNode = ts.ExportSpecifier | ts.NamespaceExport | ts.ExportAssignment;

/** The statement that an export node belongs to, which is where its JSDoc is. */
const exportStatementOf = (node: ExportNode): ts.ExportDeclaration | ts.ExportAssignment =>
	ts.isExportSpecifier(node) ? node.parent.parent : ts.isNamespaceExport(node) ? node.parent : node;

/**
 * Read a re-export that leads to a `.svelte` file with no svelte2tsx virtual, because its transform
 * failed or nobody supplied it. `undefined` for any other re-export.
 *
 * It goes by the path in a relative specifier and by `ExtractContext.svelteFileStatus`, and never
 * by what the checker resolves the specifier to. With no virtual, the specifier can resolve to
 * nothing, to a `Foo.svelte.ts` beside the component, or to the ambient `declare module '*.svelte'`
 * of the `svelte` package once any file in the program imports `svelte`. Going by the symbol would
 * make the result depend on unrelated files. A specifier that isn't relative, such as a `paths`
 * alias, isn't read.
 *
 * The walk follows exports and imports from file to file until one takes something from such a
 * component. It ends without a result at a real declaration, or where the default or the namespace
 * is taken from a component that has a virtual. A `<script module>` name is followed through a
 * component's virtual, since that component can itself re-export from one that has none.
 */
const virtuallessSvelteReExport = (
	exportSymbol: ts.Symbol,
	ctx: ExtractContext,
	isExternalPath: (file: string) => boolean
): VirtuallessSvelteReExport | undefined => {
	// the latest export hop, and whether it is `export {default} from`, which
	// its file documents under the component's name
	let declaring: { file: string; node: ExportNode; name: string; slot: boolean } | undefined;
	let hop: ts.Symbol | undefined = exportSymbol;
	// bounded: an alias cycle is a type error, but must not hang the walk
	for (let i = 0; hop && i < 64; i++) {
		const decl: ts.Declaration | undefined = hop.declarations?.[0];
		if (!decl) return undefined;
		const hopFile = stripVirtualSuffix(decl.getSourceFile().fileName);
		let specifier: ts.Expression | undefined;
		let importedName: string | undefined;
		if (ts.isExportSpecifier(decl)) {
			specifier = decl.parent.parent.moduleSpecifier;
			importedName = (decl.propertyName ?? decl.name).text;
		} else if (ts.isNamespaceExport(decl)) {
			specifier = decl.parent.moduleSpecifier;
			importedName = '*';
		} else if (ts.isExportAssignment(decl)) {
			// `export default X`: the binding comes from `X`'s own hop
		} else if (ts.isImportClause(decl)) {
			specifier = decl.parent.moduleSpecifier;
			importedName = 'default';
		} else if (ts.isNamespaceImport(decl)) {
			specifier = decl.parent.parent.moduleSpecifier;
			importedName = '*';
		} else if (ts.isImportSpecifier(decl)) {
			specifier = decl.parent.parent.parent.moduleSpecifier;
			importedName = (decl.propertyName ?? decl.name).text;
		} else {
			return undefined;
		}
		if (ts.isExportSpecifier(decl) || ts.isNamespaceExport(decl) || ts.isExportAssignment(decl)) {
			const slot = hop.name === 'default' && !!specifier && importedName === 'default';
			declaring = { file: hopFile, node: decl, name: hop.name, slot };
		} else if (declaring?.file === hopFile && declaring.name === 'default') {
			// an import binding exported into the default slot (`import X from
			// './X.svelte'; export default X`) is `export {default} from` (see
			// `nextExportHop`)
			declaring.slot = importedName === 'default';
		}
		const file = relativeSvelteSpecifierFile(specifier, hopFile);
		const status = file === undefined ? undefined : ctx.svelteFileStatus(file);
		if (status === 'virtual' && (importedName === 'default' || importedName === '*')) {
			return undefined;
		}
		if (file === undefined || status === 'virtual' || importedName === undefined || !declaring) {
			hop =
				(hop.flags & ts.SymbolFlags.Alias) !== 0
					? ctx.checker.getImmediateAliasedSymbol(hop)
					: undefined;
			continue;
		}
		return {
			file: status === 'virtualless' && !isExternalPath(file) ? file : undefined,
			importedName,
			declaring: {
				file: declaring.file,
				node: declaring.node,
				declaredName: declaring.slot ? getComponentName(file) : declaring.name
			}
		};
	}
	return undefined;
};

/** Whether `symbol` is what `sourceFile` exports as `default`, through any alias. */
const isDefaultExportOf = (
	symbol: ts.Symbol,
	sourceFile: ts.SourceFile,
	checker: ts.TypeChecker
): boolean => {
	const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
	const defaultExport =
		moduleSymbol && checker.tryGetMemberInModuleExports('default', moduleSymbol);
	if (!defaultExport) return false;
	const resolved =
		defaultExport.flags & ts.SymbolFlags.Alias
			? checker.getAliasedSymbol(defaultExport)
			: defaultExport;
	return resolved === symbol || defaultExport === symbol;
};

/**
 * The declaration for a re-export of another file's symbol, with `aliasOf` pointing at the
 * original. It is a full analysis of the original, so the alias has its types and docs. Its
 * `sourceLine` is the re-export's own.
 *
 * A Svelte component gets only a placeholder, which `resolveComponentAliases` fills once every
 * module is analyzed. Analyzing the type alias that svelte2tsx generates for it would expose
 * generated names.
 */
const synthesizeCrossFileAlias = (
	publicName: string,
	aliasedSymbol: ts.Symbol,
	originalSource: ts.SourceFile,
	originalModule: string,
	specifierLine: number | undefined,
	ctx: ExtractContext
): DeclarationJsonBuild => {
	if (
		isSvelteVirtualPath(originalSource.fileName) &&
		isDefaultExportOf(aliasedSymbol, originalSource, ctx.checker)
	) {
		return {
			name: publicName,
			kind: 'component',
			aliasOf: { module: originalModule, name: getComponentName(originalModule) },
			sourceLine: specifierLine
		};
	}
	const { declaration: analyzed } = analyzeDeclaration(aliasedSymbol, originalSource, ctx);
	const canonicalName = analyzed.name!;
	analyzed.name = publicName;
	analyzed.aliasOf = { module: originalModule, name: canonicalName };
	analyzed.sourceLine = specifierLine;
	return analyzed;
};

/** The symbol an export binding ultimately names: an alias's target, else the symbol itself. */
const resolveAlias = (symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol =>
	symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

/**
 * A name that a star brings in, and that this module documents (see `collectMaterializedStars`).
 */
interface MaterializedStar {
	/** The `export * from` statement that brings it in. */
	statement: ts.ExportDeclaration;
	/** What the name resolves to through that statement. */
	resolved: ts.Symbol;
}

/**
 * The names that a module exports only through `export * from` a project file that emits no module,
 * with the statement that brings in each.
 *
 * `starExports` can't have an entry for such a file, since the output has no module to point at, so
 * its names would be documented nowhere. The caller treats each as the same-name re-export that the
 * star stands for.
 *
 * Which names count follows JS and not TypeScript's export table, which keeps the first of two
 * stars that conflict:
 *
 * - `default` is never brought in, and a local export of the same name wins.
 * - A name that two stars resolve to different things is ambiguous, and left out. A package's star
 *   isn't considered.
 * - A star with `@nodocs` adds no names, but still counts toward ambiguity.
 *
 * A name that an emitted module's star also brings in is left to that star's `starExports` entry,
 * even when the two differ and JS would leave the name out. An entry can't exclude one name. When
 * that star is `@nodocs` it has no entry, and the name is recorded nowhere.
 *
 * The caller must check that the export table's symbol is the entry's `resolved`, so that a symbol
 * from another star isn't documented under this one.
 */
const collectMaterializedStars = (
	sourceFile: ts.SourceFile,
	localExports: ReadonlyArray<ts.Symbol>,
	currentFileName: string,
	checker: ts.TypeChecker,
	isExternalPath: (file: string) => boolean,
	isEmittedFile: IsEmittedFile
): Map<string, MaterializedStar> => {
	// every star's projected bindings, by name, with whether its target emits
	// and whether the statement is `@nodocs`
	interface Provider extends MaterializedStar {
		emitted: boolean;
		suppressed: boolean;
	}
	const providers = new Map<string, Array<Provider>>();
	let anyMaterialized = false;
	for (const statement of sourceFile.statements) {
		if (
			!ts.isExportDeclaration(statement) ||
			statement.exportClause ||
			!statement.moduleSpecifier ||
			!ts.isStringLiteral(statement.moduleSpecifier)
		) {
			continue;
		}
		const suppressed = !!parseComment(statement, sourceFile)?.nodocs;
		const moduleSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
		const targetFile = moduleSymbol && getPrimaryDeclarationFile(moduleSymbol);
		if (!moduleSymbol || !targetFile || isExternalPath(targetFile)) continue;
		const emitted = isEmittedFile(targetFile);
		if (!emitted && !suppressed) anyMaterialized = true;
		for (const projected of checker.getExportsOfModule(moduleSymbol)) {
			if (projected.name === 'default' || isSvelte2tsxGeneratedExport(projected.name)) continue;
			let list = providers.get(projected.name);
			if (!list) providers.set(projected.name, (list = []));
			list.push({
				statement,
				resolved: resolveAlias(projected, checker),
				emitted,
				suppressed
			});
		}
	}

	const materialized = new Map<string, MaterializedStar>();
	if (!anyMaterialized) return materialized;
	const shadowed = new Set<string>();
	for (const symbol of localExports) {
		if (isDeclaredInFile(symbol, currentFileName)) shadowed.add(symbol.name);
	}
	for (const [name, list] of providers) {
		if (shadowed.has(name)) continue;
		if (list.some((p) => p.emitted)) continue;
		if (list.some((p) => p.resolved !== list[0]!.resolved)) continue;
		const provider = list.find((p) => !p.suppressed);
		if (provider) {
			materialized.set(name, { statement: provider.statement, resolved: provider.resolved });
		}
	}
	return materialized;
};

/**
 * The left side of the first CommonJS export assignment in a JS file: `module.exports = …`,
 * or a property of it or of `exports`, in dot or bracket form.
 *
 * It is for a file with no module symbol. With an ES `import` or `export`, TypeScript reads these
 * assignments as ordinary code. So does this, when a top-level declaration of the file's own binds
 * the `exports` or `module` that the assignment starts from.
 *
 * It looks only at an assignment that is a top-level statement or a top-level variable's
 * initializer, alone, in parentheses, or as an operand of a comma expression. One in a block or a
 * function (as in a UMD wrapper) isn't found. Nor is `Object.defineProperty(exports, …)`. Of a
 * chain such as `exports = module.exports = …`, it is the first target that exports.
 */
const findCommonjsExport = (sourceFile: ts.SourceFile): ts.Expression | undefined => {
	if (!isJavaScriptNode(sourceFile)) return undefined;
	for (const statement of sourceFile.statements) {
		// a stack, last first, since a minifier's comma expression can nest too deep to recurse
		const pending = ts.isExpressionStatement(statement)
			? [statement.expression]
			: ts.isVariableStatement(statement)
				? statement.declarationList.declarations.map((d) => d.initializer).reverse()
				: [];
		while (pending.length > 0) {
			const next = pending.pop();
			const expression = next && unwrapParentheses(next);
			if (!expression || !ts.isBinaryExpression(expression)) continue;
			if (expression.operatorToken.kind === ts.SyntaxKind.CommaToken) {
				pending.push(expression.right, expression.left);
			} else if (expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
				const target = unwrapParentheses(expression.left);
				const root = commonjsExportRoot(target);
				if (root && !bindsTopLevelName(sourceFile, root)) return target;
				pending.push(expression.right);
			}
		}
	}
	return undefined;
};

const unwrapParentheses = (node: ts.Expression): ts.Expression => {
	let inner = node;
	while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
	return inner;
};

/**
 * Whether a top-level variable, function, or class of the file is named `target`, destructured
 * ones included. Imports aren't checked, since an `import` makes the file an ES module.
 */
const bindsTopLevelName = (sourceFile: ts.SourceFile, target: string): boolean => {
	const bindsName = (name: ts.BindingName): boolean =>
		ts.isIdentifier(name)
			? name.text === target
			: name.elements.some(
					(element) => !ts.isOmittedExpression(element) && bindsName(element.name)
				);
	return sourceFile.statements.some((statement) => {
		if (ts.isVariableStatement(statement)) {
			return statement.declarationList.declarations.some((d) => bindsName(d.name));
		}
		if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
			return statement.name?.text === target;
		}
		return false;
	});
};

/**
 * The name an export target starts from: `module` for `module.exports` or a property of it,
 * `exports` for a property of `exports`, in dot or bracket form. `undefined` for anything else.
 */
const commonjsExportRoot = (node: ts.Expression): 'exports' | 'module' | undefined => {
	if (isModuleExports(node)) return 'module';
	if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return undefined;
	const object = node.expression;
	if (isModuleExports(object)) return 'module';
	return ts.isIdentifier(object) && object.text === 'exports' ? 'exports' : undefined;
};

/** `module.exports` or `module['exports']`. */
const isModuleExports = (node: ts.Expression): boolean => {
	if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return false;
	if (!ts.isIdentifier(node.expression) || node.expression.text !== 'module') return false;
	return ts.isPropertyAccessExpression(node)
		? node.name.text === 'exports'
		: ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'exports';
};

/**
 * Analyze everything a TypeScript file exports. The fields of the result say how each kind of
 * re-export is recorded (see `ModuleExportsAnalysis`).
 *
 * A file that the checker doesn't read as a module has no exports. For CommonJS in such a JS file,
 * `findCommonjsExport` decides whether a `commonjs_unsupported` warning says so.
 *
 * An import that is exported again is read as a re-export, so
 * `import {foo as bar} from './x'; export {bar}` gives what `export {foo as bar} from './x'` does.
 * From a package it gives nothing.
 *
 * @param ctx - built from the same `options` (see `createExtractContext`), since this makes its own
 *   check for external paths from `options`, and the two must agree
 */
export const analyzeExports = (
	sourceFile: ts.SourceFile,
	ctx: ExtractContext,
	options: ModuleSourceOptions
): ModuleExportsAnalysis => {
	const { checker, diagnostics } = ctx;
	const declarations: Array<DeclarationAnalysis> = [];
	const reExports: Array<ReExportJsonInput> = [];
	const externalReExports: Array<ExternalReExportJsonInput> = [];

	// Externality by path, for the re-export arms and star extraction below.
	// Not the same axis as `isSource`: a project-local file can be gated from
	// output (`internal/` convention, user excludes) without being external —
	// its re-exports synthesize here instead of masquerading as
	// external-package facts.
	const isExternalPath = createIsExternalPath(options);

	// Extract star exports (export * from './module' / 'pkg')
	const { starExports, externalStarExports } = extractStarExports(
		sourceFile,
		ctx,
		options,
		isExternalPath
	);

	// Normalize virtual paths once (e.g., Foo.svelte.__svelte2tsx__.ts → Foo.svelte)
	// so re-export tracking matches real module paths
	const currentFileName = stripVirtualSuffix(sourceFile.fileName);

	// Extract module-level comment — skipped for svelte2tsx virtuals, where
	// hoisted instance-script comments would read as module comments;
	// `analyzeSvelteModule` extracts the `<script module>` comment from the
	// original source instead (and owns its `misplaced_tag` warnings)
	const isVirtual = currentFileName !== sourceFile.fileName;
	const moduleDoc = isVirtual ? undefined : extractModuleComment(sourceFile);

	warnModuleCommentTags(moduleDoc, currentFileName, diagnostics);

	// 1-based line of a node in this file. Virtual coordinates for Svelte
	// `<script module>` sources — remapped in `analyzeSvelteModule`.
	const lineOf = (node: ts.Node): number =>
		sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

	// `undefined` when the checker doesn't read the file as a module
	const symbol = checker.getSymbolAtLocation(sourceFile);
	const commonjsExport = symbol || isVirtual ? undefined : findCommonjsExport(sourceFile);
	if (commonjsExport) {
		diagnostics.push({
			kind: 'commonjs_unsupported',
			...getNodeLocation(commonjsExport),
			message: `CommonJS module (unsupported): \`${commonjsExport.getText(sourceFile)}\` and any other CommonJS exports document nothing`,
			severity: 'warning'
		});
	}
	if (symbol) {
		const exports = checker.getExportsOfModule(symbol);
		const materializedStars = collectMaterializedStars(
			sourceFile,
			exports,
			currentFileName,
			checker,
			isExternalPath,
			ctx.isEmittedFile
		);
		for (const exportSymbol of exports) {
			// a class's own `prototype`, which `module.exports = class {}` and `export =` bring in
			if (exportSymbol.flags & ts.SymbolFlags.Prototype) continue;
			// Check if this is an alias (potential re-export) using the Alias flag
			const isAlias = (exportSymbol.flags & ts.SymbolFlags.Alias) !== 0;
			// The star statement to treat this binding as a named re-export
			// of, when it arrives only through a star over a module that
			// emits nothing (see `collectMaterializedStars`).
			const materialized = isDeclaredInFile(exportSymbol, currentFileName)
				? undefined
				: materializedStars.get(exportSymbol.name);
			const star =
				materialized && materialized.resolved === resolveAlias(exportSymbol, checker)
					? materialized.statement
					: undefined;

			if (isAlias || star) {
				// Star-projected alias bindings: `export * from './b'` projects
				// b.ts's own re-export bindings into this module's export table,
				// sharing the foreign declaration node (an `ExportSpecifier` or,
				// for `export * as ns`, a `NamespaceExport`). Same encoding rule
				// as star-projected value symbols below — `starExports` is the
				// sole encoding; processing the binding here would publish
				// re-export edges for statements this module's source doesn't
				// contain and read the foreign statement's JSDoc as if local
				// (synthesizing duplicate declarations with mis-attributed docs).
				// Runs before namespace classification so star-projected
				// namespace bindings are silenced uniformly. The exception is a
				// star over a module that emits nothing: there is no
				// `starExports` entry to carry the binding, so it is processed
				// as the named re-export the star stands for, positioned at the
				// star statement and never reading a foreign statement's JSDoc
				// (`getLocalExportStatement` finds none in this file).
				if (!star && !isDeclaredInFile(exportSymbol, currentFileName)) continue;
				const starLine = star ? lineOf(star) : undefined;

				// A component the program has no virtual for (see
				// `virtuallessSvelteReExport`): nothing can be read off it, but
				// the statement still publishes a name, so its default documents
				// as a `partial` component and a namespace over it as a `partial`
				// namespace, in the shapes a valid component's re-exports take. A
				// missing file publishes nothing to document. A `<script module>`
				// name falls through to the arms below.
				const virtualless = star
					? undefined
					: virtuallessSvelteReExport(exportSymbol, ctx, isExternalPath);
				if (virtualless) {
					const { file, importedName, declaring } = virtualless;
					if (file === undefined) continue;
					if (importedName === 'default' || importedName === '*') {
						const localNode = exportSymbol.declarations![0] as ExportNode;
						const localStatement = exportStatementOf(localNode);
						const localTsdoc = parseComment(localStatement, sourceFile);
						const sourceLine = lineOf(localNode);
						const module = extractPath(file, options);
						const direct = declaring.file === currentFileName;
						// Through another module, a same-name re-export links to the
						// module that declares the name when it emits, like any chain;
						// the walk ends at the declaring hop, since what the checker
						// resolves past it turns on unrelated files
						const immediate = nextExportHop(exportSymbol, checker);
						let name = direct ? declaring.declaredName : exportSymbol.name;
						let link: string | undefined;
						if (!direct && immediate?.name === exportSymbol.name) {
							const canonicalDecl = walkSameNameCanonical(exportSymbol, checker, declaring.node)
								.declarations?.[0];
							const canonicalFile =
								canonicalDecl && stripVirtualSuffix(canonicalDecl.getSourceFile().fileName);
							if (canonicalFile === declaring.file) name = declaring.declaredName;
							if (
								canonicalFile &&
								canonicalFile !== currentFileName &&
								ctx.isEmittedFile(canonicalFile)
							) {
								link = canonicalFile;
							}
						}
						if (link && !localTsdoc?.nodocs) {
							const typeOnly =
								ts.isExportDeclaration(localStatement) &&
								(localStatement.isTypeOnly ||
									(ts.isExportSpecifier(localNode) && localNode.isTypeOnly));
							reExports.push({
								name,
								module: extractPath(link, options),
								...(typeOnly ? { typeOnly: true } : {}),
								sourceLine
							});
						}
						if (link && !localTsdoc) continue;
						const decl: DeclarationJsonBuild =
							importedName === '*'
								? {
										name,
										kind: 'namespace',
										module,
										partial: true,
										...(direct
											? {}
											: {
													aliasOf: {
														module: extractPath(declaring.file, options),
														name: declaring.declaredName
													}
												}),
										sourceLine
									}
								: {
										name,
										kind: 'component',
										partial: true,
										aliasOf: { module, name: getComponentName(file) },
										sourceLine
									};
						if (localTsdoc) applyToDeclaration(decl, localTsdoc);
						declarations.push({ declaration: decl, nodocs: !!localTsdoc?.nodocs });
						continue;
					}
				}

				// Namespace re-exports (`export * as ns from './x'` and re-exports
				// of such bindings) need special handling: their deeply-resolved
				// canonical is a module symbol, and `analyzeDeclaration` would fall
				// through to `kind: 'variable'` and produce a `typeof import("/abs/path")`
				// signature that leaks the publisher's filesystem path. Detection
				// goes by what the alias resolves to (`resolvesToModule`), which
				// is robust to arbitrary re-export chain depth (the immediate-alias
				// shape is fragile — intermediate hops are `ExportSpecifier` nodes,
				// not `NamespaceExport`).
				const nsClass = isAlias
					? classifyNamespaceReExport(
							exportSymbol,
							checker,
							currentFileName,
							options,
							isExternalPath,
							ctx.isEmittedFile,
							star !== undefined
						)
					: null;
				if (nsClass) {
					// None for a binding from a star, which takes the star's line, nor
					// for a merged symbol whose first declaration is in another file
					const local = getLocalExportStatement(exportSymbol, sourceFile);
					const localTsdoc = local ? parseComment(local.statement, sourceFile) : undefined;
					const nsSpecifierLine = local ? lineOf(local.node) : starLine;

					if (nsClass.kind === 'origination') {
						const decl: DeclarationJsonBuild = {
							name: exportSymbol.name,
							kind: 'namespace',
							module: nsClass.sourceModule,
							sourceLine: nsSpecifierLine
						};
						if (localTsdoc) {
							applyToDeclaration(decl, localTsdoc);
						}
						declarations.push({ declaration: decl, nodocs: !!localTsdoc?.nodocs });
					} else if (nsClass.kind === 'renamed') {
						const decl: DeclarationJsonBuild = {
							name: exportSymbol.name,
							kind: 'namespace',
							module: nsClass.sourceModule,
							aliasOf: {
								module: nsClass.namespaceDefiningFile,
								name: nsClass.canonicalName
							},
							// Synthesized alias — the line of the local export specifier
							// or the star, not the canonical's location
							sourceLine: nsSpecifierLine
						};
						if (localTsdoc) {
							applyToDeclaration(decl, localTsdoc);
						}
						declarations.push({ declaration: decl, nodocs: !!localTsdoc?.nodocs });
					} else {
						// Same-name re-export — link via alsoExportedFrom on the canonical.
						// When the local statement carries JSDoc or `@nodocs`, also synthesize a
						// `kind: 'namespace'` alias declaration so the local content
						// has somewhere to live (mirrors non-namespace same-name semantics
						// at the standard alias path). `@nodocs` suppresses both the
						// alias and the link. A *gated* canonical (project-local but
						// excluded from output) has no declaration to link, so the
						// alias synthesizes unconditionally and the edge is skipped —
						// this module owns the documentation.
						if (localTsdoc || nsClass.canonicalGated) {
							const decl: DeclarationJsonBuild = {
								name: exportSymbol.name,
								kind: 'namespace',
								module: nsClass.sourceModule,
								aliasOf: {
									module: nsClass.canonicalModule,
									name: exportSymbol.name
								},
								sourceLine: nsSpecifierLine
							};
							if (localTsdoc) {
								applyToDeclaration(decl, localTsdoc);
							}
							declarations.push({ declaration: decl, nodocs: !!localTsdoc?.nodocs });
						}
						if (!localTsdoc?.nodocs && !nsClass.canonicalGated) {
							reExports.push({
								name: exportSymbol.name,
								module: nsClass.canonicalModule,
								...((local ? isTypeOnlyLocalExport(local) : star?.isTypeOnly)
									? { typeOnly: true }
									: {}),
								...(nsSpecifierLine !== undefined ? { sourceLine: nsSpecifierLine } : {})
							});
						}
					}
					continue;
				}

				// This might be a re-export - use getAliasedSymbol to find the original
				// (a star-projected binding declared in its target is its own original)
				const aliasedSymbol = isAlias ? checker.getAliasedSymbol(exportSymbol) : exportSymbol;
				const originalSource = getPrimaryDeclarationSourceFile(aliasedSymbol);

				if (originalSource) {
					const originalFileName = stripVirtualSuffix(originalSource.fileName);

					// Check if this is a CROSS-FILE re-export (original in different file)
					if (originalFileName !== currentFileName) {
						// The local export statement, shared by the source, gated, and
						// external arms. JSDoc on `/** Doc */ export {...} from './x'`
						// lives on the ExportDeclaration, not on the canonical's
						// declaration in the foreign file.
						const local = getLocalExportStatement(exportSymbol, sourceFile);
						const specifierTypeOnly = local ? isTypeOnlyLocalExport(local) : !!star?.isTypeOnly;
						const specifierLine = local ? lineOf(local.node) : starLine;
						const localTsdoc = local ? parseComment(local.statement, sourceFile) : undefined;

						// Synthesize a full alias declaration under `publicName`
						// pointing at `module` and record it. Local JSDoc overrides the
						// canonical's (mirrors within-file branch semantics —
						// `applyToDeclaration` only overwrites fields the local tsdoc
						// actually populates, so canonical fields without a local
						// override are preserved).
						const pushSynthesizedAlias = (publicName: string, module: string): void => {
							const decl = synthesizeCrossFileAlias(
								publicName,
								aliasedSymbol,
								originalSource,
								module,
								specifierLine,
								ctx
							);
							if (localTsdoc) {
								applyToDeclaration(decl, localTsdoc);
							}
							declarations.push({ declaration: decl, nodocs: !!localTsdoc?.nodocs });
						};

						// Only link when the original's module is in the output; one
						// that emits nothing (gated, or a source file outside the
						// analyzed inputs) takes the synthesizing arm below
						if (ctx.isEmittedFile(originalFileName)) {
							const originalModule = extractPath(originalFileName, options);
							// Use the NEXT HOP (one export hop, through any import binding
							// — see `nextExportHop`) for rename detection so a same-name
							// re-export of an intermediate alias is not mistaken for a
							// rename relative to the deeply-resolved canonical (whose name
							// may differ from this hop's name).
							const immediateAlias = isAlias ? nextExportHop(exportSymbol, checker) : undefined;
							const immediateName = immediateAlias?.name ?? aliasedSymbol.name;
							const isRenamed = exportSymbol.name !== immediateName;

							if (isRenamed) {
								// Renamed re-export (`export {foo as bar}`, `export {default as
								// Foo} from './X.svelte'`) — synthesize the alias declaration.
								pushSynthesizedAlias(exportSymbol.name, originalModule);
							} else {
								// Same-name re-export — track for alsoExportedFrom on the
								// canonical-for-this-name. The walk lands on the deepest
								// same-named symbol so a same-name re-export of an intermediate
								// alias points at that alias's module, not the deeply-resolved
								// canonical (whose declaration uses the pre-rename name and
								// wouldn't match in `mergeReExports`).
								const canonical = walkSameNameCanonical(exportSymbol, checker);
								const canonicalSource = getPrimaryDeclarationSourceFile(canonical);
								const canonicalFile = canonicalSource
									? stripVirtualSuffix(canonicalSource.fileName)
									: originalFileName;
								// `export {default} from './x'` is a same-name re-export of the
								// default slot — re-keyed by component name for Svelte
								// canonicals so `mergeReExports` matches (see
								// `reExportPublicName`).
								const reExportName = reExportPublicName(
									exportSymbol.name,
									canonicalSource?.fileName,
									canonicalFile
								);

								// The walk canonical can be gated even though the deep
								// canonical is source — a chain through a gated *rename* hop
								// (`internal/helper.ts: export {y as x}` over a source
								// `base.ts`). No declaration exists under the walk canonical's
								// key, so link-only would drop the name entirely; synthesize
								// unconditionally like the gated arm below (mirrors the
								// namespace classifier's `canonicalGated`). `aliasOf` points at
								// the deep canonical — a real declaration.
								const canonicalGated =
									!isExternalPath(canonicalFile) && !ctx.isEmittedFile(canonicalFile);

								// Local JSDoc needs a declaration to live on, beside the `reExports`
								// edge below. `@nodocs` drops both
								if (localTsdoc || canonicalGated) {
									pushSynthesizedAlias(reExportName, originalModule);
								}

								if (
									!localTsdoc?.nodocs &&
									canonicalFile !== currentFileName &&
									ctx.isEmittedFile(canonicalFile)
								) {
									reExports.push({
										name: reExportName,
										module: extractPath(canonicalFile, options),
										...(specifierTypeOnly ? { typeOnly: true } : {}),
										...(specifierLine !== undefined ? { sourceLine: specifierLine } : {})
									});
								}
							}
							continue;
						}

						// Re-export whose canonical is project-local but emits no
						// module (the `internal/` convention, user excludes, a source
						// file outside the analyzed inputs): the statement publishes the
						// symbol *here*, and the canonical module emits nothing — so
						// this module owns the docs. A full
						// alias declaration is synthesized (same-name and renamed
						// alike; there is no canonical to link an `alsoExportedFrom`
						// edge to), inheriting the canonical's analyzed shape, with
						// `aliasOf` kept for provenance and canonical-identity dedupe
						// in `findDuplicates` — its `module` references a module
						// absent from output, a documented margin. A component
						// re-keys to its filename-derived name as in the source
						// arm; its `<script module>` names exported as `default`
						// don't.
						if (!isExternalPath(originalFileName)) {
							pushSynthesizedAlias(
								isDefaultExportOf(aliasedSymbol, originalSource, checker)
									? reExportPublicName(exportSymbol.name, originalSource.fileName, originalFileName)
									: exportSymbol.name,
								extractPath(originalFileName, options)
							);
							continue;
						}

						// Re-export from an external module. Direct forms
						// (`export {x} from 'pkg'`, `export * as ns from 'pkg'`) are
						// captured as externalReExports — but only when the statement's
						// *immediate* target is itself external: chains that reach a
						// package through another source module stay silent (that module
						// owns the entry), as do import-then-export forms (their
						// specifier lives on an import statement, and their immediate
						// alias is the local import binding). The gate is real
						// externality, not `!isSource` — a chain reaching a package
						// through a project-local *gated* module also stays silent
						// (nothing owns the entry, a documented margin) rather than
						// recording a relative path as a package specifier.
						const immediateExternal = isAlias
							? checker.getImmediateAliasedSymbol(exportSymbol)
							: undefined;
						const immediateExternalFile =
							immediateExternal && getPrimaryDeclarationFile(immediateExternal);
						if (!immediateExternalFile || !isExternalPath(immediateExternalFile)) continue;
						if (!local || !ts.isExportDeclaration(local.statement)) continue;
						if (!local.statement.moduleSpecifier) continue;
						if (!ts.isStringLiteral(local.statement.moduleSpecifier)) continue;
						if (localTsdoc?.nodocs) continue;
						const originalName = ts.isExportSpecifier(local.node)
							? local.node.propertyName?.text
							: undefined;
						externalReExports.push({
							name: exportSymbol.name,
							specifier: local.statement.moduleSpecifier.text,
							...(originalName !== undefined ? { originalName } : {}),
							...(specifierTypeOnly ? { typeOnly: true } : {}),
							sourceLine: specifierLine
						});
						continue;
					}
					// Within-file alias (export { x as y }) - fall through to normal analysis
				}
			}

			// A star-projected value has no Alias flag, and is skipped for the same
			// reason as a star-projected binding above. A materialized one was
			// handled by the arms above, or has nothing resolvable to describe.
			if (star || (!isAlias && !isDeclaredInFile(exportSymbol, currentFileName))) continue;

			// Normal export or within-file alias - declared in this file.
			// For within-file aliases (export { x } or export { x as y }), resolve to
			// the aliased symbol so that inferDeclarationKind sees the actual declaration
			// node (e.g., VariableDeclaration with ArrowFunction) instead of the ExportSpecifier.
			const symbolToAnalyze = isAlias ? checker.getAliasedSymbol(exportSymbol) : exportSymbol;
			const analysisResult = analyzeDeclaration(
				symbolToAnalyze,
				sourceFile,
				ctx,
				// the component svelte2tsx generates carries the HTML `@component`
				// comment, whose `@cssprop` tags are the component's
				!(
					isSvelteVirtualPath(sourceFile.fileName) &&
					(isSvelte2tsxGeneratedExport(exportSymbol.name) ||
						isSvelte2tsxGeneratedExport(symbolToAnalyze.name))
				)
			);
			const { declaration } = analysisResult;
			let { nodocs } = analysisResult;
			// Preserve the export name for within-file renames (export { x as y }).
			if (isAlias && declaration.name !== exportSymbol.name) {
				declaration.name = exportSymbol.name;
			}
			// For within-file aliases, check the export statement for JSDoc.
			// The aliased symbol's declaration (e.g., svelte2tsx-generated const) may lack JSDoc,
			// but the export statement (e.g., /** Doc */ export { greet }) may have it.
			if (isAlias) {
				const local = getLocalExportStatement(exportSymbol, sourceFile);
				const exportTsdoc = local ? parseComment(local.statement, sourceFile) : undefined;
				if (exportTsdoc) {
					applyToDeclaration(declaration, exportTsdoc);
					if (exportTsdoc.nodocs) {
						nodocs = true;
					}
				}
			}
			// Include all declarations with nodocs flag - consumer decides filtering policy
			declarations.push({ declaration, nodocs });
		}
	}

	// braced `@throws` types, resolved once the declarations are whole
	applyThrowsTypeInfo(
		declarations.map((analysis) => analysis.declaration),
		ctx
	);

	return {
		moduleDoc,
		declarations,
		reExports,
		starExports,
		externalReExports,
		externalStarExports
	};
};

/**
 * Analyze one symbol into a declaration, with its docs and types.
 *
 * When a variable and a type share a name, the type is documented, with the variable's doc comment
 * if it has none of its own, and a `@nodocs` on either one counts. A class or function wins over
 * the type merged with it (`selectDeclarationNode`). A symbol with no declaration gives a
 * `variable` with only a name.
 *
 * @param sourceFile - the file with the symbol's declaration
 * @param warnMisplacedCssprop - whether a `@cssprop` in its comment gives a `misplaced_tag`
 *   warning. Only the declaring module's own pass sets it, so that a re-export doesn't warn again
 */
export const analyzeDeclaration = (
	symbol: ts.Symbol,
	sourceFile: ts.SourceFile,
	ctx: ExtractContext,
	warnMisplacedCssprop = false
): DeclarationAnalysis => {
	const declNode = selectDeclarationNode(symbol);
	// Pass the symbol's name through verbatim. Default-slot symbols
	// (`export default ...`, `export {x as default}`) carry `symbol.name === 'default'`
	// — that's the actual export-object key in JS (`ns.default`,
	// `import {default as X}`), not a sentinel for "no name." Consumers that need
	// to render `import X from 'mod'` form branch on `name === 'default'`.
	const name = symbol.name;

	// Determine kind (fallback to 'variable' if no declaration node)
	const kind = declNode ? inferDeclarationKind(symbol, declNode) : 'variable';

	const result: DeclarationJsonBuild = {
		name,
		kind
	};

	if (!declNode) {
		return { declaration: result, nodocs: false };
	}

	// Extract TSDoc — `parseComment` filters `@module` blocks (handled by
	// `extractModuleComment`), so a first declaration under a module comment
	// keeps its own JSDoc
	let tsdoc = parseComment(declNode, sourceFile);
	let nodocs = tsdoc?.nodocs ?? false;
	// Merged value+type symbol with the type-space node selected: the schema
	// convention often documents the const, so fall back to the value
	// declaration's JSDoc when the selected node carries none. `@nodocs` on
	// either declaration suppresses.
	const mergedValueNode =
		symbol.valueDeclaration && symbol.valueDeclaration !== declNode
			? symbol.valueDeclaration
			: undefined;
	if (mergedValueNode) {
		const valueTsdoc = parseComment(mergedValueNode, sourceFile);
		if (valueTsdoc?.nodocs) nodocs = true;
		if ((!tsdoc || !hasDocContent(tsdoc)) && valueTsdoc && hasDocContent(valueTsdoc)) {
			tsdoc = valueTsdoc;
		}
	}
	applyToDeclaration(result, tsdoc);
	if (
		warnMisplacedCssprop &&
		(tsdoc?.cssProperties?.length || tsdoc?.cssPropertyProblems?.length)
	) {
		const loc = getNodeLocation(declNode);
		ctx.diagnostics.push({
			kind: 'misplaced_tag',
			file: loc.file,
			line: loc.line,
			column: loc.column,
			message: `@cssprop on "${name}" has no effect — it documents a Svelte component's CSS custom properties, in the component's doc comment`,
			severity: 'warning',
			tagName: 'cssprop',
			functionName: name
		});
	}

	// Extract source line — from the selected node, so a merged value+type
	// symbol points at its type-space declaration
	const start = declNode.getStart(sourceFile);
	const startPos = sourceFile.getLineAndCharacterOfPosition(start);
	result.sourceLine = startPos.line + 1;

	// Extract type-specific info
	if (result.kind === 'function') {
		extractFunctionInfo(declNode, symbol, result, tsdoc, ctx);
	} else if (result.kind === 'type' || result.kind === 'interface') {
		// A merged value+type symbol: the type meaning won the declaration slot,
		// but the name is also importable as a runtime value — mark it so
		// consumers (e.g. generateImport) don't render a type-only import
		if (mergedValueNode) result.mergedValue = true;
		extractTypeInfo(declNode, result, ctx);
		// the nodocs gate is explicit because extraction runs before the nodocs
		// filter in analyze-core — an excluded alias must not warn
		if (!nodocs && isTypeAliasLike(declNode)) {
			warnAliasLost(declNode, name, ctx);
		}
	} else if (result.kind === 'enum') {
		extractEnumInfo(declNode, result, ctx);
	} else if (result.kind === 'class') {
		extractClassInfo(declNode, result, ctx);
	} else if (result.kind === 'variable') {
		extractVariableInfo(declNode, symbol, result, ctx);
	}

	return { declaration: result, nodocs };
};

/**
 * The kinds of right-hand side that can lose an alias's name, which `warnAliasLost` requires.
 *
 * An indexed access or a conditional type loses it itself. A type query covers `typeof DEFAULTS`. A
 * reference covers `z.infer<typeof S>`, and `type A = B` where `B` is lost.
 *
 * The kind is read inside any parentheses. Any other kind stays quiet. `isAliasLostType` is also
 * true of a template literal type or `keyof`, but those print as text that says where they came
 * from.
 */
const ALIAS_LOST_RHS_KINDS: ReadonlySet<ts.SyntaxKind> = new Set([
	ts.SyntaxKind.IndexedAccessType,
	ts.SyntaxKind.ConditionalType,
	ts.SyntaxKind.TypeQuery,
	ts.SyntaxKind.TypeReference
]);

/**
 * Warn `alias_lost` for a type alias whose name the checker dropped, but only where the docs are
 * worse for it and nothing recovers the name. It stays quiet when:
 *
 * - there is no alias registry, since nothing then tells whether the name is recovered
 * - the right-hand side isn't of a kind that loses names (`ALIAS_LOST_RHS_KINDS`)
 * - the registry has the type, under this name or another alias's
 * - the type is a union of literals (what `z.enum` gives) or a brand, which read well expanded
 *
 * The caller skips `@nodocs` aliases. An alias warns once in an analysis (`warnedAliasLost`),
 * though each re-export analyzes it again.
 */
const warnAliasLost = (node: TypeAliasLike, name: string, ctx: ExtractContext): void => {
	const registry = ctx.aliasRegistry;
	if (!registry) return;
	if (registry.warnedAliasLost.has(node)) return;
	let rhs = typeAliasTypeNode(node);
	while (rhs && ts.isParenthesizedTypeNode(rhs)) rhs = rhs.type;
	if (!rhs || !ALIAS_LOST_RHS_KINDS.has(rhs.kind)) return;
	// The svelte2tsx-synthesized component alias (`<Name>__SvelteComponent_`,
	// alias-lost by construction for generic components) is not an author-side
	// type — the svelte layer filters it from declarations after the walk, so
	// the warning skips it too, mirroring the registry pre-pass's virtual skip.
	if (isSvelteVirtualPath(node.getSourceFile().fileName) && isSvelte2tsxGeneratedExport(name)) {
		return;
	}
	let type: ts.Type;
	try {
		type = ctx.checker.getTypeAtLocation(node);
	} catch {
		// extraction already diagnosed the failure (`type_extraction_failed`)
		return;
	}
	if (!isAliasLostType(type)) return;
	if (registry.byType.has(type)) return;
	if (isLiteralOnlyUnion(type) || isBrandLikeIntersection(type)) return;
	registry.warnedAliasLost.add(node);
	const loc = getNodeLocation(node);
	ctx.diagnostics.push({
		kind: 'alias_lost',
		file: loc.file,
		line: loc.line,
		column: loc.column,
		message: `Type alias "${name}" loses its name at use sites — the right-hand side resolves to a type the checker has no name for, so unannotated positions document its structure instead of the alias.`,
		severity: 'warning',
		aliasName: name
	});
};

/**
 * The parsed module comment of a file: the first doc comment that `hasModuleTag`
 * accepts, at the top of the file or before a top-level statement. One after the last statement
 * isn't found.
 *
 * `toModuleDocFields` picks out the fields that `ModuleJson` has, and `warnModuleCommentTags` warns
 * about the tags that it drops.
 *
 * @returns `undefined` when there is none, or it has no text and no tag that parsing keeps
 * @internal
 */
export const extractModuleComment = (sourceFile: ts.SourceFile): TsdocParsedComment | undefined => {
	const fullText = sourceFile.getFullText();

	// Collect all JSDoc comments in the file
	const allComments: Array<{ pos: number; end: number }> = [];

	// Check for comments at the start of the file (before any statements)
	const leadingComments = ts.getLeadingCommentRanges(fullText, 0);
	if (leadingComments?.length) {
		allComments.push(...leadingComments);
	}

	// Check for comments before each statement
	for (const statement of sourceFile.statements) {
		const comments = ts.getLeadingCommentRanges(fullText, statement.getFullStart());
		if (comments?.length) {
			allComments.push(...comments);
		}
	}

	// Find the first comment with `@module` tag
	for (const comment of allComments) {
		const commentText = fullText.substring(comment.pos, comment.end);
		if (!commentText.trimStart().startsWith('/**')) continue;

		// Clean the comment first, then check for the tag at the start of a line
		const cleaned = cleanComment(commentText);
		if (cleaned && hasModuleTag(cleaned)) return parseModuleComment(cleaned);
	}

	return undefined;
};

/**
 * Warn `misplaced_tag` once for each kind of tag in a module comment that only describes a
 * declaration, such as `@param` or `@nodocs`. `toModuleDocFields` drops those, so they do nothing.
 * A tag that parsing already dropped, such as an unknown one or a bare `@returns`, gives no
 * warning.
 *
 * @param diagnosticFile - the file's absolute path. A `ModuleJson.path` would reach the output as
 *   it is, though `Diagnostic.file` is relative to the project root
 * @internal
 */
export const warnModuleCommentTags = (
	moduleDoc: TsdocParsedComment | undefined,
	diagnosticFile: string,
	diagnostics: Array<Diagnostic>
): void => {
	if (!moduleDoc) return;
	for (const tagName of collectDeclarationOnlyTags(moduleDoc)) {
		diagnostics.push({
			kind: 'misplaced_tag',
			file: diagnosticFile,
			message:
				tagName === 'nodocs'
					? '@nodocs in a module comment has no effect — it applies to declarations and export statements; to omit a module from analysis, use exclude patterns'
					: tagName === 'cssprop'
						? "@cssprop in a module comment has no effect — it documents a Svelte component's CSS custom properties, in the component's doc comment"
						: `@${tagName} in a module comment has no effect — it documents a declaration, not a module`,
			severity: 'warning',
			tagName
		});
	}
};

/** The tags in a parsed module comment that only describe a declaration, each once. */
const collectDeclarationOnlyTags = (
	tsdoc: TsdocParsedComment
): Array<MisplacedTagDiagnostic['tagName']> => {
	const found: Array<MisplacedTagDiagnostic['tagName']> = [];
	if (Object.keys(tsdoc.params).length > 0) found.push('param');
	if (tsdoc.returns !== undefined) found.push('returns');
	if (tsdoc.mutates && Object.keys(tsdoc.mutates).length > 0) found.push('mutates');
	if (tsdoc.throws?.length) found.push('throws');
	if (tsdoc.defaultValue !== undefined) found.push('default');
	if (tsdoc.nodocs) found.push('nodocs');
	if (tsdoc.cssProperties?.length || tsdoc.cssPropertyProblems?.length) found.push('cssprop');
	return found;
};

/**
 * Find what a file re-exports whole with `export * from`: project files as their `ModuleJson.path`,
 * and packages as written. Each is listed once, in source order.
 *
 * Left out are:
 *
 * - a project file that emits no module (see `collectMaterializedStars` for its names)
 * - a specifier that doesn't resolve
 * - a statement with `@nodocs`
 *
 * A relative `.svelte` specifier with no virtual is read by its path, for the reason that
 * `virtuallessSvelteReExport` gives. It is listed when the file emits a module, which is then the
 * `partial` one of a failed transform.
 */
const extractStarExports = (
	sourceFile: ts.SourceFile,
	ctx: ExtractContext,
	options: ModuleSourceOptions,
	isExternalPath: (file: string) => boolean
): { starExports: Array<string>; externalStarExports: Array<string> } => {
	const { checker, isEmittedFile } = ctx;
	const currentFileName = stripVirtualSuffix(sourceFile.fileName);
	const starExports: Array<string> = [];
	const externalStarExports: Array<string> = [];

	for (const statement of sourceFile.statements) {
		if (
			ts.isExportDeclaration(statement) &&
			!statement.exportClause && // No exportClause means `export *`
			statement.moduleSpecifier &&
			ts.isStringLiteral(statement.moduleSpecifier)
		) {
			if (parseComment(statement, sourceFile)?.nodocs) continue;
			const svelteFile = relativeSvelteSpecifierFile(statement.moduleSpecifier, currentFileName);
			if (svelteFile !== undefined) {
				const status = ctx.svelteFileStatus(svelteFile);
				if (status !== 'virtual') {
					if (
						status === 'virtualless' &&
						!isExternalPath(svelteFile) &&
						ctx.isEmittedFile(svelteFile)
					) {
						const path = extractPath(svelteFile, options);
						if (!starExports.includes(path)) starExports.push(path);
					}
					continue;
				}
			}
			// Use the type checker to resolve the module - it has already resolved all imports
			// during program creation, so this leverages TypeScript's full module resolution
			const moduleSymbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
			// Virtual paths for Svelte files are normalized by getPrimaryDeclarationFile
			const resolvedPath = moduleSymbol && getPrimaryDeclarationFile(moduleSymbol);
			if (resolvedPath) {
				if (!isExternalPath(resolvedPath)) {
					if (isEmittedFile(resolvedPath)) {
						const path = extractPath(resolvedPath, options);
						if (!starExports.includes(path)) starExports.push(path);
					}
				} else {
					// External package — record the specifier as written
					const specifier = statement.moduleSpecifier.text;
					if (!externalStarExports.includes(specifier)) externalStarExports.push(specifier);
				}
			}
			// If the module couldn't be resolved (missing package, typo), skip it
		}
	}

	return { starExports, externalStarExports };
};
