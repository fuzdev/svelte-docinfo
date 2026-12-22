/**
 * Static analysis for TypeScript and Svelte: the common API, for analyzing source files and reading
 * the output.
 *
 * Every module can also be imported by its own path, such as
 * `svelte-docinfo/typescript-exports.js`. The Vite plugin is only there, at
 * `svelte-docinfo/vite.js`, and so are the lower-level functions over the TypeScript compiler, the
 * Svelte analysis, and the TSDoc parser.
 *
 * @module
 */

// Core entry points

export { analyze, analyzeFromFiles } from './analyze.ts';
export type { AnalyzeOptions, AnalyzeFromFilesOptions } from './analyze.ts';
export { AnalyzeResultJson, parseAnalyzeResult } from './analyze-core.ts';
export type { AnalyzeResultJsonWire, OnDuplicates } from './analyze-core.ts';
export { createAnalysisSession } from './session.ts';
export type {
	AnalysisSession,
	AnalysisSessionOptions,
	SetFileOptions,
	SetFileResult,
	SetFilesResult,
	QueryOptions
} from './session.ts';
export { normalizeResolveImport } from './dep-resolver.ts';
export type { ImportResolver, ResolveImport, ResolveImportFn } from './dep-resolver.ts';

// Types (fuz_schema schemas, parse helpers, and TypeScript interfaces)

export {
	DeclarationKind,
	DeclarationModifier,
	MemberKind,
	Reactivity,
	GenericParamModifier,
	GenericParamJson,
	TypeJson,
	TupleElementJson,
	ParameterJson,
	ThrowsJson,
	ReturnPredicateJson,
	ComponentPropJson,
	ComponentCssPropertyJson,
	OverloadJson,
	FunctionMemberJson,
	VariableMemberJson,
	ConstructorMemberJson,
	MemberJson,
	FunctionDeclarationJson,
	ClassDeclarationJson,
	InterfaceDeclarationJson,
	TypeDeclarationJson,
	VariableDeclarationJson,
	EnumDeclarationJson,
	ComponentDeclarationJson,
	SnippetDeclarationJson,
	NamespaceDeclarationJson,
	DeclarationJson,
	ReExportJson,
	ExternalReExportJson,
	ModuleJson,
	parseModuleJson
} from './types.ts';

// Declaration helpers

export {
	getDisplayName,
	generateImport,
	compactReplacer,
	isKind,
	isLikelyStylingHook,
	groupCssCustomProperties,
	typeJsonToTokens,
	typeJsonToText
} from './declaration-helpers.ts';
export type {
	CssCustomPropertyGroups,
	GenerateImportOptions,
	TypeJsonToken
} from './declaration-helpers.ts';

// Source types

export { getDefaultAnalyzer } from './source.ts';
export type { SourceFileInfo, AnalyzerType } from './source.ts';

// Source options

export { createSourceOptions, DEFAULT_SOURCE_OPTIONS } from './source-config.ts';
export type {
	ExcludeOption,
	ModuleSourceOptions,
	SourceOptionsDefaults,
	SourceOptionsOverrides
} from './source-config.ts';

// Post-processing

export { mergeReExports, resolveComponentAliases, resolveExportSurface } from './postprocess.ts';
export type { ExportSurface, ExportSurfaceEntry } from './postprocess.ts';

// File system helpers

export { deriveIncludePatterns } from './files.ts';

// File discovery

export { discoverSourceFiles } from './discovery.ts';
export type {
	Discovery,
	DiscoverSourceFilesOptions,
	DiscoverSourceFilesResult
} from './discovery.ts';

// Diagnostics

export {
	hasErrors,
	hasWarnings,
	errorsOf,
	warningsOf,
	byKind,
	formatDiagnostic,
	DiagnosticSeverity,
	DiagnosticKind,
	Diagnostic,
	parseDiagnostics
} from './diagnostics.ts';
export type { AnalysisLog } from './log.ts';
