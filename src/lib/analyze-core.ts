/**
 * The analysis of a set of files over a program that the caller has built, and the result's schema.
 *
 * `analyzeCore` is what a session runs, and most callers use a session. A caller that builds
 * modules itself, with `analyzeModule` and `analyzeSvelteModule`, runs
 * `normalizeModulePathsInTypes` and `finalizeDiagnostics` on them, or absolute paths stay in the
 * output.
 *
 * It's apart from `analyze.ts` because `session.ts` imports it, and `analyze.ts` imports
 * `session.ts`.
 *
 * @module
 */

import { relative } from 'node:path';
import ts from 'typescript';
import * as s from '@fuzdev/fuz_schema/schema.ts';

import { ModuleJson, parseModuleJson, type ModuleJsonInput } from './types.ts';
import { parseWithSummary } from './schema.ts';
import type { ModuleAnalysis } from './declaration-build.ts';
import { Diagnostic, type ModuleSkippedDiagnostic } from './diagnostics.ts';
import type { AnalysisLog } from './log.ts';
import { analyzeTypescriptModule } from './typescript-exports.ts';
import { toModuleDocFields } from './tsdoc.ts';
import {
	analyzeSvelteModule,
	reclassifySnippetDeclaration,
	remapVirtualDiagnosticPositions,
	type SvelteVirtualFile
} from './svelte.ts';
import {
	scrubVirtualSuffixes,
	stripVirtualSuffix,
	type SourceFileInfo,
	getComponentName
} from './source.ts';
import { type ModuleSourceOptions, extractPath, extractDependencies } from './source-config.ts';
import { toPosixPath, isAbsolutePosixPath } from './paths.ts';
import { buildAliasRegistry, type AliasRegistrySource } from './typescript-alias-registry.ts';
import type { AliasRegistry } from './typescript-extract-type-json.ts';
import {
	createExtractContext,
	type FileExists,
	type IsEmittedFile
} from './typescript-extract-shared.ts';
import {
	sortModules,
	findDuplicates,
	mergeReExports,
	resolveComponentAliases,
	compareStrings,
	type DuplicateDeclaration
} from './postprocess.ts';

// Duplicate handling

/**
 * Opt-in check that declaration names are unique across modules, for a package that exports
 * everything from one flat namespace. Left out, nothing is checked, since in most packages two
 * modules can export the same name.
 *
 * - `'diagnostic'`: a `duplicate_declaration` diagnostic for each name
 * - `'warn'`: the diagnostics, and a warning that lists them, to `console` when there is no logger
 * - `'throw'`: an `Error` that lists them, and no result
 *
 * A declaration marked `@nodocs` doesn't count.
 */
export type OnDuplicates = 'diagnostic' | 'warn' | 'throw';

const formatDuplicates = (duplicates: Map<string, Array<DuplicateDeclaration>>): string => {
	const details = Array.from(duplicates)
		.map(([name, occurrences]) => {
			const locations = occurrences
				.map(({ declaration, module }) => {
					const lineInfo = declaration.sourceLine !== undefined ? `:${declaration.sourceLine}` : '';
					return `    - ${module}${lineInfo} (${declaration.kind})`;
				})
				.join('\n');
			return `  "${name}" found in:\n${locations}`;
		})
		.join('\n');

	return (
		`Found ${duplicates.size} duplicate declaration name${duplicates.size === 1 ? '' : 's'} across modules. ` +
		'To resolve, rename one of the conflicting declarations, ' +
		'or mark one /** @nodocs */ if it is not public API.\n' +
		details
	);
};

/**
 * Add a `duplicate_declaration` for each name. Its `file` is the absolute path, which
 * `finalizeDiagnostics` makes relative to the project root. Its `modules` and message have module
 * paths, which are relative to the source root.
 *
 * @param sourceIdsByModulePath - the absolute file path of each module, by `ModuleJson.path`
 */
const emitDuplicateDiagnostics = (
	diagnostics: Array<Diagnostic>,
	duplicates: Map<string, Array<DuplicateDeclaration>>,
	sourceIdsByModulePath: ReadonlyMap<string, string>
): void => {
	for (const [name, occurrences] of duplicates) {
		const first = occurrences[0]!;
		const modules = occurrences.map((o) => o.module);
		diagnostics.push({
			kind: 'duplicate_declaration',
			file: sourceIdsByModulePath.get(first.module) ?? first.module,
			line: first.declaration.sourceLine,
			message: `Duplicate declaration "${name}" defined in: ${modules.join(', ')}`,
			severity: 'warning',
			declarationName: name,
			modules
		});
	}
};

const dispatchOnDuplicates = (
	mode: OnDuplicates,
	duplicates: Map<string, Array<DuplicateDeclaration>>,
	log?: AnalysisLog
): void => {
	if (duplicates.size === 0 || mode === 'diagnostic') return;
	const message = formatDuplicates(duplicates);
	if (mode === 'throw') throw new Error(message);
	(log?.warn ?? console.warn)(message);
};

