/**
 * Tests for member extraction shapes across the container kinds: literal
 * property names (unquoted, matching the symbol-based paths), `readonly`
 * index signatures, `genericParams` on callable properties, `@default` →
 * `defaultValue` on members of every kind (callable members included;
 * top-level function declarations excluded), and graceful degradation when a
 * member's type is unresolvable (replacing the old `errors/*` fixture
 * category, which ran no extractor and asserted nothing).
 */

import { test, assert, describe } from 'vitest';
import ts from 'typescript';

import type { ModuleJson } from '#lib/types.ts';
import type { AnalyzeResultJson } from '#lib/analyze-core.ts';
import { analyzeExports } from '#lib/typescript-exports.ts';

import { createSourceAndChecker } from './fixtures/ts/ts-test-helpers.ts';
import { mockExtractContext } from './test-helpers.ts';
import { analyzeTestProject, testSourceOptions } from './test-module-helpers.ts';

/** Analyze a single-file project and return the result envelope. */
const analyzeSource = (content: string): Promise<AnalyzeResultJson> =>
	analyzeTestProject({ 'src/lib/a.ts': content });

/** Analyze a single-file project and return its module. */
const analyzeFile = async (content: string): Promise<ModuleJson> => {
	const { modules } = await analyzeSource(content);
	assert.ok(modules[0], 'expected a module');
	return modules[0];
};

describe('literal member names', () => {
	test('string- and numeric-literal names document unquoted on every container kind', async () => {
		const module = await analyzeFile(`export interface I {
	'data-foo': string;
	42: boolean;
	'do-thing'(): void;
}
export type T = {
	'data-foo': string;
	42: boolean;
};
export class C {
	'data-foo' = 1;
}`);
		const iface = module.declarations.find((d) => d.name === 'I');
		assert(iface?.kind === 'interface', 'expected an interface declaration');
		assert.deepStrictEqual(
			iface.members.map((m) => m.name),
			['data-foo', '42', 'do-thing']
		);
		const alias = module.declarations.find((d) => d.name === 'T');
		assert(alias?.kind === 'type', 'expected a type declaration');
		assert.deepStrictEqual(
			alias.members.map((m) => m.name),
			['data-foo', '42']
		);
		const cls = module.declarations.find((d) => d.name === 'C');
		assert(cls?.kind === 'class', 'expected a class declaration');
		assert.deepStrictEqual(
			cls.members.map((m) => m.name),
			['data-foo']
		);
	});
});

describe('literal member names in brackets', () => {
	test('document as the name they give, on every container kind', async () => {
		const { modules, diagnostics } = await analyzeSource(`export interface I {
	['a']: string;
	[1]?: boolean;
	['b'](): void;
	[\`d\`]: string;
}
export type T = {
	['a']: string;
	[1]?: boolean;
	['b'](): void;
	[\`d\`]: string;
};
export class C {
	['a'] = '';
	[1]?: boolean;
	['b'](): void {}
	get ['c'](): number {
		return 1;
	}
}`);
		const namesOf = (name: string): Array<string> | undefined => {
			const declaration = modules[0]?.declarations.find((d) => d.name === name);
			assert(declaration && 'members' in declaration, `expected members on ${name}`);
			return declaration.members.map((m) => m.name);
		};
		assert.deepStrictEqual(namesOf('I'), ['a', '1', 'b', 'd']);
		assert.deepStrictEqual(namesOf('T'), ['a', '1', 'b', 'd']);
		assert.deepStrictEqual(namesOf('C'), ['a', '1', 'b', 'c']);
		assert.deepStrictEqual(diagnostics, []);
	});
});

test('an enum member with a literal name in brackets is unquoted', async () => {
	const module = await analyzeFile("export enum E { ['d'] = 3, [`f`] = 4, 'g-h' = 5, i }");
	const [declaration] = module.declarations;
	assert(declaration?.kind === 'enum', 'expected an enum');
	assert.deepStrictEqual(
		declaration.members.map((m) => m.name),
		['d', 'f', 'g-h', 'i']
	);
});

