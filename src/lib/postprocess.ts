/**
 * The passes over analyzed modules as a set: linking re-exports, filling component aliases, finding
 * duplicate names, sorting, and resolving what a module exports.
 *
 * Every function is pure. One that changes a module or declaration returns a copy, and what it
 * leaves alone is the same object as in the input.
 *
 * An analysis already runs the linking passes on its output. Call them for a list of modules that
 * you put together or edit yourself.
 *
 * @see `analyze-core.ts` for where an analysis runs them
 *
 * @module
 */

import type { ComponentDeclarationJson, DeclarationJson, ModuleJson } from './types.ts';
import type { SourceFileInfo } from './source.ts';
import { toPosixPath } from './paths.ts';

/** Convert every entry with `toPosixPath`. Returns `arr` itself when none changed. */
const posixifyArray = (
	arr: ReadonlyArray<string> | undefined
): ReadonlyArray<string> | undefined => {
	if (!arr) return arr;
	let changed: Array<string> | null = null;
	for (let i = 0; i < arr.length; i++) {
		const p = toPosixPath(arr[i]!);
		if (p !== arr[i]) {
			if (!changed) changed = arr.slice();
			changed[i] = p;
		}
	}
	return changed ?? arr;
};

/**
 * Map `fn` over a module's declarations. Returns `mod` itself when `fn` returned each unchanged.
 */
const mapModuleDeclarations = (
	mod: ModuleJson,
	fn: (declaration: DeclarationJson) => DeclarationJson
): ModuleJson => {
	let changed = false;
	const declarations = mod.declarations.map((declaration) => {
		const next = fn(declaration);
		if (next !== declaration) changed = true;
		return next;
	});
	return changed ? { ...mod, declarations } : mod;
};

/** One of the declarations that share a name. */
export interface DuplicateDeclaration {
	declaration: DeclarationJson;
	/** The `ModuleJson.path` of the module that the declaration is in. */
	module: string;
}

/**
 * Every declaration by its module and name, for following `aliasOf`. A key is the module path, a
 * newline, and the name.
 *
 * A Svelte file's own component is apart, since it can share its key with a `<script module>` export,
 * which can itself be another component's alias.
 */
interface DeclarationIndex {
	components: Map<string, DeclarationJson>;
	others: Map<string, DeclarationJson>;
}

const buildDeclarationIndex = (modules: Array<ModuleJson>): DeclarationIndex => {
	const index: DeclarationIndex = { components: new Map(), others: new Map() };
	for (const mod of modules) {
		for (const declaration of mod.declarations) {
			const isOwnComponent = declaration.kind === 'component' && !declaration.aliasOf;
			const byKey = isOwnComponent ? index.components : index.others;
			byKey.set(`${mod.path}\n${declaration.name}`, declaration);
		}
	}
	return index;
};

/**
 * What a declaration is, once its `aliasOf` chain is followed. A chain can be longer than one step,
 * when a module re-exports another's rename.
 *
 * It is the last declaration, compared as an object, so two declarations with the same module and
 * name stay distinct. When the chain leaves `modules` it's a key for the missing one, so two aliases
 * of it still compare equal. A cycle, which only malformed input has, also ends in a key.
 *
 * A component's alias leads only to a file's own component, and any other alias only to another export,
 * since the two can share a name in one file and either can be missing.
 */
const resolveCanonicalIdentity = (
	index: DeclarationIndex,
	declaration: DeclarationJson
): DeclarationJson | string => {
	let current = declaration;
	const visited = new Set([declaration]);
	while (current.aliasOf) {
		const nextKey = `${current.aliasOf.module}\n${current.aliasOf.name}`;
		const isComponent = current.kind === 'component';
		const next = (isComponent ? index.components : index.others).get(nextKey);
		if (!next || visited.has(next)) return isComponent ? `${nextKey}\ncomponent` : nextKey;
		visited.add(next);
		current = next;
	}
	return current;
};

/**
 * The names that more than one thing is declared under, across all modules, each with every
 * declaration of that name.
 *
 * An alias and what it re-exports are one thing, and so are two aliases of the same declaration, so
 * neither makes a duplicate. But when a name is duplicated, its aliases are listed too. The name
 * `'default'` is skipped, since every module can have its own.
 *
 * An analysis runs this only with `onDuplicates`.
 *
 * @example
 * ```ts
 * const duplicates = findDuplicates(modules);
 * duplicates.get('parse'); // => [{declaration, module: 'a.ts'}, {declaration, module: 'b.ts'}]
 * ```
 */