// Result types

// named through an interface for declaration emit, as in `types.ts`. Both
// keys are optional, and `s.object` refuses an array, so a `modules` array
// passed where the envelope belongs fails rather than parsing as an empty
// result
const AnalyzeResultJsonEntries = {
	/** The analyzed modules, sorted by `path`. */
	modules: s.with_default_fn(s.array(ModuleJson), () => []),
	/**
	 * What went wrong or looks wrong. From `AnalysisSession.query()` this is only what the analysis
	 * found, and `AnalysisSession.allIngestDiagnostics()` has what loading the files found.
	 * `analyze` and `analyzeFromFiles` return both.
	 */
	diagnostics: s.with_default_fn(s.array(Diagnostic), () => [])
};
/** @nodocs */
export interface AnalyzeResultJsonSchema extends s.Schema<
	AnalyzeResultJson,
	AnalyzeResultJsonInput,
	'object',
	typeof AnalyzeResultJsonEntries
> {}
/**
 * The result of an analysis.
 *
 * As JSON it's usually written with `compactReplacer`, which leaves out empty arrays and `false`.
 * Read it back with `parseAnalyzeResult`, which restores them.
 */
export const AnalyzeResultJson: AnalyzeResultJsonSchema = s.object(AnalyzeResultJsonEntries);
export interface AnalyzeResultJson extends s.SchemaObjectOutput<typeof AnalyzeResultJsonEntries> {}
/** The input `AnalyzeResultJson` parses, with any field it defaults optional. */
export interface AnalyzeResultJsonInput extends s.SchemaObjectInput<
	typeof AnalyzeResultJsonEntries
> {}

/**
 * Validate an analysis result, such as the CLI's JSON or the data of `virtual:svelte-docinfo`, and
 * restore the defaults that `compactReplacer` leaves out.
 *
 * An object that needed no default isn't copied, so the result can be `value` itself or share
 * objects with it. Mutating one then mutates the other.
 *
 * @param value - a parsed result, not its JSON text
 * @throws Error when `value` doesn't match the schema, its message a `path: message` line for each
 *   issue, up to a hundred. The class is fuz_schema's `SchemaError`, which has them on `issues`
 * @throws RangeError when `value` nests deeper than the call stack allows
 *
 * @example
 * ```ts
 * const result = parseAnalyzeResult(JSON.parse(await readFile('docinfo.json', 'utf8')));
 * ```
 */
export const parseAnalyzeResult = (value: unknown): AnalyzeResultJson =>
	parseWithSummary(AnalyzeResultJson, value);

/**
 * The data of the Vite plugin's `virtual:svelte-docinfo`. `parseAnalyzeResult` turns it into an
 * `AnalyzeResultJson`.
 *
 * The plugin writes `modules` with `compactReplacer`, so fields that have a default can be missing.
 * `diagnostics` is always complete. That isn't so in the CLI's JSON, which leaves out an empty
 * `diagnostics` or `modules`.
 */
export interface AnalyzeResultJsonWire {
	modules: Array<ModuleJsonInput>;
	diagnostics: Array<Diagnostic>;
}

const toModuleJson = (raw: ModuleAnalysis): ModuleJson => {
	const filtered = raw.declarations.filter((d) => !d.nodocs).map((d) => d.declaration);
	// sorted for deterministic, environment-independent output —
	// getExportsOfModule order is a TS implementation detail. Module tie-break
	// because names can collide: a Svelte default-slot re-export re-keys to
	// the component name, which a same-name re-export from another module may
	// also use. The same re-keying can produce exact-duplicate edges
	// (component + same-name script-module export from one file) — deduped on
	// `(name, module)` so those pairs stay unique; the sourceLine tie-break
	// makes the dedup deterministic (smallest line survives)
	const reExports = raw.reExports
		.slice()
		.sort(
			(a, b) =>
				compareStrings(a.name, b.name) ||
				compareStrings(a.module, b.module) ||
				(a.sourceLine ?? 0) - (b.sourceLine ?? 0)
		)
		.filter(
			(r, i, arr) => i === 0 || r.name !== arr[i - 1]!.name || r.module !== arr[i - 1]!.module
		);
	const externalReExports = raw.externalReExports
		.slice()
		.sort(
			(a, b) =>
				compareStrings(a.name, b.name) ||
				compareStrings(a.specifier, b.specifier) ||
				(a.sourceLine ?? 0) - (b.sourceLine ?? 0)
		);
	return parseModuleJson({
		path: raw.path,
		declarations: filtered,
		dependencies: raw.dependencies,
		dependents: raw.dependents,
		starExports: raw.starExports,
		reExports,
		externalReExports,
		externalStarExports: raw.externalStarExports,
		...toModuleDocFields(raw.moduleDoc)
	});
};

// Module dispatch

