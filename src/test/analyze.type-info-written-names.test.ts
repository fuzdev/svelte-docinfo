/**
 * Tests for the names and the presence of a `typeInfo` tree that follows a written annotation:
 * default exports and imports, separate `export {A}` statements, import types, arrays of object and
 * function literals, default type arguments, and optional positions with `null`.
 *
 * Each case holds a type whose tree would otherwise lose a name, take one nothing exports, or say
 * no more than the flat string. The rest of the written channel is in `analyze.type-info.test.ts`.
 */

import { test, assert, describe } from 'vitest';

import type { MemberJson, ModuleJson, TypeJson } from '#lib/types.ts';

import { analyzeTestProject } from './test-module-helpers.ts';

/** `Lost` and `LostUnion` are aliases the checker drops. */
const DEP = `interface Box {
	out: { a: string; b: number };
	union: { k: 'a' } | { k: 'b' };
}
export type Lost = Box['out'];
export type LostUnion = Box['union'];
`;

const STRING: TypeJson = { kind: 'intrinsic', text: 'string' };
const NULL: TypeJson = { kind: 'intrinsic', text: 'null' };
const LOST_OBJECT: TypeJson = { kind: 'object', text: '{ theme: Lost; }' };

const moduleOf = async (files: Record<string, string>, path = 'a.ts'): Promise<ModuleJson> => {
	const { modules } = await analyzeTestProject(files);
	const module = modules.find((m) => m.path === path);
	assert.ok(module, `expected a module for ${path}`);
	return module;
};

const treeOf = (member: MemberJson | undefined): TypeJson | undefined => {
	assert(member?.kind === 'variable', `expected a variable member, got ${member?.kind}`);
	return member.typeInfo;
};

/** The trees of the members of `export interface A` in `a.ts`, by member name. */
const treesOf = async (
	source: string,
	files: Record<string, string> = {}
): Promise<Record<string, TypeJson | undefined>> => {
	const module = await moduleOf({ 'src/lib/dep.ts': DEP, ...files, 'src/lib/a.ts': source });
	const declaration = module.declarations.find((d) => d.name === 'A');
	assert(declaration?.kind === 'interface', 'expected an interface');
	return Object.fromEntries(declaration.members.map((m) => [m.name, treeOf(m)]));
};

const reference = (name: string, ...typeArgs: Array<TypeJson>): TypeJson =>
	typeArgs.length ? { kind: 'reference', name, typeArgs } : { kind: 'reference', name };

