/**
 * Builds the `AliasRegistry`: the exported type aliases whose names TypeScript drops, such as
 * `type Foo = z.infer<typeof S>`, each keyed by the type it stands for. The `TypeJson` builder
 * looks up a type that has no name there, so that it documents as `Foo` and not as its structure.
 *
 * It's built before any declaration is extracted, once for each analysis, and dropped after. The
 * keys are the checker's type objects, which mean nothing to another program.
 *
 * `analyzeCore` does this itself. A direct caller of `analyzeModule` or `analyzeSvelteModule` that
 * passes no registry recovers a name only where an annotation writes it.
 *
 * @see `typescript-extract-type-json.ts` for the registry's types, and for when a name is taken
 *   from it (`recoveredReference`)
 *
 * @internal
 * @module
 */

import ts from 'typescript';

import { compareStrings } from './postprocess.ts';
import { isSvelte2tsxGeneratedExport, isSvelteVirtualPath, stripVirtualSuffix } from './source.ts';
import { parseComment } from './tsdoc.ts';
import {
	getLocalExportStatement,
	isDeclaredInFile,
	isStrayComponentTypedef,
	selectDeclarationNode
} from './typescript-extract-shared.ts';
import {
	isAliasLostType,
	isRenamedBrand,
	isTypeAliasLike,
	namedSymbolName,
	linkableAliasSymbol,
	typeAliasTypeParameters,
	unionMemberSetKey,
	type AliasRegistry,
	type AliasRegistryEntry
} from './typescript-extract-type-json.ts';

/** An emitted module whose aliases can register. */
export interface AliasRegistrySource {
	/** The program's file. For a Svelte module it's the svelte2tsx virtual. */
	sourceFile: ts.SourceFile;
	/**
	 * The module's `ModuleJson.path`, exactly. It becomes the `module` of every reference recovered
	 * to one of its aliases, and nothing rewrites it later, so any other path would reach the
	 * output.
	 */
	modulePath: string;
}

/**
 * How deep `containsAnonymousComponent` looks into nested unions, tuples, arrays, and type
 * arguments. An alias whose anonymous part is deeper than this doesn't register, and `alias_lost`
 * reports it.
 */
const MAX_GATE_WALK_DEPTH = 10;

/**
 * Whether a type is safe and worth registering: it is, or is composed of, an object, function, or
 * mapped shape with no name.
 *
 * **Safe**, because the registry matches by identity. Each place that writes an object type makes a
 * type object of its own, and so does a union or tuple that contains one, so a match has the same
 * origin. A type made only of shared parts is itself shared: every `string | number` in the project
 * is one object, and so is every `string[]`. Registering one would put the alias's name on all of
 * them.
 *
 * **Worth it**, because a composition of named types, such as `User | null`, already reads well. So
 * the walk doesn't look inside a part with a name, except at its type arguments.
 *
 * "No name" is `namedSymbolName`'s rule, not `ObjectFlags.Anonymous`. The type that a schema
 * library infers can be an instantiated mapped type, which doesn't have that flag.
 */
const containsAnonymousComponent = (
	type: ts.Type,
	checker: ts.TypeChecker,
	seen: Set<ts.Type>,
	depth: number
): boolean => {
	if (depth > MAX_GATE_WALK_DEPTH) return false;
	if (seen.has(type)) return false;
	seen.add(type);
	// an aliased component prints by its alias name — readable, stop (a
	// svelte2tsx-generated alias doesn't count: its name is a dead lookup key)
	if (linkableAliasSymbol(type) !== undefined) return false;
	if (type.isUnion() || type.isIntersection()) {
		return type.types.some((t) => containsAnonymousComponent(t, checker, seen, depth + 1));
	}
	if (!(type.flags & ts.TypeFlags.Object)) return false;
	// tuples carry no symbol of their own — they are containers here, not the
	// anonymous component (a labeled primitive tuple stays unregistered), and
	// arrays print their element inline, so both recurse
	if (checker.isTupleType(type) || checker.isArrayType(type)) {
		return checker
			.getTypeArguments(type as ts.TypeReference)
			.some((t) => containsAnonymousComponent(t, checker, seen, depth + 1));
	}
	if (namedSymbolName(type) === undefined) return true;
	// a named instantiation prints `Name<args>` with the args expanded inline —
	// recurse them; a plain named type (interface/class/enum) prints its name
	if ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference) {
		return checker
			.getTypeArguments(type as ts.TypeReference)
			.some((t) => containsAnonymousComponent(t, checker, seen, depth + 1));
	}
	return false;
};

const hasNodocs = (node: ts.Node): boolean =>
	parseComment(node, node.getSourceFile())?.nodocs === true;