export const findDuplicates = (
	modules: Array<ModuleJson>
): Map<string, Array<DuplicateDeclaration>> => {
	const index = buildDeclarationIndex(modules);

	// Collect declaration names with their canonical identities. The default
	// slot is module-scoped per the JS spec — every module can have its own
	// `'default'` and they don't collide — so skip `name === 'default'`
	// entries from this flat-namespace check.
	const allOccurrences: Map<
		string,
		Array<DuplicateDeclaration & { canonical: DeclarationJson | string }>
	> = new Map();
	for (const mod of modules) {
		for (const declaration of mod.declarations) {
			if (declaration.name === 'default') continue;
			if (!allOccurrences.has(declaration.name)) {
				allOccurrences.set(declaration.name, []);
			}
			allOccurrences.get(declaration.name)!.push({
				declaration,
				module: mod.path,
				canonical: resolveCanonicalIdentity(index, declaration)
			});
		}
	}

	// A name is duplicated only when its occurrences span >1 canonical identity
	const duplicates: Map<string, Array<DuplicateDeclaration>> = new Map();
	for (const [name, occurrences] of allOccurrences) {
		const identities = new Set(occurrences.map((o) => o.canonical));
		if (identities.size > 1) {
			duplicates.set(
				name,
				occurrences.map(({ declaration, module }) => ({ declaration, module }))
			);
		}
	}

	return duplicates;
};

/**
 * The comparator for every alphabetical order in the output. It ignores case, then orders strings
 * that differ only in case by code unit, so only equal strings compare equal.
 *
 * Use it, and not `localeCompare`, whose order depends on the machine's locale, or a bare `sort`,
 * which puts every uppercase letter before every lowercase one.
 */
export const compareStrings = (a: string, b: string): number => {
	const af = a.toLowerCase();
	const bf = b.toLowerCase();
	if (af < bf) return -1;
	if (af > bf) return 1;
	return a < b ? -1 : a > b ? 1 : 0;
};

/** The modules sorted by path (`compareStrings`), as a new array. */
export const sortModules = (modules: Array<ModuleJson>): Array<ModuleJson> => {
	return modules.slice().sort((a, b) => compareStrings(a.path, b.path));
};

/**
 * Fill each declaration's `alsoExportedFrom` from the modules' `reExports`, which hold the same
 * edges from the other side. An edge to a module or declaration that isn't in `modules` is skipped.
 *
 * Entries already there are kept, and the result is sorted without repeats, so running this again
 * changes nothing.
 *
 * @param modules - parsed modules. Pass serialized output through `parseAnalyzeResult` first, since
 *   it leaves out empty arrays
 *
 * @example
 * ```ts
 * // index.ts has: export {foo} from './helpers.ts'
 * const merged = mergeReExports(modules);
 * // the declaration of `foo` in helpers.ts now has alsoExportedFrom: ['index.ts']
 * ```
 */
export const mergeReExports = (modules: Array<ModuleJson>): Array<ModuleJson> => {
	// Group edges by `(canonical module, name)`. The default slot keys as
	// `'default'` like any other name — each module owns its own default slot,
	// so the per-module map prevents cross-module collisions naturally.
	const reExportMap: Map<string, Map<string, Array<string>>> = new Map();

	for (const mod of modules) {
		for (const { name, module: originalModule } of mod.reExports) {
			if (!reExportMap.has(originalModule)) {
				reExportMap.set(originalModule, new Map());
			}
			const moduleMap = reExportMap.get(originalModule)!;
			if (!moduleMap.has(name)) {
				moduleMap.set(name, []);
			}
			moduleMap.get(name)!.push(mod.path);
		}
	}

	// Merge into copies of the canonical declarations; untouched declarations
	// and modules keep their identity
	return modules.map((mod) => {
		const moduleReExports = reExportMap.get(mod.path);
		if (!moduleReExports) return mod;

		return mapModuleDeclarations(mod, (declaration) => {
			const reExporters = moduleReExports.get(declaration.name);
			if (!reExporters?.length) return declaration;
			// Union with existing entries, dedupe, sort — keeps the merge
			// idempotent by content when re-run on already-merged output
			const merged = new Set(declaration.alsoExportedFrom);
			for (const reExporter of reExporters) merged.add(reExporter);
			// The set is seeded from the existing entries, so equal size means
			// no new back-link — keep the original object
			if (merged.size === declaration.alsoExportedFrom.length) return declaration;
			return { ...declaration, alsoExportedFrom: Array.from(merged).sort(compareStrings) };
		});
	});
};

