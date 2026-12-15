/**
 * Utility functions for working with declaration and member types.
 *
 * Display formatting, code generation, serialization, type narrowing,
 * and `TypeJson` tokenization for `DeclarationJson` and `MemberJson`.
 *
 * @see `types.ts` for the `DeclarationJson`, `MemberJson`, `TypeJson` schemas
 *
 * @module
 */

import type {
	ComponentCssPropertyJsonInput,
	DeclarationJson,
	MemberJson,
	DeclarationKind,
	MemberKind,
	TupleElementJson,
	TypeJson
} from './types.ts';

// Serialization

/**
 * JSON replacer that strips schema default values for compact serialization.
 *
 * Strips empty arrays and `false` booleans — both are schema defaults restored
 * by `parseAnalyzeResult` / `parseModuleJson`, so the round-trip is lossless
 * for svelte-docinfo types.
 * Assumes all boolean fields in the schema default to `false` — a `true`-defaulted
 * boolean would need its `false` values preserved, breaking the round-trip.
 *
 * One keyed exemption: `value` is never stripped. `TypeJson`'s literal nodes
 * carry data there (`{kind: 'literal', value: false}` is the literal type
 * `false`, required by the schema), not a defaulted flag — no other output
 * field is named `value`, and any future one must not be a `false`-defaulted
 * boolean.
 *
 * **Root-value caveat**: `JSON.stringify([], compactReplacer)` returns the JS
 * `undefined` (not the string `'[]'`), and `JSON.stringify(false, compactReplacer)`
 * returns the JS `undefined` too. Object-rooted callers (`AnalyzeResultJson`
 * envelope, CLI output) don't hit this — empty inner arrays strip and
 * `parseAnalyzeResult` restores them on the consumer side. Array-rooted
 * callers (Vite plugin, anyone splicing the JSON into a source template)
 * must handle the empty case themselves before calling this; see
 * `vite.ts:updateOutputFromQuery` for the pattern.
 *
 * Guard tests in `declaration-helpers.test.ts` lock this in:
 * - `every defaulted v.boolean() in types.ts defaults to false` — source-regex
 *   check that fails on a new `v.optional(v.boolean(), true)`.
 * - `every schema default is false or a fresh-array factory` — walks the
 *   schema tree from `AnalyzeResultJson`, so a default the replacer can't
 *   restore (or a shared literal `[]`) fails wherever it's declared.
 * - `parse → stringify(compactReplacer) → parse is a faithful round-trip
 *   across every variant` — exercises every variant and member through a
 *   full round-trip, catching regressions where a `false` or `[]` default is
 *   removed (or a new field is added that the replacer drops but the schema
 *   doesn't restore).
 *
 * @example
 * ```ts
 * const result = await analyze({sourceFiles, sourceOptions});
 * const json = JSON.stringify(result, compactReplacer);
 * // on the consumer side, restore the defaults:
 * const restored = parseAnalyzeResult(JSON.parse(json));
 * ```
 */
export const compactReplacer = (key: string, value: unknown): unknown =>
	(Array.isArray(value) && value.length === 0) || (value === false && key !== 'value')
		? undefined
		: value;

// Display Helpers

/**
 * Format declaration or member name with generic parameters for display.
 *
 * Default-slot entries return the literal `'default'` (the symbol's actual
 * name in JS). Renderers that want a richer label (PascalCased module path,
 * an explicit "default export" header) should branch on `name === 'default'`
 * themselves before calling this.
 *
 * @see `generateImport` for the divergent default-slot fallback used in
 *   import-statement generation (PascalCased module path, since an import
 *   needs a JS identifier binding, not a label).
 *
 * @param declaration - the `DeclarationJson` or `MemberJson` to format
 * @returns name with generic parameters appended (e.g., `Map<K, V>`)
 *
 * @example
 * ```ts
 * getDisplayName({name: 'Map', kind: 'type', genericParams: [{name: 'K', modifiers: []}, {name: 'V', modifiers: []}]})
 * // => 'Map<K, V>'
 * ```
 */