describe('default exports and imports', () => {
	const DEFAULTS = {
		'src/lib/foo.ts': `export default interface Foo<T> { t: T }`,
		'src/lib/klass.ts': `export default class Klass<T> { t!: T }`,
		'src/lib/anon.ts': `export default class { t = 1 }`
	};

	test('a `{default as X}` import reads as its local name, like a default import', async () => {
		const trees = await treesOf(
			`import type Plain from './foo.js';
import type { default as Renamed } from './foo.js';
import type { Lost } from './dep.js';
export interface A {
	plain: Plain<string>;
	renamed: Renamed<string>;
	inner: { x: Renamed<string>; y: Lost };
}`,
			DEFAULTS
		);
		assert.deepStrictEqual(trees.plain, reference('Plain', STRING));
		assert.deepStrictEqual(trees.renamed, reference('Renamed', STRING));
		assert.deepStrictEqual(trees.inner, {
			kind: 'object',
			text: '{ x: Renamed<string>; y: Lost; }'
		});
	});

	test.each([['export default LostDefault;'], ['export { type LostDefault as default };']])(
		'a dropped alias exported by `%s` reads as its local name',
		async (statement) => {
			const trees = await treesOf(
				`import type { default as Renamed } from './lost.js';
export interface A { p: Promise<Renamed>; }`,
				{
					'src/lib/lost.ts': `interface Box { out: { a: string } }
type LostDefault = Box['out'];
${statement}`
				}
			);
			assert.deepStrictEqual(trees.p, reference('Promise', reference('Renamed')));
		}
	);

	test('a string-named import has no tree, since no type can spell its name', async () => {
		const trees = await treesOf(
			`import type { "str name" as Str } from './str.js';
import type { Lost } from './dep.js';
export interface A {
	written: { x: Str<1>; y: Lost };
	computed: { x: keyof Str<1>; y: Lost };
}`,
			{
				'src/lib/str.ts': `type C<T> = T extends string ? { s: T } : { n: T };
export { type C as "str name" };`
			}
		);
		assert.isUndefined(trees.written);
		assert.isUndefined(trees.computed);
	});

	test('a default-exported interface or class has its declared name', async () => {
		const files = {
			...DEFAULTS,
			'src/lib/dep.ts': DEP,
			'src/lib/a.ts': `import Klass from './klass.js';
import Anon from './anon.js';
import type * as ns from './foo.js';
import type { Lost } from './dep.js';
export const inferred = new Klass<string>();
export const unnamed = [new Anon()];
export interface A {
	foo: import('./foo.js').default<string>;
	inner: { x: import('./foo.js').default<string>; y: Lost };
	namespace: { x: ns.default<string>; y: Lost };
}`
		};
		const module = await moduleOf(files);
		const [inferred, unnamed] = ['inferred', 'unnamed'].map((name) =>
			module.declarations.find((d) => d.name === name)
		);
		assert(inferred?.kind === 'variable' && unnamed?.kind === 'variable', 'expected variables');
		assert.deepStrictEqual(inferred.typeInfo, reference('Klass', STRING));
		// nothing names it, and TypeScript prints it `default` too
		assert.deepStrictEqual(unnamed.typeInfo, { kind: 'array', element: reference('default') });
		const a = module.declarations.find((d) => d.name === 'A');
		assert(a?.kind === 'interface', 'expected an interface');
		assert.deepStrictEqual(treeOf(a.members[0]), reference('Foo', STRING));
		const inner: TypeJson = { kind: 'object', text: '{ x: Foo<string>; y: Lost; }' };
		assert.deepStrictEqual(treeOf(a.members[1]), inner);
		assert.deepStrictEqual(treeOf(a.members[2]), inner);
	});

	test('an imported component has its local name, in an alias definition too', async () => {
		const module = await moduleOf({
			'src/lib/dep.ts': DEP,
			'src/lib/Inline.svelte': `<script lang="ts">
	let { a }: { a: string } = $props();
</script>

{a}`,
			'src/lib/a.ts': `import Plain from './Inline.svelte';
import { default as Renamed } from './Inline.svelte';
import type { Lost } from './dep.js';
export type P = Plain | string;
export type R = Renamed | string;
export interface A {
	plain: Plain;
	renamed: Renamed;
	inner: { x: import('./Inline.svelte').default; y: Lost };
}`
		});
		for (const [alias, name] of [
			['P', 'Plain'],
			['R', 'Renamed']
		] as const) {
			const declaration = module.declarations.find((d) => d.name === alias);
			assert(declaration?.kind === 'type', 'expected a type');
			assert.deepStrictEqual(declaration.typeInfo, {
				kind: 'union',
				alias,
				members: [reference(name), STRING]
			});
		}
		const a = module.declarations.find((d) => d.name === 'A');
		assert(a?.kind === 'interface', 'expected an interface');
		// an import type of a component has only svelte2tsx's name, which never shows
		assert.deepStrictEqual(a.members.map(treeOf), [
			reference('Plain'),
			reference('Renamed'),
			undefined
		]);
	});
});

