/**
 * The problems an analysis finds, as data: `Diagnostic`, a union on `kind`, and helpers to read an
 * array of them.
 *
 * Analysis doesn't stop at a file or a declaration that it can't read. It adds a diagnostic and
 * goes on, so the output can be incomplete when nothing was thrown. The doc comment of each kind
 * says what its output lacks.
 *
 * The entry points do throw when there is nothing sound to analyze: for invalid options
 * (`createSourceOptions`), a tsconfig that can't be loaded (`loadTsconfig`), a failed discovery
 * (`discoverSourceFiles`), or a Svelte older than 5. They also throw for duplicate names when asked
 * to, with `onDuplicates: 'throw'`.
 *
 * ```ts
 * const {modules, diagnostics} = await analyze({sourceFiles, sourceOptions});
 *
 * for (const error of errorsOf(diagnostics)) {
 *   console.error(formatDiagnostic(error));
 * }
 * for (const {tagName, message} of byKind(diagnostics, 'misplaced_tag')) {
 *   console.warn(tagName, message);
 * }
 * ```
 *
 * The array is plain data, so it can be stored or sent as JSON. `parseAnalyzeResult` reads back a
 * whole result, and `parseDiagnostics` an array on its own.
 *
 * @module
 */

import * as s from '@fuzdev/fuz_schema/schema.ts';

import { parseWithSummary } from './schema.ts';

// Severity

/**
 * How bad a diagnostic is. A kind always has the same severity (`DiagnosticKind`).
 *
 * - `'error'`: a whole file is missing its declarations, because it couldn't be read or transformed
 * - `'warning'`: anything else, from a tag in the wrong place to a skipped module
 *
 * The CLI exits with 1 when there is an error, and with 0 when there are only warnings.
 */
export const DiagnosticSeverity = s.literals(['error', 'warning']);
export type DiagnosticSeverity = s.Infer<typeof DiagnosticSeverity>;

// Kind

/**
 * Discriminant for `Diagnostic` variant types.
 *
 * Severity is a stable per-kind property: `transform_failed` and
 * `module_unreadable` are always `error`, every other kind always `warning`.
 */
export const DiagnosticKind = s.literals([
	'type_extraction_failed',
	'signature_analysis_failed',
	'class_member_failed',
	'svelte_prop_failed',
	'module_skipped',
	'module_unreadable',
	'import_parse_failed',
	'duplicate_comment',
	'component_comment_mismatch',
	'misplaced_tag',
	'implementation_doc_hidden',
	'unknown_param',
	'unknown_cssprop',
	'malformed_tag',
	'duplicate_tag',
	'cssprop_default_mismatch',
	'source_map_failed',
	'duplicate_declaration',
	'transform_failed',
	'resolver_failed',
	'alias_lost',
	'commonjs_unsupported',
	'css_parse_failed',
	'css_lang_unsupported'
]);
export type DiagnosticKind = s.Infer<typeof DiagnosticKind>;

// Variants

/** The fields of every variant. Their docs are on `BaseDiagnosticEntries`. */
const baseDiagnosticFields = {
	file: s.string,
	line: s.optional(s.pipe(s.number, s.safe_integer, s.min_value(1))),
	column: s.optional(s.pipe(s.number, s.safe_integer, s.min_value(1))),
	message: s.string,
	severity: DiagnosticSeverity
};

/**
 * The type of the base fields, with their docs, which the variants' output types take from here.
 *
 * It's written out as an object type so that the emitted declarations name it once instead of
 * copying the fields into every variant. An alias of `typeof baseDiagnosticFields` would print its
 * structure, and an interface isn't assignable to `s.SchemaEntries`.
 */
type BaseDiagnosticEntries = {
	/**
	 * File path relative to project root, with no leading `/` or `./`. One outside the root starts
	 * with `../`, so joining it to the root gives the absolute path in either case.
	 *
	 * It names a file and not a module: `ModuleJson.path` is relative to `sourceRoot`, so `file`
	 * isn't a key into `modules`.
	 *
	 * `discoverSourceFiles` and `discoverFromExports` return diagnostics whose `message` can still
	 * hold an absolute path. A caller that runs discovery itself passes them through
	 * `normalizeDiagnosticPaths`.
	 *
	 * Code that adds a diagnostic during analysis writes the absolute path, which is made relative
	 * at the end. A path that is already relative is left alone, so a `ModuleJson.path` written
	 * here would come out as the path of another file.
	 */
	file: (typeof baseDiagnosticFields)['file'];
	/**
	 * The 1-based line, absent when no location is known. For a Svelte component it's a line of the
	 * `.svelte` file.
	 */
	line: (typeof baseDiagnosticFields)['line'];
	/** The 1-based column. It can be absent when `line` is present. */
	column: (typeof baseDiagnosticFields)['column'];
	/** What went wrong, for a person to read. It can hold line breaks. */
	message: (typeof baseDiagnosticFields)['message'];
	severity: (typeof baseDiagnosticFields)['severity'];
};

/** A variant's entries, with the base fields after `kind`. */
const diagnosticEntries = <T extends { kind: s.Schema } & s.SchemaEntries>({
	kind,
	...entries
}: T): T & BaseDiagnosticEntries => ({ kind, ...baseDiagnosticFields, ...entries }) as any;

// named through an interface for declaration emit, as in `types.ts`
const TypeExtractionDiagnosticEntries = diagnosticEntries({
	kind: s.literal('type_extraction_failed'),
	/**
	 * Name of the symbol whose type couldn't be extracted: a declaration, a member, or an index
	 * signature (`[key: string]`).
	 */
	symbolName: s.string
});
/** @nodocs */
export interface TypeExtractionDiagnosticSchema extends s.Schema<
	TypeExtractionDiagnostic,
	TypeExtractionDiagnosticInput,
	'object',
	typeof TypeExtractionDiagnosticEntries