export const getDisplayName = (declaration: DeclarationJson | MemberJson): string => {
	if (!declaration.genericParams.length) return declaration.name;
	const params = declaration.genericParams.map((p) => {
		// tolerate compact (unparsed) generic params, which a consumer that
		// defaults only the top-level array passes with no `modifiers`
		const modifiers: ReadonlyArray<string> | undefined = p.modifiers;
		let param = modifiers?.length ? `${modifiers.join(' ')} ${p.name}` : p.name;
		if (p.constraint) param += ` extends ${p.constraint}`;
		if (p.defaultType) param += ` = ${p.defaultType}`;
		return param;
	});
	return `${declaration.name}<${params.join(', ')}>`;
};

/**
 * Generate TypeScript import statement for a declaration.
 *
 * Produces `import type` for type/interface declarations, `import` for values —
 * including type/interface declarations marked `mergedValue` (a merged
 * value+type symbol like a schema/type pair is importable as a runtime value,
 * so a type-only import would break value use).
 *
 * **Default export handling**: when `declaration.name === 'default'`, emits
 * `import X from '...'` with the binding derived by PascalCasing the module
 * path. (`'default'` is the symbol's actual name in JS — `import X from 'mod'`
 * is sugar for `import {default as X} from 'mod'`.)
 *
 * @see `getDisplayName` for the divergent default-slot fallback used as a
 *   display label (the literal `'default'`, since a label has no use for a
 *   synthesized JS binding).
 *
 * @param declaration - the `DeclarationJson` to generate an import for
 * @param modulePath - module path relative to source root (e.g., `foo.ts`); the
 *   specifier names the file it ships as (`.ts`, `.tsx`, `.jsx` → `.js`, `.mts` → `.mjs`)
 * @param libraryName - package name for the import specifier (e.g., `@pkg/lib`)
 * @param options - `specifier: 'source'` names the source file instead (`foo.ts`),
 *   for a package whose `exports` map its source extensions (`"./*.ts"`), as
 *   packages following the "imports name the real file" convention do
 * @returns formatted import statement string
 *
 * @example
 * ```ts
 * generateImport({name: 'Foo', kind: 'type'}, 'foo.ts', '@pkg/lib')
 * // => "import type {Foo} from '@pkg/lib/foo.js';"
 *
 * generateImport({name: 'default', kind: 'function'}, 'foo-bar.ts', '@pkg/lib')
 * // => "import FooBar from '@pkg/lib/foo-bar.js';"
 *
 * generateImport({name: 'Foo', kind: 'type'}, 'foo.ts', '@pkg/lib', {specifier: 'source'})
 * // => "import type {Foo} from '@pkg/lib/foo.ts';"
 * ```
 */
export const generateImport = (
	declaration: DeclarationJson,
	modulePath: string,
	libraryName: string,
	options?: GenerateImportOptions
): string => {
	const path = options?.specifier === 'source' ? modulePath : toDistModulePath(modulePath);
	const specifier = `${libraryName}/${path}`;

	// Default-slot entries — derive the import binding from the module path.
	if (declaration.name === 'default') {
		return `import ${pascalCaseFromModulePath(modulePath)} from '${specifier}';`;
	}

	// Components are default exports in Svelte
	if (declaration.kind === 'component') {
		return `import ${declaration.name} from '${specifier}';`;
	}

	// Namespace re-export: `export * as ns from './x'` in the source becomes
	// `import * as ns from '<package>/<re-exporter>.js'` for consumers.
	if (declaration.kind === 'namespace') {
		return `import * as ${declaration.name} from '${specifier}';`;
	}

	// A merged value+type symbol is importable as a runtime value — `import
	// type` would break value use (`Foo.parse(...)` on a schema/type pair).
	// Absent `mergedValue` (wire-form input with the default stripped) means
	// not merged, so the type-only rendering is safe.
	const typeOnly =
		(declaration.kind === 'type' || declaration.kind === 'interface') && !declaration.mergedValue;
	return `${typeOnly ? 'import type' : 'import'} {${declaration.name}} from '${specifier}';`;
};

/** Options for `generateImport`. */
export interface GenerateImportOptions {
	/**
	 * Which file the specifier names: `'dist'` (the default) the file a module
	 * ships as (`foo.ts` → `foo.js`), `'source'` the module's own path
	 * (`foo.ts`), for a package whose `exports` map source extensions.
	 */
	specifier?: 'dist' | 'source';
}