/**
 * Analyze one TypeScript, JS, CSS, or JSON file. For a component, use `analyzeSvelteModule`. A CSS
 * or JSON file gives a module without declarations.
 *
 * The result isn't finished as `analyzeCore`'s is. `alsoExportedFrom` is empty until
 * `mergeReExports` runs over all modules, and absolute paths stay in types and diagnostics until
 * `normalizeModulePathsInTypes` and `finalizeDiagnostics` run.
 *
 * @param aliasRegistry - from `buildAliasRegistry` over all the modules. Without it, fewer
 *   `typeInfo` trees name an alias, and `alias_lost` is never reported
 * @param isEmittedFile - defaults to `isSource`, which is wrong for a source file that you leave
 *   out: links to it lead nowhere
 * @param fileExists - defaults to the disk
 *
 * @returns `undefined` when the file can't be analyzed, with a `module_skipped` diagnostic. It
 *   isn't in the program, or its type isn't one of those above
 *
 * @mutates diagnostics - adds the file's problems
 *
 * @internal Not a stable API.
 */
export const analyzeModule = (
	sourceFile: SourceFileInfo & { dependents?: ReadonlyArray<string> },
	program: ts.Program,
	options: ModuleSourceOptions,
	diagnostics: Array<Diagnostic>,
	log?: AnalysisLog,
	aliasRegistry?: AliasRegistry,
	isEmittedFile?: IsEmittedFile,
	fileExists?: FileExists
): ModuleJson | undefined => {
	const checker = program.getTypeChecker();
	// diagnostics carry the absolute id (see the `Diagnostic.file` schema doc);
	// the returned `ModuleJson` keeps `modulePath`, a different base
	const modulePath = extractPath(sourceFile.id, options);

	const skip = findModuleSkip(sourceFile, program, options);
	if (skip) {
		diagnostics.push(skip);
		// the raw id, unlike the diagnostic: logs are for developers, diagnostics ship
		log?.warn(`Module skipped (${skip.reason}): ${sourceFile.id}`);
		return undefined;
	}

	// past the skip, a TypeScript file is in the program, and anything else is CSS or JSON
	let raw: ModuleAnalysis;
	const tsSourceFile =
		options.getAnalyzerType(sourceFile.id) === 'typescript'
			? program.getSourceFile(sourceFile.id)
			: undefined;
	if (tsSourceFile) {
		// the pass-scoped extraction context — constructed here because the
		// dispatcher is where the program is in hand (see `analyzeExports`)
		const ctx = createExtractContext(
			program,
			checker,
			options,
			diagnostics,
			aliasRegistry,
			isEmittedFile,
			fileExists
		);
		raw = analyzeTypescriptModule(sourceFile, tsSourceFile, modulePath, ctx, options);
		// a TS module can't declare a snippet, but it can re-export one from a
		// component that emits nothing, and the synthesized alias is analyzed
		// off the svelte2tsx virtual like the component's own would be
		for (const d of raw.declarations) {
			if (d.declaration.aliasOf) reclassifySnippetDeclaration(d.declaration);
		}
	} else {
		const { dependencies, dependents } = extractDependencies(sourceFile, options);
		raw = {
			path: modulePath,
			declarations: [],
			dependencies,
			dependents,
			starExports: [],
			reExports: [],
			externalReExports: [],
			externalStarExports: []
		};
	}

	return toModuleJson(raw);
};

/** `sourceFiles` without the `removed` ids, in the list and in the dependencies of the rest. */
const withoutModules = (
	sourceFiles: ReadonlyArray<SourceFileInfo & { dependents?: ReadonlyArray<string> }>,
	removed: ReadonlySet<string>
): Array<SourceFileInfo & { dependents?: ReadonlyArray<string> }> => {
	const kept = (ids: ReadonlyArray<string> | undefined): Array<string> | undefined =>
		ids?.filter((id) => !removed.has(toPosixPath(id)));
	return sourceFiles
		.filter((f) => !removed.has(toPosixPath(f.id)))
		.map((f) => ({ ...f, dependencies: kept(f.dependencies), dependents: kept(f.dependents) }));
};

/**
 * The `module_skipped` diagnostic of a file that can't be analyzed, or `undefined`. `analyzeCore`
 * asks this of every file before it analyzes any, so that no module links to a skipped one.
 *
 * @param virtualFile - a component's virtual. Without one, a component is skipped
 */