/**
 * Fill each re-exported component's alias, such as `Foo` for
 * `export {default as Foo} from './X.svelte'`, from the component it points at.
 *
 * What describes the component itself (its props, generics, custom properties, and the like) is
 * replaced. The doc fields are filled only where the alias has none, so a comment on the re-export
 * statement wins. An alias whose component isn't found stays as it is.
 *
 * An analysis needs this pass because a module can be analyzed before the component that it
 * re-exports.
 *
 * @param modules - parsed modules (see `mergeReExports`)
 * @param contextModules - modules to look components up in that aren't returned, for components
 *   that the output leaves out, such as those in `internal/`. `modules` wins when both have a path
 */
export const resolveComponentAliases = (
	modules: Array<ModuleJson>,
	contextModules: ReadonlyArray<ModuleJson> = []
): Array<ModuleJson> => {
	// Build {modulePath → {componentName → ComponentDeclarationJson}} for canonical lookups
	const canonicalByModule = new Map<string, Map<string, ComponentDeclarationJson>>();
	for (const mod of [...contextModules, ...modules]) {
		for (const decl of mod.declarations) {
			if (decl.kind !== 'component' || decl.aliasOf) continue;
			let perModule = canonicalByModule.get(mod.path);
			if (!perModule) {
				perModule = new Map();
				canonicalByModule.set(mod.path, perModule);
			}
			perModule.set(decl.name, decl);
		}
	}

	return modules.map((mod) =>
		mapModuleDeclarations(mod, (decl) => {
			if (decl.kind !== 'component' || !decl.aliasOf) return decl;
			const canonical = canonicalByModule.get(decl.aliasOf.module)?.get(decl.aliasOf.name);
			if (!canonical) return decl;
			// `filled` is freshly created — assigning below mutates the copy, not the input
			const filled: ComponentDeclarationJson = {
				...decl,
				props: canonical.props,
				acceptsChildren: canonical.acceptsChildren,
				cssCustomProperties: canonical.cssCustomProperties,
				externalTypes: canonical.externalTypes,
				genericParams: canonical.genericParams
			};
			if (canonical.lang !== undefined) filled.lang = canonical.lang;
			if (canonical.docComment !== undefined && decl.docComment === undefined) {
				filled.docComment = canonical.docComment;
			}
			if (canonical.typeSignature !== undefined && decl.typeSignature === undefined) {
				filled.typeSignature = canonical.typeSignature;
			}
			if (canonical.examples.length > 0 && decl.examples.length === 0) {
				filled.examples = canonical.examples;
			}
			if (canonical.seeAlso.length > 0 && decl.seeAlso.length === 0) {
				filled.seeAlso = canonical.seeAlso;
			}
			if (canonical.throws.length > 0 && decl.throws.length === 0) {
				filled.throws = canonical.throws;
			}
			if (canonical.deprecatedMessage !== undefined && decl.deprecatedMessage === undefined) {
				filled.deprecatedMessage = canonical.deprecatedMessage;
			}
			if (canonical.internalMessage !== undefined && decl.internalMessage === undefined) {
				filled.internalMessage = canonical.internalMessage;
			}
			if (canonical.since !== undefined && decl.since === undefined) {
				filled.since = canonical.since;
			}
			if (canonical.mutates !== undefined && decl.mutates === undefined) {
				filled.mutates = canonical.mutates;
			}
			if (canonical.partial) filled.partial = true;
			return filled;
		})
	);
};

/**
 * Add `dependents` to each file: the ids of the files that have it in their `dependencies`, sorted
 * (`compareStrings`). A file that nothing depends on gets no `dependents`, and a dependency that
 * isn't in `files` is ignored.
 *
 * Paths are compared, and returned, with forward slashes.
 *
 * @example
 * ```ts
 * computeDependents([
 *   {id: '/a.ts', content: '', dependencies: ['/b.ts']},
 *   {id: '/b.ts', content: ''},
 * ]);
 * // => the second file now has dependents: ['/a.ts']
 * ```
 */