> {}
/**
 * Reading a type threw an unexpected error, whose text is in `message`. The declaration or member
 * that has the type stays in the output with `partial: true`, without the fields that weren't read
 * yet.
 */
export const TypeExtractionDiagnostic: TypeExtractionDiagnosticSchema = s.object(
	TypeExtractionDiagnosticEntries
);
export interface TypeExtractionDiagnostic extends s.SchemaObjectOutput<
	typeof TypeExtractionDiagnosticEntries
> {}
/** The input `TypeExtractionDiagnostic` parses, with any field it defaults optional. */
export interface TypeExtractionDiagnosticInput extends s.SchemaObjectInput<
	typeof TypeExtractionDiagnosticEntries
> {}

const SignatureAnalysisDiagnosticEntries = diagnosticEntries({
	kind: s.literal('signature_analysis_failed'),
	/** Name of the function or method, or of the type that has the signature. */
	functionName: s.string
});
/** @nodocs */
export interface SignatureAnalysisDiagnosticSchema extends s.Schema<
	SignatureAnalysisDiagnostic,
	SignatureAnalysisDiagnosticInput,
	'object',
	typeof SignatureAnalysisDiagnosticEntries
> {}
/**
 * Reading a call or construct signature threw an unexpected error, whose text is in `message`. The
 * function, method, or type that has the signature stays in the output with `partial: true`,
 * without the fields that weren't read yet.
 */
export const SignatureAnalysisDiagnostic: SignatureAnalysisDiagnosticSchema = s.object(
	SignatureAnalysisDiagnosticEntries
);
export interface SignatureAnalysisDiagnostic extends s.SchemaObjectOutput<
	typeof SignatureAnalysisDiagnosticEntries
> {}
/** The input `SignatureAnalysisDiagnostic` parses, with any field it defaults optional. */
export interface SignatureAnalysisDiagnosticInput extends s.SchemaObjectInput<
	typeof SignatureAnalysisDiagnosticEntries
> {}

const ClassMemberDiagnosticEntries = diagnosticEntries({
	kind: s.literal('class_member_failed'),
	/** Name of the class, `<anonymous>` when it has none. */
	className: s.string,
	memberName: s.string
});
/** @nodocs */
export interface ClassMemberDiagnosticSchema extends s.Schema<
	ClassMemberDiagnostic,
	ClassMemberDiagnosticInput,
	'object',
	typeof ClassMemberDiagnosticEntries
> {}
/**
 * Reading a class member threw an unexpected error, whose text is in `message`. The member stays in
 * the output with `partial: true`, without the fields that weren't read yet.
 */
export const ClassMemberDiagnostic: ClassMemberDiagnosticSchema = s.object(
	ClassMemberDiagnosticEntries
);
export interface ClassMemberDiagnostic extends s.SchemaObjectOutput<
	typeof ClassMemberDiagnosticEntries
> {}
/** The input `ClassMemberDiagnostic` parses, with any field it defaults optional. */
export interface ClassMemberDiagnosticInput extends s.SchemaObjectInput<
	typeof ClassMemberDiagnosticEntries
> {}

const SveltePropDiagnosticEntries = diagnosticEntries({
	kind: s.literal('svelte_prop_failed'),
	componentName: s.string,
	/**
	 * Name of the prop, or the text of the `$props()` type when that couldn't be resolved, cut at
	 * 80 characters with a `…`.
	 */
	propName: s.string
});
/** @nodocs */
export interface SveltePropDiagnosticSchema extends s.Schema<
	SveltePropDiagnostic,
	SveltePropDiagnosticInput,
	'object',
	typeof SveltePropDiagnosticEntries
> {}
/**
 * Some or all of a component's props couldn't be read. `message` says which of these happened:
 *
 * - TypeScript threw on one prop's type. The prop stays, usually with the type `any`.
 * - The type of `$props()` doesn't resolve, as when a name in it doesn't exist or is imported from a
 *   missing file, or TypeScript threw on it. The component documents no props. The position is the
 *   type's.
 * - A legacy component's props type couldn't be found in what svelte2tsx generated. It documents no
 *   props, and there is one diagnostic for each `export let`, at its line.
 * - TypeScript threw on the type of `children`, so `acceptsChildren` can be `false` when it
 *   shouldn't be.
 *
 * One missing name in a larger type can go unreported. `Omit<Missing, 'a'>` gives no props and no
 * diagnostic, and a prop whose own type is missing gives none either.
 *
 * Nothing is marked `partial`. In the first case the position is absent when the prop is declared
 * outside the component, as in an imported props type.
 */
export const SveltePropDiagnostic: SveltePropDiagnosticSchema = s.object(
	SveltePropDiagnosticEntries
);
export interface SveltePropDiagnostic extends s.SchemaObjectOutput<
	typeof SveltePropDiagnosticEntries
> {}
/** The input `SveltePropDiagnostic` parses, with any field it defaults optional. */
export interface SveltePropDiagnosticInput extends s.SchemaObjectInput<
	typeof SveltePropDiagnosticEntries
> {}

const ModuleSkippedDiagnosticEntries = diagnosticEntries({
	kind: s.literal('module_skipped'),
	reason: s.literals(['not_in_program', 'no_analyzer', 'requires_program'])
});
/** @nodocs */
export interface ModuleSkippedDiagnosticSchema extends s.Schema<
	ModuleSkippedDiagnostic,
	ModuleSkippedDiagnosticInput,
	'object',
	typeof ModuleSkippedDiagnosticEntries