const findModuleSkip = (
	sourceFile: SourceFileInfo,
	program: ts.Program,
	options: ModuleSourceOptions,
	virtualFile?: SvelteVirtualFile
): ModuleSkippedDiagnostic | undefined => {
	// interpolating the same id as `file` keeps the two from naming the file
	// differently — the message gets the same project-root scrub
	const file = toPosixPath(sourceFile.id);
	const skip = (
		reason: ModuleSkippedDiagnostic['reason'],
		message: string
	): ModuleSkippedDiagnostic => ({
		kind: 'module_skipped',
		file,
		message,
		severity: 'warning',
		reason
	});
	if (virtualFile) {
		// `virtualPath` would leak the svelte2tsx suffix
		return program.getSourceFile(virtualFile.virtualPath)
			? undefined
			: skip('not_in_program', `Virtual file not found in program: ${file}`);
	}
	switch (options.getAnalyzerType(sourceFile.id)) {
		case 'svelte':
			return skip(
				'requires_program',
				'Svelte files require program integration. Use createAnalysisSession or analyze()/analyzeFromFiles() instead.'
			);
		case 'typescript':
			return program.getSourceFile(sourceFile.id)
				? undefined
				: skip('not_in_program', `Could not get source file from program: ${file}`);
		case 'css':
		case 'json':
			return undefined;
		default:
			return skip('no_analyzer', `No analyzer for file type: ${file}`);
	}
};

// Core two-phase loop

export interface AnalyzeCoreInputs {
	/**
	 * The files to analyze. Each emits a module unless it's skipped (`module_skipped`), since
	 * `isSource` isn't checked here. `ModuleJson.dependents` is empty unless `computeDependents`
	 * ran on these first.
	 */
	sourceFiles: ReadonlyArray<SourceFileInfo>;
	/** Normalized, as `createSourceOptions` returns them. */
	sourceOptions: ModuleSourceOptions;
	/**
	 * Holds the TypeScript and JS files and the components' virtuals. A file that it lacks is
	 * skipped with a `module_skipped` diagnostic.
	 */
	program: ts.Program;
	/** The virtual of each component that was transformed, by the component's id. */
	svelteVirtualFiles: ReadonlyMap<string, SvelteVirtualFile>;
	/**
	 * The ids of the components that svelte2tsx couldn't transform. Each gives a module with
	 * `partial: true` and no declarations.
	 */
	transformFailedIds?: ReadonlySet<string>;
	/**
	 * Components that emit no module, each with its virtual in `svelteVirtualFiles`. They're
	 * analyzed only when an emitted module re-exports one, to fill in the re-export, and their
	 * diagnostics are dropped. A re-export of a component that has no virtual is `partial` and has
	 * no props.
	 */
	contextSvelteFiles?: ReadonlyArray<SourceFileInfo>;
	/**
	 * Whether an absolute path exists, in memory or on disk. It tells a component that has no
	 * virtual from a mistyped import.
	 * @default the files given here, and the disk
	 */
	fileExists?: FileExists;
	onDuplicates?: OnDuplicates;
	log?: AnalysisLog;
}

/**
 * Analyze the components that emit no module and that an emitted one re-exports, for
 * `resolveComponentAliases`. Their diagnostics are dropped. A `partial` component makes its
 * re-export `partial` too, which is the sign in the output.
 */
const analyzeContextComponents = (
	contextSvelteFiles: ReadonlyArray<SourceFileInfo>,
	emittedModules: ReadonlyArray<ModuleJson>,
	inputs: AnalyzeCoreInputs,
	aliasRegistry: AliasRegistry,
	isEmittedFile: IsEmittedFile,
	fileExists: FileExists
): Array<ModuleJson> => {
	const { sourceOptions, program, svelteVirtualFiles } = inputs;
	const referenced = new Set<string>();
	for (const mod of emittedModules) {
		for (const decl of mod.declarations) {
			if (decl.kind === 'component' && decl.aliasOf) referenced.add(decl.aliasOf.module);
		}
	}
	const contextModules: Array<ModuleJson> = [];
	if (referenced.size === 0) return contextModules;
	for (const sourceFile of contextSvelteFiles) {
		const modulePath = extractPath(sourceFile.id, sourceOptions);
		if (!referenced.has(modulePath)) continue;
		const virtualFile = svelteVirtualFiles.get(sourceFile.id);
		if (!virtualFile) continue;
		const droppedDiagnostics: Array<Diagnostic> = [];
		const raw = analyzeSvelteModule(
			sourceFile,
			modulePath,
			program.getTypeChecker(),
			sourceOptions,
			droppedDiagnostics,
			program,
			virtualFile,
			aliasRegistry,
			isEmittedFile,
			fileExists
		);
		if (raw) contextModules.push(toModuleJson(raw));
	}
	return contextModules;
};

/**
 * Analyze files over a program that holds them. `AnalysisSession.query()` prepares the inputs and
 * calls this.
 *
 * First it analyzes each file into a module, then it connects them: re-exports, components that are
 * re-exported, sorting, and the check for duplicates.
 *
 * @throws Error for a duplicate name under `onDuplicates: 'throw'`
 *
 * @internal Not a stable API.
 */
