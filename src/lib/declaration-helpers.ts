/**
 * Helpers for reading the output: compact JSON, display names, import statements, narrowing by
 * `kind`, `TypeJson` trees as text, and the likely styling hooks of a component.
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
 * A `JSON.stringify` replacer that leaves out empty arrays and `false`, the defaults of the
 * output's schemas. `parseAnalyzeResult` and `parseModuleJson` restore them. A `false` under the
 * key `value` stays, since there it is the literal type `false`, not a default.
 *
 * Stringify an object with it, or check an array for emptiness first: for an empty array at the
 * root, `JSON.stringify` returns `undefined`, not `'[]'`.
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
	// right only while every default in the schemas is `false` or an empty array, and no field
	// with a `false` default is named `value`
	(Array.isArray(value) && value.length === 0) || (value === false && key !== 'value')
		? undefined
		: value;

// Display Helpers

/**
 * The name of a declaration or member with its generic parameters, their modifiers, constraints,
 * and defaults included (`Box<T extends string = 'a'>`).
 *
 * A default export's name is `'default'`. For another label, check for that name before calling
 * this.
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
 * The statement that imports a declaration from its package. A type or interface gets
 * `import type`, unless its name is also a value (`mergedValue`).
 *
 * The specifier always names the module's file, `index.ts` included, and the package's `exports`
 * aren't checked.
 *
 * A component is a default import under its own name, or that name in PascalCase when an import can't
 * bind it (`MyButton` for `my-button.svelte`). The default import is wrong for one a `.ts` module
 * re-exports by name (`export {default as Button} from './Button.svelte'`), which needs
 * `import {Button}`. Any other default export, a type included, is a default import named after the
 * module path in PascalCase.
 *
 * @param modulePath - the declaration's `ModuleJson.path`
 * @param libraryName - the package name, which starts the import specifier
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
		return `import ${toPascalCase(stripModuleExtension(modulePath))} from '${specifier}';`;
	}

	// Components are default exports in Svelte
	if (declaration.kind === 'component') {
		const binding = canBeBinding(declaration.name)
			? declaration.name
			: toPascalCase(declaration.name);
		return `import ${binding} from '${specifier}';`;
	}

	// A merged value+type symbol is importable as a runtime value — `import
	// type` would break value use (`Foo.parse(...)` on a schema/type pair).
	// Absent `mergedValue` (wire-form input with the default stripped) means
	// not merged, so the type-only rendering is safe.
	const typeOnly =
		(declaration.kind === 'type' || declaration.kind === 'interface') && !declaration.mergedValue;
	return `${typeOnly ? 'import type' : 'import'} {${declaration.name}} from '${specifier}';`;
};

export interface GenerateImportOptions {
	/**
	 * Which file the import names: `'dist'` for the one the module ships as (`foo.js` for
	 * `foo.ts`), or `'source'` for the module's own path, for a package whose `exports` map source
	 * extensions (`"./*.ts"`).
	 * @default 'dist'
	 */
	specifier?: 'dist' | 'source';
}

/**
 * The path a source module ships under: `.ts`, `.tsx`, and `.jsx` become `.js`, `.mts` becomes
 * `.mjs`, and any other extension stays. Exports discovery maps the other way (`mapDistToSource`),
 * so the two change together.
 *
 * It assumes that JSX is compiled. Under `jsx: 'preserve'` a `.tsx` ships as `.jsx`, which can't be
 * known here without the compiler options.
 */
const toDistModulePath = (modulePath: string): string =>
	modulePath.replace(/\.(?:tsx?|jsx)$/, '.js').replace(/\.mts$/, '.mjs');

const stripModuleExtension = (modulePath: string): string =>
	modulePath.replace(/\.(?:[mc]?[jt]sx?|svelte)$/, '');

/**
 * An identifier in PascalCase from any text, split at `_` and at every character that an identifier
 * can't have, with a `_` before what can't start one, such as a digit.
 */
const toPascalCase = (text: string): string => {
	const name = text
		.split(/[^\p{ID_Continue}$]|_/u)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join('');
	return /^[\p{ID_Start}$]/u.test(name) ? name : `_${name}`;
};

/** The words that a module, which is always strict, can't bind. */
const RESERVED_WORDS: ReadonlySet<string> = new Set(
	(
		'arguments await break case catch class const continue debugger default delete do else enum ' +
		'eval export extends false finally for function if implements import in instanceof interface ' +
		'let new null package private protected public return static super switch this throw true try ' +
		'typeof var void while with yield'
	).split(' ')
);

/** Whether an import can bind `name`. */
const canBeBinding = (name: string): boolean =>
	/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) && !RESERVED_WORDS.has(name);

