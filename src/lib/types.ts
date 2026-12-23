/**
 * The output schema of the analysis: fuz_schema schemas, and the types they infer.
 *
 * A `ModuleJson` lists `DeclarationJson`s, a union on `kind`. A class, interface, type alias, or
 * enum lists `MemberJson`s, a union on `kind` too. A member never holds members of its own.
 *
 * ## Input and output types
 *
 * Array fields default to `[]` and boolean flags to `false`. The JSON that the CLI and the Vite
 * plugin emit leaves both out (`compactReplacer`), so parse it with `parseModuleJson`, or a whole
 * result with `parseAnalyzeResult`, to restore them. `FooInput` is the type before parsing, where
 * those fields are optional, and `Foo` the type after.
 *
 * An array whose absence says something has no default. It is left out instead of empty
 * (`ComponentPropJson.parameters`, a tuple's `elements`).
 *
 * @see `declaration-helpers.ts` for narrowing by `kind` and for display formatting
 * @see `analyze.ts` for the functions that produce these types
 *
 * @module
 */

import * as s from '@fuzdev/fuz_schema/schema.ts';

import { parseWithSummary } from './schema.ts';

/** The kind of a top-level export. A constructor is only ever a member (`MemberKind`). */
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
 * A modifier of a class, interface, or type alias member. `getter` and `setter` mark an accessor,
 * and the rest are TypeScript's keywords. A keyword missing here (`async`, `override`, `declare`)
 * isn't reported. A type alias's members only ever have `readonly`.
 *
 * There is no `private` because private members, `#field` ones included, aren't in the output.
 * Protected ones are, since a subclass can use them.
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
 * The rune that initializes a variable or class field: `$state` for `let count = $state(0)`.
 *
 * It is read from the syntax alone, in every analyzed file whatever its extension, so a plain `.ts`
 * file that calls `$state(…)` reports it too. That lets a project document the runes its own
 * conventions expose.
 *
 * `$props` and `$bindable` aren't here: they give a component its `props`, each with a `bindable`
 * flag.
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
//
// Array defaults are factories (`s.with_default_fn(…, () => [])`): `s.with_default`
// returns its value as-is, so a literal `[]` would be one array shared by every parse.

/** A 1-based source line: a positive integer. */
const SourceLine = s.pipe(s.number, s.safe_integer, s.min_value(1));

/**
 * A type as a tree, beside a flat type string such as `ParameterJson.type` or `typeSignature`.
 *
 * **Absence contract**: a field that holds a tree is absent when the flat string says as much: for
 * an intrinsic, a literal, an object or function type, or a name without type arguments. It is
 * present for a union, an intersection, a reference with type arguments, and an array or tuple with
 * an element that is a reference or has structure of its own. A bare `Snippet`, printed
 * `Snippet<[]>`, has none. The tree is also present when it says what the flat string lost, as
 * below. Inside a tree every node is filled in, however simple.
 *
 * **Expansion**: union and intersection members, type arguments, and array and tuple elements are
 * nodes. Any other node is terminal, with a `text` and nothing under it: an object type's
 * properties and a function type's parameters aren't expanded. A tree stops at a depth cap, where a
 * node that has another kind elsewhere can be `other`.
 *
 * **Written types**: where the source annotates a type, the tree follows the annotation, and the
 * flat string is what the checker computes from it. So `x: Uuid` is a reference to `Uuid` where the
 * flat string prints what `Uuid` stands for, and `x: A['a']` is `other` with the text `A['a']`
 * where the flat string prints `string[]`. `followWrittenAnnotation` has the exceptions, such as a
 * computed type that the checker has a name for. Elsewhere the tree is the checker's reading.
 *
 * **Alias names**: a union or intersection written through an alias has its members and an `alias`.
 * An aliased object type is a `reference` to the alias. An aliased function type is a `function`
 * with the alias as its `text`. Where an annotation writes the alias, any of these can be a
 * `reference` instead, as for `x: U<string>` or the `Handler` of `x: Map<string, Handler>`
 * (`resolveWrittenTypeInfo`).
 *
 * TypeScript forgets some aliases, such as one over a conditional or indexed access type
 * (`type Foo = z.infer<typeof Foo>`). The tree can still have such a name, from an annotation or
 * from the analyzed modules' exported aliases (`buildAliasRegistry`). It is then a `reference` to
 * that name, without the members. A name imported under another is given as exported.
 *
 * **Member order**: a union's members are in the order written, in the alias's definition or else
 * the annotation, with `null` and `undefined` last. Where the union isn't written out (an inferred
 * type, `keyof`, a mapped type) the order is the checker's, which an unrelated edit can change.
 * Flat strings always use the checker's order, so the two can differ.
 *
 * **Normalization**: an optional property, parameter, or tuple element is marked `optional`, and
 * its type leaves out the `undefined` that adds. The flat string does so only at its top level:
 * `Snippet<[a: string, b?: number]>` prints `b?: number | undefined`, and the tree's `b` is
 * `number`. A union left with one member is that member.
 *
 * A `text` over 1000 characters is elided by the checker (`... 50 more ...`) and cut at 320, so it
 * can end mid-token in `...`. One taken from the source is whole. A flat string is elided much
 * sooner.
 *
 * A flat string or a node's `text` can also print a name that svelte2tsx generates, such as
 * `$$ComponentProps` for a props type that has none, or `$$IsomorphicComponent` for a generic
 * component. Neither is ever a node's `name` or `alias`.
 */