> {}
/**
 * A source file was left out of the analysis. It has no entry in `modules`, and no other module
 * lists it in its `dependencies` or `dependents`.
 *
 * - `not_in_program`: TypeScript's program doesn't have the file. A custom `getAnalyzerType` that
 *   calls a `.vue` file TypeScript leads here, since TypeScript doesn't load that extension.
 * - `no_analyzer`: `getAnalyzerType` gave the file no analyzer.
 * - `requires_program`: a Svelte file was passed to `analyzeModule` or `analyzeCore` without its
 *   transformed code. Use `analyze` or a session, which transform it.
 *
 * A file that discovery couldn't read is a `module_unreadable` instead.
 */
export const ModuleSkippedDiagnostic: ModuleSkippedDiagnosticSchema = s.object(
	ModuleSkippedDiagnosticEntries
);
export interface ModuleSkippedDiagnostic extends s.SchemaObjectOutput<
	typeof ModuleSkippedDiagnosticEntries
> {}
/** The input `ModuleSkippedDiagnostic` parses, with any field it defaults optional. */
export interface ModuleSkippedDiagnosticInput extends s.SchemaObjectInput<
	typeof ModuleSkippedDiagnosticEntries
> {}

const ModuleUnreadableDiagnosticEntries = diagnosticEntries({
	kind: s.literal('module_unreadable')
});
/** @nodocs */
export interface ModuleUnreadableDiagnosticSchema extends s.Schema<
	ModuleUnreadableDiagnostic,
	ModuleUnreadableDiagnosticInput,
	'object',
	typeof ModuleUnreadableDiagnosticEntries
> {}
/**
 * A file that the `exports` of `package.json` lead to exists but couldn't be read, for lack of
 * permission for example. It has no entry in `modules`.
 *
 * Only discovery from `exports` reports this (`discoverFromExports`). Discovery by globs throws
 * instead.
 */
export const ModuleUnreadableDiagnostic: ModuleUnreadableDiagnosticSchema = s.object(
	ModuleUnreadableDiagnosticEntries
);
export interface ModuleUnreadableDiagnostic extends s.SchemaObjectOutput<
	typeof ModuleUnreadableDiagnosticEntries
> {}
/** The input `ModuleUnreadableDiagnostic` parses, with any field it defaults optional. */
export interface ModuleUnreadableDiagnosticInput extends s.SchemaObjectInput<
	typeof ModuleUnreadableDiagnosticEntries
> {}

const ImportParseDiagnosticEntries = diagnosticEntries({ kind: s.literal('import_parse_failed') });
/** @nodocs */
export interface ImportParseDiagnosticSchema extends s.Schema<
	ImportParseDiagnostic,
	ImportParseDiagnosticInput,
	'object',
	typeof ImportParseDiagnosticEntries
> {}
/**
 * Scanning a file for its imports threw. The module is still analyzed, but has no `dependencies`.
 * This isn't expected in practice, since the scan tolerates malformed source.
 */
export const ImportParseDiagnostic: ImportParseDiagnosticSchema = s.object(
	ImportParseDiagnosticEntries
);
export interface ImportParseDiagnostic extends s.SchemaObjectOutput<
	typeof ImportParseDiagnosticEntries
> {}
/** The input `ImportParseDiagnostic` parses, with any field it defaults optional. */
export interface ImportParseDiagnosticInput extends s.SchemaObjectInput<
	typeof ImportParseDiagnosticEntries
> {}

const DuplicateCommentDiagnosticEntries = diagnosticEntries({
	kind: s.literal('duplicate_comment'),
	/** Which comment has more than one source. */
	commentType: s.literals(['module_comment', 'doc_comment'])
});
/** @nodocs */
export interface DuplicateCommentDiagnosticSchema extends s.Schema<
	DuplicateCommentDiagnostic,
	DuplicateCommentDiagnosticInput,
	'object',
	typeof DuplicateCommentDiagnosticEntries
> {}
/**
 * A Svelte component has the same kind of comment in more than one place. Only one is used, and the
 * prose and tags of the others are ignored. Move what they say into that one, which `message`
 * names, and delete them.
 *
 * - `doc_comment`: the JSDoc in the script is used over the HTML `@component` comment
 * - `module_comment`: the `@module` comment in the `<script>` is used first, then the one in the
 *   `<script module>`, then the HTML one. One that holds only misplaced tags gives way to the next.
 *
 * There is no line or column.
 */
export const DuplicateCommentDiagnostic: DuplicateCommentDiagnosticSchema = s.object(
	DuplicateCommentDiagnosticEntries
);
export interface DuplicateCommentDiagnostic extends s.SchemaObjectOutput<
	typeof DuplicateCommentDiagnosticEntries
> {}
/** The input `DuplicateCommentDiagnostic` parses, with any field it defaults optional. */
export interface DuplicateCommentDiagnosticInput extends s.SchemaObjectInput<
	typeof DuplicateCommentDiagnosticEntries
> {}

const ComponentCommentMismatchDiagnosticEntries = diagnosticEntries({
	kind: s.literal('component_comment_mismatch')
});
/** @nodocs */
export interface ComponentCommentMismatchDiagnosticSchema extends s.Schema<
	ComponentCommentMismatchDiagnostic,
	ComponentCommentMismatchDiagnosticInput,
	'object',
	typeof ComponentCommentMismatchDiagnosticEntries
> {}
/**
 * svelte2tsx, and so an editor's hover, documents a component with a different HTML comment than
 * the output does.
 *
 * The output takes the first comment with a line that starts with `@component`, or none. svelte2tsx
 * takes the last one that has `@component` anywhere, so a mention in another comment's prose is
 * enough to win. `line` is the comment that svelte2tsx picks: reword its `@component` to make the
 * two agree.
 *
 * This isn't reported when JSDoc in the script documents the component.
 */