export const computeDependents = (
	files: ReadonlyArray<SourceFileInfo>
): Array<SourceFileInfo & { dependents?: ReadonlyArray<string> }> => {
	// Posixify ids and dependency lists at the boundary so a power user
	// supplying a hand-built `SourceFileInfo[]` with mixed-shape paths still
	// gets correct lookup behavior. Identity-preserving when no normalization
	// is needed (session callers, who already pass POSIX): both arrays and the
	// outer `SourceFileInfo` flow through `===`-equal.
	const posixFiles = files.map((file) => {
		const posixId = toPosixPath(file.id);
		const posixDeps = posixifyArray(file.dependencies);
		if (posixId === file.id && posixDeps === file.dependencies) {
			return file;
		}
		return {
			...file,
			id: posixId,
			dependencies: posixDeps
		};
	});

	// Build a map of file id -> dependents (computed from dependencies)
	const computedDependents: Map<string, Set<string>> = new Map();

	// Initialize all files in the map
	for (const file of posixFiles) {
		computedDependents.set(file.id, new Set());
	}

	// Compute dependents from dependencies
	for (const file of posixFiles) {
		if (!file.dependencies) continue;
		for (const depId of file.dependencies) {
			// Only add if the dependency is in our file set
			if (computedDependents.has(depId)) {
				computedDependents.get(depId)!.add(file.id);
			}
		}
	}

	// Attach computed dependents to each file. Dependents are derived from
	// forward edges in the owned set, not from caller input — the public
	// `SourceFileInfo` carries no `dependents` field.
	return posixFiles.map((file) => {
		const computed = computedDependents.get(file.id);
		if (!computed || computed.size === 0) {
			// No computed dependents, return as-is
			return file;
		}

		// Sort for deterministic output
		const dependents = Array.from(computed).sort(compareStrings);

		return {
			...file,
			dependents
		};
	});
};

/** One name that a module exports (see `resolveExportSurface`). */
export interface ExportSurfaceEntry {
	/**
	 * The exported name. The component of a Svelte file has its file's name, not `'default'`, as in
	 * the rest of the output.
	 */
	name: string;
	/**
	 * How the module comes to export the name:
	 *
	 * - `'declaration'`: it has a declaration of that name, which can be an alias (`aliasOf`)
	 * - `'reExport'`: a same-name re-export (`ModuleJson.reExports`)
	 * - `'external'`: a re-export straight from a package (`ModuleJson.externalReExports`)
	 * - `'star'`: `export * from` another module, whichever way that one exports it
	 */
	via: 'declaration' | 'reExport' | 'external' | 'star';
	/**
	 * The `ModuleJson.path` of the module that `declaration` is in. For an alias that is the module
	 * with the alias, and `declaration.aliasOf` leads on to the original. Absent for a name from a
	 * package.
	 */
	module?: string;
	/**
	 * The declaration behind the name. Absent for a name from a package, and when `module` or its
	 * declaration isn't in the output, as with a `@nodocs` one.
	 */
	declaration?: DeclarationJson;
	/** For a name from a package, the specifier as written. */
	specifier?: string;
	/** For a name from a package, its name there when the re-export renames it. */
	originalName?: string;
	/**
	 * `true` for a type-only re-export, which exports nothing at runtime. Only one that
	 * `ModuleJson.reExports` or `externalReExports` records can be marked. One recorded as a
	 * declaration alone, such as `export type {A as B}`, isn't, and neither is what an
	 * `export type *` brings in.
	 */
	typeOnly?: boolean;
	/**
	 * For a `'star'` entry, the entry of this module's `starExports` that the name comes through.
	 * It differs from `module` when that one re-exports it in turn.
	 */
	starFrom?: string;
}

/** Everything a module exports (see `resolveExportSurface`). */
export interface ExportSurface {
	/**
	 * One entry for each name, sorted by name (`compareStrings`). For two exports that share a name,
	 * see `resolveExportSurface`.
	 */
	entries: Array<ExportSurfaceEntry>;
	/**
	 * The modules reached through `export * from` whose exports aren't known, sorted. When there
	 * are any, `entries` can be incomplete. Such a module is missing from `modules`, or is
	 * `partial`, a Svelte file that couldn't be transformed.
	 *
	 * The full output of an analysis only has the second kind.
	 */
	unresolvedStarExports: Array<string>;
	/**
	 * The packages reached through `export * from`, as written, sorted. `entries` has none of their
	 * names, since packages aren't analyzed.
	 */
	externalStarExports: Array<string>;
}