describe('`(call)` members', () => {
	test('a single signature keeps its `@returns` text', async () => {
		const module = await analyzeFile(`export interface I {
	/** @returns Description 1 */
	(): number;
}
export type T = {
	/** @returns Description 2 */
	(): number;
};`);
		const described = module.declarations.map((d) => {
			const member = 'members' in d ? d.members[0] : undefined;
			assert(member?.kind === 'function', 'expected a (call) member');
			return member.returnDescription;
		});
		assert.deepStrictEqual(described, ['Description 1', 'Description 2']);
	});
});

describe('readonly index signatures', () => {
	test('the readonly modifier survives on both container kinds', async () => {
		const module = await analyzeFile(`export interface I {
	readonly [key: string]: number;
}
export type T = {
	readonly [key: string]: number;
};`);
		for (const name of ['I', 'T']) {
			const declaration = module.declarations.find((d) => d.name === name);
			assert(
				declaration?.kind === 'interface' || declaration?.kind === 'type',
				`expected a container declaration for ${name}`
			);
			const index = declaration.members.find((m) => m.name === '[key: string]');
			assert.ok(index, `expected an index-signature member on ${name}`);
			assert.deepStrictEqual(index.modifiers, ['readonly'], `readonly lost on ${name}`);
		}
	});
});

describe('callable property members', () => {
	test('generic callable properties carry genericParams like method signatures', async () => {
		const module = await analyzeFile(`export interface I {
	fromProperty: <X>(x: X) => X;
	fromMethod<X>(x: X): X;
}
export type T = {
	fromProperty: <X>(x: X) => X;
};`);
		const iface = module.declarations.find((d) => d.name === 'I');
		assert(iface?.kind === 'interface', 'expected an interface declaration');
		const alias = module.declarations.find((d) => d.name === 'T');
		assert(alias?.kind === 'type', 'expected a type declaration');
		for (const member of [
			iface.members.find((m) => m.name === 'fromProperty'),
			iface.members.find((m) => m.name === 'fromMethod'),
			alias.members.find((m) => m.name === 'fromProperty')
		]) {
			assert(member?.kind === 'function', 'expected a function member');
			assert.deepStrictEqual(member.genericParams, [{ name: 'X', modifiers: [] }]);
		}
	});

	test('`@default` on callable members populates defaultValue on both container kinds', async () => {
		// function members carry `defaultValue` like variable members — for a
		// callable option it documents the behavior used when the callback is
		// omitted; property syntax and method shorthand behave identically
		const { modules, diagnostics } = await analyzeSource(`export interface I {
	/**
	 * A callable option.
	 *
	 * @default noop
	 */
	fn: () => void;
	/**
	 * A method-shorthand option.
	 *
	 * @default identity
	 */
	m(x: number): number;
	/**
	 * A plain option.
	 *
	 * @default 3
	 */
	limit: number;
}
export type T = {
	/** @default noop */
	fn: () => void;
};`);
		const iface = modules[0]?.declarations.find((d) => d.name === 'I');
		assert(iface?.kind === 'interface', 'expected an interface declaration');
		const fn = iface.members.find((m) => m.name === 'fn');
		assert(fn?.kind === 'function', 'expected a function member');
		assert.strictEqual(fn.docComment, 'A callable option.');
		assert.strictEqual(fn.defaultValue, 'noop');
		const shorthand = iface.members.find((m) => m.name === 'm');
		assert(shorthand?.kind === 'function', 'expected a function member for the method shorthand');
		assert.strictEqual(shorthand.defaultValue, 'identity');
		const limit = iface.members.find((m) => m.name === 'limit');
		assert(limit?.kind === 'variable', 'expected a variable member');
		assert.strictEqual(limit.defaultValue, '3');
		const alias = modules[0]?.declarations.find((d) => d.name === 'T');
		assert(alias?.kind === 'type', 'expected a type declaration');
		const aliasFn = alias.members.find((m) => m.name === 'fn');
		assert(aliasFn?.kind === 'function', 'expected a function member on the type alias');
		assert.strictEqual(aliasFn.defaultValue, 'noop');
		assert.strictEqual(diagnostics.length, 0, 'the tag is honored, not misplaced');
	});

	test('`@default` documents class methods but never top-level functions', async () => {
		// members only: `FunctionDeclarationJson` has no `defaultValue` (a
		// top-level function has an implementation — nothing is "defaulted"),
		// and `v.strictObject` would reject a leak at `parseModuleJson`
		const module = await analyzeFile(`export class C {
	/** @default noop */
	fn(): void {}
}

/**
 * Docs.
 *
 * @default nonsense
 */
export const arrowFn = (): void => {};

/**
 * Docs.
 *
 * @default nonsense
 */
export function declaredFn(): void {}`);
		const cls = module.declarations.find((d) => d.name === 'C');
		assert(cls?.kind === 'class', 'expected a class declaration');
		const method = cls.members.find((m) => m.name === 'fn');
		assert(method?.kind === 'function', 'expected a function member');
		assert.strictEqual(method.defaultValue, 'noop');
		for (const name of ['arrowFn', 'declaredFn']) {
			const declaration = module.declarations.find((d) => d.name === name);
			assert(declaration?.kind === 'function', `expected a function declaration for ${name}`);
			assert.ok(
				!('defaultValue' in declaration),
				`expected no defaultValue on top-level function ${name}`
			);
		}
	});
});