export const ComponentCommentMismatchDiagnostic: ComponentCommentMismatchDiagnosticSchema =
	s.object(ComponentCommentMismatchDiagnosticEntries);
export interface ComponentCommentMismatchDiagnostic extends s.SchemaObjectOutput<
	typeof ComponentCommentMismatchDiagnosticEntries
> {}
/** The input `ComponentCommentMismatchDiagnostic` parses, with any field it defaults optional. */
export interface ComponentCommentMismatchDiagnosticInput extends s.SchemaObjectInput<
	typeof ComponentCommentMismatchDiagnosticEntries
> {}

const MisplacedTagDiagnosticEntries = diagnosticEntries({
	kind: s.literal('misplaced_tag'),
	/**
	 * The tag name without the `@` prefix (e.g., `'example'`, `'deprecated'`).
	 * A synonym reports its canonical name: `@return` as `'returns'`,
	 * `@defaultValue` as `'default'`.
	 */
	tagName: s.literals([
		'example',
		'deprecated',
		'internal',
		'since',
		'see',
		'throws',
		'mutates',
		'default',
		'nodocs',
		'param',
		'returns',
		'cssprop'
	]),
	/**
	 * Name of the function or method that has the overload, or of the declaration that has the
	 * `@cssprop`. Absent for a tag in a module comment.
	 */
	functionName: s.optional(s.string)
});
/** @nodocs */
export interface MisplacedTagDiagnosticSchema extends s.Schema<
	MisplacedTagDiagnostic,
	MisplacedTagDiagnosticInput,
	'object',
	typeof MisplacedTagDiagnosticEntries
> {}
/**
 * A tag has no effect where it's written, so the output drops it.
 *
 * - **On an overload after the first**: a tag that describes the function as a whole (`@example`,
 *   `@deprecated`, `@internal`, `@since`, `@see`, `@throws`, `@mutates`, `@default`, `@nodocs`).
 *   Move it to the first overload's comment. There is one diagnostic per tag name, at the overload.
 * - **In a module comment**: a tag that only describes a declaration (`@param`, `@returns`,
 *   `@throws`, `@mutates`, `@default`, `@nodocs`, `@cssprop`). There is one diagnostic per tag
 *   name, with no line or column. To leave a module out of the output, use the `exclude` patterns
 *   and not `@nodocs`.
 * - **On an exported declaration that isn't a component**: `@cssprop`, with one diagnostic per
 *   declaration. On a member, a prop, or an overload after the first, `@cssprop` is dropped with no
 *   warning.
 */
export const MisplacedTagDiagnostic: MisplacedTagDiagnosticSchema = s.object(
	MisplacedTagDiagnosticEntries
);
export interface MisplacedTagDiagnostic extends s.SchemaObjectOutput<
	typeof MisplacedTagDiagnosticEntries
> {}
/** The input `MisplacedTagDiagnostic` parses, with any field it defaults optional. */
export interface MisplacedTagDiagnosticInput extends s.SchemaObjectInput<
	typeof MisplacedTagDiagnosticEntries
> {}

const ImplementationDocHiddenDiagnosticEntries = diagnosticEntries({
	kind: s.literal('implementation_doc_hidden'),
	functionName: s.string
});
/** @nodocs */
export interface ImplementationDocHiddenDiagnosticSchema extends s.Schema<
	ImplementationDocHiddenDiagnostic,
	ImplementationDocHiddenDiagnosticInput,
	'object',
	typeof ImplementationDocHiddenDiagnosticEntries
> {}
/**
 * The implementation of an overloaded function, method, or constructor has a doc comment, which is
 * dropped from the output, tags included. Move what it says to the first overload's comment.
 *
 * Only the overloads are public, so TypeScript's hover hides the comment too. In JS the
 * implementation's comment is a JSDoc block of the function with no `@overload` tag. A comment of
 * types alone (`@param {string} a`) isn't reported.
 *
 * The position is the implementation's.
 */
export const ImplementationDocHiddenDiagnostic: ImplementationDocHiddenDiagnosticSchema = s.object(
	ImplementationDocHiddenDiagnosticEntries
);
export interface ImplementationDocHiddenDiagnostic extends s.SchemaObjectOutput<
	typeof ImplementationDocHiddenDiagnosticEntries
> {}
/** The input `ImplementationDocHiddenDiagnostic` parses, with any field it defaults optional. */
export interface ImplementationDocHiddenDiagnosticInput extends s.SchemaObjectInput<
	typeof ImplementationDocHiddenDiagnosticEntries
> {}

const UnknownParamDiagnosticEntries = diagnosticEntries({
	kind: s.literal('unknown_param'),
	/** The name in the tag, whole when it is dotted (`opts.a`). */
	paramName: s.string,
	functionName: s.string
});
/** @nodocs */
export interface UnknownParamDiagnosticSchema extends s.Schema<
	UnknownParamDiagnostic,
	UnknownParamDiagnosticInput,
	'object',
	typeof UnknownParamDiagnosticEntries
> {}
/**
 * A `@param` tag matches no parameter of its function, so its text is nowhere in the output.
 * Usually the name is a typo, or the parameter was renamed.
 *
 * A dotted name is checked up to its first dot: `opts.a` matches a parameter `opts` that has no
 * `a`. The position is the function's, not the tag's.
 */
export const UnknownParamDiagnostic: UnknownParamDiagnosticSchema = s.object(
	UnknownParamDiagnosticEntries
);
export interface UnknownParamDiagnostic extends s.SchemaObjectOutput<
	typeof UnknownParamDiagnosticEntries
