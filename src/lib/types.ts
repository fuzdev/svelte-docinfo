/**
 * Metadata types for library source code analysis.
 *
 * These types represent the structure of `src/lib/` exports,
 * extracted at build time via TypeScript compiler analysis.
 * Used for generating API documentation and enabling code search.
 *
 * Hierarchy: `ModuleJson` → `DeclarationJson` (discriminated union on `kind`) → `MemberJson` (discriminated union on `kind`)
 *
 * ## Input/output split
 *
 * The schemas are fuz_schema schemas. Array fields default to `[]` and boolean
 * flags to `false` (`s.with_default_fn`, `s.with_default`), so they're optional in
 * serialized JSON (compact) but guaranteed after parsing. Input types
 * (`ModuleJsonInput`, `DeclarationJsonInput`, `ComponentPropJsonInput`) accept
 * the omitted fields; output types (`ModuleJson`, `DeclarationJson`,
 * `ComponentPropJson`) guarantee them. Use `compactReplacer` (in
 * `declaration-helpers.ts`) with `JSON.stringify` for compact output, and
 * `parseModuleJson` (or `parseAnalyzeResult` in `analyze-core.ts`) to
 * validate and restore the defaults — the parse helpers are the stable
 * entry points, independent of the schema library.
 *
 * Array defaults are factories (`s.with_default_fn(…, () => [])`):
 * `s.with_default` returns its value as-is, so a literal `[]` would be one
 * array shared by every parse.
 *
 * ## Discriminated union
 *
 * `DeclarationJson` is an `s.tagged_union` on `kind` over these variants:
 * `FunctionDeclarationJson`, `ClassDeclarationJson`, `InterfaceDeclarationJson`,
 * `TypeDeclarationJson`, `VariableDeclarationJson`, `EnumDeclarationJson`,
 * `ComponentDeclarationJson`, `SnippetDeclarationJson`, `NamespaceDeclarationJson`.
 * Each variant has only the fields relevant to that kind, enforced by
 * `s.object`. Use `isKind` (in `declaration-helpers.ts`) to narrow.
 *
 * `MemberJson` is similarly an `s.tagged_union` on `kind`, over
 * `FunctionMemberJson`, `VariableMemberJson`, `ConstructorMemberJson`.
 * Each variant has only the fields relevant to that member kind.
 *
 * Internal analysis code that constructs declarations incrementally uses
 * `DeclarationJsonBuild` — a permissive interface with all fields optional.
 * Validation at the `parseModuleJson` boundary enforces variant correctness.
 *
 * @see `declaration-helpers.ts` for display formatting and type narrowing utilities
 * @see `analyze.ts` for the main analysis entry points
 * @see `tsdoc.ts` for JSDoc/TSDoc extraction into these types
 * @see `postprocess.ts` for post-processing (`mergeReExports`, `findDuplicates`)
 *
 * @module
 */

import * as s from '@fuzdev/fuz_schema/schema.ts';

import { parseWithSummary } from './schema.ts';

/**
 * The kind of top-level exported declaration.
 *
 * Does not include `'constructor'` — constructors only appear as `MemberKind`
 * (nested in classes, interfaces, or types with construct signatures), never as
 * top-level module exports.
 */
export const DeclarationKind = s.literals([
	'type',
	'function',
	'variable',
	'class',
	'interface',
	'enum',
	'component',
	'snippet',
	'namespace'
]);
export type DeclarationKind = s.Infer<typeof DeclarationKind>;

/**
 * TypeScript modifier keywords extracted from declarations.
 *
 * Only modifiers that appear on public API members are included.
 * Private members (including `#field` syntax) are filtered out during analysis.
 * Protected members are included as part of the extension API.
 */
export const DeclarationModifier = s.literals([
	'public',
	'protected',
	'readonly',
	'static',
	'abstract',
	'getter',
	'setter'
]);
export type DeclarationModifier = s.Infer<typeof DeclarationModifier>;

/**
 * Reactivity flavor for a variable declaration or class field, captured from
 * the rune call at the initializer (e.g., `let count = $state(0)`).
 *
 * Only the value-producing reactivity runes are represented here — `$props`
 * and `$bindable` are modeled separately as `ComponentPropJson.bindable`
 * (and prop-presence on the `props` array), which a legacy `export let` prop
 * sets too. A renderer wanting "all rune
 * annotations across declarations and props" needs to read both this field
 * and `ComponentPropJson.bindable`.
 *
 * - `$state` — deeply reactive proxy
 * - `$state.raw` — reference-only reactive (no proxy)
 * - `$derived` — recomputed from dependencies (re-assignable)
 * - `$derived.by` — same as `$derived`, with a function argument
 *
 * Detection is syntactic (AST-based) and runs on every analyzed file
 * regardless of extension. Most reactive declarations live in `.svelte`,
 * `.svelte.ts`, or `.svelte.js`, but the field will also surface on any
 * `.ts`/`.js` file that uses the same rune call patterns — by design, so
 * documentation pipelines can capture any rune-shaped declaration their
 * conventions choose to expose.
 */
export const Reactivity = s.literals(['$state', '$state.raw', '$derived', '$derived.by']);
export type Reactivity = s.Infer<typeof Reactivity>;

// Each exported object schema is named through interfaces so the emitted
// declarations reference it by name: `FooSchema` (`@nodocs`) for the schema,
// over the public `Foo` and `FooInput` for its output and input, which extend
// the types `s.object` computes from the entries (`FooEntries`). `Foo` merges
// with the const, whose JSDoc documents both, so TypeScript's errors and
// hovers print the public name. Unnamed, a declaration writes out an object
// schema's entries wherever the schema is held, so each container repeats the
// whole tree below it, which multiplies the declarations' size.
// `dist-types.test.ts` guards it. `FooSchema` extends `s.Schema` over `Foo`
// and `FooInput`, not `s.ObjectSchema<typeof FooEntries>`, whose output is the
// computed type: a schema holding it, like `ModuleJson.declarations`, would
// print that structurally in place of the name. A tagged union over such options
// needs no annotation: fuz_schema types it
// `s.TaggedUnionSchema<'kind', readonly [FooSchema, …]>`, each option by name.

/** A 1-based source line: a positive integer. */
const SourceLine = s.pipe(s.number, s.safe_integer, s.min_value(1));

/**
 * Structured type information — the machine-readable counterpart to the flat
 * type strings (`ParameterJson.type`, `ComponentPropJson.type`, the
 * `typeSignature` fields that carry a `typeInfo` sibling, and `returnType`
 * beside `returnTypeInfo`).
 *
 * **Absence contract**: the field holding a `TypeJson` is absent when the flat
 * string is the whole story — the type is terminal at the root (an intrinsic,
 * a plain object literal, a function type, a bare named reference). Present
 * only when the node carries structure the string can't: union/intersection
 * members, reference type arguments, enumerable literals; an array or tuple
 * qualifies when an element does (`readonly` alone doesn't — the flat string
 * carries it, except at alias roots where the relaxation emits the tree
 * regardless). A reference over the *empty* tuple is the one instantiation
 * that doesn't qualify: `Snippet<[]>` prints itself in full, so the tree would
 * wrap nothing (`Snippet<[a: string]>` still qualifies — its tuple has
 * elements). Nested nodes inside
 * a present tree are always populated (they have no flat-string sibling).
 *
 * One exception, on `TypeDeclarationJson` for type aliases: the checker prints
 * an aliased type as its bare alias name, so `type StrArr = string[]` has
 * `typeSignature: "StrArr"` — no flat sibling to defer to. There the tree is
 * emitted whatever its shape, except for object and function roots, whose
 * content the declaration's own `members` already carries. Interned types
 * (intrinsics, literals) don't carry an alias symbol and print structurally,
 * so `type Str = string` is still absent.
 *
 * **Expansion policy**: unions and intersections recurse into `members`; named
 * references keep `name` plus recursive `typeArgs`; arrays carry their
 * `element`; tuples carry `elements` (label, `?`/`...` markers, recursive
 * type); both mark `readonly` when written so (`readonly Tome[]`,
 * `ReadonlyArray<Tome>`, `readonly [a, b]`). Everything else is terminal:
 * object literals, function types, and
 * unclassified types (type parameters, conditional types, module objects)
 * carry only
 * `text`. Object property maps are deliberately not expanded. Recursion is
 * depth-capped; nodes past the cap degrade to `{kind: 'other', text}`.
 *
 * **Written annotations**: where a site has a written annotation the tree
 * follows what was written, not what the checker computes it to. A reference
 * keeps its written name and type arguments (`x: Uuid` is
 * `{kind: 'reference', name: 'Uuid'}` though the flat string prints its
 * branded expansion), a computed type (`keyof A`, `typeof a`, `A['b']`, a
 * conditional, mapped, or template literal type) is `{kind: 'other', text}`
 * over its source text, root included, unless the flat string already prints
 * it so, and a written intersection the checker distributed over a union is
 * an `intersection` of the written members. A written union's members and a
 * written tuple's elements follow their own written nodes the same way
 * (`keyof A | null` keeps `keyof A`). An object or function type literal whose
 * checker printing loses a name the source wrote (a lost alias expanded) is
 * terminal text printed from the written literal, root included
 * (`{ theme: Theme; }`), one line with comments dropped. Type-alias declaration roots,
 * annotations over another type than the site's, `typeof` over a value from a
 * package, and module-private alias names keep the checker's reading. Any
 * reference drops trailing type arguments identical to their parameter's
 * default (`x: A` is never `A<Default>`), and a bare one whose flat string
 * prints them keeps its node.
 *
 * **Alias policy**: `alias` is emitted whenever the checker reports an alias
 * symbol, root or nested — for a root node it may duplicate the flat string
 * (`type: "ColorScheme"` beside `alias: "ColorScheme"`), which is accepted for
 * uniformity: nested nodes have no flat sibling, and consumers get one lookup
 * key (`alias` on composites, `name` on references) at any depth. This covers
 * the composite kinds only. An aliased object type becomes a `reference` under
 * its alias name.
 *
 * svelte2tsx-generated aliases don't count. A component whose props have no
 * name of their own (an inline `$props()` annotation, a JS component's JSDoc)
 * types them through svelte2tsx's `$$ComponentProps`, which nothing exports;
 * a legacy component with slots, through the shims'
 * `__sveltets_2_PropsWithChildren`. The tree treats those aliases as absent:
 * they're never a `name` or `alias`, a project alias over one
 * (`type P = ComponentProps<typeof Button>`) recovers like any alias-lost type
 * (below), and where nothing recovers the structure is expanded. A root whose
 * flat string is the generated name, bare or as an array or tuple element
 * (`$$ComponentProps[]`), keeps its tree, except object and function roots of
 * a type alias, whose `members` carry them. The flat strings still print
 * `$$ComponentProps`. Generated names inside a terminal node's `text`
 * (`{ a: $$ComponentProps; }`, or an `other` node past the depth cap) are
 * printed as the checker prints them.
 *
 * **Callable classification**: callability is the load-bearing renderer
 * signal, so anything with a call signature is a `function` node — with one
 * narrow exception: a *named generic instantiation* (checker
 * `Reference`-flagged, symbol-named, carrying type arguments) classifies as a
 * `reference` even when callable, so `Snippet<[a: string]>` is a `reference`
 * whose tuple typeArg carries real elements, and an alias over one, nested,
 * references by the alias name (`type MySnippet = Snippet<[string]>` in a
 * union is `{kind: 'reference', name: 'MySnippet'}`; at its own declaration
 * root the self-alias skip applies and the `Snippet` reference shows
 * through). Bare signatures (`() => void`), aliased function types, and
 * anonymous or hybrid callables — non-generic callable interfaces included —
 * stay `function`, so their name survives only inside `text`
 * (`type Handler = (e: Event) => void` nested in a union is
 * `{kind: 'function', text: 'Handler'}`, which a whole-string type-link lookup
 * still resolves, but a structural walk can't distinguish from a printed
 * signature). The trees beside source-text types (`constraintInfo`,
 * `extendsInfo`, …) follow the written name instead: there a written callable
 * alias or interface is a `reference`.
 *
 * **Normalization**: the optional-widening `undefined` member is dropped from a
 * root union like the flat string drops it (`optional: true` carries it) — but
 * the flat string strips at the top level only, while the tree strips at every
 * `optional`-flagged position it expands, so `Snippet<[a: string, b?: number]>`
 * prints `b?: number | undefined` while the tuple element reports `number` with
 * `optional: true`. Treat `typeSignature` as the checker's canonical rendering
 * and the structured fields as normalized. At property sites the strip applies
 * only when the checker widened: under `exactOptionalPropertyTypes` an
 * author-written `undefined` on an optional property is kept (parameters and
 * tuple elements always strip). Separately, a `true | false` literal pair
 * collapses to the `boolean` intrinsic (the checker expands `boolean` inside
 * unions). A union reduced to one member by either rule becomes that member
 * directly, never a 1-member union.
 *
 * Terminal `text` fields are printed with `NoTruncation` up to a 1000-char
 * budget, past which the checker's own elided rendering is used — so `text` is
 * always a well-formed type string, and one node can't grow without bound the
 * way the depth cap prevents for the tree. The flat strings keep the checker's
 * default ~160-char truncation throughout (they are the checker's canonical
 * rendering; see `getTypeSignature`). The budget bites only on types whose
 * alias TypeScript dropped — an alias over an indexed access or conditional
 * (`z.infer<typeof S>`, valibot's `InferOutput`) carries no alias symbol, so
 * the checker expands its whole structure at every use. Terminal text is the
 * checker's otherwise, with the optional widening stripped inside it as the
 * tree strips it (an optional property's, parameter's, or tuple element's
 * `| undefined`; properties not under `exactOptionalPropertyTypes`), so
 * `{ a?: string; }` where the flat string prints `{ a?: string | undefined; }`.
 *
 * **Written-name recovery**: at each annotated position, each bare type
 * reference is resolved by checker type identity, and a type the checker has
 * no name for — the alias-dropped shapes above — emits
 * `{kind: 'reference', name}` instead of expanding, alias-lost unions and
 * intersections included. The annotated positions: return types (per overload
 * too), parameters, variables, type-alias declarations, properties of type
 * aliases, interfaces, and classes, index signatures, accessors (the getter's
 * return, else a setter-only accessor's parameter), component props, and
 * snippet parameters. The name resolves through import aliases to the
 * importable one (`import {Original as Renamed}` recovers `Original`); a name
 * the checker has is never overridden; `typeof` queries, import types, inline
 * type literals, and argument-carrying references (`z.infer<typeof S>` itself,
 * `Extract<D, {kind: K}>` — whose bare symbol name would misrepresent the
 * instantiation) never recover. A recovered bare reference is emitted even at
 * the root, relaxing the absence contract the way alias roots do: a
 * checker-named bare reference defers to a flat sibling printing the same
 * name, while a recovered one stands against the anonymous expansion, so the
 * name exists only in the tree. Both recovery channels still fire at the depth
 * cap, so a capped alias-lost type emits its reference instead of elided text.
 * A lost union written as one member of a larger union (`LostUnion | null`,
 * `'z' | LostUnion`) recovers as one `reference` member at its written
 * position, though the checker flattens its members into the outer union: the
 * written reference is the only trace left, so this needs a written union
 * (at the site, or an alias right-hand side like `type Opt = LostUnion | null`,
 * which then recovers at every use). It falls back to the expanded members
 * when they don't all survive as distinct members — `string` absorbing a
 * literal member (`LostUnion | string`), or a member written earlier
 * overlapping one (`'a' | LostUnion`) — and for a lost union that includes
 * `undefined` at an optional position, whose `undefined` the widening strip
 * removed, since the member-set match can't tell that strip from a type
 * operator removing `undefined` (`Exclude<LostUnion, undefined>`).
 *
 * **Registry recovery**: behind the written channel, unannotated positions
 * recover through the analyzed set's alias registry — any exported,
 * non-`@nodocs`, non-generic lost alias of an emitted module, matched by
 * checker type identity. A brand whose type the checker names by a generic's
 * instantiation (`Branded<string, "Uuid">` for `type Uuid = Infer<typeof
 * Uuid>`) recovers the same way, and through the written channel too, though
 * the type has an alias; the registry takes only the alias named by the
 * brand's own literal (`Uuid`), never another alias of the same type. A
 * registry-recovered reference additionally carries
 * `module`, the declaring module's `ModuleJson.path` — provenance for
 * collision-exact linking, and always an emitted module (gated modules never
 * register), so a consumer lookup by `(module, name)` can't dangle. `module`
 * appears only on registry-recovered references: written-channel recoveries
 * name whatever the author wrote (which may not be the registry's winner), and
 * checker-named references and alias-carrying `union`/`intersection` nodes
 * carry no provenance. Consumers must handle absence.
 *
 * **Member order and nested aliases**: union members follow the **written**
 * order wherever a written union node is recoverable: the alias declaration's
 * right-hand side for a non-generic aliased union (covering every use,
 * inferred ones included), else the annotation at the site. `null`/`undefined`
 * still sink last, and a member written as a named sub-union survives as its
 * own alias-carrying `union` node (`ColorScheme` stays nested, not flattened
 * literals) when the checker kept it grouped, and a written lost union as its
 * recovered `reference` (see written-name recovery). Elsewhere — inferred unions,
 * `keyof`, mapped and conditional results, generic alias instantiations —
 * members follow the checker's internal order, which depends on
 * type-creation history and can shift with unrelated edits. Flat strings
 * always print in the checker's order, so tree and flat string can list the
 * same members in different orders (written `ColorScheme | number` prints
 * `number | ColorScheme`); the tree is the one to read for author intent, such
 * as control options. One edge: the site lookup matches by member set, so a
 * union takes the order (and lost-union grouping) of the first union written
 * over the same members anywhere in that annotation — two written unions in
 * different orders (`['a' | 'b', 'b' | 'a']`) both read `"a" | "b"`, and an
 * unwritten one there (`Exclude<…>`) borrows a written one's order.
 */