test("an annotated variable's genericParams are its type's, not its initializer's", async () => {
	const module = await analyzeFile(`type G = <U>(x: U) => U;
type H = (x: number) => number;
export const generic: G = <T>(x: T): T => x;
export const plain: H = <T>(x: T): T => x;
export const literal: <V>(x: V) => V = <T>(x: T): T => x;
export const query: typeof bare = (x) => x;
export const instantiated: typeof bare<string> = (x) => x;
export const bare = <T>(x: T): T => x;`);
	assert.deepStrictEqual(
		module.declarations.map((d) => [
			d.name,
			d.kind === 'function' && d.genericParams.map((p) => p.name)
		]),
		[
			['generic', ['U']],
			['plain', []],
			['literal', ['V']],
			['query', ['T']],
			['instantiated', []],
			['bare', ['T']]
		]
	);
});

test('a member typed by an instantiated generic function has no genericParams', async () => {
	const module = await analyzeFile(`export declare function bare<T>(x: T): T;
export declare function over<T>(x: T): T;
export declare function over<T>(x: T, y: T): T;
export interface I { generic: typeof bare; plain: typeof bare<string>; overloaded: typeof over<string> }
export type Call = typeof bare<string> & { k: 1 };`);
	const members = module.declarations.flatMap((d) =>
		d.kind === 'interface' || d.kind === 'type' ? d.members : []
	);
	assert.deepStrictEqual(
		members.map((m) => [m.name, m.genericParams.map((p) => p.name)]),
		[
			['generic', ['T']],
			['plain', []],
			['overloaded', []],
			['k', []],
			['(call)', []]
		]
	);
	const overloaded = members.find((m) => m.name === 'overloaded');
	assert(overloaded?.kind === 'function', 'expected a function');
	assert.deepStrictEqual(
		overloaded.overloads.map((o) => o.genericParams),
		[[], []]
	);
});