> {}
/** The input `UnknownParamDiagnostic` parses, with any field it defaults optional. */
export interface UnknownParamDiagnosticInput extends s.SchemaObjectInput<
	typeof UnknownParamDiagnosticEntries
> {}

const UnknownCsspropDiagnosticEntries = diagnosticEntries({
	kind: s.literal('unknown_cssprop'),
	/** The custom property the `@cssprop` tag names, `--` included. */
	propertyName: s.string,
	componentName: s.string
});
/** @nodocs */
export interface UnknownCsspropDiagnosticSchema extends s.Schema<
	UnknownCsspropDiagnostic,
	UnknownCsspropDiagnosticInput,
	'object',
	typeof UnknownCsspropDiagnosticEntries
> {}
/**
 * A component's `@cssprop` tag names a custom property that the component never reads with `var()`.
 * Usually the name is a typo, or the style has changed. A property that is there for child
 * components to read is reported too.
 *
 * The entry stays in `ComponentDeclarationJson.cssCustomProperties`, whose doc comment says which
 * reads count. `line` is the tag's, or the component's for a tag that doesn't start its line.
 * Nothing is reported when the styles couldn't be read (`css_parse_failed`,
 * `css_lang_unsupported`).
 */
export const UnknownCsspropDiagnostic: UnknownCsspropDiagnosticSchema = s.object(
	UnknownCsspropDiagnosticEntries
);
export interface UnknownCsspropDiagnostic extends s.SchemaObjectOutput<
	typeof UnknownCsspropDiagnosticEntries
> {}
/** The input `UnknownCsspropDiagnostic` parses, with any field it defaults optional. */
export interface UnknownCsspropDiagnosticInput extends s.SchemaObjectInput<
	typeof UnknownCsspropDiagnosticEntries
> {}

const MalformedTagDiagnosticEntries = diagnosticEntries({
	kind: s.literal('malformed_tag'),
	/** The tag name without the `@` prefix; a synonym reports its canonical name. */
	tagName: s.literals(['cssprop']),
	/** Name of the declaration whose doc comment carries the tag. */
	declarationName: s.string
});
/** @nodocs */
export interface MalformedTagDiagnosticSchema extends s.Schema<
	MalformedTagDiagnostic,
	MalformedTagDiagnosticInput,
	'object',
	typeof MalformedTagDiagnosticEntries
> {}
/**
 * A tag's text isn't in the form that the tag takes, so the tag is dropped.
 *
 * Only the `@cssprop` tags of a component's doc comment are checked. The text has to name a custom
 * property, with its `--`: `@cssprop {<color>} [--a=red] - Description 1`, where the braces, the
 * brackets, and the default are optional (`parseCsspropTagText`). `line` is the tag's, or the
 * component's for a tag that doesn't start its line.
 */
export const MalformedTagDiagnostic: MalformedTagDiagnosticSchema = s.object(
	MalformedTagDiagnosticEntries
);
export interface MalformedTagDiagnostic extends s.SchemaObjectOutput<
	typeof MalformedTagDiagnosticEntries
> {}
/** The input `MalformedTagDiagnostic` parses, with any field it defaults optional. */
export interface MalformedTagDiagnosticInput extends s.SchemaObjectInput<
	typeof MalformedTagDiagnosticEntries
> {}

const DuplicateTagDiagnosticEntries = diagnosticEntries({
	kind: s.literal('duplicate_tag'),
	/** The tag name without the `@` prefix; a synonym reports its canonical name. */
	tagName: s.literals(['cssprop']),
	/** Name of the declaration whose doc comment carries the tags. */
	declarationName: s.string,
	/** What is repeated: for `@cssprop`, the property's name, `--` included. */
	key: s.string
});
/** @nodocs */
export interface DuplicateTagDiagnosticSchema extends s.Schema<
	DuplicateTagDiagnostic,
	DuplicateTagDiagnosticInput,
	'object',
	typeof DuplicateTagDiagnosticEntries
> {}
/**
 * A tag repeats an earlier one in the same comment, so it's dropped and the first one is kept.
 *
 * Only the `@cssprop` tags of a component's doc comment are checked, by the property they name.
 * `line` is the later tag's, or the component's for a tag that doesn't start its line.
 */
export const DuplicateTagDiagnostic: DuplicateTagDiagnosticSchema = s.object(
	DuplicateTagDiagnosticEntries
);
export interface DuplicateTagDiagnostic extends s.SchemaObjectOutput<
	typeof DuplicateTagDiagnosticEntries
> {}
/** The input `DuplicateTagDiagnostic` parses, with any field it defaults optional. */
export interface DuplicateTagDiagnosticInput extends s.SchemaObjectInput<
	typeof DuplicateTagDiagnosticEntries
> {}

const CsspropDefaultMismatchDiagnosticEntries = diagnosticEntries({
	kind: s.literal('cssprop_default_mismatch'),
	/** The custom property the `@cssprop` tag names, `--` included. */
	propertyName: s.string,
	componentName: s.string,
	/** The tag's bracketed default, verbatim. */
	default: s.string,
	/** The style's fallback for the property, verbatim (`ComponentCssPropertyJson.fallback`). */
	fallback: s.string
});
/** @nodocs */
export interface CsspropDefaultMismatchDiagnosticSchema extends s.Schema<
	CsspropDefaultMismatchDiagnostic,
	CsspropDefaultMismatchDiagnosticInput,
	'object',
	typeof CsspropDefaultMismatchDiagnosticEntries
> {}
/**
 * A component's `@cssprop` tag documents a default (`[--a=1px]`) that isn't what the style falls
 * back to (`ComponentCssPropertyJson.fallback`). Usually the style changed after the tag was
 * written.
 *
 * The two are compared as text, with a run of whitespace as one space, so `red` against `#f00` is
 * reported too. The entry keeps both. `line` is the entry's `sourceLine`. A property with no
 * fallback isn't checked.
 */