describe('separate export statements', () => {
	const conditional = (name: string) =>
		`type ${name}<T> = T extends string ? { s: T } : { n: T };\n`;

	test('an alias exported by `export type {A}` reads as one declared with `export`', async () => {
		const trees = await treesOf(
			`${conditional('Separate')}export type { Separate };
const value = { a: 1 };
export { value };
export interface A {
	separate: Separate<string>;
	inner: { x: Separate<string> };
	query: { x: typeof value };
}`
		);
		assert.deepStrictEqual(trees.separate, reference('Separate', STRING));
		assert.deepStrictEqual(trees.inner, { kind: 'object', text: '{ x: Separate<string>; }' });
		assert.deepStrictEqual(trees.query, { kind: 'object', text: '{ x: typeof value; }' });
	});

	test('an import rename or a re-export of a separate export reads the same', async () => {
		const trees = await treesOf(
			`import type { Lost } from './dep.js';
import type { Separate as Local, value as localValue, Outer as Inner } from './conf.js';
import type { Reexported } from './barrel.js';
import type Default from './conf.js';
import type AsDefault from './conf.js';
export interface A {
	alias: { x: keyof Local<string>; y: Lost };
	query: { x: typeof localValue; y: Lost };
	swapped: { x: keyof Inner<string>; y: Lost };
	reexported: Reexported<string>;
	default: Default<string>;
	sameName: AsDefault<string>;
}`,
			{
				'src/lib/conf.ts': `${conditional('Separate')}export type { Separate };
const value = { a: 1 };
export { value };
${conditional('Inner')}export type { Inner as Outer };
${conditional('AsDefault')}export type { AsDefault as default };`,
				'src/lib/barrel.ts': `export type { Separate as Reexported } from './conf.js';`
			}
		);
		assert.deepStrictEqual(trees.alias, {
			kind: 'object',
			text: '{ x: keyof Separate<string>; y: Lost; }'
		});
		assert.deepStrictEqual(trees.query, {
			kind: 'object',
			text: '{ x: typeof value; y: Lost; }'
		});
		// renamed on export, then imported under the declaration's own name
		assert.deepStrictEqual(trees.swapped, {
			kind: 'object',
			text: '{ x: keyof Outer<string>; y: Lost; }'
		});
		assert.deepStrictEqual(trees.reexported, reference('Reexported', STRING));
		assert.deepStrictEqual(trees.default, reference('Default', STRING));
		assert.deepStrictEqual(trees.sameName, reference('AsDefault', STRING));
	});

	test('a renamed export is linkable by its exported name only', async () => {
		const files = {
			'src/lib/conf.ts': `${conditional('Internal')}export type { Internal as Public };`
		};
		const imported = await treesOf(
			`import type { Public } from './conf.js';
export interface A { x: Public<string>; }`,
			files
		);
		assert.deepStrictEqual(imported.x, reference('Public', STRING));
		const local = await treesOf(
			`${conditional('Internal')}export type { Internal as Public };
export interface A { x: Internal<string>; }`
		);
		assert.strictEqual(local.x, undefined);
	});

	test('a private alias, or a `@nodocs` export statement, keeps the checker reading', async () => {
		const trees = await treesOf(
			`${conditional('Private')}${conditional('Hidden')}/** @nodocs */
export type { Hidden };
export interface A {
	private: Private<string>;
	hidden: Hidden<string>;
}`
		);
		assert.strictEqual(trees.private, undefined);
		assert.strictEqual(trees.hidden, undefined);
	});
});