export type TypeJson =
	/** A built-in type: `string`, `number`, `boolean`, `null`, `undefined`, `void`, `any`, `unknown`, `never`, `symbol`, `bigint`, `object`. */
	| { kind: 'intrinsic'; text: string }
	/**
	 * A literal type. `value` is the runtime value; `text` is the printed form —
	 * quoted for plain literals (`"'a'"` prints as `"a"`), the qualified member
	 * name for enum literals (`MyEnum.FOO`), so `{value, text}` doubles as a
	 * `{value, label}` pair for enum-aware consumers.
	 *
	 * A value JSON can't carry is a string instead, so every node serializes
	 * and round-trips: a bigint literal is its printed text (`1n` has `value`
	 * `"1n"`), and a non-finite number is its `String()` form — `"Infinity"`,
	 * `"-Infinity"`, or `"NaN"`. Those arise from a literal that overflows
	 * (`1e999`) and from enum members initialized to one (`A = 1 / 0`,
	 * `B = 0 / 0`). A number `value` is therefore always finite. A string
	 * `value` doesn't say on its own whether the literal is a string: for a
	 * plain literal `text` does, quoted only for a string (`"Infinity"` against
	 * `Infinity`), while an enum member's `text` is its name either way.
	 */
	| { kind: 'literal'; value: string | number | boolean; text: string }
	/**
	 * A named type reference: an interface, class, aliased object type, or
	 * generic instantiation — callable instantiations like `Snippet<[a: string]>`
	 * included (see the callable-classification policy above). `typeArgs` is
	 * present only for generic instantiations (`Map<string, Tome>`); a bare
	 * reference carries `name` alone. `module` — the declaring module's
	 * `ModuleJson.path`, always one this output emits — is present only on
	 * registry-recovered references (see the registry-recovery policy above).
	 */
	| { kind: 'reference'; name: string; module?: string; typeArgs?: Array<TypeJson> }
	/** An array type (`Tome[]`, `Array<Tome>`); `readonly` (emitted only when `true`) marks `readonly Tome[]` / `ReadonlyArray<Tome>`. */
	| { kind: 'array'; element: TypeJson; readonly?: boolean }
	/**
	 * A tuple type (`[a: string, b?: number]`); `readonly` (emitted only when
	 * `true`) marks `readonly [...]`. `elements` is absent for the empty tuple
	 * (`[]`, e.g. bare `Snippet`'s type argument) — absent, never `[]`, which
	 * `compactReplacer` would strip from the wire with no schema default to
	 * restore it. An empty tuple is also the one node that says nothing, so a
	 * reference over it doesn't qualify under the absence contract above; it
	 * appears only nested inside a tree something else earned.
	 */
	| { kind: 'tuple'; elements?: Array<TupleElementJson>; readonly?: boolean }
	/** A union; `alias` when written through a named alias (or an enum's name). */
	| { kind: 'union'; alias?: string; members: Array<TypeJson> }
	/** An intersection; `alias` when written through a named alias. */
	| { kind: 'intersection'; alias?: string; members: Array<TypeJson> }
	/**
	 * A function type, terminal: `text` only, no parameter structure. Covers
	 * anything with a call signature except named generic instantiations, which
	 * classify as `reference` (see the callable-classification policy above).
	 * `text` is whatever the checker prints, which is the alias or
	 * interface name when the type has one.
	 */
	| { kind: 'function'; text: string }
	/** An anonymous object type, terminal: `text` only, no property structure. */
	| { kind: 'object'; text: string }
	/**
	 * Anything unclassified — type parameters, conditional types, module
	 * objects (`typeof import("dep.ts")`, whose symbol name is the quoted
	 * specifier and so is never emitted as a `reference`) — or past the depth
	 * cap. In the trees beside source-text types, also a computed type nested
	 * in a written one (`keyof A`, `typeof a`, `A['b']`), whose `text` is its
	 * verbatim source, local names and line breaks included.
	 */
	| { kind: 'other'; text: string };

/**
 * One element of a `{kind: 'tuple'}` node.
 *
 * `optional` and `rest` are emitted only when `true`, matching the tree's
 * meaningful-absence optionality (unlike `ParameterJson`'s defaulted
 * booleans, so the recursive schema keeps input = output).
 */
export interface TupleElementJson {
	/** The written label of a named tuple member (`[a: string]`). */
	name?: string;
	/**
	 * The element's type. An optional element's type has the widening
	 * `undefined` stripped so `optional` carries it alone (the enclosing flat
	 * string keeps it — see the normalization policy); a rest element's is
	 * the array it collects (`...rest: boolean[]` carries an `array` node over
	 * `boolean`, matching the written form), while a variadic spread of an
	 * unresolved type (`...T`) carries the spread type itself.
	 */
	type: TypeJson;
	/** The element's `?` marker; emitted only when `true`. */
	optional?: boolean;
	/** The element's `...` marker; emitted only when `true`. */
	rest?: boolean;
}

// the recursive positions go through `s.lazy`, whose getter runs on first
// use, after both consts below are initialized
export const TypeJson: s.Schema<TypeJson> = s.tagged_union('kind', [
	s.object({ kind: s.literal('intrinsic'), text: s.string }),
	s.object({
		kind: s.literal('literal'),
		value: s.union([s.string, s.number, s.boolean]),
		text: s.string
	}),
	s.object({
		kind: s.literal('reference'),
		name: s.string,
		module: s.optional(s.string),
		typeArgs: s.optional(s.array(s.lazy(() => TypeJson)))
	}),
	s.object({
		kind: s.literal('array'),
		element: s.lazy(() => TypeJson),
		readonly: s.optional(s.boolean)
	}),
	s.object({
		kind: s.literal('tuple'),
		elements: s.optional(s.array(s.lazy(() => TupleElementJson))),
		readonly: s.optional(s.boolean)
	}),
	s.object({
		kind: s.literal('union'),
		alias: s.optional(s.string),
		members: s.array(s.lazy(() => TypeJson))
	}),
	s.object({
		kind: s.literal('intersection'),
		alias: s.optional(s.string),
		members: s.array(s.lazy(() => TypeJson))
	}),
	s.object({ kind: s.literal('function'), text: s.string }),
	s.object({ kind: s.literal('object'), text: s.string }),
	s.object({ kind: s.literal('other'), text: s.string })
]);

// declared after `TypeJson` so its `type` field can reference the const
// directly; `TypeJson`'s lazy getters resolve this binding at parse time
export const TupleElementJson: s.Schema<TupleElementJson> = s.object({
	name: s.optional(s.string),
	type: TypeJson,
	optional: s.optional(s.boolean),
	rest: s.optional(s.boolean)
});

/**
 * A modifier keyword written on a type parameter: `const` (`<const T>`), or
 * the variance annotations `in` and `out` (`interface A<in out T>`).
 */
export const GenericParamModifier = s.literals(['const', 'in', 'out']);
export type GenericParamModifier = s.Infer<typeof GenericParamModifier>;