export type TypeJson =
	/** A built-in type, `null`, `undefined`, and `void` included. */
	| { kind: 'intrinsic'; text: string }
	/**
	 * A literal type. `text` is its printed form, quoted for a string and the qualified name for an
	 * enum member (`MyEnum.FOO`), so `{value, text}` can serve as an option's value and label.
	 *
	 * `value` is the runtime value, except that one JSON can't carry is a string: a bigint is its
	 * printed text (`"1n"`), and a non-finite number is `"Infinity"`, `"-Infinity"`, or `"NaN"`,
	 * which an enum member can be (`A = 1 / 0`). Outside an enum, the quotes in `text` tell a
	 * string literal from those.
	 */
	| { kind: 'literal'; value: string | number | boolean; text: string }
	/**
	 * A type by its name: an interface, a class, an aliased object type, or a generic
	 * instantiation, a callable one like `Snippet<[a: string]>` included.
	 *
	 * `typeArgs` is absent when there are none, or when they are only the defaults the checker
	 * filled in. `module` is the `ModuleJson.path` that declares the name, set only when the name
	 * came from the analyzed modules' aliases (see **Alias names** above), so most references have
	 * none.
	 */
	| { kind: 'reference'; name: string; module?: string; typeArgs?: Array<TypeJson> }
	/** An array type (`Tome[]`, `Array<Tome>`); `readonly` (emitted only when `true`) marks `readonly Tome[]` / `ReadonlyArray<Tome>`. */
	| { kind: 'array'; element: TypeJson; readonly?: boolean }
	/**
	 * A tuple type (`[a: string, b?: number]`). `readonly` (emitted only when `true`) marks
	 * `readonly [...]`. `elements` is absent for the empty tuple, never `[]`, which
	 * `compactReplacer` would strip with no default to restore it.
	 */
	| { kind: 'tuple'; elements?: Array<TupleElementJson>; readonly?: boolean }
	/** A union; `alias` when written through a named alias (or an enum's name). */
	| { kind: 'union'; alias?: string; members: Array<TypeJson> }
	/** An intersection; `alias` when written through a named alias. */
	| { kind: 'intersection'; alias?: string; members: Array<TypeJson> }
	/**
	 * A type with a call signature, terminal: `text` is the signature, or the type's name when it
	 * has one (`Handler`). A generic instantiation such as `Snippet<[a: string]>` is a `reference`
	 * instead.
	 */
	| { kind: 'function'; text: string }
	/** An anonymous object type, terminal: `text` only, no property structure. */
	| { kind: 'object'; text: string }
	/**
	 * Any other type, as `text`, such as a type parameter, a computed type (`keyof A`, a
	 * conditional type), the value side of a class or module (`typeof A`), or a type past the depth
	 * cap. A computed type from an annotation is its source text, line breaks included.
	 */
	| { kind: 'other'; text: string };

/**
 * An element of a `tuple` node. `optional` and `rest` have no default, unlike `ParameterJson`'s, so
 * a `TypeJson` is the same type before and after parsing.
 */
export interface TupleElementJson {
	/** The written label of a named tuple member (`[a: string]`). */
	name?: string;
	/**
	 * The element's type, without the `undefined` its `?` adds. A rest element's is the array it
	 * collects (`boolean[]` for `...rest: boolean[]`), and the spread of a type parameter (`...T`)
	 * is the parameter.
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
	name: s.string,
	/**
	 * Modifier keywords written on the parameter, in the order TypeScript
	 * prints them (`const`, `in`, `out`).
	 */
	modifiers: s.with_default_fn(s.array(GenericParamModifier), () => []),
	/** Constraint like `string` from `T extends string`, as source text. */
	constraint: s.optional(s.string),
	/**
	 * `constraint` as a tree that follows the type as written. Absent when it would add nothing
	 * (see `TypeJson`), and for a computed type such as `keyof A`.
	 */
	constraintInfo: s.optional(TypeJson),
	/** Default type like `unknown` from `T = unknown`, as source text. */
	defaultType: s.optional(s.string),
	/** `defaultType` as a tree, by the rules of `constraintInfo`. */
	defaultTypeInfo: s.optional(TypeJson)
};
/** @nodocs */
export interface GenericParamJsonSchema extends s.Schema<
	GenericParamJson,
	GenericParamJsonInput,
	'object',
	typeof GenericParamJsonEntries
> {}
/** A type parameter, like `T` in `<T extends string = unknown>`. */
export const GenericParamJson: GenericParamJsonSchema = s.object(GenericParamJsonEntries);
export interface GenericParamJson extends s.SchemaObjectOutput<typeof GenericParamJsonEntries> {}
/** The input `GenericParamJson` parses, with any field it defaults optional. */
export interface GenericParamJsonInput extends s.SchemaObjectInput<
	typeof GenericParamJsonEntries
> {}

/**
 * A map keyed by text an author wrote, such as a `@mutates` target. `s.record` keeps keys like
 * `constructor` and drops an own `__proto__`, which `JSON.parse` can produce.
 */
const StringRecord = s.record(s.string);