describe('arrays of literals and aliases', () => {
	test('an array keeps an element whose printing loses a written name', async () => {
		const trees = await treesOf(
			`import type { Lost } from './dep.js';
export interface A {
	object: { theme: Lost }[];
	callback: ((x: Lost) => void)[];
	generic: ReadonlyArray<{ theme: Lost }>;
	nested: { theme: Lost }[][];
	member: { theme: Lost }[] | null;
	element: [{ theme: Lost }[]];
}`
		);
		const array: TypeJson = { kind: 'array', element: LOST_OBJECT };
		assert.deepStrictEqual(trees.object, array);
		assert.deepStrictEqual(trees.callback, {
			kind: 'array',
			element: { kind: 'function', text: '(x: Lost) => void' }
		});
		assert.deepStrictEqual(trees.generic, { ...array, readonly: true });
		assert.deepStrictEqual(trees.nested, { kind: 'array', element: array });
		assert.deepStrictEqual(trees.member, { kind: 'union', members: [array, NULL] });
		assert.deepStrictEqual(trees.element, { kind: 'tuple', elements: [{ type: array }] });
	});

	test('an array keeps a dropped generic written with an empty tuple', async () => {
		const trees = await treesOf(`export type Cond<T> = T extends [] ? { e: 1 } : { n: 1 };
export interface A {
	array: Cond<[]>[];
	generic: Array<Cond<[]>>;
	readonly: readonly Cond<[]>[];
	nested: Cond<[]>[][];
	member: Cond<[]>[] | null;
}`);
		const array: TypeJson = { kind: 'array', element: reference('Cond', { kind: 'tuple' }) };
		assert.deepStrictEqual(trees.array, array);
		assert.deepStrictEqual(trees.generic, array);
		assert.deepStrictEqual(trees.readonly, { ...array, readonly: true });
		assert.deepStrictEqual(trees.nested, { kind: 'array', element: array });
		assert.deepStrictEqual(trees.member, { kind: 'union', members: [array, NULL] });
	});

	test('an array of an exported alias of a primitive or function type names the alias', async () => {
		const trees = await treesOf(`export type Name = string;
export type Fn = () => void;
type Private = string;
export interface A {
	names: Name[];
	callbacks: Fn[];
	member: Fn[] | null;
	private: Private[];
}`);
		const callbacks: TypeJson = { kind: 'array', element: reference('Fn') };
		assert.deepStrictEqual(trees.names, { kind: 'array', element: reference('Name') });
		assert.deepStrictEqual(trees.callbacks, callbacks);
		assert.deepStrictEqual(trees.member, { kind: 'union', members: [callbacks, NULL] });
		assert.strictEqual(trees.private, undefined);
	});

	test('an array of a literal the checker prints whole stays absent', async () => {
		const trees = await treesOf(`export interface A {
	object: { theme: string }[];
	generic: Array<() => void>;
}`);
		assert.strictEqual(trees.object, undefined);
		assert.strictEqual(trees.generic, undefined);
	});
});

test('a dropped union written as an import type stays one member of a union', async () => {
	const named: TypeJson = {
		kind: 'union',
		members: [{ kind: 'reference', name: 'LostUnion', module: 'dep.ts' }, NULL]
	};
	const trees = await treesOf(`export interface A {
	required: import('./dep.js').LostUnion | null;
	optional?: import('./dep.js').LostUnion | null;
}`);
	assert.deepStrictEqual(trees.required, named);
	assert.deepStrictEqual(trees.optional, named);

	const module = await moduleOf(
		{
			'src/lib/dep.ts': DEP,
			'src/lib/a.js': `/** @param {import('./dep.js').LostUnion | null} x */
export const f = (x) => {};`
		},
		'a.js'
	);
	const f = module.declarations.find((d) => d.name === 'f');
	assert(f?.kind === 'function', 'expected a function');
	assert.deepStrictEqual(f.parameters[0]?.typeInfo, named);
});

test('a dropped union written as a generic keeps its registered name beside `null`', async () => {
	const trees = await treesOf(`type Derived<T> = T extends string ? { k: 1 } | { k: 2 } : never;
export type Registered = Derived<string>;
export interface A {
	alone: Derived<string>;
	member: Derived<string> | null;
	own: Own | null;
}
export type Own = Derived<'a'> | never;`);
	const registered: TypeJson = { kind: 'reference', name: 'Registered', module: 'a.ts' };
	assert.deepStrictEqual(trees.alone, registered);
	assert.deepStrictEqual(trees.member, { kind: 'union', members: [registered, NULL] });
	// an alias whose whole definition is one such union keeps its own name
	const own: TypeJson = {
		kind: 'union',
		alias: 'Own',
		members: [
			{ kind: 'object', text: '{ k: 1; }' },
			{ kind: 'object', text: '{ k: 2; }' }
		]
	};
	assert.deepStrictEqual(trees.own, { kind: 'union', members: [own, NULL] });
});

test("an alias's definition is never the registry's name for it", async () => {
	const module = await moduleOf({
		'src/lib/a.ts': `interface Box { v: { k: 1 } | { k: 2 }; b: { q: 1 } | { q: 2 } }
export type Lead =
	| Box['v'];
export type Named = Box['b'];
export type Narrowed = Box['b'] | never;
export type Restated = Named | never;`
	});
	const treeOfType = (name: string): TypeJson | undefined => {
		const declaration = module.declarations.find((d) => d.name === name);
		assert(declaration?.kind === 'type', 'expected a type');
		return declaration.typeInfo;
	};
	const object = (text: string): TypeJson => ({ kind: 'object', text });
	assert.deepStrictEqual(treeOfType('Lead'), {
		kind: 'union',
		members: [object('{ k: 1; }'), object('{ k: 2; }')]
	});
	for (const alias of ['Narrowed', 'Restated']) {
		assert.deepStrictEqual(treeOfType(alias), {
			kind: 'union',
			alias,
			members: [object('{ q: 1; }'), object('{ q: 2; }')]
		});
	}
});