describe('`@private` members of a JS class under a type alias', () => {
	const analyzeAliases = async (content: string): Promise<Record<string, Array<string>>> => {
		const { modules } = await analyzeTestProject({ 'src/lib/a.js': content });
		return Object.fromEntries(
			modules[0]!.declarations.flatMap((d) =>
				d.kind === 'type' ? [[d.name, d.members.map((m) => m.name)]] : []
			)
		);
	};

	test('one declared without an assignment stays out', async () => {
		const aliases = await analyzeAliases(`export class A {
	constructor() {
		/** @private @type {string} */
		this.hidden;
		/** @type {string} */
		this.shown;
	}
}
/** @typedef {A} Alias */`);
		assert.deepStrictEqual(aliases, { Alias: ['shown'] });
	});

	test('an accessor pair with a private setter stays out of a computed type', async () => {
		const aliases = await analyzeAliases(`export class After {
	get a() { return 1; }
	/** @private */
	set a(v) {}
	get b() { return 1; }
	set b(v) {}
}
export class Before {
	/** @private */
	set a(v) {}
	get a() { return 1; }
}
/** @typedef {Readonly<After>} Mapped */
/** @typedef {After & {a: number}} First */
/** @typedef {{a: number} & Before} Last */`);
		assert.deepStrictEqual(aliases, { Mapped: ['b'], First: ['b'], Last: [] });
	});
});

describe('unresolvable member types', () => {
	test('members degrade to the written reference name, without partial or crash', async () => {
		// the checker prints an unresolved type by its written reference — the
		// member set stays complete and nothing flips partial
		const { modules, diagnostics } = await analyzeSource(`// @ts-nocheck
import type { B } from './nonexistent_module.js';

/** Description. */
export interface A {
	a: B;
	b: string;
}

export class C {
	a: B = undefined;
	fn(x: B): B {
		return x;
	}
}`);
		const module = modules[0];
		const iface = module?.declarations.find((d) => d.name === 'A');
		assert(iface?.kind === 'interface', 'expected an interface declaration');
		assert.strictEqual(iface.docComment, 'Description.');
		assert.deepStrictEqual(
			iface.members.map((m) => ({ name: m.name, type: m.typeSignature, partial: m.partial })),
			[
				{ name: 'a', type: 'B', partial: false },
				{ name: 'b', type: 'string', partial: false }
			]
		);
		const cls = module?.declarations.find((d) => d.name === 'C');
		assert(cls?.kind === 'class', 'expected a class declaration');
		const field = cls.members.find((m) => m.name === 'a');
		assert.strictEqual(field?.typeSignature, 'B');
		const method = cls.members.find((m) => m.name === 'fn');
		assert(method?.kind === 'function', 'expected a function member');
		assert.strictEqual(method.returnType, 'B');
		assert.strictEqual(method.parameters?.[0]?.type, 'B');
		assert.strictEqual(diagnostics.length, 0, 'no diagnostics for unresolvable types');
	});
});

/** The members of the class or type named `name`, by the fields under test. */
const membersOf = (module: ModuleJson, name: string) => {
	const declaration = module.declarations.find((d) => d.name === name);
	assert(
		declaration?.kind === 'class' || declaration?.kind === 'type',
		`expected a class or type declaration for ${name}`
	);
	return declaration.members.map((m) => ({
		name: m.name,
		kind: m.kind,
		type: m.typeSignature,
		modifiers: m.modifiers
	}));
};