interface InternalSurfaceEntry {
	entry: ExportSurfaceEntry;
	/**
	 * What the name can stand for, to tell whether two stars export the same thing: they do when they
	 * share one. A `reExports` edge has two, since it doesn't say whether it is of a component or of its
	 * file's same-named export, unless a component's alias is all that has the name.
	 */
	identities: ReadonlyArray<DeclarationJson | string>;
}

interface InternalSurface {
	entries: Map<string, InternalSurfaceEntry>;
	unresolvedStars: Set<string>;
	externalStars: Set<string>;
}

/**
 * Everything a module exports: its own declarations, its re-exports, and what its `export *`
 * statements bring in from other modules, through any number of them.
 *
 * Stars work as in JS:
 *
 * - A name that the module exports itself wins over one from a star.
 * - A name that two stars bring in is left out when it stands for two different things, and listed
 *   once when it's the same thing.
 * - A default export isn't brought in, a Svelte file's component included.
 * - When modules star-export each other in a cycle, the way back adds nothing.
 *
 * What can't be known is reported in `unresolvedStarExports` and `externalStarExports`. Exports
 * that the output doesn't record are missing with no trace. A `@nodocs` export is one, so a star's
 * name that it shadows is listed. `ExternalReExportJson` names some others.
 *
 * A component can share its name here with another export, since it takes its file's name in place
 * of `'default'`. Only one of them gets an entry: over a component, a `<script module>` export of
 * its file, and of two re-exports, the first in `reExports`. So a star can list the name when the
 * module it's from re-exports only the default. A same-name re-export from a Svelte file
 * (`ReExportJson`) doesn't say which of the two it is, so between two stars it counts as the same
 * thing as either.
 *
 * @param modules - parsed modules (see `mergeReExports`)
 * @param path - the module's `ModuleJson.path`
 * @returns `null` when `path` isn't in `modules`
 */