test('a type argument filled in from an earlier parameter is dropped', async () => {
	const module = await moduleOf({
		'src/lib/a.ts': `export interface Pair<T, V = T> { t: T; v: V }
export type PairAlias<T, V = T> = { t: T; v: V };
export const filled = [] as Array<Pair<string>>;
export const alias = [] as Array<PairAlias<string>>;
export const other = [] as Array<Pair<string, number>>;`
	});
	const elementOf = (name: string): TypeJson => {
		const declaration = module.declarations.find((d) => d.name === name);
		assert(declaration?.kind === 'variable', 'expected a variable');
		assert(declaration.typeInfo?.kind === 'array', 'expected an array');
		return declaration.typeInfo.element;
	};
	assert.deepStrictEqual(elementOf('filled'), reference('Pair', STRING));
	assert.deepStrictEqual(elementOf('alias'), reference('PairAlias', STRING));
	assert.deepStrictEqual(
		elementOf('other'),
		reference('Pair', STRING, { kind: 'intrinsic', text: 'number' })
	);
});

test('a written empty-tuple argument has no tree at a root', async () => {
	const module = await moduleOf({
		'src/lib/a.ts': `export interface Snippet<T extends Array<unknown> = []> { (...args: T): void }
export interface A<T extends Snippet<[]>> {
	x: T;
}
export const f = (
	written: Snippet<[]>,
	optional?: Snippet<[]>,
	member: Snippet<[]> | null = null
): void => {};`
	});
	const f = module.declarations.find((d) => d.name === 'f');
	assert(f?.kind === 'function', 'expected a function');
	assert.deepStrictEqual(
		f.parameters.map((p) => [p.type, p.typeInfo]),
		[
			['Snippet<[]>', undefined],
			['Snippet<[]>', undefined],
			[
				'Snippet<[]> | null',
				{ kind: 'union', members: [reference('Snippet', { kind: 'tuple' }), NULL] }
			]
		]
	);
	const a = module.declarations.find((d) => d.name === 'A');
	assert.strictEqual(a?.genericParams[0]?.constraintInfo, undefined);
});

test('an optional position over an alias with `null` keeps the written type arguments', async () => {
	const module = await moduleOf({
		'src/lib/a.ts': `export type U<T> = T | null | 1;
export interface A {
	required: U<string>;
	optional?: U<string>;
	tuple: [x?: U<string>];
}
export const f = (x?: U<string>): void => {};`
	});
	const written = reference('U', STRING);
	const a = module.declarations.find((d) => d.name === 'A');
	assert(a?.kind === 'interface', 'expected an interface');
	assert.deepStrictEqual(a.members.map(treeOf), [
		written,
		written,
		{ kind: 'tuple', elements: [{ name: 'x', type: written, optional: true }] }
	]);
	const f = module.declarations.find((d) => d.name === 'f');
	assert(f?.kind === 'function', 'expected a function');
	assert.deepStrictEqual(f.parameters[0]?.typeInfo, written);

	const computed = await treesOf(`interface Box { g: 'p' | 'q' | null }
export interface A { required: Box['g']; optional?: Box['g']; }`);
	const text: TypeJson = { kind: 'other', text: "Box['g']" };
	assert.deepStrictEqual(computed, { required: text, optional: text });

	const component = await moduleOf(
		{
			'src/lib/a.ts': `export type U<T> = T | null | 1;`,
			'src/lib/C.svelte': `<script lang="ts">
	import type { U } from './a.js';
	let { x }: { x?: U<string> } = $props();
</script>

{x}`
		},
		'C.svelte'
	);
	const declaration = component.declarations[0];
	assert(declaration?.kind === 'component', 'expected a component');
	assert.deepStrictEqual(declaration.props[0]?.typeInfo, written);
});