const GenericParamJsonEntries = {
	/** Parameter name like `T`. */
	name: s.string,
	/**
	 * Modifier keywords written on the parameter, in the order TypeScript
	 * prints them (`const`, `in`, `out`).
	 */
	modifiers: s.with_default_fn(s.array(GenericParamModifier), () => []),
	/** Constraint like `string` from `T extends string`, as source text. */
	constraint: s.optional(s.string),
	/**
	 * Structured constraint; absent when `constraint` is the whole story (see
	 * `TypeJson`). It follows the written type: a reference keeps its written
	 * type arguments and alias names, a computed type (`keyof A`, `typeof a`,
	 * `A['b']`) is a terminal node over its text (no tree at the root), and the
	 * rest is the checker's reading, so it can spell a type differently from
	 * the text beside it (`Array<A>` reads as an `array` node).
	 */
	constraintInfo: s.optional(TypeJson),
	/** Default type like `unknown` from `T = unknown`, as source text. */
	defaultType: s.optional(s.string),
	/**
	 * Structured default type; absent when `defaultType` is the whole story
	 * (see `TypeJson`). It follows the written type, like `constraintInfo`.
	 */
	defaultTypeInfo: s.optional(TypeJson)
};
/** @nodocs */
export interface GenericParamJsonSchema extends s.Schema<
	GenericParamJson,
	GenericParamJsonInput,
	'object',
	typeof GenericParamJsonEntries
> {}
/**
 * Generic type parameter metadata extracted from declarations like `<T extends string = unknown>`.
 *
 * Present on functions, classes, interfaces, type aliases, and Svelte components
 * that declare generic type parameters.
 */
export const GenericParamJson: GenericParamJsonSchema = s.object(GenericParamJsonEntries);
export interface GenericParamJson extends s.SchemaObjectOutput<typeof GenericParamJsonEntries> {}
/** The input `GenericParamJson` parses, with any field it defaults optional. */
export interface GenericParamJsonInput extends s.SchemaObjectInput<
	typeof GenericParamJsonEntries
> {}

/**
 * A map of author-written string keys to strings (`@mutates` targets, dotted
 * `@param` sub-paths).
 *
 * `s.record` keeps every own key, `constructor` and `prototype` included
 * (legitimate keys here: `@mutates constructor`), and drops an own
 * `__proto__` key (which `JSON.parse` can produce), whose value must still be
 * a string. Each non-string value gets its own issue, with the key on the
 * issue path.
 */
const StringRecord = s.record(s.string);

const ParameterJsonEntries = {
	/**
	 * Parameter name (e.g., `options`, `args`); rest-ness is carried by `rest`,
	 * never the name.
	 */
	name: s.string,
	/**
	 * A destructured parameter's binding pattern (`{ a, b = 1 }`, `[a, b]`),
	 * printed on one line with its defaults kept and comments dropped (a string
	 * default that spans lines keeps its line breaks). Such a parameter has no
	 * name of its own, so `name` is the one TypeScript gives it by position
	 * (`__0` for the first parameter, `__1` for the second, a `this` parameter
	 * counted); a renderer shows the pattern in its place.
	 * Absent on an identifier-named parameter.
	 */
	pattern: s.optional(s.string),
	/**
	 * The name a destructured parameter's `@param` tag gives it (`options` for
	 * `fn({a, b}: T)` under `@param options`), the tag TypeScript matches by
	 * position; on a callable property's function type (`m: ({a}: O) => void`),
	 * the property's tag in that position. A renderer can anchor or link the
	 * parameter by it where `name` is only the positional `__0`. Absent on an
	 * identifier-named parameter, with no such tag, and for an array pattern's
	 * tag (`@param [a, b]`), whose name is no name.
	 */
	docName: s.optional(s.string),
	/** Resolved TypeScript type string (e.g., `string`, `Record<string, unknown>`). */
	type: s.string,
	/** Structured type; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson),
	/**
	 * Whether a caller may omit the argument, by the checker's
	 * `isOptionalParameter`: a `?` token, an initializer with no required
	 * parameter after it (`b = 0`), and in JS a bracketed `@param {T} [b]` or
	 * `@param {T=} b`. When set, `type` and `typeInfo` drop a top-level
	 * `undefined` (the optional widening, or one an initialized parameter's
	 * type already holds), so `optional` carries it alone. A rest parameter is
	 * never `optional`.
	 */
	optional: s.with_default(s.boolean, false),
	/** Whether the parameter uses rest syntax (`...args`). */
	rest: s.with_default(s.boolean, false),
	/** Description from `@param` tag. */
	description: s.optional(s.string),
	/**
	 * The initializer's source text, verbatim (e.g., `"'hello'"`, `42`,
	 * `() => 10`) — quotes included, no normalization; consumers render it as
	 * highlighted TS. Without an initializer, the default a bracketed
	 * `@param {T} [b=0]` writes, verbatim the same way.
	 */
	defaultValue: s.optional(s.string),
	/**
	 * Descriptions for properties of a named object parameter, from dotted
	 * `@param` tags (`@param obj.prop - ...`), the ones TypeScript nests under
	 * a braced `@param {object} obj` included.
	 *
	 * Keyed by the sub-path relative to this parameter — `@param obj.prop`
	 * becomes `{prop: '...'}`, `@param obj.a.b` becomes `{'a.b': '...'}`, and
	 * an array element's `@param arr[].prop` becomes `{'[].prop': '...'}`.
	 * Keys are unvalidated against the parameter's actual type (matching the
	 * `@mutates` philosophy); absent when no dotted `@param` tags reference
	 * this parameter. Only populated for function/method/constructor
	 * signature parameters.
	 *
	 * Matching is by the parameter's name. A destructured parameter
	 * (`fn({a, b}: T)`), which TypeScript names `__0`, takes the `@param` tag
	 * in its position as TypeScript does (`@param options` then
	 * `@param options.a`), where that tag isn't itself dotted; its
	 * `description` comes from the same tag.
	 */
	propertyDescriptions: s.optional(StringRecord)
};
/** @nodocs */
export interface ParameterJsonSchema extends s.Schema<
	ParameterJson,
	ParameterJsonInput,
	'object',
	typeof ParameterJsonEntries
> {}
/**
 * Parameter information for functions and methods.
 *
 * Kept distinct from `ComponentPropJson` despite structural similarity.
 * Function parameters form a tuple with positional semantics:
 * calling order matters (`fn(a, b)` vs `fn(b, a)`),
 * may include rest parameters and destructuring patterns.
 *
 * Carries no doc fields beyond `description`, unlike `ComponentPropJson`: a
 * parameter's docs come from one `@param` line, while a prop has a JSDoc block
 * of its own.
 */
export const ParameterJson: ParameterJsonSchema = s.object(ParameterJsonEntries);
export interface ParameterJson extends s.SchemaObjectOutput<typeof ParameterJsonEntries> {}
/** The input `ParameterJson` parses, with any field it defaults optional. */
export interface ParameterJsonInput extends s.SchemaObjectInput<typeof ParameterJsonEntries> {}

const ThrowsJsonEntries = {
	/** The thrown type as written: a braced type's text, or an unbraced tag's leading word. */
	type: s.optional(s.string),
	/** Structured `type`; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson),
	/** The tag's description; empty for a bare `@throws {A}`. */
	description: s.string
};
/** @nodocs */
export interface ThrowsJsonSchema extends s.Schema<
	ThrowsJson,
	ThrowsJsonInput,
	'object',
	typeof ThrowsJsonEntries
> {}
/** One `@throws` tag: the thrown type, when the tag names one, and its description. */
export const ThrowsJson: ThrowsJsonSchema = s.object(ThrowsJsonEntries);
export interface ThrowsJson extends s.SchemaObjectOutput<typeof ThrowsJsonEntries> {}
/** The input `ThrowsJson` parses, with any field it defaults optional. */
export interface ThrowsJsonInput extends s.SchemaObjectInput<typeof ThrowsJsonEntries> {}