const ParameterJsonEntries = {
	/**
	 * The parameter's name, without the `...` of a rest parameter. A destructured parameter has
	 * only a positional one (see `pattern`), and so does a snippet's unlabeled tuple element
	 * (`arg0`).
	 */
	name: s.string,
	/**
	 * A destructured parameter's binding pattern (`{ a, b = 1 }`), for a renderer to show in place
	 * of `name`, which is then the `__0` or `__1` TypeScript gives it by position, counting a
	 * declared `this`. Comments are dropped, and line breaks outside a string. Absent when the
	 * parameter has a name of its own.
	 */
	pattern: s.optional(s.string),
	/**
	 * The name a destructured parameter's `@param` tag gives it (`options` for `fn({a, b}: T)`),
	 * which a renderer can link by. TypeScript pairs the tag with the parameter by position. Absent
	 * when the parameter has a name of its own, and when no tag names it.
	 */
	docName: s.optional(s.string),
	/** Resolved TypeScript type string (e.g., `string`, `Record<string, unknown>`). */
	type: s.string,
	/** Structured type; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson),
	/**
	 * Whether a caller may omit the argument: it has a `?`, an initializer with no required
	 * parameter after it, or in JS a bracketed `@param {T} [b]` or a `@param {T=} b`. `type` and
	 * `typeInfo` then leave out a top-level `undefined`. Never set on a rest parameter.
	 */
	optional: s.with_default(s.boolean, false),
	/** Whether the parameter uses rest syntax (`...args`). */
	rest: s.with_default(s.boolean, false),
	/** Description from `@param` tag. */
	description: s.optional(s.string),
	/**
	 * The initializer's source text, quotes included (`"'hello'"`), else the default written in a
	 * bracketed `@param {T} [b=0]`.
	 */
	defaultValue: s.optional(s.string),
	/**
	 * Descriptions of an object parameter's properties, from its dotted `@param` tags. Each key is
	 * the path after the parameter's name: `@param obj.a.b` gives `'a.b'`, and `@param arr[].prop`
	 * gives `'[].prop'`. For a destructured parameter that name is its `docName`. The paths aren't
	 * checked against the parameter's type. Absent when there are no such tags.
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
 * A parameter of a function, method, constructor, snippet, or callback prop. A parameter's docs are
 * one `@param` line, so it has no doc fields beyond `description`, unlike `ComponentPropJson`.
 */
export const ParameterJson: ParameterJsonSchema = s.object(ParameterJsonEntries);
export interface ParameterJson extends s.SchemaObjectOutput<typeof ParameterJsonEntries> {}
/** The input `ParameterJson` parses, with any field it defaults optional. */
export interface ParameterJsonInput extends s.SchemaObjectInput<typeof ParameterJsonEntries> {}

const ThrowsJsonEntries = {
	/**
	 * The thrown type: the text in the tag's braces, else its first word when `parseComment` takes
	 * that for a type's name, as in `@throws TypeError if …`. Absent otherwise, with all of the
	 * tag's text in `description`. An ordinary word can pass for a type's name:
	 * `@throws When it breaks` gives `When`.
	 */
	type: s.optional(s.string),
	/**
	 * Structured `type`, for a braced one only. Absent when `type` is the whole story (see
	 * `TypeJson`). In a component's HTML `@component` comment it can be absent for other types too,
	 * and a type that the component imports or declares isn't resolved.
	 */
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
 * A type predicate (`x is A`) or assertion (`asserts x is A`, `asserts x`), which the return type
 * beside it can't show, being `boolean` or `void`. A renderer writes the return clause from this
 * instead.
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
	 * The signature's type predicate or assertion, one TypeScript inferred included. Absent when it
	 * has none. `returnType` is still `boolean` or `void`.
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

/** Doc-comment fields shared across declarations, members, and component props. */
const docFields = {
	/** Code examples from `@example` tags. */
	examples: s.with_default_fn(s.array(s.string), () => []),
	/** The `@deprecated` tag's message. Empty for a bare tag, and absent without one. */
	deprecatedMessage: s.optional(s.string),
	/** Related items from `@see` tags, in raw TSDoc format. */
	seeAlso: s.with_default_fn(s.array(s.string), () => []),
	/** The `@throws` tags, in order. */
	throws: s.with_default_fn(s.array(ThrowsJson), () => []),
	/** Version introduced, from `@since` tag. */
	since: s.optional(s.string),
	/**
	 * The `@internal` tag's text. Empty for a bare tag, and absent without one. The tag marks an
	 * unstable API and takes nothing out of the output, unlike `@nodocs`.
	 */
	internalMessage: s.optional(s.string),
	/**
	 * What it mutates, from `@mutates` tags: each target to its description, empty for a target
	 * without one. A target is the author's text with backticks stripped, such as `this.foo` or
	 * `options.cache`, and isn't checked against the parameters.
	 *
	 * On a component prop it says that the component writes into the value it was passed.
	 * Reassigning a prop is `bindable`'s concern.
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
	 * The prop's name in the component's props type, not the local name a destructuring gives it
	 * (`class` for `class: className`).
	 */
	name: s.string,
	/** Resolved TypeScript type string. */
	type: s.string,
	/** Structured type; absent when `type` is the whole story (see `TypeJson`). */
	typeInfo: s.optional(TypeJson),
	/** Whether the prop can be left out. A required prop can still have a `defaultValue`. */
	optional: s.with_default(s.boolean, false),
	/**
	 * The prop's doc comment, from the props type, or from the `export let` of a legacy component
	 * that has no props type.
	 */
	description: s.optional(s.string),
	/**
	 * The default's source text, quotes included (`"'primary'"`) and unwrapped from `$bindable()`,
	 * else the `@default` tag's text. An initializer that is just `undefined` counts as none.
	 */
	defaultValue: s.optional(s.string),
	/**
	 * Whether the prop supports `bind:name`: it is declared with `$bindable()`, or it belongs to a
	 * legacy `export let` component, where every prop does.
	 */
	bindable: s.with_default(s.boolean, false),
	/**
	 * The parameters of a snippet prop (`Snippet<[text: string]>`) or a callback prop
	 * (`(value: string) => void`). Only a callback has a `returnType`.
	 *
	 * Absent, never empty, when there are no parameters: a bare `Snippet`, or a callback that takes
	 * none.
	 */
	parameters: s.optional(s.array(ParameterJson)),
	/**
	 * A callback prop's return type, and the marker that the prop is one. It is present exactly
	 * when the prop's type, `null` and `undefined` aside, has a call signature the project
	 * declared.
	 *
	 * A prop typed by a package (`MouseEventHandler<HTMLButtonElement>`, `Component`) has neither
	 * this nor `parameters`, since a package's callable isn't always a callback. Neither does a
	 * union of several function types, whose members are in `typeInfo`.
	 *
	 * Of several signatures the project declared, the first is described. An intersection with a
	 * package's function type (`MouseEventHandler<HTMLElement> & (() => void)`) is described by the
	 * project's signature.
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
	 * The property's value syntax, unvalidated: the `@cssprop` tag's braced one
	 * (`@cssprop {<color>} --a` gives `<color>`), else the one in the component's `@property` rule
	 * for the name, without quotes. Absent when neither gives one, even on a `registered` entry.
	 */
	syntax: s.optional(s.string),
	/**
	 * What the style uses when the property isn't set: the `initial-value` of the component's
	 * `@property` rule for it, else the fallback of the first `var()` read that has one, outermost
	 * reads before nested ones.
	 *
	 * It is the source text, trimmed: `var(--a, var(--b, 1px))` gives `var(--b, 1px)`, and
	 * `var(--a,)` an empty string. Absent when every read is bare and no rule has an initial value.
	 */
	fallback: s.optional(s.string),
	/**
	 * The default in the `@cssprop` tag's brackets (`@cssprop [--a=1px]` gives `1px`), trimmed.
	 * This is the author's claim, where `fallback` is what the style does. A renderer that wants
	 * one value takes `default ?? fallback`. Only on a `documented` entry.
	 */
	default: s.optional(s.string),
	/**
	 * 1-based line in the `.svelte` source of the property's first `var()` read, an outermost read
	 * before a nested one. For a documented property the component never reads, the line of its
	 * `@cssprop` tag.
	 */
	sourceLine: SourceLine,
	/**
	 * Whether a `@cssprop` tag in the component's doc comment names the property, which is the
	 * author's word that it is part of the styling API.
	 */
	documented: s.with_default(s.boolean, false),
	/**
	 * Whether the component sets the property itself, by a `--a: …` declaration in its `<style>`, a
	 * `style:--a` directive, or a `style` attribute on one of its elements. Passing `--a` to a
	 * child component doesn't count.
	 *
	 * Such a property is usually the component's own plumbing. The flag is per name, though: one
	 * set on one element and read on another is still a consumer's to set there.
	 */
	setLocally: s.with_default(s.boolean, false),
	/**
	 * Whether every read of the property is inside another read's fallback, as `--b` is in
	 * `var(--a, var(--b))`, so it matters only where the outer one is unset. Usually the global
	 * token a hook defaults to.
	 */
	nestedInFallback: s.with_default(s.boolean, false),
	/**
	 * Whether an `@property` rule in the component's style registers the property, a sign that it
	 * is a styling hook. The registration applies to the whole page, since Svelte doesn't scope
	 * `@property`.
	 *
	 * A rule counts even when it's incomplete, which a browser may ignore, and inside `@media` or
	 * `@supports` whatever the condition.
	 */
	registered: s.with_default(s.boolean, false),
	/**
	 * Whether the `@property` rule says `inherits: false`, so a value a consumer sets on the
	 * component or an ancestor never reaches the elements that read it. Only on a `registered`
	 * entry.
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
 * A CSS custom property that a component's styles read or its `@cssprop` tags document: a styling
 * hook for a consumer to set (`<A --a_color="red" />`), a design token, or the component's own
 * plumbing. `isLikelyStylingHook` tells the hooks apart.
 *
 * @see `ComponentDeclarationJson.cssCustomProperties` for which reads count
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
	typeSignature: s.string,
	parameters: s.with_default_fn(s.array(ParameterJson), () => []),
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
/** One signature of an overloaded function, method, or constructor, never the implementation's. */
export const OverloadJson: OverloadJsonSchema = s.object(OverloadJsonEntries);
export interface OverloadJson extends s.SchemaObjectOutput<typeof OverloadJsonEntries> {}
/** The input `OverloadJson` parses, with any field it defaults optional. */
export interface OverloadJsonInput extends s.SchemaObjectInput<typeof OverloadJsonEntries> {}

/** The kind of a `MemberJson`. Each variant says what it covers. */
export const MemberKind = s.literals(['function', 'variable', 'constructor']);
export type MemberKind = s.Infer<typeof MemberKind>;

/** Fields shared by `MemberJson` and every `DeclarationJson` variant. */
const declarationSharedFields = {
	/**
	 * The exported name, or a member's own. A default export is `'default'`, except a Svelte
	 * component, which is named after its file (`'X'` for `X.svelte`).
	 */
	name: s.string,
	/**
	 * Overridden by each variant. Listed here so that `kind` follows `name` in the JSON, since an
	 * object spread keeps a key's first position.
	 */
	kind: DeclarationKind,
	/** The doc comment's prose as written, without its tags. */
	docComment: s.optional(s.string),
	/**
	 * The type as the checker prints it, which elides a long one (`... 50 more ...`). An interface
	 * or TypeScript enum prints as its own name, and so do most type aliases. Absent on a class, a
	 * component, and a namespace.
	 */
	typeSignature: s.optional(s.string),
	/**
	 * A member's modifiers, like `readonly`, `static`, or `protected`. Empty on a top-level
	 * declaration.
	 */
	modifiers: s.with_default_fn(s.array(DeclarationModifier), () => []),
	/**
	 * 1-based line in the source file. With `aliasOf` it is the re-export's line, and for a
	 * component its instance `<script>`'s. Never set on a member.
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
	 * Every public signature when there are several, the first of which also fills this
	 * declaration's own fields. Empty when there is one.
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
	/** The member's name, or `'(call)'` for a call signature. */
	name: s.string,
	/** Whether the member is optional, by a `?` or a mapped type such as `Partial`. */
	optional: s.with_default(s.boolean, false),
	/**
	 * Whether a member of an interface or type alias is a property holding a function
	 * (`now: () => number`) and not a method (`now(): number`), so a renderer can write the right
	 * form. Never set on a class's member, since a class field holding a function is a `variable`.
	 */
	property: s.with_default(s.boolean, false),
	/**
	 * The named function type a property is written with (`handler: Handler`), which `parameters`
	 * and `returnType` spell out. Absent on a method, and on a property with any other written
	 * type.
	 */
	typeInfo: s.optional(TypeJson),
	/**
	 * The `@default` tag's text, verbatim. On a callable it usually says what happens when the
	 * callable is omitted.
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
/** A method, a call signature, or a function-typed property of an interface or type alias. */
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
	/**
	 * Whether the member is optional, by a `?` or a mapped type such as `Partial`. Its types then
	 * leave out the `undefined` that adds.
	 */
	optional: s.with_default(s.boolean, false),
	/** Rune flavor when this field is initialized with a value-producing reactivity rune. */
	reactivity: s.optional(Reactivity),
	/** The `@default` tag's text, verbatim. A class field's initializer isn't captured. */
	defaultValue: s.optional(s.string),
	/** Structured type; absent when `typeSignature` is the whole story (see `TypeJson`). */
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
 * A property, accessor, index signature, or enum value. A class field that holds a function is one
 * too, as is a property typed by a package's function type. An index signature's name is like
 * `[key: string]`, where a type alias always says `key`.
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
 * A class constructor, named `'constructor'`, or a construct signature of an interface or type
 * alias, named `'(construct)'`. It has no return type field, but its `typeSignature` ends with the
 * type it constructs.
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
 * A member of a class, interface, type alias, or enum: a union on `kind`, which `isKind` narrows.
 * Members never hold members of their own.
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
	 * The modules that re-export this declaration under the same name, as sorted
	 * `ModuleJson.path`s. A renamed re-export isn't listed, nor is
	 * `export {default as X} from './X.svelte'`: each is a declaration of its own, with `aliasOf`.
	 * An `export *` that is in `ModuleJson.starExports` isn't listed either. `ModuleJson.reExports`
	 * has the same edges from the re-exporting side.
	 */
	alsoExportedFrom: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * The declaration this one re-exports. Set on a renamed re-export
	 * (`export {foo as bar} from './x'`, whose own `name` is `'bar'`), on a same-name one with a
	 * doc comment of its own, and on one whose original is in a module the output leaves out.
	 * `export {default as X} from './X.svelte'` counts as a rename, though the component is named
	 * `X` on both sides.
	 *
	 * A type-only re-export isn't marked: `export type {foo as bar}` reads the same.
	 */
	aliasOf: s.optional(
		s.object({
			/**
			 * The original's `ModuleJson.path`. The output has no such module when it leaves that
			 * one out, as it does `internal/` ones by default.
			 */
			module: s.string,
			/**
			 * The original's name in `module`. A Svelte component's is its file's name, never
			 * `'default'`.
			 *
			 * An original exported by a separate statement under another name (`export {a as b}`,
			 * `export default a`) is given by the local name, which may match no declaration there.
			 */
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
/**
 * A function, or a variable set to a bare function literal. A wrapped one (`memo(() => 1)`, or one
 * under a cast) is a `variable`, and so is `export default () => 1`.
 */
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
	 * The base class as the `extends` clause writes it, an import rename kept as its local name.
	 * One entry or none: it is an array so that every heritage field has the same shape.
	 */
	extends: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * A tree for each `extends` entry, at the same index. Unlike other trees it is there even when
	 * it says no more than the text. It follows the type as written, with an import rename given as
	 * the exported name. A base that names no type, such as `mixin(B)`, or in TypeScript a
	 * generic one without the type arguments it needs, such as `Map`, is an `other` node over its
	 * text.
	 */
	extendsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * The package types that `extends` reaches, directly or through the project's own base classes,
	 * whose members aren't in `members`. An `implements` clause adds none. Entries are written as
	 * in `TypeDeclarationJson.externalTypes`, so a package's base class is usually in `extends`
	 * too.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/** The interfaces in the `implements` clause, as written. */
	implements: s.with_default_fn(s.array(s.string), () => []),
	/** Structured form of each `implements` entry, index-aligned with it, as `extendsInfo` is. */
	implementsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * The class's own members, never inherited ones, in source order but for accessors, which come
	 * last with a getter and setter pair as one member. Private members aren't listed, and neither
	 * are index signatures or constructor parameter properties (`constructor(readonly a: string)`).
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
	/** The entries of the `extends` clause as written, an import rename kept as its local name. */
	extends: s.with_default_fn(s.array(s.string), () => []),
	/** A tree for each `extends` entry, as `ClassDeclarationJson.extendsInfo` is. */
	extendsInfo: s.with_default_fn(s.array(TypeJson), () => []),
	/**
	 * The package types that `extends` reaches, directly, through the project's own interfaces, or
	 * inside a computed entry (`Omit<Bag, 'a'>`), whose members aren't in `members`. Entries are
	 * written as in `TypeDeclarationJson.externalTypes`, and some are missed here too where one
	 * type gives both project and package members.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * The interface's own members, then the ones a computed `extends` entry adds.
	 *
	 * A named base (`extends Base`) keeps its members, which are listed on its own declaration. A
	 * computed entry (`extends Omit<Base, 'a'>`, an intersection, an alias of an object type) has
	 * no declaration that lists them, so they are here, as a type alias's `members` would list
	 * them. An own member wins over an added one of the same name, and an earlier entry over a
	 * later one.
	 *
	 * Own members are in source order. Then come the added properties, entry by entry, and their
	 * index signatures. Call and construct signatures are last.
	 *
	 * When several `interface` blocks merge, only the first one's members and `extends` are
	 * documented, with the call and construct signatures of all. An accessor in an interface
	 * (`get a(): string`) isn't listed.
	 */
	members: s.with_default_fn(s.array(MemberJson), () => []),
	/** Whether the name is also exported as a value (see `TypeDeclarationJson.mergedValue`). */
	mergedValue: s.with_default(s.boolean, false)
};
/** @nodocs */
export interface InterfaceDeclarationJsonSchema extends s.Schema<
	InterfaceDeclarationJson,
	InterfaceDeclarationJsonInput,
	'object',
	typeof InterfaceDeclarationJsonEntries
> {}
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
	 * The package types whose members are left out of `members`, such as `HTMLButtonAttributes`.
	 * Each is listed once, in source order.
	 *
	 * They are found in an intersection, inside a utility type
	 * (`Omit<HTMLButtonAttributes, 'type'>`), and through the project types the alias names.
	 * Some are missed where one type gives both project and package members, such as the
	 * `HTMLButtonAttributes` in `Omit<HTMLButtonAttributes & {a: 1}, 'type'>`, in
	 * `Omit<Props, 'type'>` where `Props` adds members to it, or in
	 * `WithRef<HTMLButtonAttributes>` where `WithRef<T>` is `T & {ref: 1}`.
	 *
	 * An alias of a union lists none, and neither do some aliases that are just a package type
	 * (`type A = HTMLButtonAttributes`): `typeSignature` or `typeInfo` names the types.
	 *
	 * An entry is the type as written, type arguments included. An import rename is given as the
	 * exported name, and a local generic's type parameter as the argument it was passed. An entry
	 * is a project's own type when that hides the package's from the analysis (a mapped or
	 * conditional type over it). Entries carry no module, so two package types of the same name are
	 * one entry.
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * The type the alias stands for, as a tree of the checker's reading, so `keyof A` gives the
	 * keys. `typeSignature` is usually only the alias's name, so this is where a union's members
	 * are. The tree is then present whatever its shape, except for an object or function type,
	 * which `members` describes. Where `typeSignature` prints the definition, it is absent as any
	 * other tree is (see `TypeJson`).
	 */
	typeInfo: s.optional(TypeJson),
	/**
	 * The members of an object type: properties and methods first, then index signatures, then call
	 * and construct signatures. Empty for a union, an array or a tuple. A property keyed by a
	 * symbol isn't listed, nor is an index signature over symbols or a template literal type.
	 */
	members: s.with_default_fn(s.array(MemberJson), () => []),
	/**
	 * Whether the name is also exported as a value, as when a schema and its type share one
	 * (`const Foo = …` beside `type Foo = …`). Such a name is imported with `import {Foo}`, not
	 * `import type {Foo}`. The value's own type isn't in the output.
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
/** A type alias, or in JS a `@typedef` or `@callback`. */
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
	/** The `@default` tag's text, verbatim. The initializer isn't captured. */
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
 * An exported value that no other kind covers. A standalone `namespace A {}` is one, with nothing
 * of its contents.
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
	/** The enum's values, in source order: each one's name and docs, but not what it is set to. */
	members: s.with_default_fn(s.array(MemberJson), () => [])
};
/** @nodocs */
export interface EnumDeclarationJsonSchema extends s.Schema<
	EnumDeclarationJson,
	EnumDeclarationJsonInput,
	'object',
	typeof EnumDeclarationJsonEntries
> {}
/** An enum, or in JS an object with an `@enum` tag. */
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
	 * The package types whose properties are left out of `props`, such as the
	 * `HTMLButtonAttributes` a component forwards, wherever the props type reaches them: as the
	 * whole annotation, in a union or intersection, or through an interface's `extends`. One stays
	 * listed when some of its properties are in `props` because the `$props()` destructuring or an
	 * `export let` names them.
	 *
	 * Entries are written as in `TypeDeclarationJson.externalTypes`, and some are missed here too
	 * where one type gives both project and package members. The component's own type parameters
	 * stay in the entries (`HTMLAttributes<T>`).
	 */
	externalTypes: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * The component's props, in source order within a file. Props whose types come from several
	 * files are grouped by file, in path order.
	 *
	 * A package type's properties are left out (`externalTypes` names the type), except the ones
	 * the `$props()` destructuring names: `type` in
	 * `let {type = 'button', ...rest}: HTMLButtonAttributes = $props()`. Those come after the
	 * others, in destructuring order. A legacy component's `export let` props come first, in the
	 * order of their exports, and one that a package type declares is kept too.
	 */
	props: s.with_default_fn(s.array(ComponentPropJson), () => []),
	/**
	 * Whether the component accepts children: it has a snippet-typed `children` prop, even one from
	 * a package type that `props` leaves out, renders `children` by name in its template
	 * (`{@render children()}`), or is a legacy component with a default slot. A runes component's
	 * `<slot />` doesn't set it.
	 */
	acceptsChildren: s.with_default(s.boolean, false),
	/**
	 * The CSS custom properties the component's styles read with `var()`, and the ones its doc
	 * comment documents with `@cssprop`. There is one entry for a name. The documented ones come
	 * first, in tag order, then the rest in the order of their reads.
	 *
	 * A read counts anywhere in the component's top-level `<style>`, and in the static text of the
	 * markup's `style` attributes, `style:` directives, and `--a` attributes on child components.
	 * One inside another's fallback counts too: `var(--a, var(--b))` reads both. A property the
	 * component only sets, or only registers with `@property`, isn't listed.
	 *
	 * Most entries are design tokens, and nothing filters them out. `isLikelyStylingHook` picks out
	 * the properties left for a consumer to set: the documented ones, and those whose other fields
	 * suggest it. A `@cssprop` tag settles what it guesses wrong. `groupCssCustomProperties` splits
	 * the list by role.
	 *
	 * A `@cssprop --a - Description 1` tag (or `@cssproperty`) goes in the comment that gives the
	 * component's `docComment`, and adds its `description`, `syntax`, and `default` to the entry. A
	 * documented property that the component never reads is still listed, with an `unknown_cssprop`
	 * warning.
	 *
	 * The styles aren't read when the `<style>` is in a preprocessor language
	 * (`css_lang_unsupported`) or Svelte can't parse the component (`css_parse_failed`). Only the
	 * documented properties are listed then.
	 */
	cssCustomProperties: s.with_default_fn(s.array(ComponentCssPropertyJson), () => []),
	/**
	 * `'js'` unless the first of the component's own script tags that has a `lang` says `ts`. A
	 * component without a script is `'js'` too. Absent for TypeScript.
	 */
	lang: s.optional(s.literals(['js']))
};
/** @nodocs */
export interface ComponentDeclarationJsonSchema extends s.Schema<
	ComponentDeclarationJson,
	ComponentDeclarationJsonInput,
	'object',
	typeof ComponentDeclarationJsonEntries
> {}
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
	parameters: s.with_default_fn(s.array(ParameterJson), () => [])
};
/** @nodocs */
export interface SnippetDeclarationJsonSchema extends s.Schema<
	SnippetDeclarationJson,
	SnippetDeclarationJsonInput,
	'object',
	typeof SnippetDeclarationJsonEntries
> {}
/** A Svelte snippet exported from `<script module>`. */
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
	/**
	 * The re-exported module's path, relative to `sourceRoot`. The output has no such module when
	 * it leaves that one out, as it does `internal/` ones by default.
	 */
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
 * A namespace re-export: `export * as ns from './x'`. Its contents aren't repeated here, since they
 * are what `module` exports (`resolveExportSurface`). Over a Svelte file that couldn't be
 * transformed, or wasn't supplied, it is `partial`, and what it holds is unknown.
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

/** An exported declaration: a union on `kind`, which `isKind` narrows. */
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
	 * Whether the statement (`export type {A} from …`) or the specifier (`export {type A} from …`)
	 * is type-only, so the name can only be imported as a type.
	 */
	typeOnly: s.with_default(s.boolean, false),
	/**
	 * 1-based line of the export specifier, or of the star statement the entry comes from. The
	 * first one, when several give the same entry.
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
 * A re-export of one of the project's declarations under the same name: `export {a} from './x'`, or
 * an import and then an export. `name` and `module` find the declaration, whose `alsoExportedFrom`
 * lists the reverse edge.
 *
 * `module` is where the declaration is, even when the statement names a module that only re-exports
 * it. The output always has that module, though not the declaration if it is `@nodocs`. When a
 * declaration's own module is left out of the output, re-exporting it gives a declaration with
 * `aliasOf` instead of an entry here. A `@nodocs` on the export statement removes the entry.
 *
 * A Svelte component re-exported as a default (`export {default} from './X.svelte'`) is named after
 * its file, `'X'`. Two entries of a module can therefore share a `name`, but not both `name` and
 * `module`. `export {default as X} from './X.svelte'` gives a declaration with `aliasOf` instead.
 *
 * @see `resolveExportSurface` for everything a module exports, its own declarations and its stars
 *   included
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
	 * The name in the package when the re-export renames it (`'x'` for
	 * `export {x as y} from 'pkg'`). Absent for a same-name one and for `export * as ns`.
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
 * A re-export straight from a package: `export {x} from 'pkg'` or `export * as ns from 'pkg'`.
 *
 * Some re-exports of a package's names aren't recorded: one written as an import and then an export
 * (`import {x} from 'pkg'; export {x}`), and one that goes through another of the project's
 * modules. One from a specifier that doesn't resolve is a bare `variable` in
 * `ModuleJson.declarations` instead. A `@nodocs` on the statement removes the entry.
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
	 * The module's path relative to `sourceRoot`, like `helpers.ts` for `src/lib/helpers.ts` with
	 * the default source root. Every field that names one of the project's modules holds such a
	 * path. A
	 * `Diagnostic.file` is relative to the project root instead.
	 */
	path: s.string,
	/**
	 * The module's own exports, without the `@nodocs` ones. Some re-exports are here too, such as a
	 * renamed one of a project declaration (`aliasOf`) and an `export * as ns` of a project module.
	 * The re-export fields below say what they hold.
	 */
	declarations: s.with_default_fn(s.array(DeclarationJson), () => []),
	/**
	 * The prose of the file-level comment, the one with a `@module` tag. Its tags fill the fields
	 * beside this one, such as `examples` and `seeAlso`. A tag that only makes sense on a
	 * declaration (`@param`, `@throws`) is dropped with a `misplaced_tag` warning, and an unknown
	 * tag with none.
	 *
	 * Absent when the comment has no prose, or there is none. A Svelte file's comes from the
	 * instance `<script>`, else the `<script module>`, else an HTML comment with a `@module` line.
	 */
	moduleComment: s.optional(s.string),
	...moduleDocFields,
	/**
	 * The project's modules this one imports or re-exports from, type-only and dynamic imports
	 * included, as sorted `ModuleJson.path`s. Packages and modules the output leaves out aren't
	 * listed. With the default resolver some others are missing too, such as `.css` imports and
	 * components imported through an alias (`$lib/Foo.svelte`).
	 */
	dependencies: s.with_default_fn(s.array(s.string), () => []),
	/** The modules that have this one in their `dependencies`, as sorted `ModuleJson.path`s. */
	dependents: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * The project's modules re-exported whole with `export * from './x'`, each once. An
	 * `export type * from` isn't told apart. A `@nodocs` on the statement removes the entry.
	 *
	 * A star over a module the output leaves out has no entry. The names it exports are listed one
	 * by one instead, in `reExports` or as declarations with `aliasOf`, except the ones that module
	 * re-exports from a package, which are recorded nowhere.
	 *
	 * An entry can be a `partial` module, a Svelte file that couldn't be transformed, whose exports
	 * are unknown.
	 */
	starExports: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Same-name re-exports of the project's declarations, sorted by `name` then `module`. One with
	 * a doc comment of its own is in `declarations` too.
	 */
	reExports: s.with_default_fn(s.array(ReExportJson), () => []),
	/** Re-exports straight from a package, sorted by `name` then `specifier`. */
	externalReExports: s.with_default_fn(s.array(ExternalReExportJson), () => []),
	/**
	 * The packages re-exported whole with `export * from 'pkg'`, as written, each once and in
	 * source order. Which names that exports isn't known, since packages aren't analyzed. A
	 * `@nodocs` on the statement removes the entry, and a specifier that doesn't resolve has none.
	 */
	externalStarExports: s.with_default_fn(s.array(s.string), () => []),
	/**
	 * Whether the module stands in for a Svelte file that svelte2tsx couldn't transform. It has no
	 * declarations, and a `transform_failed` diagnostic has the error.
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
 * A source module: its exports, its comment, and its place in the import graph. An analysis
 * result's `modules` are sorted by `path`.
 */
export const ModuleJson: ModuleJsonSchema = s.object(ModuleJsonEntries);
export interface ModuleJson extends s.SchemaObjectOutput<typeof ModuleJsonEntries> {}
/** The input `ModuleJson` parses, with any field it defaults optional. */
export interface ModuleJsonInput extends s.SchemaObjectInput<typeof ModuleJsonEntries> {}

/**
 * Validate a `ModuleJson` and restore the defaults that `compactReplacer` leaves out.
 *
 * An object that needed no default isn't copied, so the result can be `value` itself or share
 * objects with it. Mutating one then mutates the other.
 *
 * @param value - a parsed module, not its JSON text
 * @throws Error when `value` doesn't match the schema, its message a `path: message` line for each
 *   issue, up to a hundred. The class is fuz_schema's `SchemaError`, which has them on `issues`
 * @throws RangeError when `value` nests deeper than the call stack allows
 */
export const parseModuleJson = (value: unknown): ModuleJson => parseWithSummary(ModuleJson, value);