describe('parameter properties', () => {
	test('document as the fields they declare, ahead of the constructor', async () => {
		const { modules, diagnostics } = await analyzeSource(`class Base { over = 1; }
type Named = { a: string };
export class C extends Base {
	field = 1;
	constructor(
		/** Docs on a. */
		readonly a: string,
		protected b: number,
		public c?: Named,
		public d = true,
		override over = 2,
		private e = 1,
		plain = 1
	) { super(); }
}`);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(
			membersOf(modules[0]!, 'C').map((m) => [m.name, m.type, m.modifiers]),
			[
				['field', 'number', []],
				['a', 'string', ['readonly']],
				['b', 'number', ['protected']],
				['c', 'Named', ['public']],
				['d', 'boolean', ['public']],
				['over', 'number', []],
				[
					'constructor',
					'(a: string, b: number, c?: Named | undefined, d?: boolean, over?: number, e?: number, plain?: number): C',
					[]
				]
			]
		);
		const cls = modules[0]!.declarations.find((d) => d.name === 'C');
		assert(cls?.kind === 'class', 'expected a class declaration');
		const [, a, , c, d] = cls.members;
		assert.strictEqual(a?.docComment, 'Docs on a.');
		assert(c?.kind === 'variable' && d?.kind === 'variable', 'expected variable members');
		assert.isTrue(c.optional);
		assert.isFalse(d.optional);
	});

	test("an implementation's behind overloads, and a private constructor's, count", async () => {
		const module = await analyzeFile(`export class O {
	constructor(a: string);
	constructor(a: number);
	constructor(readonly a: string | number) {}
}
export class P {
	private constructor(readonly a: string) {}
}`);
		assert.deepStrictEqual(
			membersOf(module, 'O').map((m) => m.name),
			['a', 'constructor']
		);
		assert.deepStrictEqual(
			membersOf(module, 'P').map((m) => m.name),
			['a']
		);
	});

	test('a name written with an escape reads as the name', async () => {
		const { modules, diagnostics } = await analyzeSource(
			String.raw`export class C { constructor(readonly \u0061b: number) {} }`
		);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(membersOf(modules[0]!, 'C')[0], {
			name: 'ab',
			kind: 'variable',
			type: 'number',
			modifiers: ['readonly']
		});
	});

	test('a destructured one, which TypeScript refuses, declares no member', async () => {
		const { modules, diagnostics } = await analyzeSource(
			`export class C { constructor(public [b]: number[], readonly { c }: { c: string }) {} }`
		);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(
			membersOf(modules[0]!, 'C').map((m) => m.name),
			['constructor']
		);
	});
});

describe('class index signatures', () => {
	test("document like an interface's, named as written", async () => {
		const { modules, diagnostics } = await analyzeSource(`export class C {
	a = 1;
	/** Docs on the index. */
	readonly [k: string]: number;
	static [n: number]: string;
}`);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(membersOf(modules[0]!, 'C'), [
			{ name: 'a', kind: 'variable', type: 'number', modifiers: [] },
			{ name: '[k: string]', kind: 'variable', type: 'number', modifiers: ['readonly'] },
			{ name: '[n: number]', kind: 'variable', type: 'string', modifiers: ['static'] }
		]);
		const cls = modules[0]!.declarations.find((d) => d.name === 'C');
		assert(cls?.kind === 'class', 'expected a class declaration');
		assert.strictEqual(cls.members[1]?.docComment, 'Docs on the index.');
	});
});

describe('readonly properties of a computed type', () => {
	test('follow the checker, through mapped types and intersections', async () => {
		const module = await analyzeFile(`type R = { readonly a: string };
type W = { a: string };
export type Declared = R;
export type Removed = { -readonly [K in keyof R]: R[K] };
export type Added = { readonly [K in keyof W]: W[K] };
export type Kept = { [K in keyof R]: R[K] };
export type Intersected = Readonly<W> & { b: string };
export type Wrapped = Partial<Readonly<W>>;
export type EitherWritable = R & W;
export type RemovedThenIntersected = Removed & { b: string };
class C { get g() { return 1; } get s() { return 1; } set s(v) {} }
export type Getter = C;
export type GetterMapped = Partial<C>;
export type GetterRemoved = { -readonly [K in keyof C]: C[K] };
enum E { A }
namespace N { export const c = 1; export let l = 1; }
export type EnumValue = typeof E;
export type NamespaceValue = typeof N;
export type NamespaceMapped = Partial<typeof N>;`);
		const readonlyNames = (name: string): Array<string> =>
			membersOf(module, name)
				.filter((m) => m.modifiers.includes('readonly'))
				.map((m) => m.name);
		assert.deepStrictEqual(
			[
				'Declared',
				'Removed',
				'Added',
				'Kept',
				'Intersected',
				'Wrapped',
				'EitherWritable',
				'RemovedThenIntersected',
				'Getter',
				'GetterMapped',
				'GetterRemoved',
				'EnumValue',
				'NamespaceValue',
				'NamespaceMapped'
			].map((name) => [name, readonlyNames(name)]),
			[
				['Declared', ['a']],
				['Removed', []],
				['Added', ['a']],
				['Kept', ['a']],
				['Intersected', ['a']],
				['Wrapped', ['a']],
				['EitherWritable', []],
				['RemovedThenIntersected', []],
				['Getter', ['g']],
				['GetterMapped', ['g']],
				['GetterRemoved', []],
				['EnumValue', ['A', '[key: number]']],
				['NamespaceValue', ['c']],
				['NamespaceMapped', ['c']]
			]
		);
	});
});