export const CsspropDefaultMismatchDiagnostic: CsspropDefaultMismatchDiagnosticSchema = s.object(
	CsspropDefaultMismatchDiagnosticEntries
);
export interface CsspropDefaultMismatchDiagnostic extends s.SchemaObjectOutput<
	typeof CsspropDefaultMismatchDiagnosticEntries
> {}
/** The input `CsspropDefaultMismatchDiagnostic` parses, with any field it defaults optional. */
export interface CsspropDefaultMismatchDiagnosticInput extends s.SchemaObjectInput<
	typeof CsspropDefaultMismatchDiagnosticEntries
> {}

const DuplicateDeclarationDiagnosticEntries = diagnosticEntries({
	kind: s.literal('duplicate_declaration'),
	declarationName: s.string,
	/**
	 * The `ModuleJson.path` of each declaration with the name, so relative to `sourceRoot` and not
	 * to the project root as `file` is. A module that declares the name twice is listed twice, as
	 * when a component exports its own name from `<script module>`.
	 */
	modules: s.pipe(s.array(s.string), s.min_length(2))
});
/** @nodocs */
export interface DuplicateDeclarationDiagnosticSchema extends s.Schema<
	DuplicateDeclarationDiagnostic,
	DuplicateDeclarationDiagnosticInput,
	'object',
	typeof DuplicateDeclarationDiagnosticEntries
> {}
/**
 * Different declarations in the output have the same name. This is reported only when
 * `onDuplicates` is set, for a package whose exports have to be unique across its modules
 * (`OnDuplicates`).
 *
 * Rename one of them, or leave it out with `@nodocs`. A re-export isn't a duplicate of what it
 * re-exports, and `default` exports aren't compared. `file` and `line` are the first declaration's.
 */
export const DuplicateDeclarationDiagnostic: DuplicateDeclarationDiagnosticSchema = s.object(
	DuplicateDeclarationDiagnosticEntries
);
export interface DuplicateDeclarationDiagnostic extends s.SchemaObjectOutput<
	typeof DuplicateDeclarationDiagnosticEntries
> {}
/** The input `DuplicateDeclarationDiagnostic` parses, with any field it defaults optional. */
export interface DuplicateDeclarationDiagnosticInput extends s.SchemaObjectInput<
	typeof DuplicateDeclarationDiagnosticEntries
> {}

const SourceMapFailedDiagnosticEntries = diagnosticEntries({
	kind: s.literal('source_map_failed')
});
/** @nodocs */
export interface SourceMapFailedDiagnosticSchema extends s.Schema<
	SourceMapFailedDiagnostic,
	SourceMapFailedDiagnosticInput,
	'object',
	typeof SourceMapFailedDiagnosticEntries
> {}
/**
 * The source map of the code that svelte2tsx generated for a component couldn't be parsed. The
 * component is still analyzed, but positions in the generated code can't be turned into positions
 * in the `.svelte` file.
 *
 * A diagnostic with such a position loses its `line` and `column`. The `sourceLine` of a
 * `<script module>` export stays a line of the generated code, and the component's own is 1.
 */
export const SourceMapFailedDiagnostic: SourceMapFailedDiagnosticSchema = s.object(
	SourceMapFailedDiagnosticEntries
);
export interface SourceMapFailedDiagnostic extends s.SchemaObjectOutput<
	typeof SourceMapFailedDiagnosticEntries
> {}
/** The input `SourceMapFailedDiagnostic` parses, with any field it defaults optional. */
export interface SourceMapFailedDiagnosticInput extends s.SchemaObjectInput<
	typeof SourceMapFailedDiagnosticEntries
> {}

const TransformFailedDiagnosticEntries = diagnosticEntries({ kind: s.literal('transform_failed') });
/** @nodocs */
export interface TransformFailedDiagnosticSchema extends s.Schema<
	TransformFailedDiagnostic,
	TransformFailedDiagnosticInput,
	'object',
	typeof TransformFailedDiagnosticEntries
> {}
/**
 * svelte2tsx couldn't transform a `.svelte` file, usually because of a syntax error in the markup,
 * which `message` describes. A syntax error in a script isn't reported. The module is in the output
 * as a placeholder with `partial: true` and no declarations.
 */
export const TransformFailedDiagnostic: TransformFailedDiagnosticSchema = s.object(
	TransformFailedDiagnosticEntries
);
export interface TransformFailedDiagnostic extends s.SchemaObjectOutput<
	typeof TransformFailedDiagnosticEntries
> {}
/** The input `TransformFailedDiagnostic` parses, with any field it defaults optional. */
export interface TransformFailedDiagnosticInput extends s.SchemaObjectInput<
	typeof TransformFailedDiagnosticEntries
> {}

const ResolverFailedDiagnosticEntries = diagnosticEntries({
	kind: s.literal('resolver_failed'),
	/** The import specifier the resolver failed on. */
	specifier: s.string
});
/** @nodocs */
export interface ResolverFailedDiagnosticSchema extends s.Schema<
	ResolverFailedDiagnostic,
	ResolverFailedDiagnosticInput,
	'object',
	typeof ResolverFailedDiagnosticEntries
> {}
/**
 * The import resolver threw for a specifier, so the module lacks that dependency. This points to a
 * bug in the resolver, which should return `null` for a specifier it can't resolve. That isn't
 * reported.
 *
 * In a session, a later `setFiles` that adds files tries the specifier again, if it uses the same
 * resolver. A bare function passed to each call is a new one each time. If the specifier resolves
 * then, the dependency is added and this diagnostic goes away.
 */