export const analyzeCore = (inputs: AnalyzeCoreInputs): AnalyzeResultJson => {
	const {
		sourceOptions,
		program,
		svelteVirtualFiles,
		transformFailedIds,
		contextSvelteFiles,
		onDuplicates,
		log
	} = inputs;

	const checker = program.getTypeChecker();
	const diagnostics: Array<Diagnostic> = [];

	// Skip pre-pass: a file the module dispatch would skip (`module_skipped`)
	// leaves the emitted set before anything is analyzed, and the edges naming
	// it go with it, so output never references a module it doesn't contain.
	const skippedIds = new Set<string>();
	for (const sourceFile of inputs.sourceFiles) {
		if (transformFailedIds?.has(sourceFile.id)) continue;
		const skip = findModuleSkip(
			sourceFile,
			program,
			sourceOptions,
			svelteVirtualFiles.get(sourceFile.id)
		);
		if (!skip) continue;
		diagnostics.push(skip);
		log?.warn(`Module skipped (${skip.reason}): ${sourceFile.id}`);
		skippedIds.add(toPosixPath(sourceFile.id));
	}
	const sourceFiles = skippedIds.size
		? withoutModules(inputs.sourceFiles, skippedIds)
		: inputs.sourceFiles;

	// The emitted set is exactly the files handed in, less the skipped ones.
	// `isSource` can't stand in for it: a source file left out of the set
	// emits nothing (see `IsEmittedFile`), and the re-export arms must tell a
	// canonical they can link to from one they have to document in place.
	const emittedIds = new Set(sourceFiles.map((f) => toPosixPath(f.id)));
	const isEmittedFile: IsEmittedFile = (file) => emittedIds.has(file);
	// Existence for `SvelteFileStatus`: the caller's answer, else the files
	// handed in (in-memory content counts, skipped ones too) plus the disk.
	const knownIds = new Set([...emittedIds, ...skippedIds]);
	for (const f of contextSvelteFiles ?? []) knownIds.add(toPosixPath(f.id));
	const fileExists: FileExists =
		inputs.fileExists ?? ((file) => knownIds.has(file) || ts.sys.fileExists(file));

	// Registry pre-pass: register the emitted set's exported lost aliases
	// before any extraction, so every `resolveTypeInfo` call this cycle can
	// consult a complete registry. Svelte modules are reached through their
	// svelte2tsx virtuals (`program.getSourceFile(<.svelte id>)` is undefined);
	// CSS/JSON have no exports and analyzer-less files no program file. Gated
	// context files are deliberately absent — their aliases must not register
	// (emitted references always have a doc page to link).
	const registrySources: Array<AliasRegistrySource> = [];
	for (const sourceFile of sourceFiles) {
		if (transformFailedIds?.has(sourceFile.id)) continue;
		const virtualFile = svelteVirtualFiles.get(sourceFile.id);
		const programFile = virtualFile
			? program.getSourceFile(virtualFile.virtualPath)
			: sourceOptions.getAnalyzerType(sourceFile.id) === 'typescript'
				? program.getSourceFile(sourceFile.id)
				: undefined;
		if (!programFile) continue;
		registrySources.push({
			sourceFile: programFile,
			modulePath: extractPath(sourceFile.id, sourceOptions)
		});
	}
	const aliasRegistry = buildAliasRegistry(registrySources, checker);

	const modules: Array<ModuleJson> = [];
	// `ModuleJson.path` → the absolute id it was extracted from, so a
	// module-path-keyed pass can still report a project-root-relative
	// `Diagnostic.file` (`emitDuplicateDiagnostics` is the consumer). The two
	// bases differ, and the reverse direction isn't reconstructible:
	// `extractPath`'s no-prefix fallback returns the absolute path, so
	// prepending `sourceRoot` to a module path can concatenate into nonsense.
	// Recording the id the loop already holds keeps them exact.
	const sourceIdsByModulePath: Map<string, string> = new Map();
	// the one way to add a module, so a new branch can't record only half of it
	const pushModule = (mod: ModuleJson, sourceId: string): void => {
		sourceIdsByModulePath.set(mod.path, toPosixPath(sourceId));
		modules.push(mod);
	};

	// Phase 1: analyze every module (forward re-export edges land on `ModuleJson.reExports`)
	for (const sourceFile of sourceFiles) {
		// Failed-transform Svelte file: synthesize placeholder ModuleJson so
		// the modules array reflects the full owned set. The originating
		// transform_failed ingest diagnostic carries the cause; this slot
		// is purely structural.
		if (transformFailedIds?.has(sourceFile.id)) {
			const modulePath = extractPath(sourceFile.id, sourceOptions);
			const componentName = getComponentName(modulePath);
			const { dependencies, dependents } = extractDependencies(sourceFile, sourceOptions);
			pushModule(
				parseModuleJson({
					path: modulePath,
					declarations: [],
					dependencies,
					dependents,
					starExports: [],
					partial: true
				}),
				sourceFile.id
			);
			log?.warn(`Svelte component ${componentName} marked partial (transform failed at ingest)`);
			continue;
		}

		let mod: ModuleJson | undefined;

		const virtualFile = svelteVirtualFiles.get(sourceFile.id);
		if (virtualFile) {
			const modulePath = extractPath(sourceFile.id, sourceOptions);
			const raw = analyzeSvelteModule(
				sourceFile,
				modulePath,
				checker,
				sourceOptions,
				diagnostics,
				program,
				virtualFile,
				aliasRegistry,
				isEmittedFile,
				fileExists
			);
			if (raw) {
				mod = toModuleJson(raw);
			} else {
				log?.error(`Svelte module analysis failed: ${sourceFile.id}`);
			}
		} else {
			mod = analyzeModule(
				sourceFile,
				program,
				sourceOptions,
				diagnostics,
				log,
				aliasRegistry,
				isEmittedFile,
				fileExists
			);
		}

		if (!mod) continue;

		pushModule(mod, sourceFile.id);
	}

	// Phase 1.5: gated Svelte canonicals as fill context — kept out of
	// `mergeReExports` (their edges would back-link modules absent from
	// output) and out of the emitted set.
	const contextModules = contextSvelteFiles?.length
		? analyzeContextComponents(
				contextSvelteFiles,
				modules,
				inputs,
				aliasRegistry,
				isEmittedFile,
				fileExists
			)
		: [];

	// Phase 2a: build alsoExportedFrom arrays from the modules' forward edges
	const mergedModules = mergeReExports(modules);
	// Phase 2b: fill component-only fields on renamed component aliases —
	// canonical components are only fully populated after phase 1 finishes.
	// Gated canonicals extend the lookup without joining the output.
	const resolvedModules = resolveComponentAliases(mergedModules, contextModules);

	const sortedModules = sortModules(resolvedModules);

	// opt-in flat-namespace check, see `OnDuplicates`
	if (onDuplicates) {
		const duplicates = findDuplicates(sortedModules);
		emitDuplicateDiagnostics(diagnostics, duplicates, sourceIdsByModulePath);
		dispatchOnDuplicates(onDuplicates, duplicates, log);
	}

	normalizeModulePathsInTypes(sortedModules, sourceOptions, program);
	finalizeDiagnostics(diagnostics, {
		projectRoot: sourceOptions.projectRoot,
		virtualFiles: svelteVirtualFiles.values()
	});

	return {
		modules: sortedModules,
		diagnostics
	};
};