/**
 * The module path a source module ships under: `.ts`, `.tsx`, and `.jsx` →
 * `.js`, `.mts` → `.mjs`, every other extension kept. The inverse of exports
 * discovery's `dist` → source mapping (`mapDistToSource` and its fallbacks).
 * Assumes JSX is compiled: under `jsx: 'preserve'` a `.tsx` ships as `.jsx`,
 * which this can't know without the compiler options.
 */
const toDistModulePath = (modulePath: string): string =>
	modulePath.replace(/\.(?:tsx?|jsx)$/, '.js').replace(/\.mts$/, '.mjs');

const pascalCaseFromModulePath = (modulePath: string): string => {
	const moduleName = modulePath.replace(/\.(?:[mc]?[jt]sx?|svelte)$/, '');
	return moduleName
		.split(/[-_/]/)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('');
};

// TypeJson Tokenization

/**
 * One rendered piece of a `TypeJson` tree, produced by `typeJsonToTokens`:
 * `name` tokens are candidate references for a renderer to link (or print
 * plainly) — reference names, alias names of alias-carrying
 * unions/intersections — `code` tokens are terminal type text (intrinsics,
 * literals, anonymous objects/functions, depth-capped nodes) for a renderer
 * to syntax-highlight, and `text` tokens are structural punctuation
 * (`<`, ` | `, `[]`, tuple labels). A `name` token carries `module` when its
 * reference node does (registry-recovered references — the declaring
 * `ModuleJson.path`), so a renderer can scope the link; alias-name tokens
 * never carry it.
 */
export type TypeJsonToken =
	| { kind: 'text'; text: string }
	| { kind: 'name'; name: string; module?: string }
	| { kind: 'code'; text: string };

/**
 * Whether a node's rendering is ambiguous when composed into a surrounding
 * union, intersection, array, or optional tuple element and needs
 * parentheses. Alias-carrying unions/intersections render as their bare
 * alias name, so they compose without parens. A terminal `other` node whose
 * text contains whitespace (a conditional type, `keyof T`) parenthesizes
 * defensively — its text binds loosely in composition
 * (`(keyof T)[]` vs `keyof T[]` are different types) and extra parens never
 * change meaning.
 */
const needsParens = (node: TypeJson): boolean =>
	node.kind === 'function' ||
	((node.kind === 'union' || node.kind === 'intersection') && node.alias === undefined) ||
	(node.kind === 'other' && node.text.includes(' '));

/**
 * The parens rule in array-element position: a `readonly` element modifier
 * is captured by the postfix `[]` — `readonly string[][]` denotes a readonly
 * array of `string[]`, not an array of `readonly string[]` — so readonly
 * arrays and tuples parenthesize there too.
 */
const needsParensInArray = (node: TypeJson): boolean =>
	needsParens(node) || ((node.kind === 'array' || node.kind === 'tuple') && node.readonly === true);

const pushText = (tokens: Array<TypeJsonToken>, text: string): void => {
	const last = tokens.at(-1);
	if (last?.kind === 'text') {
		last.text += text;
	} else {
		tokens.push({ kind: 'text', text });
	}
};

const pushParenthesized = (
	tokens: Array<TypeJsonToken>,
	node: TypeJson,
	parens: (node: TypeJson) => boolean = needsParens
): void => {
	if (parens(node)) {
		pushText(tokens, '(');
		pushNode(tokens, node);
		pushText(tokens, ')');
	} else {
		pushNode(tokens, node);
	}
};

const pushSeparated = <T>(
	tokens: Array<TypeJsonToken>,
	items: Array<T>,
	separator: string,
	pushItem: (tokens: Array<TypeJsonToken>, item: T) => void
): void => {
	for (let i = 0; i < items.length; i++) {
		if (i > 0) pushText(tokens, separator);
		pushItem(tokens, items[i]!);
	}
};

// a rest element's type is already the array it collects, so `...` composes
// directly; an unnamed optional element takes the postfix form (`[string?]`),
// where the `?` is valid only after a syntactically atomic type — a bare
// `[() => void?]` or `[string | number?]` is a parse error, so ambiguous
// forms parenthesize (`[(() => void)?]`)
const pushTupleElement = (tokens: Array<TypeJsonToken>, element: TupleElementJson): void => {
	if (element.rest) pushText(tokens, '...');
	if (element.name === undefined) {
		if (element.optional) {
			pushParenthesized(tokens, element.type);
			pushText(tokens, '?');
		} else {
			pushNode(tokens, element.type);
		}
	} else {
		pushText(tokens, element.optional ? `${element.name}?: ` : `${element.name}: `);
		pushNode(tokens, element.type);
	}
};