export const resolveExportSurface = (
	modules: Array<ModuleJson>,
	path: string
): ExportSurface | null => {
	const byPath = new Map(modules.map((m) => [m.path, m]));
	if (!byPath.has(path)) return null;

	const index = buildDeclarationIndex(modules);
	const cache = new Map<string, InternalSurface>();
	const visiting = new Set<string>();
	const emptySurface = (): InternalSurface => ({
		entries: new Map(),
		unresolvedStars: new Set(),
		externalStars: new Set()
	});

	// Only surfaces resolved without hitting a cycle back-edge are memoized.
	// A surface computed while one of its star ancestors is mid-resolution is
	// relative to that path — it can carry names a full resolution would
	// exclude as ambiguous (the back-edge contributed nothing to weigh them
	// against). Caching it would leak the path-relative answer to sibling
	// star paths; tainted surfaces are instead recomputed per consumer.
	// Recomputation is bounded by `visiting` and only occurs inside cyclic
	// clusters, which are pathological to begin with.
	const resolveModule = (modulePath: string): { surface: InternalSurface; tainted: boolean } => {
		const cached = cache.get(modulePath);
		if (cached) return { surface: cached, tainted: false };
		// Cycle break: a star back-edge contributes nothing
		if (visiting.has(modulePath)) return { surface: emptySurface(), tainted: true };
		visiting.add(modulePath);

		const mod = byPath.get(modulePath)!;
		const surface = emptySurface();
		let tainted = false;
		const { entries } = surface;

		// 1. Own declarations — including synthesized aliases and `default`
		const edgesByName = new Map(mod.reExports.map((e) => [e.name, e]));
		for (const declaration of mod.declarations) {
			// An alias made for a documented same-name re-export duplicates its edge; carry the
			// edge's `typeOnly`
			const matchingEdge =
				declaration.aliasOf &&
				edgesByName.get(declaration.name)?.module === declaration.aliasOf.module
					? edgesByName.get(declaration.name)
					: undefined;
			entries.set(declaration.name, {
				entry: {
					name: declaration.name,
					via: 'declaration',
					module: modulePath,
					declaration,
					...(matchingEdge?.typeOnly ? { typeOnly: true } : {})
				},
				identities: [resolveCanonicalIdentity(index, declaration)]
			});
		}

		// 2. Same-name re-export edges not already covered by a declaration.
		// Edges can collide on `name` (Svelte default re-keying — see
		// `ReExportJson`); the surface is keyed by name, so the first edge in
		// sort order wins and the collider is dropped
		for (const edge of mod.reExports) {
			if (entries.has(edge.name)) continue;
			const edgeKey = `${edge.module}\n${edge.name}`;
			const component = index.components.get(edgeKey);
			const other = index.others.get(edgeKey);
			const canonical = other ?? component;
			entries.set(edge.name, {
				entry: {
					name: edge.name,
					via: 'reExport',
					module: edge.module,
					...(canonical ? { declaration: canonical } : {}),
					...(edge.typeOnly ? { typeOnly: true } : {})
				},
				// when only a component's alias has the name, the edge is of it
				identities:
					other?.kind === 'component' && !component
						? [resolveCanonicalIdentity(index, other)]
						: [
								other ? resolveCanonicalIdentity(index, other) : edgeKey,
								component ? resolveCanonicalIdentity(index, component) : `${edgeKey}\ncomponent`
							]
			});
		}

		// 3. Direct external re-exports
		for (const external of mod.externalReExports) {
			if (entries.has(external.name)) continue;
			entries.set(external.name, {
				entry: {
					name: external.name,
					via: 'external',
					specifier: external.specifier,
					...(external.originalName !== undefined ? { originalName: external.originalName } : {}),
					...(external.typeOnly ? { typeOnly: true } : {})
				},
				identities: [`ext\n${external.specifier}\n${external.originalName ?? external.name}`]
			});
		}

		// 4. External stars — names unknowable, surface incompleteness recorded
		for (const specifier of mod.externalStarExports) {
			surface.externalStars.add(specifier);
		}

		// 5. Star projection, with ES shadowing and ambiguity rules
		const excluded = new Set<string>();
		for (const target of mod.starExports) {
			// a `partial` placeholder's bindings are unknown, like an absent module's
			if (!byPath.has(target) || byPath.get(target)!.partial) {
				surface.unresolvedStars.add(target);
				continue;
			}
			const resolved = resolveModule(target);
			if (resolved.tainted) tainted = true;
			const sub = resolved.surface;
			for (const star of sub.unresolvedStars) surface.unresolvedStars.add(star);
			for (const star of sub.externalStars) surface.externalStars.add(star);
			for (const { entry, identities } of sub.entries.values()) {
				// `default` never projects — nor do canonical Svelte components,
				// which represent their file's default export (whether reached
				// as a declaration or through a re-export edge)
				if (entry.name === 'default') continue;
				if (entry.declaration?.kind === 'component' && !entry.declaration.aliasOf) continue;
				if (excluded.has(entry.name)) continue;
				const existing = entries.get(entry.name);
				if (existing) {
					// Explicit exports shadow; identical canonicals (diamond) merge, keeping what they
					// share, so a third star is held to both
					if (existing.entry.via !== 'star') continue;
					const shared = existing.identities.filter((i) => identities.includes(i));
					if (shared.length > 0) {
						// an entry that can be of either export gives way to one that is of a known one
						if (identities.length < existing.identities.length) {
							existing.entry = { ...entry, via: 'star', starFrom: target };
						}
						existing.identities = shared;
						continue;
					}
					// Ambiguous between two stars — excluded per ES semantics
					entries.delete(entry.name);
					excluded.add(entry.name);
					continue;
				}
				entries.set(entry.name, {
					entry: { ...entry, via: 'star', starFrom: target },
					identities
				});
			}
		}

		visiting.delete(modulePath);
		if (!tainted) cache.set(modulePath, surface);
		return { surface, tainted };
	};

	const resolved = resolveModule(path).surface;
	return {
		entries: Array.from(resolved.entries.values())
			.map(({ entry }) => entry)
			.sort((a, b) => compareStrings(a.name, b.name)),
		unresolvedStarExports: Array.from(resolved.unresolvedStars).sort(compareStrings),
		externalStarExports: Array.from(resolved.externalStars).sort(compareStrings)
	};
};