export const ResolverFailedDiagnostic: ResolverFailedDiagnosticSchema = s.object(
	ResolverFailedDiagnosticEntries
);
export interface ResolverFailedDiagnostic extends s.SchemaObjectOutput<
	typeof ResolverFailedDiagnosticEntries
> {}
/** The input `ResolverFailedDiagnostic` parses, with any field it defaults optional. */
export interface ResolverFailedDiagnosticInput extends s.SchemaObjectInput<
	typeof ResolverFailedDiagnosticEntries
> {}

const AliasLostDiagnosticEntries = diagnosticEntries({
	kind: s.literal('alias_lost'),
	aliasName: s.string
});
/** @nodocs */
export interface AliasLostDiagnosticSchema extends s.Schema<
	AliasLostDiagnostic,
	AliasLostDiagnosticInput,
	'object',
	typeof AliasLostDiagnosticEntries
> {}
/**
 * TypeScript drops the name of an exported type alias, so a place whose type is inferred documents
 * the expanded type and not the alias.
 *
 * This happens to an alias of an indexed access, a conditional type (`z.infer<typeof S>` is one),
 * or a `typeof`. It isn't reported for a union of literals, a brand, or an alias whose name
 * `typeInfo` recovers, as it does for most object types.
 *
 * To keep the name, write it at the place (`const a: Foo`), whose `typeInfo` then refers to it. An
 * alias of an object or tuple type can be an interface instead:
 * `interface Foo extends z.infer<typeof S> {}`. A `@nodocs` on the alias silences the warning.
 */
export const AliasLostDiagnostic: AliasLostDiagnosticSchema = s.object(AliasLostDiagnosticEntries);
export interface AliasLostDiagnostic extends s.SchemaObjectOutput<
	typeof AliasLostDiagnosticEntries
> {}
/** The input `AliasLostDiagnostic` parses, with any field it defaults optional. */
export interface AliasLostDiagnosticInput extends s.SchemaObjectInput<
	typeof AliasLostDiagnosticEntries
> {}

const CommonjsUnsupportedDiagnosticEntries = diagnosticEntries({
	kind: s.literal('commonjs_unsupported')
});
/** @nodocs */
export interface CommonjsUnsupportedDiagnosticSchema extends s.Schema<
	CommonjsUnsupportedDiagnostic,
	CommonjsUnsupportedDiagnosticInput,
	'object',
	typeof CommonjsUnsupportedDiagnosticEntries
> {}
/**
 * A JS file exports with CommonJS (`module.exports = …`, `exports.a = …`), which isn't supported.
 * The module is in the output with no declarations. Export with ES syntax to document it. The
 * position is the first such assignment.
 *
 * Some CommonJS files give no warning:
 *
 * - Under `node16`, `nodenext`, or `moduleDetection: 'force'`, TypeScript reads CommonJS exports
 *   itself. `exports.a = …` is documented then, and `module.exports = {a: 1}` or a function isn't.
 * - Otherwise, exports made another way, such as in a block or with
 *   `Object.defineProperty(exports, …)`, are documented nowhere.
 * - In a file that also has ES syntax, only the ES exports are documented.
 */
export const CommonjsUnsupportedDiagnostic: CommonjsUnsupportedDiagnosticSchema = s.object(
	CommonjsUnsupportedDiagnosticEntries
);
export interface CommonjsUnsupportedDiagnostic extends s.SchemaObjectOutput<
	typeof CommonjsUnsupportedDiagnosticEntries
> {}
/** The input `CommonjsUnsupportedDiagnostic` parses, with any field it defaults optional. */
export interface CommonjsUnsupportedDiagnosticInput extends s.SchemaObjectInput<
	typeof CommonjsUnsupportedDiagnosticEntries
> {}

const CssParseFailedDiagnosticEntries = diagnosticEntries({ kind: s.literal('css_parse_failed') });
/** @nodocs */
export interface CssParseFailedDiagnosticSchema extends s.Schema<
	CssParseFailedDiagnostic,
	CssParseFailedDiagnosticInput,
	'object',
	typeof CssParseFailedDiagnosticEntries
> {}
/**
 * Svelte's parser rejected a component, usually for malformed CSS, so the custom properties that
 * its styles read aren't known. `ComponentDeclarationJson.cssCustomProperties` has only the ones
 * documented with `@cssprop`. The rest of the component is documented as usual. The position is the
 * one in the parser's error, when it has one.
 */
export const CssParseFailedDiagnostic: CssParseFailedDiagnosticSchema = s.object(
	CssParseFailedDiagnosticEntries
);
export interface CssParseFailedDiagnostic extends s.SchemaObjectOutput<
	typeof CssParseFailedDiagnosticEntries
> {}
/** The input `CssParseFailedDiagnostic` parses, with any field it defaults optional. */
export interface CssParseFailedDiagnosticInput extends s.SchemaObjectInput<
	typeof CssParseFailedDiagnosticEntries
> {}

const CssLangUnsupportedDiagnosticEntries = diagnosticEntries({
	kind: s.literal('css_lang_unsupported'),
	/** The style tag's `lang` (or `type`) value, as written (`scss`, `text/postcss`). */
	lang: s.string
});
/** @nodocs */
export interface CssLangUnsupportedDiagnosticSchema extends s.Schema<
	CssLangUnsupportedDiagnostic,
	CssLangUnsupportedDiagnosticInput,
	'object',
	typeof CssLangUnsupportedDiagnosticEntries
> {}
/**
 * A component's `<style>` is in a preprocessor language (`lang="scss"`, `type="text/postcss"`), so
 * the custom properties that the component reads aren't known, in its markup either.
 * `ComponentDeclarationJson.cssCustomProperties` has only the ones documented with `@cssprop`. The
 * position is the style tag's.
 */