const ReturnPredicateJsonEntries = {
	/** The parameter the predicate narrows, or `this` for a `this is A` predicate. */
	parameterName: s.string,
	/** Whether it is an assertion (`asserts x is A`, `asserts x`), which returns `void`. */
	asserts: s.with_default(s.boolean, false),
	/** The type narrowed to; absent for a bare `asserts x`. */
	type: s.optional(s.string),
	/** Structured `type`; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson)
};
/** @nodocs */
export interface ReturnPredicateJsonSchema extends s.Schema<
	ReturnPredicateJson,
	ReturnPredicateJsonInput,
	'object',
	typeof ReturnPredicateJsonEntries
> {}
/**
 * A signature's type predicate (`x is A`) or assertion (`asserts x is A`,
 * `asserts x`), which the return type beside it can't show: `returnType` is
 * the checker's type for the return value, `boolean` or `void`. A renderer
 * writes the return clause from this instead: `asserts ` when `asserts`, then
 * `parameterName`, then ` is ` and `type` when there is one.
 */
export const ReturnPredicateJson: ReturnPredicateJsonSchema = s.object(ReturnPredicateJsonEntries);
export interface ReturnPredicateJson extends s.SchemaObjectOutput<
	typeof ReturnPredicateJsonEntries
> {}
/** The input `ReturnPredicateJson` parses, with any field it defaults optional. */
export interface ReturnPredicateJsonInput extends s.SchemaObjectInput<
	typeof ReturnPredicateJsonEntries
> {}

/**
 * Signature fields shared by everything with a return type: function
 * declarations, function members, overloads, and callback props.
 */
const signatureFields = {
	/**
	 * The signature's type predicate or assertion, when it declares one;
	 * `returnType` stays the checker's `boolean` or `void`.
	 */
	returnPredicate: s.optional(ReturnPredicateJson),
	/**
	 * The type of a declared `this` parameter (`function f(this: A)`, or a JS
	 * `@this {A}` tag), which `parameters` leaves out, since a caller doesn't
	 * pass it as an argument.
	 */
	thisType: s.optional(s.string),
	/** Structured `thisType`; absent when `thisType` is the whole story (see `TypeJson`). */
	thisTypeInfo: s.optional(TypeJson)
} as const;

/**
 * Doc-comment fields shared across declarations, members, and component props.
 *
 * Extracted so `declarationSharedFields` and `ComponentPropJson` reference
 * the same field definitions without duplication.
 */
const docFields = {
	/** Code examples from `@example` tags. */
	examples: s.with_default_fn(s.array(s.string), () => []),
	/** Deprecation message from `@deprecated` tag. */
	deprecatedMessage: s.optional(s.string),
	/** Related items from `@see` tags, in raw TSDoc format. */
	seeAlso: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Exceptions from `@throws` tags. `type` is the tag's written type, and
	 * `typeInfo` its structured form, present for a braced type
	 * (`@throws {A<B>}`) that isn't the whole story as text (see `TypeJson`);
	 * an unbraced tag's leading word never has one, nor does a tag in a
	 * component's HTML `@component` comment, which is read as text.
	 */
	throws: s.with_default_fn(s.array(ThrowsJson), () => []),
	/** Version introduced, from `@since` tag. */
	since: s.optional(s.string),
	/**
	 * Internal-API marker from the `@internal` tag. Presence means the tag was
	 * written; an empty string is a bare tag with no trailing prose.
	 *
	 * A marker, not an exclusion: `@internal` means "not stable public API"
	 * (TSDoc semantics) while the declaration, member, or prop stays
	 * documented — unlike `@nodocs`, which removes a declaration from output
	 * entirely (and is ignored on props and members).
	 */
	internalMessage: s.optional(s.string),
	/**
	 * Mutation documentation from `@mutates` tags (non-standard), mapping keys to descriptions.
	 *
	 * Keys are intentionally unvalidated — typically a parameter name, but
	 * authors may also use compound paths (`this.foo`, `obj.field`) or
	 * multi-word external state references. Backticks are stripped from keys
	 * so `` `a` `` and `a` normalize to one key; an empty-string value is a
	 * bare tag with no description. The schema accepts any string key so
	 * consumers can render whatever the author wrote.
	 *
	 * On a component prop it declares the component's mutation contract for
	 * the value it's handed: the component writes into the prop's object or
	 * array in place (`@mutates items - appends the selected entry`,
	 * `@mutates options.cache - fills on first render`). Reassigning a prop is
	 * not a mutation in this sense (`bindable` covers it), though a `$bindable`
	 * prop can carry both.
	 */
	mutates: s.optional(StringRecord)
} as const;

/**
 * The `docFields` a module comment carries — all but `throws` and `mutates`,
 * which describe a declaration's behavior. Spread into `ModuleJson`.
 */
const { throws: _throws, mutates: _mutates, ...moduleDocFields } = docFields;

const ComponentPropJsonEntries = {
	/**
	 * Prop name as declared in the component's `$props()` type — the prop's own
	 * name, not the local binding a renamed destructuring element introduces.
	 */
	name: s.string,
	/** Resolved TypeScript type string. */
	type: s.string,
	/** Structured type; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson),
	/** Whether the prop is optional in the component's props type. */
	optional: s.with_default(s.boolean, false),
	/** Description from JSDoc on the prop's type declaration. */
	description: s.optional(s.string),
	/**
	 * The destructuring default's source text, else the `@default` tag text —
	 * verbatim author text either way (`"'primary'"`, `() => 10`), quotes
	 * included, no normalization; consumers render it as highlighted TS.
	 */
	defaultValue: s.optional(s.string),
	/**
	 * Whether the prop supports two-way binding (`bind:name`): declared with the
	 * `$bindable()` rune, or any prop of a legacy `export let` component, where
	 * every prop can be bound.
	 */
	bindable: s.with_default(s.boolean, false),
	/**
	 * Structured parameters for callable props: a snippet's
	 * (`Snippet<[text: string]>`) or a callback's (`(value: string) => void`).
	 * `returnType` tells the two apart — a callback has one, a snippet doesn't.
	 *
	 * Present when the prop has extractable parameters, absent otherwise.
	 * Only populated when there are actual parameters — bare `Snippet` /
	 * `Snippet<[]>` and a zero-parameter callback do not set this field.
	 * Intentionally optional without a default, unlike the other array fields
	 * (see the input/output split in the module comment): absence is a
	 * meaningful signal, not an empty list.
	 */
	parameters: s.optional(s.array(ParameterJson)),
	/**
	 * A callback prop's return type, and the marker that the prop is one:
	 * present exactly when the prop's type has a call signature this project
	 * declared (`onpick?: (value: string) => void`, or a project alias for
	 * one). `parameters` holds that signature's parameters.
	 *
	 * The prop's type is read with `null` and the optional `undefined`
	 * stripped, so `(() => void) | null` is a callback. A union of several
	 * function types is not — `typeInfo` lists its members instead.
	 *
	 * Only project-declared signatures count, as for callable members. A prop
	 * typed wholly by a package (`MouseEventHandler<HTMLButtonElement>`, a
	 * `Component`) carries neither field, since an external callable isn't
	 * always a callback. In an intersection of an own signature with an
	 * external one (`MouseEventHandler<HTMLElement> & (() => void)`, the
	 * shape a redeclared `onclick` over an attributes bag takes), the own
	 * signature is the one described. Of several own signatures, the first.
	 */
	returnType: s.optional(s.string),
	/** Structured return type; absent when `returnType` is the whole story (see `TypeJson`). */
	returnTypeInfo: s.optional(TypeJson),
	...signatureFields,
	...docFields
};
/** @nodocs */
export interface ComponentPropJsonSchema extends s.Schema<
	ComponentPropJson,
	ComponentPropJsonInput,
	'object',
	typeof ComponentPropJsonEntries
> {}
/**
 * Component prop information for Svelte components.
 *
 * Standalone schema (not extending `ParameterJson`) because component props
 * have different semantics: named attributes with no positional order
 * (`<Foo {a} {b} />` = `<Foo {b} {a} />`), no rest parameters,
 * and support for two-way binding (the `$bindable` rune, or a legacy
 * `export let` prop).
 */
export const ComponentPropJson: ComponentPropJsonSchema = s.object(ComponentPropJsonEntries);
export interface ComponentPropJson extends s.SchemaObjectOutput<typeof ComponentPropJsonEntries> {}
/** The input `ComponentPropJson` parses, with any field it defaults optional. */
export interface ComponentPropJsonInput extends s.SchemaObjectInput<
	typeof ComponentPropJsonEntries
> {}

const ComponentCssPropertyJsonEntries = {
	/** The custom property's name as written, `--` included (`--a_color`); case-sensitive, as in CSS. */
	name: s.string,
	/** The `@cssprop` tag's description, raw like `docComment`. Only on a `documented` entry. */
	description: s.optional(s.string),
	/**
	 * The property's value syntax, verbatim, unvalidated: the `@cssprop` tag's
	 * braced syntax (`@cssprop {<color>} --a` gives `<color>`), else the
	 * `syntax` descriptor of an `@property` rule for the name in the
	 * component's style, its quotes stripped (`syntax: '<color>'` gives
	 * `<color>`), or the type of the rule's short form
	 * (`@property --a <color>: red;`). Absent when neither gives one, even on
	 * a `registered` entry, whose syntax CSS then defaults to `*`.
	 */
	syntax: s.optional(s.string),
	/**
	 * What the style gives the property when a consumer doesn't set it: the
	 * `initial-value` of an `@property` rule for the name in the component's
	 * style (a registered property is never unset, so its initial value
	 * applies whatever a read falls back to), else the fallback of the first
	 * `var()` read with one, an outermost read's before a nested one's, the
	 * verbatim source text after the comma, trimmed, comments included
	 * (`var(--a, var(--b, 1px))` gives `var(--b, 1px)`). Empty for
	 * `var(--a,)`, a fallback of nothing. Absent when every read is bare
	 * (`var(--a)`) and no rule gives an initial value, which is how a
	 * consumer tells a property the style backs with a value from one it
	 * doesn't. Code fact only; the tag's claim is `default`, and
	 * `cssprop_default_mismatch` warns when the two disagree.
	 */
	fallback: s.optional(s.string),
	/**
	 * The `@cssprop` tag's bracketed default (`@cssprop [--a=1px]` gives
	 * `1px`), verbatim and trimmed. Only on a `documented` entry. The
	 * author's claim beside `fallback`, the style's fact; a renderer wanting
	 * one value takes `default ?? fallback`.
	 */
	default: s.optional(s.string),
	/**
	 * 1-based line in the original `.svelte` source of the property's first
	 * `var()` read, an outermost read before one nested in another's
	 * fallback, or for a documented property the component never reads, of
	 * its `@cssprop` tag.
	 */
	sourceLine: SourceLine,
	/**
	 * Whether a `@cssprop` tag in the component's doc comment documents the
	 * property, as opposed to the component only reading it. The author's
	 * word that the property is part of the styling API.
	 */
	documented: s.with_default(s.boolean, false),
	/**
	 * Whether the component sets the property itself: a `--a: …` declaration
	 * anywhere in its `<style>`, a `style:--a` directive, or a `--a:` in a
	 * `style` attribute on one of its elements. A `--a` or `style` attribute
	 * on a child component sets nothing, since it styles the child. A name
	 * set locally is usually the component's own plumbing, but the flag is
	 * per name, not per element: a property set on one element and read on
	 * another the set doesn't reach is still a consumer's to set there.
	 * Where and to what it's set isn't recorded.
	 */
	setLocally: s.with_default(s.boolean, false),
	/**
	 * Whether every read of the property sits inside another read's
	 * fallback (`var(--a, var(--b))` reads `--b` nested), so the property
	 * only matters where the outer one is unset. Usually the global token a
	 * hook defaults to. False once any read is outermost. About `var()`
	 * nesting, not CSS rule nesting.
	 */
	nestedInFallback: s.with_default(s.boolean, false),
	/**
	 * Whether an `@property` rule in the component's style registers the
	 * property, read as the CSS Properties and Values editor's draft reads
	 * it: every descriptor optional, several names sharing one rule
	 * (`@property --a, --b {…}`), and the short form
	 * (`@property --a <length>: 0px;`). The rule counts at the top level and
	 * in the at-rule blocks that hold rules (`@media`, `@supports`,
	 * `@container`, `@layer`, `@scope`, `@starting-style`), not inside a style
	 * rule, `@keyframes`, or a descriptor block like `@font-face`; in `@media` or `@supports` it counts
	 * whatever the condition, though CSS applies it only while that holds.
	 * Descriptors are taken as written, never checked against the syntax.
	 * Browsers may still follow the published Level 1 (the Working Draft of
	 * 26 March 2024), which ignores a rule missing `syntax` or `inherits`, or
	 * missing `initial-value` under any syntax but `*`, and has no multi-name
	 * or short form and no unquoted `syntax`; there, a registered entry may
	 * register nothing.
	 * Registering a property is the author's choice to
	 * give it a type or a value, so it marks a likely hook. Svelte doesn't
	 * scope `@property`, so the registration applies to the whole page.
	 */
	registered: s.with_default(s.boolean, false),
	/**
	 * Whether the `@property` rule registering the property says
	 * `inherits: false`, so a value a consumer sets on the component or an
	 * ancestor never reaches the elements that read it: not a hook, whatever
	 * else the entry says. Only on a `registered` entry; an omitted
	 * `inherits` is `true`.
	 */
	notInherited: s.with_default(s.boolean, false)
};
/** @nodocs */
export interface ComponentCssPropertyJsonSchema extends s.Schema<
	ComponentCssPropertyJson,
	ComponentCssPropertyJsonInput,
	'object',
	typeof ComponentCssPropertyJsonEntries
> {}
/**
 * A CSS custom property a Svelte component's styles read: a styling hook a
 * consumer sets on the component (`<A --a_color="red" />`) or on an
 * ancestor, a design token, or the component's own plumbing, told apart by
 * `documented`, `fallback`, `setLocally`, `nestedInFallback`, `registered`,
 * and `notInherited`.
 *
 * Maps onto a Custom Elements Manifest `cssProperties` entry field for
 * field (`name`, `description`, `syntax`, `default`); the others have no
 * CEM counterpart, and a manifest lists only the entries that are API.
 *
 * @see `ComponentDeclarationJson.cssCustomProperties` for which reads count
 *   and which entries are styling hooks
 */
export const ComponentCssPropertyJson: ComponentCssPropertyJsonSchema = s.object(
	ComponentCssPropertyJsonEntries
);
export interface ComponentCssPropertyJson extends s.SchemaObjectOutput<
	typeof ComponentCssPropertyJsonEntries
> {}
/** The input `ComponentCssPropertyJson` parses, with any field it defaults optional. */
export interface ComponentCssPropertyJsonInput extends s.SchemaObjectInput<
	typeof ComponentCssPropertyJsonEntries
> {}

const OverloadJsonEntries = {
	/** Full TypeScript type signature for this overload. */
	typeSignature: s.string,
	/** Parameters for this overload. */
	parameters: s.with_default_fn(s.array(ParameterJson), () => []),
	/** Return type for this overload. */
	returnType: s.optional(s.string),
	/** Structured return type; absent when `returnType` is the whole story (see `TypeJson`). */
	returnTypeInfo: s.optional(TypeJson),
	...signatureFields,
	/** Generic type parameters for this overload. */
	genericParams: s.with_default_fn(s.array(GenericParamJson), () => []),
	/** JSDoc/TSDoc comment specific to this overload. */
	docComment: s.optional(s.string),
	/** Return value description from `@returns` tag on this overload. */
	returnDescription: s.optional(s.string)
};
/** @nodocs */
export interface OverloadJsonSchema extends s.Schema<
	OverloadJson,
	OverloadJsonInput,
	'object',
	typeof OverloadJsonEntries
> {}
/**
 * A single function overload signature.
 *
 * When a function has multiple overload signatures, each public overload
 * is captured here. The implementation signature is excluded.
 */
export const OverloadJson: OverloadJsonSchema = s.object(OverloadJsonEntries);
export interface OverloadJson extends s.SchemaObjectOutput<typeof OverloadJsonEntries> {}
/** The input `OverloadJson` parses, with any field it defaults optional. */
export interface OverloadJsonInput extends s.SchemaObjectInput<typeof OverloadJsonEntries> {}

/**
 * The subset of declaration kinds that appear as nested members in classes, interfaces, and types.
 *
 * Class members include constructors (`'constructor'`), methods (`'function'`),
 * and properties/accessors (`'variable'`). Interface/type properties use the same kinds
 * for property signatures, method signatures, index signatures, and call/construct signatures.
 *
 * Every other `DeclarationKind` is top-level only; nesting is exactly one level deep.
 */
export const MemberKind = s.literals(['function', 'variable', 'constructor']);
export type MemberKind = s.Infer<typeof MemberKind>;

/**
 * Shared schema fields for both `MemberJson` and all `DeclarationJson` variants.
 *
 * Contains fields present on every declaration and member regardless of kind:
 * identity, documentation, modifiers, source location, and generic params.
 */
const declarationSharedFields = {
	/**
	 * The exported name. Always populated. The default-export slot is named
	 * `'default'`, except a Svelte component, which takes its filename-derived
	 * name (`'X'` for `X.svelte`) — `'default'` is the symbol's actual name in JS
	 * (`import {default as X}` and `ns.default` both expose it directly), and
	 * `import X from 'mod'` is sugar for `import {default as X}`. Consumers
	 * branch on `name === 'default'` to render the sugar form when desired.
	 */
	name: s.string,
	/**
	 * Declaration kind — placeholder for key ordering.
	 * Each variant and `MemberJson` override with a narrower literal/enum.
	 * Placed here so `kind` appears right after `name` in serialized JSON
	 * (JS object spread preserves first-occurrence key position).
	 */
	kind: DeclarationKind,
	/** JSDoc/TSDoc comment. */
	docComment: s.optional(s.string),
	/** Full TypeScript type signature. */
	typeSignature: s.optional(s.string),
	/** TypeScript modifiers like `readonly`, `static`, or `protected`. */
	modifiers: s.with_default_fn(s.array(DeclarationModifier), () => []),
	/**
	 * 1-based line in the source file, a positive integer.
	 * Synthesized aliases (see `aliasOf`) carry the local export specifier's line, not the
	 * canonical's.
	 */
	sourceLine: s.optional(SourceLine),
	/** Generic type parameters like `<T, U>`. */
	genericParams: s.with_default_fn(s.array(GenericParamJson), () => []),
	...docFields,
	/** Whether extraction failed partway through, leaving some fields missing (e.g., `typeSignature`, `parameters`). */
	partial: s.with_default(s.boolean, false)
} as const;

/** Callable fields shared by functions and constructors (but not variables). */
const callableFields = {
	/** Function/method/constructor parameters, in signature order. */
	parameters: s.with_default_fn(s.array(ParameterJson), () => []),
	/**
	 * Overload signatures (when there are multiple public overloads).
	 * Includes all public overloads. The implementation signature is excluded.
	 * Empty when there are no overloads (single signature).
	 */
	overloads: s.with_default_fn(s.array(OverloadJson), () => [])
} as const;

/** Return-value fields for functions only (not constructors or variables). */
const returnFields = {
	/** Function/method return type. */
	returnType: s.optional(s.string),
	/** Structured return type; absent when `returnType` is the whole story (see `TypeJson`). */
	returnTypeInfo: s.optional(TypeJson),
	...signatureFields,
	/** Return value description from `@returns` tag. */
	returnDescription: s.optional(s.string)
} as const;

/** Function-like fields shared by `FunctionMemberJson` and `FunctionDeclarationJson`. */
const functionLikeFields = {
	...callableFields,
	...returnFields
} as const;

// MemberJson Variants

const FunctionMemberJsonEntries = {
	...declarationSharedFields,
	...functionLikeFields,
	kind: s.literal('function'),
	/**
	 * User-chosen identifier, or the literal `'(call)'` sentinel for
	 * unnamed call signatures.
	 */
	name: s.string,
	/** Whether the member has a `?` token in its declaration. */
	optional: s.with_default(s.boolean, false),
	/**
	 * Whether the member is a function-typed property (`now: () => number`)
	 * and not a method (`now(): number`), on an interface or a type alias. The
	 * two classify alike, as callables, so a renderer reads this to write the
	 * property form, the only one that takes `readonly` or a default. Set
	 * unless one of the property's declarations uses method syntax, so a
	 * property with no declaration (a mapped type's) is one too. Never set on
	 * a class member: a class's methods are methods, and a field holding a
	 * function is a `variable`.
	 */
	property: s.with_default(s.boolean, false),
	/**
	 * The named function type a callable property is written with
	 * (`handler: Handler` reads `{kind: 'reference', name: 'Handler'}`), whose
	 * signature `parameters` and `returnType` expand; absent for a method, an
	 * inline function type, and any other written type. A renderer can head
	 * the member `handler: Handler` and keep the signature as detail.
	 */
	typeInfo: s.optional(TypeJson),
	/**
	 * Default value documented via `@default` — for a callable member,
	 * typically the behavior used when the callback is omitted. Always
	 * tag-authored (structural containers have no initializers), verbatim with
	 * no normalization. Members only: top-level function declarations and
	 * overloads never carry one.
	 */
	defaultValue: s.optional(s.string)
};
/** @nodocs */
export interface FunctionMemberJsonSchema extends s.Schema<
	FunctionMemberJson,
	FunctionMemberJsonInput,
	'object',
	typeof FunctionMemberJsonEntries
> {}
/**
 * A function member (method, call signature, method signature).
 * Has `parameters`, `returnType`, `returnDescription`, `overloads`.
 *
 * `optional` reflects a `?` token on the declaration (e.g., `foo?(): void`
 * on an interface or type literal, or `m?(): void {}` on a class). Always
 * `false` for index/call/construct signatures.
 *
 * `name` is the user-chosen method/property identifier, except for call
 * signatures on interfaces and type aliases where it is the literal sentinel
 * `'(call)'`.
 */
export const FunctionMemberJson: FunctionMemberJsonSchema = s.object(FunctionMemberJsonEntries);
export interface FunctionMemberJson extends s.SchemaObjectOutput<
	typeof FunctionMemberJsonEntries
> {}
/** The input `FunctionMemberJson` parses, with any field it defaults optional. */
export interface FunctionMemberJsonInput extends s.SchemaObjectInput<
	typeof FunctionMemberJsonEntries
> {}

const VariableMemberJsonEntries = {
	...declarationSharedFields,
	kind: s.literal('variable'),
	/** Whether the member has a `?` token in its declaration. */
	optional: s.with_default(s.boolean, false),
	/** Rune flavor when this field is initialized with a value-producing reactivity rune. */
	reactivity: s.optional(Reactivity),
	/**
	 * Default value documented via `@default`, verbatim tag text with no
	 * normalization. Initializers aren't captured — a class field's
	 * `typeSignature` is its checker type, not its initializer.
	 */
	defaultValue: s.optional(s.string),
	/**
	 * Structured type; absent when `typeSignature` is the whole story (see
	 * `TypeJson`). Member types are checker-backed everywhere — type-alias and
	 * interface properties and index signatures, class properties (annotated or
	 * inferred), and accessors (getter-backed or setter-only) all resolve
	 * through the checker, with written annotations feeding name recovery.
	 */
	typeInfo: s.optional(TypeJson)
};
/** @nodocs */
export interface VariableMemberJsonSchema extends s.Schema<
	VariableMemberJson,
	VariableMemberJsonInput,
	'object',
	typeof VariableMemberJsonEntries
> {}
/**
 * A variable member (property, accessor, index signature, enum value).
 * Shared fields plus optional `reactivity` for class fields initialized with
 * a Svelte rune (`$state`, `$state.raw`, `$derived`, `$derived.by`).
 *
 * `optional` reflects a `?` token on the declaration (e.g., `x?: string`).
 * Always `false` for index signatures and enum values.
 */
export const VariableMemberJson: VariableMemberJsonSchema = s.object(VariableMemberJsonEntries);
export interface VariableMemberJson extends s.SchemaObjectOutput<
	typeof VariableMemberJsonEntries
> {}
/** The input `VariableMemberJson` parses, with any field it defaults optional. */
export interface VariableMemberJsonInput extends s.SchemaObjectInput<
	typeof VariableMemberJsonEntries
> {}

const ConstructorMemberJsonEntries = {
	...declarationSharedFields,
	...callableFields,
	kind: s.literal('constructor'),
	name: s.union([s.literal('constructor'), s.literal('(construct)')])
};
/** @nodocs */
export interface ConstructorMemberJsonSchema extends s.Schema<
	ConstructorMemberJson,
	ConstructorMemberJsonInput,
	'object',
	typeof ConstructorMemberJsonEntries
> {}
/**
 * A constructor member (class constructor, construct signature).
 * Has `parameters`, `overloads` — but not `returnType`/`returnDescription`
 * (constructors always return their class).
 *
 * `name` is narrowed to two literal sentinels: `'constructor'` for class
 * constructors and `'(construct)'` for interface/type-alias construct
 * signatures (which share `kind: 'constructor'` but originate from
 * `getConstructSignatures()` on a non-class type — no user-chosen identifier
 * exists). The literal is preserved (rather than omitted) so `getDisplayName`
 * and consumer renderers reading `member.name` keep working without a
 * constructor-specific branch.
 */
export const ConstructorMemberJson: ConstructorMemberJsonSchema = s.object(
	ConstructorMemberJsonEntries
);
export interface ConstructorMemberJson extends s.SchemaObjectOutput<
	typeof ConstructorMemberJsonEntries
> {}
/** The input `ConstructorMemberJson` parses, with any field it defaults optional. */
export interface ConstructorMemberJsonInput extends s.SchemaObjectInput<
	typeof ConstructorMemberJsonEntries
> {}

/**
 * Metadata for a nested declaration within a class, interface, type, or enum.
 *
 * Discriminated union on `kind` with 3 variants: `FunctionMemberJson`,
 * `VariableMemberJson`, `ConstructorMemberJson`. Use `isKind` (in
 * `declaration-helpers.ts`) to narrow, or check `member.kind` directly.
 *
 * Does not include fields that exist on declarations but not on members
 * (`extends`, `externalTypes`, `implements`, `props`, `alsoExportedFrom`, `aliasOf`).
 *
 * Nesting is exactly one level deep — members never contain their own members.
 */
export const MemberJson = s.tagged_union('kind', [
	FunctionMemberJson,
	VariableMemberJson,
	ConstructorMemberJson
]);
// written out, not `s.Infer`, so the union keeps its name at use sites
export type MemberJson = FunctionMemberJson | VariableMemberJson | ConstructorMemberJson;
/** The input `MemberJson` parses, with any field it defaults optional. */
export type MemberJsonInput =
	FunctionMemberJsonInput | VariableMemberJsonInput | ConstructorMemberJsonInput;

// DeclarationJson Variants

/** Top-level-only fields shared by all `DeclarationJson` variants. */
const declarationTopLevelFields = {
	/**
	 * Module paths (relative to `sourceRoot`) that re-export this declaration under the same name.
	 * The canonical declaration lives in this module's `declarations` array;
	 * these paths are additional import locations for the same thing.
	 *
	 * The same edges appear from the re-exporting side as `ModuleJson.reExports`
	 * — use that when asking "what does this module re-export" instead of
	 * inverting these arrays. The two can disagree at the margins: a `reExports`
	 * entry whose canonical declaration is `@nodocs` (or whose module isn't in
	 * the analyzed set) has no back-link here.
	 *
	 * **Consumer note**: To build a complete re-export map, scan two fields:
	 * 1. `alsoExportedFrom` on each declaration — same-name re-exports
	 * 2. `aliasOf` on declarations — renamed re-exports (separate declarations)
	 */
	alsoExportedFrom: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * For renamed re-exports (`export {foo as bar}`), points to the original declaration.
	 * This declaration's `name` is the alias; `aliasOf.name` is the original name.
	 *
	 * For renames out of the default slot (`export {default as bar} from './x'` where
	 * `./x` is `export default ...`), `aliasOf.name` is `'default'` — the canonical's
	 * actual symbol name. Consumers locate the canonical by `(aliasOf.module, aliasOf.name)`.
	 *
	 * Svelte component exception: when the source is a `.svelte` file (e.g.,
	 * `export {default as Foo} from './X.svelte'`), the canonical's name is the
	 * component name (derived from the filename), so `aliasOf.name` is the
	 * component name (`'X'`), NOT `'default'`. Consumers that branch on
	 * `aliasOf.name === 'default'` to detect default-rename should additionally
	 * check whether `aliasOf.module` ends with `.svelte`.
	 *
	 * Different from `alsoExportedFrom`: aliases create new API surface names,
	 * while `alsoExportedFrom` tracks additional import paths for the same name.
	 *
	 * A type-only rename of a value (`export type {someConst as c} from './x'`)
	 * synthesizes a normal alias — declarations carry no type-only marker.
	 */
	aliasOf: s.optional(
		s.object({
			/**
			 * The canonical's `ModuleJson.path` — relative to `sourceRoot`, like
			 * every module reference in the schema and unlike `Diagnostic.file`.
			 * May name a module absent from output when the canonical is gated
			 * (the `internal/` convention) — a documented margin.
			 */
			module: s.string,
			name: s.string
		})
	)
} as const;

const FunctionDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	...functionLikeFields,
	kind: s.literal('function')
};
/** @nodocs */
export interface FunctionDeclarationJsonSchema extends s.Schema<
	FunctionDeclarationJson,
	FunctionDeclarationJsonInput,
	'object',
	typeof FunctionDeclarationJsonEntries