// TypeJson Tokenization

/**
 * One piece of a printed `TypeJson` tree, from `typeJsonToTokens`.
 *
 * - `name`: a reference's name, or the alias of a union or intersection, for a renderer to link.
 *   `module` is the reference's own, which most don't have (see `TypeJson`).
 * - `code`: a node's own `text`, for a renderer to highlight.
 * - `text`: the syntax between those, such as `<`, ` | `, and `[]`, and a tuple's labels.
 */
export type TypeJsonToken =
	| { kind: 'text'; text: string }
	| { kind: 'name'; name: string; module?: string }
	| { kind: 'code'; text: string };

/** The start of a text that is a bare signature: `() => T`, `<T>() => T`, `abstract new () => T`. */
const SIGNATURE_START_MATCHER = /^(?:(?:abstract )?new )?[(<]/;

/**
 * Whether a node needs parentheses inside a union or an intersection. An aliased union or
 * intersection prints as its name, so it needs none.
 *
 * A `function` or `object` node needs them when its text is a bare signature, a constructor's
 * included, and not when it is a name (`Handler`) or in braces (`{ (): void; }`).
 *
 * An `other` node gets them when its text has whitespace, a `|`, or an `&`, or starts with `keyof`
 * (`keyof{a: 1}`), since it can be a type that binds loosely: `(keyof T)[]` isn't `keyof T[]`. A
 * text that is one pair of parentheses with none inside gets no second pair. Where they aren't
 * needed they change nothing.
 */
const needsParens = (node: TypeJson): boolean =>
	((node.kind === 'function' || node.kind === 'object') &&
		SIGNATURE_START_MATCHER.test(node.text)) ||
	((node.kind === 'union' || node.kind === 'intersection') && node.alias === undefined) ||
	(node.kind === 'other' && /[\s|&]|^keyof\b/.test(node.text) && !/^\([^()]*\)$/.test(node.text));

/**
 * `needsParens` before a postfix: an array's `[]`, or an optional tuple element's `?`. A `readonly`
 * array or tuple needs parentheses there too, since `readonly string[][]` is a readonly array of
 * `string[]`, and `[readonly string[]?]` is an error.
 */
const needsParensBeforePostfix = (node: TypeJson): boolean =>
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

/**
 * Print a tuple element: `...T`, `T?`, or its label and type. A rest element's type is already the
 * array it collects. An unnamed optional one takes parentheses where `needsParensBeforePostfix`
 * says, since `[() => void?]` and `[string | number?]` are errors.
 */
const pushTupleElement = (tokens: Array<TypeJsonToken>, element: TupleElementJson): void => {
	if (element.rest) pushText(tokens, '...');
	if (element.name === undefined) {
		if (element.optional) {
			pushParenthesized(tokens, element.type, needsParensBeforePostfix);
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
			pushParenthesized(tokens, node.element, needsParensBeforePostfix);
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
 * Print a `TypeJson` tree as a flat list of tokens, so that a renderer can link names and highlight
 * code without knowing type syntax. The spacing, the parentheses (`(A | B)[]`), and the tuple
 * labels are all in the tokens. Joined in order, they are the type's text (`typeJsonToText`).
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
 * Print a `TypeJson` tree as plain text, for a consumer that neither links nor highlights. The text
 * can differ from the flat string beside the tree, such as in the order of a union's members (see
 * `TypeJson`).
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
 * Whether a component's CSS custom property is probably a styling hook, one left for a consumer to
 * set, and not a design token or the component's own plumbing.
 *
 * A `documented` entry always passes. An undocumented one passes when it has a `fallback`, the
 * pattern Svelte's docs give for a hook, or is `registered`, unless it is `setLocally`,
 * `nestedInFallback`, or `notInherited`. That is a guess: a design token read with a fallback
 * passes, and a hook that has neither a fallback nor an `@property` rule doesn't, until a
 * `@cssprop` tag documents it.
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

/**
 * A component's CSS custom properties split by role. Each entry is in one group, and each group
 * keeps the order of the list.
 */
export interface CssCustomPropertyGroups<T extends ComponentCssPropertyJsonInput> {
	/** The entries that `isLikelyStylingHook` passes. */
	hooks: Array<T>;
	/** The undocumented entries that the component sets itself (`setLocally`). */
	local: Array<T>;
	/** The rest, which the component only reads: mostly design tokens. */
	reads: Array<T>;
}

/**
 * Split a component's `cssCustomProperties` for its docs. The `hooks` are its styling API and the
 * rest is context. When `hooks` has undocumented entries beside documented ones, mark them as
 * inferred.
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
 * Narrow a declaration or a member by its `kind`.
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