const pushNode = (tokens: Array<TypeJsonToken>, node: TypeJson): void => {
	switch (node.kind) {
		case 'reference': {
			tokens.push(
				node.module === undefined
					? { kind: 'name', name: node.name }
					: { kind: 'name', name: node.name, module: node.module }
			);
			const { typeArgs } = node;
			if (typeArgs?.length) {
				pushText(tokens, '<');
				pushSeparated(tokens, typeArgs, ', ', pushNode);
				pushText(tokens, '>');
			}
			break;
		}
		case 'union':
		case 'intersection': {
			// a written sub-alias survives as an alias-carrying node — emit the
			// name (linkable) rather than expanding the members it stands for
			if (node.alias !== undefined) {
				tokens.push({ kind: 'name', name: node.alias });
				break;
			}
			const separator = node.kind === 'union' ? ' | ' : ' & ';
			pushSeparated(tokens, node.members, separator, pushParenthesized);
			break;
		}
		case 'array': {
			if (node.readonly) pushText(tokens, 'readonly ');
			pushParenthesized(tokens, node.element, needsParensInArray);
			pushText(tokens, '[]');
			break;
		}
		case 'tuple': {
			if (node.readonly) pushText(tokens, 'readonly ');
			pushText(tokens, '[');
			if (node.elements) {
				pushSeparated(tokens, node.elements, ', ', pushTupleElement);
			}
			pushText(tokens, ']');
			break;
		}
		default: {
			// terminal kinds: intrinsic, literal, function, object, other
			tokens.push({ kind: 'code', text: node.text });
		}
	}
};

/**
 * Flatten a `TypeJson` tree into a render-ready token list.
 *
 * The semantic linearization for renderers: spacing, separators,
 * parenthesization (`((x) => void) | null`, `(A | B)[]`), and tuple labels
 * (`[a: string, b?: number, ...rest: boolean[]]`) are decided here — in
 * lockstep with the `TypeJson` schema's projection rules — so a renderer
 * maps tokens to output without re-deriving type syntax. What a token
 * *looks like* stays the consumer's decision: fuz_ui links `name` tokens to
 * API docs and syntax-highlights `code` tokens; a CLI might print them all
 * plainly. Adjacent punctuation merges into single `text` tokens.
 *
 * Union members render in the tree's order — written order where the tree
 * recovered it (see `TypeJson`) — so the result can list them in a different
 * order from the flat string beside the tree, which prints in the checker's.
 *
 * @param node - the `TypeJson` tree to flatten (a `typeInfo`/`returnTypeInfo` field)
 * @returns tokens in source order; concatenating their text yields the printed type
 *
 * @example
 * ```ts
 * typeJsonToTokens({kind: 'reference', name: 'Map', typeArgs: [
 * 	{kind: 'intrinsic', text: 'string'},
 * 	{kind: 'reference', name: 'Tome'}
 * ]})
 * // => [{kind: 'name', name: 'Map'}, {kind: 'text', text: '<'},
 * //     {kind: 'code', text: 'string'}, {kind: 'text', text: ', '},
 * //     {kind: 'name', name: 'Tome'}, {kind: 'text', text: '>'}]
 * ```
 */
export const typeJsonToTokens = (node: TypeJson): Array<TypeJsonToken> => {
	const tokens: Array<TypeJsonToken> = [];
	pushNode(tokens, node);
	return tokens;
};

/**
 * The plain-text printed form of a `TypeJson` tree — `typeJsonToTokens`
 * concatenated. For consumers with no linkification or highlighting surface
 * (CLI output, markdown code spans, log lines) and for test assertions. Not a
 * reprint of the flat string: union members keep the tree's order (see
 * `typeJsonToTokens`).
 *
 * @example
 * ```ts
 * typeJsonToText({kind: 'union', members: [
 * 	{kind: 'reference', name: 'Tome'},
 * 	{kind: 'intrinsic', text: 'null'}
 * ]})
 * // => 'Tome | null'
 * ```
 */