> {}
/** A function declaration. Has `parameters`, `returnType`, `returnDescription`, `overloads`. */
export const FunctionDeclarationJson: FunctionDeclarationJsonSchema = s.object(
	FunctionDeclarationJsonEntries
);
export interface FunctionDeclarationJson extends s.SchemaObjectOutput<
	typeof FunctionDeclarationJsonEntries
> {}
/** The input `FunctionDeclarationJson` parses, with any field it defaults optional. */
export interface FunctionDeclarationJsonInput extends s.SchemaObjectInput<
	typeof FunctionDeclarationJsonEntries
> {}

const ClassDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('class'),
	/**
	 * Extended base class — 0 or 1 entries (TypeScript allows only one base).
	 * An array so every heritage field (`extends`, `implements`,
	 * `externalTypes`, `InterfaceDeclarationJson.extends`) shares one shape;
	 * consumers iterate heritage uniformly instead of branching on kind.
	 *
	 * Verbatim text of this declaration's own heritage clause (as is
	 * `implements`), so it is spelled as this module wrote it and resolves in
	 * its scope — a local rename stays the local name, where `externalTypes`
	 * resolves renames because its walk crosses modules.
	 *
	 * @see `implements` (this variant), `InterfaceDeclarationJson.extends`
	 *   for the other verbatim heritage fields, `externalTypes` (this variant)
	 *   for the resolved external reach.
	 */
	extends: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Structured form of each `extends` entry, index-aligned with it: always
	 * one node per entry, so the usual absence contract (see `TypeJson`) is
	 * relaxed here and a bare `Base` is a `reference` node. It follows the
	 * written entry as `GenericParamJson.constraintInfo` does, and a locally
	 * renamed import carries its exported name, where the text beside it keeps
	 * the local one; a base that isn't a class or interface by name
	 * (`extends mixin(B)`, a const holding a class) is a terminal node over its
	 * text.
	 */
	extendsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * External types the `extends` chain reaches whose contributions `members`
	 * never enumerates — the class counterpart of
	 * `InterfaceDeclarationJson.externalTypes`, descending through local base
	 * classes. `implements` contributes nothing: an implemented interface adds
	 * no members, the class declares its own.
	 *
	 * Entry normalization (rename resolution, type-parameter substitution,
	 * text-dedupe, source order) matches `TypeDeclarationJson.externalTypes`.
	 * A direct external base makes this textually equal to `extends`;
	 * consumers dedupe at render time.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/** Implemented interfaces. */
	implements: s.with_default_fn(s.array(s.string), () => []),
	/** Structured form of each `implements` entry, index-aligned with it, as `extendsInfo` is. */
	implementsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * Class members: methods, properties, constructors, getters/setters — own
	 * members only, inherited members excluded whatever their origin. Source
	 * order, except accessors (getter/setter pairs merged by name), which follow
	 * every other member.
	 */
	members: s.with_default_fn(s.array(MemberJson), () => [])
};
/** @nodocs */
export interface ClassDeclarationJsonSchema extends s.Schema<
	ClassDeclarationJson,
	ClassDeclarationJsonInput,
	'object',
	typeof ClassDeclarationJsonEntries