describe('a member the checker throws on', () => {
	/** Analyze `source` with a checker that throws on the type of any property named `bad`. */
	const analyzeThrowing = (source: string) => {
		const { sourceFile, checker } = createSourceAndChecker(source);
		const throwing = new Proxy(checker, {
			get(target, key, receiver) {
				if (key === 'getTypeOfSymbolAtLocation') {
					return (symbol: ts.Symbol, node: ts.Node) => {
						if (symbol.name === 'bad' && symbol.flags & ts.SymbolFlags.Property) {
							throw new Error('synthetic failure');
						}
						return target.getTypeOfSymbolAtLocation(symbol, node);
					};
				}
				const value = Reflect.get(target, key, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const ctx = mockExtractContext(throwing);
		const { declarations } = analyzeExports(sourceFile, ctx, testSourceOptions());
		return {
			members: declarations[0]?.declaration.members?.map((m) => [
				m.name,
				m.typeSignature,
				m.docComment,
				m.partial
			]),
			diagnostics: ctx.diagnostics
		};
	};

	test("a type alias's property stays as `partial`, with a warning", () => {
		const { members, diagnostics } = analyzeThrowing(
			`export type T = {
	/** Docs. */
	bad: string;
	good: number;
};`
		);
		assert.deepStrictEqual(members, [
			['bad', undefined, 'Docs.', true],
			['good', 'number', undefined, undefined]
		]);
		assert.strictEqual(diagnostics.length, 1);
		const [diagnostic] = diagnostics;
		assert(diagnostic?.kind === 'type_extraction_failed', 'expected type_extraction_failed');
		assert.strictEqual(diagnostic.symbolName, 'bad');
		assert.strictEqual(diagnostic.line, 1);
	});

	test('a parameter property stays as `partial`, with a warning', () => {
		const { members, diagnostics } = analyzeThrowing(
			`export class C { constructor(public bad: string) {} }`
		);
		assert.deepStrictEqual(members?.[0], ['bad', undefined, undefined, true]);
		assert.strictEqual(diagnostics.length, 1);
		const [diagnostic] = diagnostics;
		assert(diagnostic?.kind === 'class_member_failed', 'expected class_member_failed');
		assert.strictEqual(diagnostic.memberName, 'bad');
	});

	test("an interface's own type leaves the declaration `partial`, with its members", () => {
		const { sourceFile, checker } = createSourceAndChecker(
			`export interface I { a: string; (): void }`
		);
		const throwing = new Proxy(checker, {
			get(target, key, receiver) {
				if (key === 'getTypeAtLocation') {
					return (node: ts.Node) => {
						if (ts.isInterfaceDeclaration(node)) throw new Error('synthetic failure');
						return target.getTypeAtLocation(node);
					};
				}
				const value = Reflect.get(target, key, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});
		const ctx = mockExtractContext(throwing);
		const { declarations } = analyzeExports(sourceFile, ctx, testSourceOptions());
		const declaration = declarations[0]?.declaration;
		assert(declaration, 'expected a declaration');
		assert.strictEqual(declaration.partial, true);
		assert.deepStrictEqual(
			declaration.members?.map((m) => m.name),
			['a']
		);
		assert.deepStrictEqual(
			ctx.diagnostics.map((d) => d.kind),
			['type_extraction_failed']
		);
	});
});