/**
 * Make diagnostics ready for output: positions in a component's generated code become positions in
 * its source, paths become relative to the project root, and repeats are removed. Something
 * analyzed twice, such as a class through an alias of it, reports the same problem twice.
 *
 * A session does this already. It's for a caller that uses `analyzeModule` or
 * `analyzeSvelteModule`.
 *
 * @param options.projectRoot - absolute path, with forward slashes
 * @param options.virtualFiles - the components' virtuals. Without them, positions stay those of the
 *   generated code
 *
 * @mutates diagnostics - rewrites positions, `file`, and `message`, and removes repeats
 */
export const finalizeDiagnostics = (
	diagnostics: Array<Diagnostic>,
	options: { projectRoot: string; virtualFiles?: Iterable<SvelteVirtualFile> }
): void => {
	if (options.virtualFiles) {
		remapVirtualDiagnosticPositions(diagnostics, options.virtualFiles);
	}
	normalizeDiagnosticPaths(diagnostics, options.projectRoot);
	const seen: Set<string> = new Set();
	let kept = 0;
	for (const d of diagnostics) {
		// every producer builds a kind's fields in one order, so the JSON is a stable key
		const key = JSON.stringify(d);
		if (seen.has(key)) continue;
		seen.add(key);
		diagnostics[kept++] = d;
	}
	diagnostics.length = kept;
};

/**
 * Make the paths in diagnostics relative to the project root, for a caller that collects
 * diagnostics of its own. A `file` outside the root becomes a `../` path. In `message`, only paths
 * inside the root are changed.
 *
 * Give it absolute paths. A `file` that is already relative stays as it is, whatever it's relative
 * to.
 *
 * With components among the files, use `finalizeDiagnostics`. This removes the suffix that
 * positions are mapped back by.
 *
 * @param projectRoot - absolute path, with forward slashes
 *
 * @mutates diagnostics - rewrites each `file` and `message`
 */
export const normalizeDiagnosticPaths = (
	diagnostics: Array<Diagnostic>,
	projectRoot: string
): void => {
	const root = projectRoot.endsWith('/') ? projectRoot.slice(0, -1) : projectRoot;
	const prefix = root + '/';
	for (const d of diagnostics) {
		if (d.message.includes(prefix)) {
			d.message = d.message.split(prefix).join('');
		}
		d.message = scrubVirtualSuffixes(d.message);
		// Posixify so producers that emitted native-separator paths (e.g., a
		// custom discovery layer building `path.relative` results on Windows)
		// match the POSIX prefix derived from the normalized projectRoot.
		let file = toPosixPath(stripVirtualSuffix(d.file));
		if (file.startsWith(prefix)) {
			file = file.slice(prefix.length);
		} else if (isAbsolutePosixPath(file)) {
			// Outside the root. Relativize rather than dropping the leading slash,
			// which would produce a string that reads as root-relative but resolves
			// somewhere else entirely. A path already relative is left alone —
			// `relative` would resolve it against `cwd`.
			file = toPosixPath(relative(root, file));
		}
		d.file = file;
	}
};