> {}
/** A class declaration. Has `members`, `extends`, `implements`. */
export const ClassDeclarationJson: ClassDeclarationJsonSchema = s.object(
	ClassDeclarationJsonEntries
);
export interface ClassDeclarationJson extends s.SchemaObjectOutput<
	typeof ClassDeclarationJsonEntries
> {}
/** The input `ClassDeclarationJson` parses, with any field it defaults optional. */
export interface ClassDeclarationJsonInput extends s.SchemaObjectInput<
	typeof ClassDeclarationJsonEntries
> {}

const InterfaceDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('interface'),
	/**
	 * Extended interfaces.
	 *
	 * Verbatim text of this declaration's own heritage clause, so entries are
	 * spelled as this module wrote them and resolve in its scope — a local
	 * rename (`import type {Bag as B}`) stays `B`. Unlike `externalTypes`,
	 * whose walk crosses modules and therefore resolves renames back to the
	 * exported name, this clause never leaves the declaring file.
	 *
	 * @see `ClassDeclarationJson.extends`, `ClassDeclarationJson.implements`
	 *   for the other verbatim heritage fields, `externalTypes` (this variant)
	 *   for the resolved external reach.
	 */
	extends: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Structured form of each `extends` entry, index-aligned with it: always
	 * one node per entry, so the usual absence contract (see `TypeJson`) is
	 * relaxed here and a bare `Base` is a `reference` node. It follows the
	 * written entry as `GenericParamJson.constraintInfo` does, and a locally
	 * renamed import carries its exported name, where the text beside it keeps
	 * the local one; a base that isn't a class or interface by name
	 * (`extends mixin(B)`, a const holding a class) is a terminal node over its
	 * text.
	 */
	extendsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * External types the heritage composition reaches whose contributions
	 * `members` never enumerates.
	 *
	 * A named base's members aren't listed, and a computed heritage entry's
	 * external properties are filtered out (see `members`). This field names
	 * the external types behind that absence: `interface Props extends
	 * HTMLButtonAttributes` records the bag directly, and `interface Props
	 * extends LocalBase` (where `LocalBase` reaches a bag) records it
	 * transitively — the same answer the component
	 * annotated with this interface gets, where `extends` alone dead-ends at a
	 * possibly-unexported local name. Inherited *local* content is the
	 * `extends` field's business: the base is documented at its own
	 * declaration.
	 *
	 * Entry normalization (rename resolution, type-parameter substitution,
	 * text-dedupe, source order) matches `TypeDeclarationJson.externalTypes`.
	 * Direct-heritage cases make this textually equal to `extends`; consumers
	 * dedupe at render time.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Interface members: property signatures, method signatures, index
	 * signatures, call/construct signatures — the interface's own, plus what
	 * each `extends` entry that isn't a named interface or class contributes.
	 *
	 * A named base (`extends Base`, `extends Base<string>`, an alias of
	 * either), local or external, keeps its members, call/construct signatures
	 * included: `extends` names it, and it is documented at its own
	 * declaration. A computed entry has no declaration of its own — a mapped,
	 * conditional, or utility-type instantiation (`z.infer<typeof S>`,
	 * `Omit<Base, 'a'>`, `Partial<Base>`), an intersection, an object type
	 * behind an alias — so it contributes what the same type documents as a
	 * type alias's `members`, external-origin contributions dropped and
	 * labeled in `externalTypes`. A name the interface declares itself wins;
	 * otherwise the first heritage entry with the name supplies it, as in
	 * TypeScript's inheritance. A call or construct signature likewise goes to
	 * the first entry that reaches it: `extends Base, Base & {…}` leaves
	 * `Base`'s to `Base`, `extends Base & {…}, Base` lists them. Own members
	 * come in source order, then the contributed properties entry by entry,
	 * then their index signatures, with call/construct signatures last (own
	 * before contributed, as overloads of one member, each signature once).
	 *
	 * A merged interface documents the block `selectDeclarationNode` picks,
	 * the first in declaration order: its members and its `extends` (own call
	 * and construct signatures excepted, which come from every block). Another
	 * block's members and heritage document nothing, and a name another block
	 * declares still drops from the documented block's heritage contribution,
	 * since TypeScript takes it from that block.
	 */
	members: s.with_default_fn(s.array(MemberJson), () => []),
	/**
	 * The exported name also carries a value meaning — a merged value+type
	 * symbol (`const Foo = ...` + `interface Foo {...}`), where the interface
	 * wins the declaration slot and the value's own type goes undocumented.
	 * Tells consumers the name is importable as a runtime value: `import
	 * {Foo}`, never `import type {Foo}` (see `generateImport`).
	 *
	 * @see `TypeDeclarationJson.mergedValue`
	 */
	mergedValue: s.with_default(s.boolean, false)
};
/** @nodocs */
export interface InterfaceDeclarationJsonSchema extends s.Schema<
	InterfaceDeclarationJson,
	InterfaceDeclarationJsonInput,
	'object',
	typeof InterfaceDeclarationJsonEntries
> {}
/** An interface declaration. Has `members`, `extends`. */
export const InterfaceDeclarationJson: InterfaceDeclarationJsonSchema = s.object(
	InterfaceDeclarationJsonEntries
);
export interface InterfaceDeclarationJson extends s.SchemaObjectOutput<
	typeof InterfaceDeclarationJsonEntries
> {}
/** The input `InterfaceDeclarationJson` parses, with any field it defaults optional. */
export interface InterfaceDeclarationJsonInput extends s.SchemaObjectInput<
	typeof InterfaceDeclarationJsonEntries
> {}

const TypeDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('type'),
	/**
	 * External types whose contributions are filtered out of `members`.
	 *
	 * Filtering is by declaration origin at every granularity — named
	 * properties, index signatures, call/construct signatures — so a purely
	 * structural external branch (an index-signature-only or callable-only
	 * interface) is recorded here exactly like a named-property bag. A
	 * declaration-less contribution (the index signature the checker
	 * synthesizes for a mapped-type instantiation like `Record<string, X>` or
	 * `Partial<Indexed>`) is kept in `members` and records nothing here.
	 *
	 * Covers every composition the written type reaches: an intersection or
	 * union branch, a bare or indexed-access reference, and a type composed
	 * behind a project-local name (`type Base = Bag & {…}`, a local
	 * interface's `extends`, a local container's accessed property
	 * `LocalMap['a']`). Entries carry the written form with two
	 * normalizations: an identifier bound by an import rename at the
	 * definition site (`import type {Bag as B}`) resolves back to the name its
	 * module exports, and a type parameter bound inside the descent
	 * substitutes its written argument (`interface A<T> extends ExtG<T>`
	 * reached via `extends A<string>` records `ExtG<string>`). Each distinct
	 * contributor appears once, in source order; a generic reference keeps its
	 * arguments. A local name is used only when it hides a definition the walk
	 * cannot traverse — a mapped or conditional type.
	 *
	 * Names carry no module, so the dedupe is by name alone: two *distinct*
	 * external types sharing an exported name (one from each of two packages)
	 * collapse to a single entry.
	 *
	 * @see `ComponentDeclarationJson.externalTypes`,
	 *   `InterfaceDeclarationJson.externalTypes`,
	 *   `ClassDeclarationJson.externalTypes` for the same field on the other
	 *   kinds, and `ClassDeclarationJson.extends`, `ClassDeclarationJson.implements`,
	 *   `InterfaceDeclarationJson.extends` for the verbatim own-clause heritage
	 *   fields. Field shapes mirror TS syntax.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Structured type; absent when `typeSignature` is the whole story (see
	 * `TypeJson`). The headline case: a union alias's `typeSignature` prints as
	 * its own name (`ColorScheme`), and this field carries the enumerable
	 * members. Type aliases print as their own name for every non-interned
	 * type, so the tree is emitted there whatever its shape — the exception is
	 * object and function roots, whose content `members` already carries.
	 */
	typeInfo: s.optional(TypeJson),
	/**
	 * Type members: properties (property and method signatures) first, then
	 * index signatures (string, number), then call and construct signatures.
	 */
	members: s.with_default_fn(s.array(MemberJson), () => []),
	/**
	 * The exported name also carries a value meaning — a merged value+type
	 * symbol (`const Foo = z.strictObject({...})` + `type Foo = z.infer<typeof
	 * Foo>`, the schema/type pattern), where the type alias wins the
	 * declaration slot and the value's own type goes undocumented. Tells
	 * consumers the name is importable as a runtime value: `import {Foo}`,
	 * never `import type {Foo}` (see `generateImport`).
	 *
	 * @see `InterfaceDeclarationJson.mergedValue`
	 */
	mergedValue: s.with_default(s.boolean, false)
};
/** @nodocs */
export interface TypeDeclarationJsonSchema extends s.Schema<
	TypeDeclarationJson,
	TypeDeclarationJsonInput,
	'object',
	typeof TypeDeclarationJsonEntries
> {}
/** A type alias declaration. Has `members`, `externalTypes`. */
export const TypeDeclarationJson: TypeDeclarationJsonSchema = s.object(TypeDeclarationJsonEntries);
export interface TypeDeclarationJson extends s.SchemaObjectOutput<
	typeof TypeDeclarationJsonEntries
> {}
/** The input `TypeDeclarationJson` parses, with any field it defaults optional. */
export interface TypeDeclarationJsonInput extends s.SchemaObjectInput<
	typeof TypeDeclarationJsonEntries
> {}

const VariableDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('variable'),
	/** Rune flavor when this variable is initialized with a value-producing reactivity rune. */
	reactivity: s.optional(Reactivity),
	/**
	 * Default value documented via `@default`, verbatim tag text with no
	 * normalization. Useful when the AST initializer is opaque (a call
	 * expression, computed value) and the author wants to document the
	 * conceptual default.
	 */
	defaultValue: s.optional(s.string),
	/** Structured type; absent when `typeSignature` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson)
};
/** @nodocs */
export interface VariableDeclarationJsonSchema extends s.Schema<
	VariableDeclarationJson,
	VariableDeclarationJsonInput,
	'object',
	typeof VariableDeclarationJsonEntries
> {}
/**
 * A variable declaration. Has optional `reactivity` for top-level rune-module
 * exports (e.g., `export let count = $state(0)` in `.svelte.ts` or `<script module>`).
 */
export const VariableDeclarationJson: VariableDeclarationJsonSchema = s.object(
	VariableDeclarationJsonEntries
);
export interface VariableDeclarationJson extends s.SchemaObjectOutput<
	typeof VariableDeclarationJsonEntries
> {}
/** The input `VariableDeclarationJson` parses, with any field it defaults optional. */
export interface VariableDeclarationJsonInput extends s.SchemaObjectInput<
	typeof VariableDeclarationJsonEntries
> {}

const EnumDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('enum'),
	/** Enum members: name/value pairs with optional JSDoc. */
	members: s.with_default_fn(s.array(MemberJson), () => [])
};
/** @nodocs */
export interface EnumDeclarationJsonSchema extends s.Schema<
	EnumDeclarationJson,
	EnumDeclarationJsonInput,
	'object',
	typeof EnumDeclarationJsonEntries
> {}
/** An enum declaration. Has `members` for enum values. */
export const EnumDeclarationJson: EnumDeclarationJsonSchema = s.object(EnumDeclarationJsonEntries);
export interface EnumDeclarationJson extends s.SchemaObjectOutput<
	typeof EnumDeclarationJsonEntries
> {}
/** The input `EnumDeclarationJson` parses, with any field it defaults optional. */
export interface EnumDeclarationJsonInput extends s.SchemaObjectInput<
	typeof EnumDeclarationJsonEntries
> {}

const ComponentDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('component'),
	/**
	 * External types whose properties are filtered out of `props` — the
	 * attribute bags a component forwards, such as `HTMLButtonAttributes` or
	 * `SvelteHTMLElements['button']`. A bag stays listed when some of its
	 * properties are documented anyway because the `$props()` destructuring
	 * names them (see `props`).
	 *
	 * Covers every way props compose them: an intersection or union branch, a
	 * bare or indexed-access annotation, and `interface Props extends Bag`
	 * (directly or through a local base). Entries carry the written form with
	 * the same normalizations as `TypeDeclarationJson.externalTypes`: import
	 * renames at the definition site resolve to the exported name, and a type
	 * parameter bound inside the descent substitutes its written argument —
	 * `interface A<T> extends HTMLAttributes<T>` reached via `Props extends
	 * A<HTMLDivElement>` records `HTMLAttributes<HTMLDivElement>`. The
	 * component's *own* generics stay in scope and emit as written
	 * (`HTMLAttributes<T>` beside the `genericParams` documenting `T`). Each
	 * distinct bag appears once, in source order; a local name is used only
	 * when it hides a definition the walk cannot traverse (a mapped or
	 * conditional type). Names carry no module, so two distinct bags sharing
	 * an exported name collapse to one entry.
	 *
	 * @see `TypeDeclarationJson.externalTypes` for the full entry contract,
	 *   `InterfaceDeclarationJson.externalTypes` for the field on the props
	 *   interface itself. Field shapes mirror TS syntax.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Svelte component props, in source order.
	 *
	 * Properties an external type contributes are left out (`externalTypes`
	 * names their bags), except the ones the `$props()` destructuring names:
	 * `type` in `let {type = 'button', ...rest}: HTMLButtonAttributes = $props()`
	 * is documented with the external declaration's type and JSDoc. Renamed
	 * (`class: className`) and nested (`a: {b}`) elements name their prop;
	 * the rest element names nothing, and a name the props type has only
	 * through an index signature isn't admitted. Admitted props follow the
	 * others, in destructuring order, since their declaration position is in
	 * a package.
	 */
	props: s.with_default_fn(s.array(ComponentPropJson), () => []),
	/**
	 * Whether the component accepts children: an explicit or inherited
	 * `Snippet`-typed `children` prop, implicit template usage, or a default
	 * slot (`<slot />` or a declared `$$Slots`) in a legacy component, one
	 * svelte2tsx reads as runes-less. A runes component's `<slot />` doesn't
	 * set it, and neither does a named slot alone.
	 */
	acceptsChildren: s.with_default(s.boolean, false),
	/**
	 * Every CSS custom property the component's styles read through `var()`,
	 * plus the ones its doc comment documents with `@cssprop`. One entry per
	 * name: the documented ones first, in tag order, then the rest in the
	 * order of the reads their `sourceLine`s name.
	 *
	 * Reads anywhere in the top-level `<style>` count, in `:global(…)`
	 * rules, nested rules, `@media`/`@container`/`@supports` blocks, and
	 * keyframes alike, and so do reads in the static text of the markup's
	 * `style` attributes and `style:` directives on elements and `style` and
	 * `--a` attributes on child components (`<Child --a="var(--b, 1px)" />`
	 * reads `--b`). A read nested in another's fallback counts too
	 * (`var(--a, var(--b))` reads both). An `@property --a {…}` rule in the
	 * style marks a read name `registered`, `notInherited` under
	 * `inherits: false`, and gives it its `syntax` and, as `fallback`, its
	 * `initial-value` (the last rule for a name wins); a registered name
	 * nothing reads isn't listed, and neither is a name the component sets
	 * and never reads. Names are case-sensitive,
	 * as in CSS.
	 *
	 * Most reads are global design tokens, so the entries carry the facts
	 * that pick out the styling API, the properties left for a consumer to
	 * set. A `documented` entry is API on the author's word. Of the rest, the
	 * likely hooks are the ones with a `fallback` (`var(--a, 1px)`, the
	 * pattern Svelte's own docs give for a component's styling hooks) or an
	 * `@property` registration that inherits, that the component doesn't set
	 * itself and reads outside another read's fallback:
	 * `!setLocally && !nestedInFallback && !notInherited && (fallback !== undefined || registered)`,
	 * which `isLikelyStylingHook` applies, documented entries included, and
	 * `groupCssCustomProperties` splits the list by.
	 * That reading has false positives (a global token read with a fallback;
	 * the author's fix is to drop the fallback) and misses (a hook read
	 * bare, or set locally from a prop), which `@cssprop` settles either
	 * way. There's deliberately no option to filter names at analysis: the
	 * output keeps every read, and a consumer that wants less filters it.
	 *
	 * `@cssprop --a - Description 1` (or `@cssproperty`) in the component's
	 * doc comment, the source that wins `docComment` (the in-script JSDoc
	 * over the HTML `@component` comment, the losing one's tags ignored),
	 * lists `--a` as `documented: true`, with the tag's `description`,
	 * `syntax`, and `default`, merged with the name's read, which gives
	 * `sourceLine`, `fallback`, `setLocally`, `nestedInFallback`,
	 * `registered`, and `notInherited`. A name
	 * the component never reads stays, at the tag's line, and warns
	 * `unknown_cssprop`; a tag default the style's fallback disagrees with
	 * warns `cssprop_default_mismatch`; a tag that names no property warns
	 * `malformed_tag`, and one repeating a name `duplicate_tag`, each
	 * dropped.
	 *
	 * Without tags, empty when the component reads no custom property, when
	 * its style's `lang` (or `type`) names a preprocessor language
	 * (`css_lang_unsupported`), or when Svelte's parser rejects the component
	 * (`css_parse_failed`); tagged properties are listed even then.
	 */
	cssCustomProperties: s.with_default_fn(s.array(ComponentCssPropertyJson), () => []),
	/** Script language. `undefined` means TypeScript (default), `'js'` for JS-only components. */
	lang: s.optional(s.literals(['js']))
};
/** @nodocs */
export interface ComponentDeclarationJsonSchema extends s.Schema<
	ComponentDeclarationJson,
	ComponentDeclarationJsonInput,
	'object',
	typeof ComponentDeclarationJsonEntries
> {}
/**
 * A Svelte component declaration. Has `props`, `externalTypes`, `acceptsChildren`,
 * `cssCustomProperties`.
 */
export const ComponentDeclarationJson: ComponentDeclarationJsonSchema = s.object(
	ComponentDeclarationJsonEntries
);
export interface ComponentDeclarationJson extends s.SchemaObjectOutput<
	typeof ComponentDeclarationJsonEntries
> {}
/** The input `ComponentDeclarationJson` parses, with any field it defaults optional. */
export interface ComponentDeclarationJsonInput extends s.SchemaObjectInput<
	typeof ComponentDeclarationJsonEntries
> {}

const SnippetDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('snippet'),
	/** Snippet parameters. */
	parameters: s.with_default_fn(s.array(ParameterJson), () => [])
};
/** @nodocs */
export interface SnippetDeclarationJsonSchema extends s.Schema<
	SnippetDeclarationJson,
	SnippetDeclarationJsonInput,
	'object',
	typeof SnippetDeclarationJsonEntries
> {}
/** A Svelte snippet declaration exported from `<script module>`. Has `parameters`. */
export const SnippetDeclarationJson: SnippetDeclarationJsonSchema = s.object(
	SnippetDeclarationJsonEntries
);
export interface SnippetDeclarationJson extends s.SchemaObjectOutput<
	typeof SnippetDeclarationJsonEntries
> {}
/** The input `SnippetDeclarationJson` parses, with any field it defaults optional. */
export interface SnippetDeclarationJsonInput extends s.SchemaObjectInput<
	typeof SnippetDeclarationJsonEntries
> {}

const NamespaceDeclarationJsonEntries = {
	...declarationSharedFields,
	...declarationTopLevelFields,
	kind: s.literal('namespace'),
	/** Source module path (relative to `sourceRoot`) projected under this binding. */
	module: s.string
};
/** @nodocs */
export interface NamespaceDeclarationJsonSchema extends s.Schema<
	NamespaceDeclarationJson,
	NamespaceDeclarationJsonInput,
	'object',
	typeof NamespaceDeclarationJsonEntries
> {}
/**
 * A namespace re-export binding: `export * as ns from './x'`.
 *
 * Carries no inline members — `module` points to the source module whose
 * declarations are projected under this name. Consumers that want to render
 * `ns.a` can deref by reading the source module's `declarations` array.
 *
 * Over a `.svelte` file with no svelte2tsx virtual (its transform failed, or
 * it was never supplied) the binding is `partial`: its members are unknown,
 * and `module` names the component's `partial` placeholder, or a module the
 * result lacks when the component emits nothing.
 */
export const NamespaceDeclarationJson: NamespaceDeclarationJsonSchema = s.object(
	NamespaceDeclarationJsonEntries
);
export interface NamespaceDeclarationJson extends s.SchemaObjectOutput<
	typeof NamespaceDeclarationJsonEntries
> {}
/** The input `NamespaceDeclarationJson` parses, with any field it defaults optional. */
export interface NamespaceDeclarationJsonInput extends s.SchemaObjectInput<
	typeof NamespaceDeclarationJsonEntries
> {}

/**
 * Metadata for an exported declaration (function, type, class, component, etc.).
 *
 * Discriminated union on `kind` — each variant has only the fields relevant to that kind.
 * Use `isKind` (in `declaration-helpers.ts`) to narrow, or check `declaration.kind` directly.
 */
export const DeclarationJson = s.tagged_union('kind', [
	FunctionDeclarationJson,
	ClassDeclarationJson,
	InterfaceDeclarationJson,
	TypeDeclarationJson,
	VariableDeclarationJson,
	EnumDeclarationJson,
	ComponentDeclarationJson,
	SnippetDeclarationJson,
	NamespaceDeclarationJson
]);
// written out, not `s.Infer`, so the union keeps its name at use sites
export type DeclarationJson =
	| FunctionDeclarationJson
	| ClassDeclarationJson
	| InterfaceDeclarationJson
	| TypeDeclarationJson
	| VariableDeclarationJson
	| EnumDeclarationJson
	| ComponentDeclarationJson
	| SnippetDeclarationJson
	| NamespaceDeclarationJson;
/** The input `DeclarationJson` parses, with any field it defaults optional. */
export type DeclarationJsonInput =
	| FunctionDeclarationJsonInput
	| ClassDeclarationJsonInput
	| InterfaceDeclarationJsonInput
	| TypeDeclarationJsonInput
	| VariableDeclarationJsonInput
	| EnumDeclarationJsonInput
	| ComponentDeclarationJsonInput
	| SnippetDeclarationJsonInput
	| NamespaceDeclarationJsonInput;