/**
 * Whether `next` replaces `incumbent` as the one name for their type (see `buildAliasRegistry`).
 */
const winsTieBreak = (next: AliasRegistryEntry, incumbent: AliasRegistryEntry): boolean => {
	const byName = compareStrings(next.name, incumbent.name);
	if (byName !== 0) return byName < 0;
	return compareStrings(next.module, incumbent.module) < 0;
};

/**
 * Build the alias registry for one analysis. It is valid only for types from `checker`.
 *
 * An export of a source registers when it is:
 *
 * - a type alias (`isTypeAliasLike`), including one whose name also has a value
 * - declared in the same file. A re-exported alias registers from its own module, or not at all
 *   when the output leaves that module out, since a reference would have nothing to link to.
 * - not generic. A generic alias's own type is never the type at a use site, where its parameters
 *   are filled in.
 * - without `@nodocs`, on the alias, on the value it's merged with, and on a local
 *   `export {…}` statement
 * - lost: the checker dropped its name (`isAliasLostType`), and the type is safe to match by
 *   identity (`containsAnonymousComponent`). A brand that prints under its generic's name
 *   (`isRenamedBrand`) also registers, and needs neither.
 *
 * In a Svelte virtual, the names that svelte2tsx generates and typedefs from an HTML comment
 * (`isStrayComponentTypedef`) are skipped.
 *
 * When several aliases stand for one type, the first by name wins, then the first by module path
 * (`compareStrings`). So the type has one name everywhere, whatever the order of `sources`.
 */
export const buildAliasRegistry = (
	sources: ReadonlyArray<AliasRegistrySource>,
	checker: ts.TypeChecker
): AliasRegistry => {
	const byType = new Map<ts.Type, AliasRegistryEntry>();

	for (const { sourceFile, modulePath } of sources) {
		const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
		if (!moduleSymbol) continue;
		const isVirtual = isSvelteVirtualPath(sourceFile.fileName);
		const currentFileName = stripVirtualSuffix(sourceFile.fileName);

		for (const exportSymbol of checker.getExportsOfModule(moduleSymbol)) {
			const name = exportSymbol.name;
			if (
				isVirtual &&
				(isSvelte2tsxGeneratedExport(name) || isStrayComponentTypedef(exportSymbol))
			) {
				continue;
			}
			if (!isDeclaredInFile(exportSymbol, currentFileName)) continue;

			let resolved = exportSymbol;
			if (exportSymbol.flags & ts.SymbolFlags.Alias) {
				// a local export clause can carry statement-level @nodocs — the
				// declaration is excluded from docs, so its name must not register
				const local = getLocalExportStatement(exportSymbol, sourceFile);
				if (local && hasNodocs(local.statement)) continue;
				try {
					resolved = checker.getAliasedSymbol(exportSymbol);
				} catch {
					continue;
				}
			}

			const declNode = selectDeclarationNode(resolved);
			if (!declNode || !isTypeAliasLike(declNode)) continue;
			// canonical declared elsewhere: its own module's walk registers it (or
			// deliberately doesn't, when that module is gated from output)
			if (stripVirtualSuffix(declNode.getSourceFile().fileName) !== currentFileName) continue;
			if (typeAliasTypeParameters(declNode).length) continue;
			if (hasNodocs(declNode)) continue;
			// merged value+type pair: @nodocs on either declaration suppresses,
			// matching analyzeDeclaration's rule
			const valueNode = resolved.valueDeclaration;
			if (valueNode && valueNode !== declNode && hasNodocs(valueNode)) continue;

			let type: ts.Type;
			try {
				type = checker.getTypeAtLocation(declNode);
			} catch {
				continue;
			}
			// a renamed brand registers ungated: its identity is the generic's
			// instantiation for exactly this brand name, never an interned shape
			if (!isRenamedBrand(type, name)) {
				if (!isAliasLostType(type)) continue;
				if (!containsAnonymousComponent(type, checker, new Set(), 0)) continue;
			}

			const entry: AliasRegistryEntry = { name, module: modulePath };
			const incumbent = byType.get(type);
			if (!incumbent || winsTieBreak(entry, incumbent)) byType.set(type, entry);
		}
	}

	// side index off the settled winners, unions only — see
	// `AliasRegistry.byMemberSet` for what it recovers
	const byMemberSet = new Map<string, AliasRegistryEntry>();
	for (const [type, entry] of byType) {
		if (!type.isUnion()) continue;
		const key = unionMemberSetKey(type);
		if (key !== undefined) byMemberSet.set(key, entry);
	}

	return { byType, byMemberSet, warnedAliasLost: new Set() };
};