export const typeJsonToText = (node: TypeJson): string =>
	typeJsonToTokens(node)
		.map((t) => (t.kind === 'name' ? t.name : t.text))
		.join('');

// Component Styling

/**
 * Whether a component's CSS custom property is likely a styling hook, one
 * left for a consumer to set, as opposed to a design token the component
 * reads or its own plumbing.
 *
 * A `documented` entry is one on the author's word. An undocumented entry is
 * read as one when it has a `fallback` (`var(--a, 1px)`, the pattern Svelte's
 * docs give for a component's styling hooks) or is `registered` by an
 * `@property` rule, and the component neither sets it itself nor reads it
 * only inside another read's fallback, nor registers it `notInherited`, which
 * keeps a consumer's value from reaching it. That's a reading, not a fact: a
 * global token read with a fallback passes, and a hook read bare, or set from
 * a prop, doesn't, which `@cssprop` settles either way.
 *
 * Takes wire entries as they are, with or without their defaults restored.
 *
 * @param property - an entry of `ComponentDeclarationJson.cssCustomProperties`
 *
 * @see `groupCssCustomProperties` to split the whole list
 *
 * @example
 * ```ts
 * const hooks = component.cssCustomProperties.filter(isLikelyStylingHook);
 * const inferred = hooks.filter((property) => !property.documented);
 * ```
 */
export const isLikelyStylingHook = (property: ComponentCssPropertyJsonInput): boolean =>
	!!property.documented ||
	(!property.setLocally &&
		!property.nestedInFallback &&
		!property.notInherited &&
		(property.fallback !== undefined || !!property.registered));

/** A component's CSS custom properties split by role (`groupCssCustomProperties`). */
export interface CssCustomPropertyGroups<T extends ComponentCssPropertyJsonInput> {
	/** The styling hooks, documented ones first: every entry `isLikelyStylingHook` passes. */
	hooks: Array<T>;
	/**
	 * The undocumented entries the component sets itself (`setLocally`): its
	 * own plumbing, or a hook with a default only a value on the same element
	 * overrides.
	 */
	local: Array<T>;
	/** The rest, the properties the component only reads: mostly design tokens. */
	reads: Array<T>;
}

/**
 * Split a component's CSS custom properties into its styling hooks, the ones
 * it sets itself, and the ones it only reads, each entry in exactly one group
 * and each group in the list's order. The split a component's docs usually
 * show: the hooks as its styling API (marking the undocumented ones as
 * inferred when both kinds appear), the rest as context.
 *
 * @param properties - `ComponentDeclarationJson.cssCustomProperties`, wire
 *   entries with or without their defaults restored
 *
 * @example
 * ```ts
 * const {hooks, local, reads} = groupCssCustomProperties(component.cssCustomProperties);
 * ```
 */
export const groupCssCustomProperties = <T extends ComponentCssPropertyJsonInput>(
	properties: ReadonlyArray<T>
): CssCustomPropertyGroups<T> => {
	const groups: CssCustomPropertyGroups<T> = { hooks: [], local: [], reads: [] };
	for (const property of properties) {
		if (isLikelyStylingHook(property)) groups.hooks.push(property);
		else if (property.setLocally) groups.local.push(property);
		else groups.reads.push(property);
	}
	return groups;
};

// Narrowed Declaration Types

/**
 * Narrow a declaration by kind for type-safe field access.
 *
 * Works with both `DeclarationJson` (top-level) and `MemberJson` (nested).
 * Accepts `DeclarationKind | MemberKind` so `isKind(member, 'constructor')` compiles.
 *
 * @example
 * ```ts
 * if (isKind(declaration, 'function')) {
 *   declaration.parameters; // FunctionDeclarationJson — has parameters
 *   declaration.returnType; // has returnType
 * }
 * if (isKind(member, 'constructor')) {
 *   member.parameters; // ConstructorMemberJson — has parameters
 * }
 * ```
 */
export const isKind = <K extends DeclarationKind | MemberKind>(
	declaration: DeclarationJson | MemberJson,
	kind: K
): declaration is Extract<DeclarationJson | MemberJson, { kind: K }> => declaration.kind === kind;