/**
 * The extensions that TypeScript drops from a path when it prints `typeof import("…")`, in the
 * order that module resolution prefers them. The order decides between two files that print alike,
 * such as `a.ts` and `a.d.ts`. Which extension a path has doesn't depend on it, since the longest
 * match counts.
 */
const ELIDED_MODULE_EXTENSIONS = [
	'.ts',
	'.tsx',
	'.mts',
	'.cts',
	'.d.ts',
	'.d.mts',
	'.d.cts',
	'.js',
	'.jsx',
	'.mjs',
	'.cjs'
];

/** The longest elided extension `path` ends with, or `undefined`. */
const elidedExtensionOf = (path: string): string | undefined => {
	let longest: string | undefined;
	for (const ext of ELIDED_MODULE_EXTENSIONS) {
		if (path.endsWith(ext) && (longest === undefined || ext.length > longest.length)) {
			longest = ext;
		}
	}
	return longest;
};

const stripElidedExtension = (path: string): string => {
	const ext = elidedExtensionOf(path);
	return ext === undefined ? path : path.slice(0, -ext.length);
};

/** Lower wins. Ranks two files that elide to the same path by resolution preference. */
const elidedExtensionRank = (path: string): number => {
	const ext = elidedExtensionOf(path);
	return ext === undefined
		? ELIDED_MODULE_EXTENSIONS.length
		: ELIDED_MODULE_EXTENSIONS.indexOf(ext);
};

/**
 * A quoted absolute path inside a printed type. It also matches other strings, so what it finds is
 * only rewritten when it names a file of the program.
 *
 * `isAbsolutePosixPath` tests a whole string for the same paths. Change the two together.
 */
const QUOTED_ABSOLUTE_PATH_RE = /"((?:\/|[A-Za-z]:\/)[^"\n]*)"/g;

/**
 * The keys whose value isn't a type printed by the checker: text from the source, and paths that
 * are relative already. The rewrite skips them, so that it can't change an author's text.
 *
 * It lists what to skip, not what to rewrite, so that a new field with a type is covered without an
 * edit here. A new field with an author's text belongs here, though the rewrite only touches quoted
 * absolute paths of files in the program.
 */
const NON_TYPE_TEXT_KEYS: ReadonlySet<string> = new Set([
	'cssCustomProperties',
	'dependencies',
	'dependents',
	'deprecatedMessage',
	'description',
	'defaultValue',
	'docComment',
	'examples',
	'extends',
	'externalStarExports',
	'externalTypes',
	'implements',
	'internalMessage',
	'module',
	'moduleComment',
	'mutates',
	'path',
	'propertyDescriptions',
	'returnDescription',
	'seeAlso',
	'since',
	'specifier',
	'starExports',
	'throws'
]);

/**
 * Create the function that maps a printed absolute path to the one in the output, for
 * `normalizeModulePathsInTypes`, which has the rules. A path that names no file of the program is
 * returned as it is, since it can be a string literal type like `"/usr/bin"`.
 */