export const CssLangUnsupportedDiagnostic: CssLangUnsupportedDiagnosticSchema = s.object(
	CssLangUnsupportedDiagnosticEntries
);
export interface CssLangUnsupportedDiagnostic extends s.SchemaObjectOutput<
	typeof CssLangUnsupportedDiagnosticEntries
> {}
/** The input `CssLangUnsupportedDiagnostic` parses, with any field it defaults optional. */
export interface CssLangUnsupportedDiagnosticInput extends s.SchemaObjectInput<
	typeof CssLangUnsupportedDiagnosticEntries
> {}

/**
 * One problem that an analysis found. Each `kind` is a variant with its own fields, and its doc
 * comment says what the problem means for the output.
 *
 * In a session, the kind also decides how long a diagnostic lasts:
 *
 * - `transform_failed`, `source_map_failed`, `import_parse_failed`, and `resolver_failed` come from
 *   `setFile` and `setFiles`. They stay with the file until it changes or is deleted, and `query`
 *   doesn't return them. `AnalysisSession.allIngestDiagnostics` does. A `resolver_failed` also goes
 *   when its specifier resolves later.
 * - `module_unreadable` comes from discovery, which a session doesn't run.
 * - Every other kind comes from `query`, which finds them anew each time.
 *
 * `analyze` and `analyzeFromFiles` return all of them in one array.
 */
export const Diagnostic = s.tagged_union('kind', [
	TypeExtractionDiagnostic,
	SignatureAnalysisDiagnostic,
	ClassMemberDiagnostic,
	SveltePropDiagnostic,
	ModuleSkippedDiagnostic,
	ModuleUnreadableDiagnostic,
	ImportParseDiagnostic,
	DuplicateCommentDiagnostic,
	ComponentCommentMismatchDiagnostic,
	MisplacedTagDiagnostic,
	ImplementationDocHiddenDiagnostic,
	UnknownParamDiagnostic,
	UnknownCsspropDiagnostic,
	MalformedTagDiagnostic,
	DuplicateTagDiagnostic,
	CsspropDefaultMismatchDiagnostic,
	SourceMapFailedDiagnostic,
	DuplicateDeclarationDiagnostic,
	TransformFailedDiagnostic,
	ResolverFailedDiagnostic,
	AliasLostDiagnostic,
	CommonjsUnsupportedDiagnostic,
	CssParseFailedDiagnostic,
	CssLangUnsupportedDiagnostic
]);
// written out, not `s.Infer`, so the union keeps its name at use sites
export type Diagnostic =
	| TypeExtractionDiagnostic
	| SignatureAnalysisDiagnostic
	| ClassMemberDiagnostic
	| SveltePropDiagnostic
	| ModuleSkippedDiagnostic
	| ModuleUnreadableDiagnostic
	| ImportParseDiagnostic
	| DuplicateCommentDiagnostic
	| ComponentCommentMismatchDiagnostic
	| MisplacedTagDiagnostic
	| ImplementationDocHiddenDiagnostic
	| UnknownParamDiagnostic
	| UnknownCsspropDiagnostic
	| MalformedTagDiagnostic
	| DuplicateTagDiagnostic
	| CsspropDefaultMismatchDiagnostic
	| SourceMapFailedDiagnostic
	| DuplicateDeclarationDiagnostic
	| TransformFailedDiagnostic
	| ResolverFailedDiagnostic
	| AliasLostDiagnostic
	| CommonjsUnsupportedDiagnostic
	| CssParseFailedDiagnostic
	| CssLangUnsupportedDiagnostic;

const DiagnosticArray = s.array(Diagnostic);

/**
 * Validate an array of diagnostics that was stored or sent on its own. For a whole analysis result,
 * use `parseAnalyzeResult`.
 *
 * @param value - a parsed array, not its JSON text
 * @returns `value` itself, since a diagnostic has no defaults to fill in
 * @throws Error when `value` doesn't match the schema, its message a `path: message` line for each
 *   issue, up to a hundred. The class is fuz_schema's `SchemaError`, which has them on `issues`
 */
export const parseDiagnostics = (value: unknown): Array<Diagnostic> =>
	parseWithSummary(DiagnosticArray, value);

// Helpers

export const hasErrors = (diagnostics: Array<Diagnostic>): boolean =>
	diagnostics.some((d) => d.severity === 'error');

export const hasWarnings = (diagnostics: Array<Diagnostic>): boolean =>
	diagnostics.some((d) => d.severity === 'warning');

export const errorsOf = (diagnostics: Array<Diagnostic>): Array<Diagnostic> =>
	diagnostics.filter((d) => d.severity === 'error');

export const warningsOf = (diagnostics: Array<Diagnostic>): Array<Diagnostic> =>
	diagnostics.filter((d) => d.severity === 'warning');

export const byKind = <K extends DiagnosticKind>(
	diagnostics: Array<Diagnostic>,
	kind: K
): Array<Extract<Diagnostic, { kind: K }>> =>
	diagnostics.filter((d) => d.kind === kind) as Array<Extract<Diagnostic, { kind: K }>>;

/**
 * A diagnostic as text to print, like `./src/lib/a.ts:10:5: error: message`. The column, or the
 * whole position, is left out when the diagnostic has none.
 */
export const formatDiagnostic = (diagnostic: Diagnostic): string => {
	const { file, line, column, severity, message } = diagnostic;
	const location =
		line !== undefined ? (column !== undefined ? `${line}:${column}` : `${line}`) : '';
	const filePart = location ? `./${file}:${location}` : `./${file}`;
	return `${filePart}: ${severity}: ${message}`;
};