const ReExportJsonEntries = {
	/** Exported name — the canonical declaration's name in `module`. */
	name: s.string,
	/** Module path (relative to `sourceRoot`) where the canonical declaration lives. */
	module: s.string,
	/**
	 * Whether the statement (`export type {A} from ...`) or specifier
	 * (`export {type A} from ...`) is type-only — the name is erased at
	 * runtime and importable only via `import type`. A type-only *rename*
	 * carries no such marker (see `aliasOf`).
	 */
	typeOnly: s.with_default(s.boolean, false),
	/**
	 * 1-based line of the export specifier in this module's source, a
	 * positive integer. When identical `(name, module)` edges are deduped
	 * (Svelte default-slot re-keying), the smallest line is kept.
	 */
	sourceLine: s.optional(SourceLine)
};
/** @nodocs */
export interface ReExportJsonSchema extends s.Schema<
	ReExportJson,
	ReExportJsonInput,
	'object',
	typeof ReExportJsonEntries
> {}
/**
 * A same-name re-export edge, from the re-exporting module's side.
 *
 * Each entry on `ModuleJson.reExports` records that the module's source
 * contains `export {name} from ...`, or the import-then-export form it stands
 * for (`import {name} from ...; export {name}`, `export default X` over a
 * default import), where the canonical declaration lives in `module`. This
 * is the forward view of the same fact that `alsoExportedFrom` records on the
 * canonical declaration — consumers
 * resolve the canonical by `(module, name)`, the same lookup contract as
 * `aliasOf`.
 *
 * Same-name re-exports of analyzed source only. Renamed re-exports appear as
 * declarations with `aliasOf` in the re-exporting module; star exports live
 * in `ModuleJson.starExports`; external re-exports in
 * `ModuleJson.externalReExports` / `externalStarExports`. Use
 * `resolveExportSurface` (in `postprocess.ts`) to combine all of these into
 * a module's full export surface — it handles the name dedup (a documented
 * same-name re-export appears both here and as a synthesized alias
 * declaration) and the ES star semantics (explicit exports shadow
 * star-projected ones, names ambiguous between stars are excluded,
 * `default` doesn't project).
 *
 * `module` points at the *canonical* module (multi-hop chains are resolved),
 * not the immediate specifier in the export statement. For Svelte default-slot
 * re-exports (`export {default} from './X.svelte'`, or `import X from
 * './X.svelte'; export default X`), `name` is the component
 * name derived from the filename (`'X'`), matching the canonical declaration's
 * name — the same exception documented on `aliasOf`. Because of that
 * re-keying, two entries in one module can share a `name` (a re-keyed
 * component colliding with a same-name re-export from another module);
 * `(module, name)` pairs remain unique (exact duplicates are deduped at
 * construction).
 *
 * `@nodocs` on the export statement suppresses the entry (and the
 * `alsoExportedFrom` back-link). When the canonical declaration itself is
 * `@nodocs`, the entry still exists but has no matching back-link. `module`
 * is always a module in the same result: a re-export whose canonical module
 * emits nothing (gated, or outside the analyzed inputs) is a declaration with
 * `aliasOf` in the re-exporting module instead, and `aliasOf.module` is the
 * one field that can name a module the result doesn't contain.
 *
 * A star over a module that emits nothing produces entries here too, one per
 * projected binding whose canonical does emit, with the star statement's
 * line and type-only-ness (see `ModuleJson.starExports`).
 */
export const ReExportJson: ReExportJsonSchema = s.object(ReExportJsonEntries);
export interface ReExportJson extends s.SchemaObjectOutput<typeof ReExportJsonEntries> {}
/** The input `ReExportJson` parses, with any field it defaults optional. */
export interface ReExportJsonInput extends s.SchemaObjectInput<typeof ReExportJsonEntries> {}

const ExternalReExportJsonEntries = {
	/** Public exported name from this module. */
	name: s.string,
	/** Module specifier as written in the statement (e.g. `'pkg'`). */
	specifier: s.string,
	/**
	 * The name inside the external module when renamed
	 * (`export {x as y} from 'pkg'` → `'x'`). Omitted for same-name
	 * re-exports and namespace form (`export * as ns`).
	 */
	originalName: s.optional(s.string),
	/** Whether the statement or specifier is type-only — see `ReExportJson.typeOnly`. */
	typeOnly: s.with_default(s.boolean, false),
	/** 1-based line of the export specifier in this module's source, a positive integer. */
	sourceLine: s.optional(SourceLine)
};
/** @nodocs */
export interface ExternalReExportJsonSchema extends s.Schema<
	ExternalReExportJson,
	ExternalReExportJsonInput,
	'object',
	typeof ExternalReExportJsonEntries
> {}
/**
 * A re-export whose immediate target is an external package —
 * `export {x} from 'pkg'`, `export {x as y} from 'pkg'`, or
 * `export * as ns from 'pkg'`. External is per `createIsExternalPath`; a
 * project-local target excluded from output (the `internal/` convention) is
 * not external, and its re-exports synthesize alias declarations instead.
 *
 * `specifier` is the module specifier as written (usually a package name);
 * there is no canonical declaration to resolve, so these entries are flat
 * facts about the statement rather than edges into the module graph.
 *
 * Only statements that *directly* reference the external specifier are
 * captured. Forms that stay silent: `import {x} from 'pkg'; export {x};`
 * (import-then-export), re-export chains that reach a package through
 * another source module (that module owns the entry) or through a
 * project-local gated module, and specifiers the checker can't resolve.
 * Statement-level `@nodocs` suppresses the entry.
 */
export const ExternalReExportJson: ExternalReExportJsonSchema = s.object(
	ExternalReExportJsonEntries
);
export interface ExternalReExportJson extends s.SchemaObjectOutput<
	typeof ExternalReExportJsonEntries
> {}
/** The input `ExternalReExportJson` parses, with any field it defaults optional. */
export interface ExternalReExportJsonInput extends s.SchemaObjectInput<
	typeof ExternalReExportJsonEntries
> {}

const ModuleJsonEntries = {
	/**
	 * Path relative to `sourceRoot` (e.g., `helpers.ts` for the default
	 * SvelteKit `src/lib` layout). `sourceRoot` is configurable via
	 * `createSourceOptions` / the CLI `--source-root` flag — consumers with a
	 * custom layout (e.g., `sourcePaths: ['src/lib', 'src/routes']`,
	 * `sourceRoot: 'src'`) see prefixes like `lib/foo.ts` here.
	 */
	path: s.string,
	/** Exported declarations from this module. */
	declarations: s.with_default_fn(s.array(DeclarationJson), () => []),
	/**
	 * The prose of the file-level comment, the one carrying a `@module` tag:
	 * its main text, with every tag line removed. Absent when the comment has
	 * no prose (a tag-only comment, or none at all).
	 *
	 * The comment's tags parse as a declaration's do, into the fields below
	 * (`examples`, `deprecatedMessage`, `seeAlso`, `since`, `internalMessage`).
	 * Tags that only describe a declaration (`@param`, `@returns`,
	 * `@mutates`, `@throws`, `@default`, `@nodocs`) are dropped with a
	 * `misplaced_tag` warning, and unknown tags drop silently. For a Svelte
	 * file it comes from the instance `<script>`, the `<script module>`, or an
	 * HTML comment with a `@module` line, the first in that order whose
	 * comment populates any of these fields.
	 */
	moduleComment: s.optional(s.string),
	...moduleDocFields,
	/** Modules this imports (paths relative to `sourceRoot`). */
	dependencies: s.with_default_fn(s.array(s.string), () => []),
	/** Modules that import this (paths relative to `sourceRoot`). */
	dependents: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Modules fully re-exported via `export * from './module'`.
	 * Paths are relative to `sourceRoot`. Statement-level `@nodocs`
	 * suppresses the entry, like the other re-export encodings. `export type *
	 * from` is recorded like a value star — per-statement type-only-ness isn't
	 * captured — and each target appears once, however many statements name it.
	 *
	 * Only modules that are themselves in the result appear. A star over a
	 * project module that emits nothing (gated, or outside the analyzed
	 * inputs) has no entry: the bindings it projects are documented in this
	 * module as the named re-exports the star stands for — declarations with
	 * `aliasOf`, or `reExports` entries for bindings whose canonical does
	 * emit — following ES star semantics (`default` doesn't project, a local
	 * export shadows, a name two stars disagree on is excluded). A binding
	 * such a module re-exports from a package is not recorded anywhere.
	 *
	 * A star over a component that failed to transform names its `partial`
	 * placeholder module, whose bindings are unknown (`resolveExportSurface`
	 * reports it unresolved); one that emits nothing (gated, never supplied)
	 * is dropped.
	 */
	starExports: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Same-name re-exports in this module's source, sorted by `name` then
	 * `module` (names can collide — see `ReExportJson`). The forward view of
	 * `alsoExportedFrom` — see `ReExportJson` for the full contract (canonical
	 * resolution, Svelte default-slot naming, `@nodocs` suppression, presence
	 * caveats).
	 */
	reExports: s.with_default_fn(s.array(ReExportJson), () => []),
	/**
	 * Re-exports whose immediate target is an external package, sorted by
	 * `name` then `specifier`. See `ExternalReExportJson` for which forms
	 * are captured.
	 */
	externalReExports: s.with_default_fn(s.array(ExternalReExportJson), () => []),
	/**
	 * External modules fully re-exported via `export * from 'pkg'`, as
	 * written (statement order, each specifier once). The projected names are unknown — the
	 * package isn't analyzed. Statement-level `@nodocs` suppresses the
	 * entry; unresolvable specifiers are skipped. A relative `.svelte`
	 * specifier is never an entry, whether or not its component has a
	 * virtual (see `starExports`).
	 */
	externalStarExports: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Whether the module is a placeholder for a file that couldn't be analyzed.
	 *
	 * Currently only set for Svelte files where svelte2tsx threw at ingest
	 * (the `transform_failed` diagnostic carries the error). Placeholder
	 * modules have `declarations: []` and serve as a structural slot so the
	 * `modules` array reflects the full emitted (source-gated) set; consumers
	 * render them as "broken" entries.
	 */
	partial: s.with_default(s.boolean, false)
};
/** @nodocs */
export interface ModuleJsonSchema extends s.Schema<
	ModuleJson,
	ModuleJsonInput,
	'object',
	typeof ModuleJsonEntries
> {}
/**
 * Metadata for a source module — the top-level container in the data model.
 *
 * `analyze`, `analyzeFromFiles`, and `AnalysisSession.query` return `AnalyzeResultJson`,
 * whose `modules` is sorted by `path` (`compareStrings`).
 * Each module contains its exported `declarations`, dependency graph, and optional `moduleComment`.
 */
export const ModuleJson: ModuleJsonSchema = s.object(ModuleJsonEntries);
export interface ModuleJson extends s.SchemaObjectOutput<typeof ModuleJsonEntries> {}
/** The input `ModuleJson` parses, with any field it defaults optional. */
export interface ModuleJsonInput extends s.SchemaObjectInput<typeof ModuleJsonEntries> {}

/**
 * Validate a `ModuleJson`, restoring the defaults the wire form omits.
 *
 * The stable way to validate a module or restore what `compactReplacer`
 * stripped (empty arrays, `false` booleans), independent of the schema
 * library behind `ModuleJson`.
 *
 * The result is not a fresh copy: an object that needed no default is the
 * one in `value`, so the result can be `value` itself or share objects with
 * it, and mutating one then mutates the other.
 *
 * @param value - a module, typically from `JSON.parse` of compact output
 * @returns the validated module with every default present
 * @throws Error when `value` doesn't match the schema; the message lists the
 *   reported issues, one per line, as `path: message`
 *   (`declarations.1.kind: expected …, received "funtion"`), the value that failed
 *   in place of its type when it's a string, number, or boolean (an unknown key's
 *   never), the dot path omitted for an issue at the root, and ends with a line saying
 *   there may be more when it holds a hundred. The class is the schema
 *   library's (fuz_schema's `SchemaError`, the structured list on `issues`), so
 *   catch it as a plain `Error` unless you depend on fuz_schema
 * @throws RangeError when `value` nests deeper than the call stack allows, as a
 *   `TypeJson` tree thousands of levels deep does
 */
export const parseModuleJson = (value: unknown): ModuleJson => parseWithSummary(ModuleJson, value);