const createModulePathNormalizer = (
	modules: ReadonlyArray<ModuleJson>,
	options: ModuleSourceOptions,
	program: ts.Program
): ((printed: string) => string) => {
	const modulePaths = new Set(modules.map((m) => m.path));
	const programFiles = new Set<string>();
	// Recovers the extension the checker elided. Two program files can elide to
	// the same path (`a.ts` beside `a.d.ts`), and picking the wrong one costs
	// more than it looks: `byModule` is keyed on the resolved path, so a wrong
	// pick *misses* the module lookup and silently degrades to a root-relative path. Ranked
	// by resolution preference rather than first-wins, so the choice doesn't
	// ride on `getSourceFiles()` order.
	const byElidedExtension = new Map<string, string>();
	// Resolved absolute → `ModuleJson.path`, built from the program files that
	// actually became modules. Keyed on the *resolved* path — the same form the
	// lookup computes — so no extension guess enters the module lookup. Keying on the
	// elided form instead would collide `Foo.svelte` with a sibling
	// `Foo.svelte.ts` (the Svelte 5 rune-module idiom), and let a non-module
	// `.d.ts` sibling claim a module's key.
	const byModule = new Map<string, string>();
	for (const sourceFile of program.getSourceFiles()) {
		const fileName = toPosixPath(sourceFile.fileName);
		programFiles.add(fileName);
		const elided = stripElidedExtension(fileName);
		const incumbent = byElidedExtension.get(elided);
		if (incumbent === undefined || elidedExtensionRank(fileName) < elidedExtensionRank(incumbent)) {
			byElidedExtension.set(elided, fileName);
		}
		const real = toPosixPath(stripVirtualSuffix(fileName));
		const modulePath = extractPath(real, options);
		if (modulePaths.has(modulePath)) byModule.set(real, modulePath);
	}

	const cache = new Map<string, string>();

	return (printed) => {
		const cached = cache.get(printed);
		if (cached !== undefined) return cached;

		const posix = toPosixPath(printed);
		// Only rewrite a path naming a file this program actually loaded. A
		// string-literal type that happens to look like one (`type P = "/usr/bin"`)
		// resolves to nothing and is left alone.
		const resolved = programFiles.has(posix) ? posix : byElidedExtension.get(posix);
		if (resolved === undefined) {
			cache.set(printed, printed);
			return printed;
		}
		// Strip after resolving: the checker elides the virtual's `.ts`, so the
		// printed form (`Foo.svelte.__svelte2tsx__`) doesn't carry the full suffix.
		const real = toPosixPath(stripVirtualSuffix(resolved));

		const modulePath = byModule.get(real);
		// Last, not first: pnpm nests the real package under its store entry
		// (`node_modules/.pnpm/pkg@1/node_modules/pkg/…`), and a hoisted monorepo
		// dep can sit above `projectRoot` — both want the innermost segment. This
		// tier running before the `projectRoot` one is what covers out-of-root
		// dependencies, leaving only out-of-root *source* to fall through.
		const packageIndex = real.lastIndexOf('/node_modules/');
		let normalized: string;
		if (modulePath !== undefined) {
			normalized = modulePath;
		} else if (packageIndex !== -1) {
			normalized = real.slice(packageIndex + '/node_modules/'.length);
		} else {
			// One `relative` covers both remaining tiers: in-project files come
			// back root-relative, out-of-project ones as `../…`. The `../` prefix
			// is a usable marker — a `ModuleJson.path` can never start with it
			// (out-of-root source paths throw in `normalizeSourceOptions`) and
			// neither can a package specifier, so it reads unambiguously as
			// "outside this project."
			normalized = toPosixPath(relative(options.projectRoot, real));
		}

		cache.set(printed, normalized);
		return normalized;
	};
};

/**
 * Rewrite the paths in one printed type. Running it again changes nothing, since the new paths
 * aren't absolute. That matters because modules share objects after `mergeReExports` and
 * `resolveComponentAliases`, so a text can be reached twice.
 */
const replaceQuotedPaths = (text: string, rewrite: (printed: string) => string): string => {
	if (!text.includes('"')) return text;
	const rewritten = text.replace(QUOTED_ABSOLUTE_PATH_RE, (match, path: string) => {
		const normalized = rewrite(path);
		return normalized === path ? match : `"${normalized}"`;
	});
	return rewritten.includes('resolution-mode')
		? rewritten.replace(RESOLUTION_MODE_ATTRIBUTE_RE, '')
		: rewritten;
};

/**
 * The import attribute in `import("…", { with: { "resolution-mode": "import" } })`. TypeScript adds
 * it under `node16` and `nodenext` when it prints a path without knowing which file it's for, so it
 * says nothing about the source.
 */
const RESOLUTION_MODE_ATTRIBUTE_RE =
	/(?<=import\("[^"]*"), \{ (?:with|assert): \{ "resolution-mode": "(?:import|require)" \} \}/g;

const rewriteTypeText = (value: unknown, rewrite: (printed: string) => string): void => {
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			const entry: unknown = value[i];
			if (typeof entry === 'string') {
				value[i] = replaceQuotedPaths(entry, rewrite);
			} else {
				rewriteTypeText(entry, rewrite);
			}
		}
		return;
	}
	if (value === null || typeof value !== 'object') return;
	const record = value as Record<string, unknown>;
	// A `TypeJson` literal node's `text`/`value` are the author's literal type,
	// not a printed module reference.
	if (record.kind === 'literal') return;
	for (const key of Object.keys(record)) {
		if (NON_TYPE_TEXT_KEYS.has(key)) continue;
		const entry = record[key];
		if (typeof entry === 'string') {
			record[key] = replaceQuotedPaths(entry, rewrite);
		} else {
			rewriteTypeText(entry, rewrite);
		}
	}
};

/**
 * Replace the absolute paths in printed types. TypeScript prints a module object as
 * `typeof import("/abs/path")`, which would put local paths in the output and make it differ
 * between machines.
 *
 * - A module of the output becomes its `ModuleJson.path`, so a renderer can look it up and link it.
 * - A file of a package becomes its path below the innermost `node_modules/`.
 * - Any other file becomes its path relative to `projectRoot`, starting with `../` when it's
 *   outside.
 *
 * It goes over the whole output at the end, so that a type printed somewhere new is covered too.
 *
 * @param options - normalized, as `createSourceOptions` returns them
 *
 * @mutates modules - rewrites the printed types
 */
export const normalizeModulePathsInTypes = (
	modules: Array<ModuleJson>,
	options: ModuleSourceOptions,
	program: ts.Program
): void => {
	const rewrite = createModulePathNormalizer(modules, options, program);
	for (const mod of modules) {
		rewriteTypeText(mod, rewrite);
	}
};
