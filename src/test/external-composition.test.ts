/**
 * Unit tests for the external-composition model — membership by declaration
 * origin at every granularity (named properties, index signatures,
 * call/construct signatures; roots, branches, and inheritance alike) and the
 * `externalTypes` attribution that pairs with it, including the heritage walk
 * on interfaces and classes.
 *
 * These drive the extractors directly with a synthetic externality predicate,
 * exercising shapes no baseline can isolate (multi-file `ts/types/external-*`
 * fixtures carry the behavior-level locks with real path-based externality).
 * `external-properties.test.ts` covers the label walk's descent mechanics;
 * this file locks the membership/attribution contract across declaration
 * kinds.
 */

import { test, assert, describe } from 'vitest';
import ts from 'typescript';

import { extractTypeInfo } from '#lib/typescript-extract-type.ts';
import { extractClassInfo } from '#lib/typescript-extract-class.ts';
import type { IsExternalFile } from '#lib/typescript-program.ts';
import { type Diagnostic } from '#lib/diagnostics.ts';
import type { DeclarationJsonBuild } from '#lib/declaration-build.ts';

import { createMultiFileProgram } from './fixtures/ts/ts-test-helpers.ts';
import { mockExtractContext } from './test-helpers.ts';

const isExternal: IsExternalFile = (f) => f.fileName.includes('/external/');

/** The external module the compositions below reach. */
const EXT = {
	path: '/src/lib/external/ext.ts',
	content: `
		export interface ExtNamed { x: string; y: number }
		export interface ExtIndexOnly { [key: string]: number }
		export interface ExtCallable { (): string }
		export interface ExtCtor { new (): { z: number } }
		export interface ExtMixed { x: string; [key: string]: unknown }
		export interface ExtGen<T> { attr?: T }
		export type ExtMixin<T> = T & { mixed: 1 };
		export class ExtBase { p = 1; m(): void {} }
		export declare class ExtGBase<T> { attr: T }
	`
};

const findNode = <
	T extends ts.TypeAliasDeclaration | ts.InterfaceDeclaration | ts.ClassDeclaration
>(
	sourceFile: ts.SourceFile,
	name: string,
	guard: (n: ts.Node) => n is T
): T => {
	const found = sourceFile.statements.find(
		(s): s is T & ts.Statement => guard(s) && s.name?.text === name
	);
	if (!found) throw new Error(`declaration not found: ${name}`);
	return found;
};

/** Run `extractTypeInfo` against a type alias or interface by name. */
const run = <T extends ts.TypeAliasDeclaration | ts.InterfaceDeclaration>(
	files: Array<{ path: string; content: string }>,
	name: string,
	guard: (n: ts.Node) => n is T
): { declaration: DeclarationJsonBuild; diagnostics: Array<Diagnostic> } => {
	const { program, sourceFiles } = createMultiFileProgram(files);
	const checker = program.getTypeChecker();
	const node = findNode(sourceFiles.get('/src/lib/test.ts')!, name, guard);
	const declaration: DeclarationJsonBuild = {
		kind: ts.isInterfaceDeclaration(node) ? 'interface' : 'type',
		name
	};
	const diagnostics: Array<Diagnostic> = [];
	extractTypeInfo(
		node,
		declaration,
		mockExtractContext(checker, { diagnostics, isExternalFile: isExternal })
	);
	return { declaration, diagnostics };
};

/** Run `extractClassInfo` against a class by name. */
const runClass = (
	files: Array<{ path: string; content: string }>,
	name: string
): { declaration: DeclarationJsonBuild } => {
	const { program, sourceFiles } = createMultiFileProgram(files);
	const checker = program.getTypeChecker();
	const node = findNode(sourceFiles.get('/src/lib/test.ts')!, name, ts.isClassDeclaration);
	const declaration: DeclarationJsonBuild = { kind: 'class', name };
	extractClassInfo(node, declaration, mockExtractContext(checker, { isExternalFile: isExternal }));
	return { declaration };
};

const memberNames = (declaration: DeclarationJsonBuild): Array<string> =>
	(declaration.members ?? []).map((m) => m.name ?? '').filter((n) => n !== '');

describe('call/construct signature membership by declaration origin', () => {
	test('an external branch’s call signature is dropped and attributed', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCallable} from './external/ext.js';
						export type C = ExtCallable & { a: string };
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.deepEqual(declaration.externalTypes, ['ExtCallable']);
	});

	test('an external branch’s construct signature is dropped and attributed', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCtor} from './external/ext.js';
						export type C = ExtCtor & { a: string };
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.deepEqual(declaration.externalTypes, ['ExtCtor']);
	});

	test('a local callable branch keeps its call signature beside an external one', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCallable} from './external/ext.js';
						interface LocalCallable { (n: number): boolean }
						export type C = ExtCallable & LocalCallable;
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		const call = declaration.members?.find((m) => m.name === '(call)');
		assert.ok(call, 'local call signature should be kept');
		// the kept signature is the local one, not the external `(): string`
		assert.match(call.typeSignature ?? '', /number/);
		assert.deepEqual(declaration.externalTypes, ['ExtCallable']);
	});

	test('a bare external callable root is dropped and attributed', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCallable} from './external/ext.js';
						export type C = ExtCallable;
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ['ExtCallable']);
	});
});

describe('index signature membership by declaration origin', () => {
	test('a bare external index-only root is dropped and attributed', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtIndexOnly} from './external/ext.js';
						export type P = ExtIndexOnly;
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ['ExtIndexOnly']);
	});

	test('a bare external mixed root drops both halves together', () => {
		// named props and the index sig disagreed before: props filtered, index
		// sig emitted — now both drop by the one rule and the label covers both
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtMixed} from './external/ext.js';
						export type P = ExtMixed;
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ['ExtMixed']);
	});

	test('a hand-written mapped root keeps its declaration-less index sig', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `export type P = { [K in string]: number };`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['[key: string]']);
	});

	test('a homomorphic instantiation over an external source keeps the synthesized index sig', () => {
		// the checker re-derives the info with no declaration, so fail-open
		// keeps it — a documented residual beside the dropped named props, which
		// the declaration-less info neither justifies nor blocks a label for
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtMixed} from './external/ext.js';
						type Mask<T> = { [K in keyof T]: T[K] };
						export type P = Mask<ExtMixed>;
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['[key: string]']);
		assert.deepEqual(declaration.externalTypes, ['Mask<ExtMixed>']);
	});

	test('an index sig inherited through a local base is dropped and attributed', () => {
		// guards the constituent-level test: a node-level check would see
		// `LocalBase` declared locally and leak the inherited external info
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtIndexOnly} from './external/ext.js';
						interface LocalBase extends ExtIndexOnly {}
						export type C = LocalBase & { a: string };
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.deepEqual(declaration.externalTypes, ['ExtIndexOnly']);
	});

	test('same-kind index sigs in one intersection keep the local constituent’s own info', () => {
		// merging two same-kind sigs loses the declaration, so the constituents
		// are tested individually — the local one wins with its own value type
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtIndexOnly} from './external/ext.js';
						interface LocalIndexed { [key: string]: string }
						export type C = ExtIndexOnly & LocalIndexed;
					`
				}
			],
			'C',
			ts.isTypeAliasDeclaration
		);
		const index = declaration.members?.find((m) => m.name === '[key: string]');
		assert.ok(index, 'local index sig should be kept');
		assert.strictEqual(index.typeSignature, 'string');
		assert.deepEqual(declaration.externalTypes, ['ExtIndexOnly']);
	});
});

describe('an interface enumerates no named base’s members, call/construct signatures included', () => {
	test('an inherited external call signature is not enumerated, and is attributed', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCallable} from './external/ext.js';
						export interface I extends ExtCallable { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.deepEqual(declaration.externalTypes, ['ExtCallable']);
	});

	test('an inherited local call signature is not enumerated either', () => {
		// a named base's members are its own, not an externality rule: inherited
		// local props aren't enumerated, so an inherited local `(call)` isn't
		// the one exception — `extends` points at the base, documented at its
		// own declaration
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						interface LocalCallable { (): string }
						export interface I extends LocalCallable { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.strictEqual(declaration.externalTypes, undefined);
	});

	test('own call and construct signatures stay enumerated', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						export interface I {
							(): string;
							new (): { z: number };
							a: string;
						}
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a', '(call)', '(construct)']);
	});

	test('a merged block’s call signature is own, and keeps its own docs', () => {
		// "own" is any declaration of the interface symbol, not the one node
		// being processed — a second `interface I` block in the same file
		// contributes its signature. TSDoc resolves through the signature's own
		// declaration, so the docs come from the block that wrote it rather than
		// from the block being processed (which has no call signature at all)
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						export interface I { a: string }
						export interface I {
							/** Merged-block call docs. */
							(): string;
						}
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		const call = declaration.members?.find((m) => m.name === '(call)');
		assert.ok(call, 'merged block call signature should be own');
		assert.strictEqual(call.docComment, 'Merged-block call docs.');
	});

	test('own call-signature overloads each keep their own docs', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						export interface I {
							/** First. */
							(a: string): string;
							/** Second. */
							(a: number): number;
						}
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		const call = declaration.members?.find((m) => m.name === '(call)');
		assert.ok(call, 'call signature should be enumerated');
		assert.strictEqual(call.docComment, 'First.');
		assert.deepEqual(
			call.overloads?.map((o) => o.docComment),
			['First.', 'Second.']
		);
	});
});

describe('interface externalTypes from heritage', () => {
	test('a direct external base is recorded beside verbatim extends', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						export interface I extends ExtNamed { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.extends, ['ExtNamed']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
		assert.deepEqual(memberNames(declaration), ['a']);
	});

	test('a bag behind a local base is recorded transitively', () => {
		// `extends` dead-ends at the possibly-unexported local name; the field
		// answers what the component annotated with this interface is told
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface LocalBase extends ExtNamed { fromBase?: boolean }
						export interface I extends LocalBase { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.extends, ['LocalBase']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('a generic external base substitutes the written argument', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtGen} from './external/ext.js';
						interface Mid<T> extends ExtGen<T> {}
						export interface I extends Mid<string> { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.externalTypes, ['ExtGen<string>']);
	});

	test('an all-local heritage records nothing', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						interface LocalBase { fromBase?: boolean }
						export interface I extends LocalBase { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.extends, ['LocalBase']);
		assert.strictEqual(declaration.externalTypes, undefined);
	});

	test('multiple heritage entries contribute in source order', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed, ExtIndexOnly} from './external/ext.js';
						interface LocalBase extends ExtIndexOnly { fromBase?: boolean }
						export interface I extends ExtNamed, LocalBase { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.extends, ['ExtNamed', 'LocalBase']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed', 'ExtIndexOnly']);
	});

	test('only the processed declaration’s heritage contributes on a merged interface', () => {
		// the walk reads `node.heritageClauses`, and `node` is the one
		// declaration selected for the symbol — the same node `extends` and
		// `members` come from, so the three fields stay consistent with each
		// other. A *reference* to the merged interface descends all its
		// declarations, so a component annotated with `M` records both bags
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed, ExtGen} from './external/ext.js';
						export interface M extends ExtNamed { own1: string }
						export interface M extends ExtGen<number> { own2: string }
					`
				}
			],
			'M',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(declaration.extends, ['ExtNamed']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
		assert.deepEqual(memberNames(declaration), ['own1']);
	});

	test('an unsubstitutable type parameter records nothing rather than dangling text', () => {
		// the backstop: `A` is written with no argument, and `T` has no default,
		// so nothing binds it — `ExtGen<T>` would be malformed at the documented
		// site, and `A` itself is not well-formed there either
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtGen} from './external/ext.js';
						interface A<T> extends ExtGen<T> {}
						export interface Props extends A { own: boolean }
					`
				}
			],
			'Props',
			ts.isInterfaceDeclaration
		);
		assert.strictEqual(declaration.externalTypes, undefined);
	});

	test('the field is heritage-only — a member’s external type records nothing', () => {
		// a property whose type is external is enumerated with that type on the
		// member itself; nothing is hidden, so nothing needs attribution
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						export interface I { a: ExtNamed }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.strictEqual(declaration.externalTypes, undefined);
	});
});

describe('class externalTypes from the extends chain', () => {
	test('a direct external base class is recorded beside verbatim extends', () => {
		const { declaration } = runClass(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import {ExtBase} from './external/ext.js';
						export class C extends ExtBase { own = true }
					`
				}
			],
			'C'
		);
		assert.deepEqual(declaration.extends, ['ExtBase']);
		assert.deepEqual(declaration.externalTypes, ['ExtBase']);
		assert.deepEqual(memberNames(declaration), ['own']);
	});

	test('an external base behind a local base class is recorded transitively', () => {
		const { declaration } = runClass(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import {ExtBase} from './external/ext.js';
						class Mid extends ExtBase { fromMid = 1 }
						export class C extends Mid { own = true }
					`
				}
			],
			'C'
		);
		assert.deepEqual(declaration.extends, ['Mid']);
		assert.deepEqual(declaration.externalTypes, ['ExtBase']);
	});

	test('a generic local base class substitutes the written argument', () => {
		const { declaration } = runClass(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import {ExtGBase} from './external/ext.js';
						class Mid<T> extends ExtGBase<T> { fromMid = 1 }
						export class C extends Mid<string> { own = true }
					`
				}
			],
			'C'
		);
		assert.deepEqual(declaration.externalTypes, ['ExtGBase<string>']);
	});

	test('implements contributes nothing', () => {
		// an implemented interface adds no members — the class declares its own
		const { declaration } = runClass(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						export class C implements ExtNamed { x = ''; y = 0 }
					`
				}
			],
			'C'
		);
		assert.deepEqual(declaration.implements, ['ExtNamed']);
		assert.strictEqual(declaration.externalTypes, undefined);
	});

	test('an all-local extends chain records nothing', () => {
		const { declaration } = runClass(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						class Base { fromBase = 1 }
						export class C extends Base { own = true }
					`
				}
			],
			'C'
		);
		assert.deepEqual(declaration.extends, ['Base']);
		assert.strictEqual(declaration.externalTypes, undefined);
	});
});

describe('local generic instantiations extract members', () => {
	test('a local generic interface instantiation emits instantiated members', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						interface LocalGen<T> { a: T; b?: number }
						export type X = LocalGen<string>;
					`
				}
			],
			'X',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a', 'b']);
		const a = declaration.members?.find((m) => m.name === 'a');
		assert.strictEqual(a?.typeSignature, 'string');
	});

	test('a local generic base reaching an external bag keeps members and attribution', () => {
		// guards against one type parameter erasing the whole declaration (a
		// Reference-flagged gate returning before members or labels run)
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface LocalGen2<T> extends ExtNamed { a: T }
						export type Z = LocalGen2<string>;
					`
				}
			],
			'Z',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['a']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('a local generic class instantiation emits instantiated members', () => {
		// classes reach the gate the same way interfaces do, and the visibility
		// rule travels with them: `private` and `#` drop exactly as
		// `extractClassInfo` drops them at the class's own declaration, while
		// `protected` stays as part of the extension API
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						class LocalGenClass<T> {
							pub: T;
							protected prot = 3;
							private secret = 1;
							#hard = 2;
							constructor(v: T) { this.pub = v; }
							method(): T { return this.pub; }
						}
						export type X = LocalGenClass<string>;
					`
				}
			],
			'X',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['pub', 'prot', 'method']);
		assert.strictEqual(declaration.members?.find((m) => m.name === 'pub')?.typeSignature, 'string');
	});

	test('a non-generic class alias hides the same members the class does', () => {
		// the path that always reached the structural projection — one rule now,
		// so an alias and the class it names can't disagree about what is visible
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						class LocalPlain {
							pub = '';
							protected prot = 3;
							private secret = 1;
							#hard = 2;
							get computed(): number { return 1; }
							private get hidden(): number { return 2; }
							method(): void {}
						}
						export type X = LocalPlain;
					`
				}
			],
			'X',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['pub', 'prot', 'computed', 'method']);
	});

	test('an external generic instantiation stays gated', () => {
		// the Array<T>/Promise<T> rule: an external target's prototype surface
		// is not the author's shape — membership stays empty, the reference is
		// wholly external and labels itself
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtGen} from './external/ext.js';
						export type X = ExtGen<string>;
					`
				}
			],
			'X',
			ts.isTypeAliasDeclaration
		);
		assert.strictEqual(declaration.members, undefined);
	});
});

describe('indexed access over a local container descends to the property', () => {
	test('a wholly external property type records the bag, not the container', () => {
		// the leaf fallback must not emit `LocalMap['a']` — a project-local,
		// possibly-unexported name — into the external-contributors field
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface LocalMap { a: ExtNamed }
						export type P = LocalMap['a'];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('a mixed property type records the external branch instead of dropping silently', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface LocalMap { a: ExtNamed & { loc: string } }
						export type P = LocalMap['a'];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['loc']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('a numeric-literal index descends like a string one', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface LocalMap { 0: ExtNamed }
						export type P = LocalMap[0];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('a generic container substitutes its written argument into the property’s text', () => {
		// the container is a declaration boundary like any other: its type
		// parameters bind to the access's written arguments before the
		// property's annotation is rendered
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtGen} from './external/ext.js';
						interface LocalMap<T> { a: ExtGen<T> & { loc: string } }
						export type P = LocalMap<string>['a'];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['loc']);
		assert.deepEqual(declaration.externalTypes, ['ExtGen<string>']);
	});

	test('a generic container with no written argument degrades to no entry', () => {
		// the same backstop the heritage descent has — nothing binds `T`, so
		// `ExtGen<T>` is never emitted
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtGen} from './external/ext.js';
						interface LocalMap<T> { a: ExtGen<T> & { loc: string } }
						export type P = LocalMap['a'];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.strictEqual(declaration.externalTypes, undefined);
	});

	test('an external container keeps its written index-access entry', () => {
		// the `SvelteHTMLElements['li']` shape: the external container is never
		// descended, the written access is the right single entry
		const { declaration } = run(
			[
				{
					path: '/src/lib/external/ext.ts',
					content: `
						export interface ExtNamed { x: string; y: number }
						export interface ExtMapHolder { div: ExtNamed }
					`
				},
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtMapHolder} from './external/ext.js';
						export type P = ExtMapHolder['div'];
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.deepEqual(memberNames(declaration), []);
		assert.deepEqual(declaration.externalTypes, ["ExtMapHolder['div']"]);
	});

	test('a self-referential container annotation terminates', () => {
		// the property's annotation reaches its own indexed access again as a
		// direct branch — the walk holds the property declaration on the path,
		// so the revisit is skipped instead of recursing forever. Completion is
		// the assertion; nothing external is reached. (TypeScript reports the
		// circularity itself; extraction only has to not walk it forever.)
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						interface L { a: L['a'] & { x: string } }
						export type P = L['a'] & { own: boolean };
					`
				}
			],
			'P',
			ts.isTypeAliasDeclaration
		);
		assert.strictEqual(declaration.externalTypes, undefined);
	});
});

/** External overloaded function for the member-signature policy tests. */
const EXT_FNS = {
	path: '/src/lib/external/fns.ts',
	content: `
		/**
		 * External docs that must never be harvested.
		 *
		 * @param cmd - the command
		 * @since 1.0.0
		 */
		export function extSpawn(cmd: string, args: Array<string>): number;
		/**
		 * Tag bait: harvested, this non-primary overload would emit
		 * misplaced_tag for @since and unknown_param for the stale @param.
		 *
		 * @param arglist - names no parameter
		 * @since 2.0.0
		 */
		export function extSpawn(cmd: string): number;
		export function extSpawn(cmd: string, args?: Array<string>): number {
			return args ? 1 : 0;
		}
	`
};

describe('member call-signature membership by declaration origin', () => {
	test('a member typed by an external function drops the overload harvest and its warnings', () => {
		const { declaration, diagnostics } = run(
			[
				EXT_FNS,
				{
					path: '/src/lib/test.ts',
					content: `
						import {extSpawn} from './external/fns.js';
						export type Opts = { run?: typeof extSpawn };
					`
				}
			],
			'Opts',
			ts.isTypeAliasDeclaration
		);
		const runMember = declaration.members?.find((m) => m.name === 'run');
		assert.ok(runMember);
		// wholly-external call signatures demote to the variable shape: the flat
		// text names the callable, nothing external is enumerated
		assert.strictEqual(runMember.kind, 'variable');
		assert.strictEqual(runMember.overloads, undefined);
		assert.strictEqual(runMember.parameters, undefined);
		assert.ok(runMember.typeSignature);
		// the external tag bait never reaches validation
		assert.deepEqual(diagnostics, []);
	});

	test('a mixed callable keeps only its local signatures', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtCallable} from './external/ext.js';
						export type Opts = {
							m?: ExtCallable & ((a: number) => string);
							local?: (b: string) => void;
						};
					`
				}
			],
			'Opts',
			ts.isTypeAliasDeclaration
		);
		const m = declaration.members?.find((mm) => mm.name === 'm');
		assert.ok(m);
		assert.strictEqual(m.kind, 'function');
		assert.strictEqual(m.typeSignature, '(a: number): string');
		assert.strictEqual(m.overloads, undefined);
		// local callables are untouched by the filter
		const local = declaration.members?.find((mm) => mm.name === 'local');
		assert.strictEqual(local?.kind, 'function');
	});
});

describe('an interface enumerates what its computed heritage contributes', () => {
	test('external contributions through a computed entry drop and label, as on the alias', () => {
		const files = [
			EXT,
			{
				path: '/src/lib/test.ts',
				content: `
					import type {ExtCallable, ExtNamed} from './external/ext.js';
					type X = ExtCallable & ExtNamed & { a: string; (b: number): number };
					export interface I extends X {}
					export type T = ExtCallable & ExtNamed & { a: string; (b: number): number };
				`
			}
		];
		const { declaration } = run(files, 'I', ts.isInterfaceDeclaration);
		const { declaration: alias } = run(files, 'T', ts.isTypeAliasDeclaration);
		assert.deepEqual(memberNames(declaration), ['a', '(call)']);
		assert.deepEqual(memberNames(declaration), memberNames(alias));
		const call = declaration.members?.find((m) => m.name === '(call)');
		assert.ok(call, 'the computed entry’s local call signature should be enumerated');
		assert.strictEqual(call.typeSignature, '(b: number): number');
		assert.strictEqual(call.overloads, undefined);
		assert.deepEqual(declaration.externalTypes, ['ExtCallable', 'ExtNamed']);
		assert.deepEqual(declaration.externalTypes, alias.externalTypes);
	});

	test('a name another merged block declares is own', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						type B = { a: string; b: string };
						export interface I extends B {}
						export interface I { a: string }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['b']);
	});

	test('a name an earlier external bag supplies stays the bag’s', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						type B = { x: string; c: number };
						export interface I extends ExtNamed, B {}
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['c']);
		assert.deepEqual(declaration.externalTypes, ['ExtNamed']);
	});

	test('an own index signature with a union or aliased key hides the inherited one', () => {
		const files = [
			{
				path: '/src/lib/test.ts',
				content: `
					type K = string;
					// the test program has no lib
					type Record<P extends string, V> = { [Key in P]: V };
					export interface Union extends Record<string, number> { [k: string | number]: number }
					export interface Aliased extends Record<string, number> { [k: K]: number }
					export interface Template extends Record<string, number> { [k: \`a\${string}\`]: number }
				`
			}
		];
		const names = (name: string) =>
			memberNames(run(files, name, ts.isInterfaceDeclaration).declaration);
		assert.deepEqual(names('Union'), ['[k: string | number]']);
		assert.deepEqual(names('Aliased'), ['[k: K]']);
		// a template key is another kind, so the string one is still inherited
		assert.deepEqual(names('Template'), ['[k: `a${string}`]', '[key: string]']);
	});

	test('an alias of a named interface is a named base', () => {
		const { declaration } = run(
			[
				{
					path: '/src/lib/test.ts',
					content: `
						interface Base { a: string }
						type B = Base;
						export interface I extends B { c: number }
					`
				}
			],
			'I',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['c']);
	});
});

describe('a package class’s value side has the class’s origin', () => {
	const files = [
		EXT,
		{
			path: '/src/lib/test.ts',
			content: `
				import type {ExtBase} from './external/ext.js';
				class Local { p = 1 }
				type C = typeof ExtBase;
				// the test program has no lib
				type Partial<T> = { [K in keyof T]?: T[K] };
				type Omit<T, D> = { [K in keyof T as K extends D ? never : K]: T[K] };
				export type T = typeof ExtBase & { k: 1 };
				export type Named = C & { k: 1 };
				export interface I extends C { k: 1 }
				export type Omitted = Omit<typeof ExtBase, 's'> & { k: 1 };
				export type Optional = Partial<typeof ExtBase> & { k: 1 };
				export type L = typeof Local & { k: 1 };
				export type OmittedLocal = Omit<typeof Local, 's'> & { k: 1 };
			`
		}
	];

	test('its `prototype` and implicit constructor drop', () => {
		assert.deepEqual(memberNames(run(files, 'T', ts.isTypeAliasDeclaration).declaration), ['k']);
		assert.deepEqual(memberNames(run(files, 'I', ts.isInterfaceDeclaration).declaration), ['k']);
	});

	test('they are attributed to the reference they come through', () => {
		const { declaration } = run(files, 'Named', ts.isTypeAliasDeclaration);
		assert.deepEqual(memberNames(declaration), ['k']);
		assert.deepEqual(declaration.externalTypes, ['C']);
	});

	test('its `prototype` drops through a mapped type', () => {
		const omitted = run(files, 'Omitted', ts.isTypeAliasDeclaration).declaration;
		assert.deepEqual(memberNames(omitted), ['k']);
		assert.deepEqual(omitted.externalTypes, ["Omit<typeof ExtBase, 's'>"]);
		const optional = run(files, 'Optional', ts.isTypeAliasDeclaration).declaration;
		assert.deepEqual(memberNames(optional), ['k']);
		assert.deepEqual(optional.externalTypes, ['Partial<typeof ExtBase>']);
	});

	test('a project class keeps them', () => {
		assert.deepEqual(
			memberNames(run(files, 'OmittedLocal', ts.isTypeAliasDeclaration).declaration),
			['prototype', 'k']
		);
		assert.deepEqual(memberNames(run(files, 'L', ts.isTypeAliasDeclaration).declaration), [
			'prototype',
			'k',
			'(construct)'
		]);
	});
});

describe('indexed access by a name for a literal type', () => {
	const externalTypes = (alias: string): Array<string> | undefined =>
		run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						interface Rec { a: ExtNamed & { l: 1 }; 0: ExtNamed }
						type A = 'a';
						type Zero = 0;
						type Get<K extends 'a'> = Rec[K] & { g: 1 };
						export type Aliased = Rec[A] & { k: 1 };
						export type Numeric = Rec[Zero];
						export type Param = Get<'a'>;
					`
				}
			],
			alias,
			ts.isTypeAliasDeclaration
		).declaration.externalTypes;

	test('an alias of the literal records the bag', () => {
		assert.deepEqual(externalTypes('Aliased'), ['ExtNamed']);
		assert.deepEqual(externalTypes('Numeric'), ['ExtNamed']);
	});

	test('a type parameter records the bag of its argument', () => {
		assert.deepEqual(externalTypes('Param'), ['ExtNamed']);
	});
});

describe('a type parameter constrained to a package type', () => {
	const externalTypes = (alias: string): Array<string> | undefined =>
		run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed, ExtGen, ExtMixin, ExtBase} from './external/ext.js';
						// the test program has no lib
						type Partial<T> = { [K in keyof T]?: T[K] };
						type Omit<T, D> = { [K in keyof T as K extends D ? never : K]: T[K] };
						interface Props extends ExtNamed { own: 1 }
						interface Both extends ExtNamed, ExtBase { own: 1 }
						interface Own { x: string; y: number }
						type P<T extends ExtNamed> = Partial<T>;
						type O<T extends ExtNamed> = Omit<T, 'x'> & { k: 1 };
						type M<T extends ExtNamed> = Omit<T & { l: 1 }, 'x'>;
						type N<T extends ExtNamed> = P<Partial<T>>;
						type G<T extends ExtNamed> = ExtGen<T> & { k: 1 };
						type Beside<T extends ExtNamed> = ExtGen<T> & T;
						type BesideMapped<T extends ExtNamed> = ExtGen<T> & Partial<T>;
						type W<T extends ExtNamed> = ExtMixin<T & { l: 1 }> & { k: 1 };
						type Q<T extends ExtNamed> = Partial<{ [K in keyof T]: T[K] }> & ExtBase;
						type Without<T extends ExtNamed> = Omit<T, keyof ExtNamed> & { k: 1 };
						type Pair<A, B> = { [K in keyof A]?: A[K] };
						type SelfDefault<T extends ExtNamed, U extends ExtNamed = U> = Pair<T, U> & { k: 1 };
						type LaterDefault<
							T extends ExtNamed,
							U extends ExtNamed = V,
							V extends ExtNamed = U
						> = Pair<T, U> & { k: 1 };
						type EarlierDefault<T extends ExtNamed, U extends ExtNamed = T> = Partial<U>;
						type R0<T extends Partial<ExtNamed>, U extends Partial<ExtNamed>> = Partial<T> & Partial<U>;
						type R1<T extends Partial<ExtNamed>, U extends Partial<ExtNamed>> = R0<R0<T, U>, R0<U, T>>;
						type R2<T extends Partial<ExtNamed>, U extends Partial<ExtNamed>> = R1<R1<T, U>, R1<U, T>>;
						type R3<T extends Partial<ExtNamed>, U extends Partial<ExtNamed>> = R2<R2<T, U>, R2<U, T>>;
						type R4<T extends Partial<ExtNamed>, U extends Partial<ExtNamed>> = R3<R3<T, U>, R3<U, T>>;
						interface OwnOptional { x?: string; y?: number }
						type InMapped<T> = Omit<ExtGen<T>, 'x'> & { k: 1 };
						type InMappedConstrained<T extends ExtNamed> = Partial<ExtGen<T>> & { k: 1 };
						type OfGen<T extends ExtGen<any>> = Partial<T> & { k: 1 };
						type InArgument<T> = OfGen<ExtGen<T>>;
						type InArgumentConstrained<T extends ExtNamed> = OfGen<Partial<ExtGen<T>>>;
						type MixOf<T extends ExtNamed> = ExtMixin<T>;
						type NoBase<T extends ExtNamed> = Omit<T, 'p' | 'm'> & { k: 1 };
						type BesideLocal<T extends ExtNamed> = ExtGen<1> & Partial<T>;
						export type Partially = P<Props>;
						export type Omitted = O<Props>;
						export type Nested = N<Props>;
						export type Two = P<Both>;
						export type TwoMixed = M<Both>;
						export type AllLocal = P<Own>;
						export type External = P<ExtNamed>;
						export type Generic = G<Props>;
						export type GenericBeside = Beside<Props>;
						export type GenericBesideMapped = BesideMapped<Props>;
						export type LocalInArgument = W<Props>;
						export type InlineMapped = Q<Props>;
						export type Removed = Without<Both>;
						export type NamesItself = SelfDefault<Props>;
						export type NamesLater = LaterDefault<Props>;
						export type NamesEarlier = EarlierDefault<Props>;
						export type Deep = R4<OwnOptional, OwnOptional>;
						export type Wrapped = InMapped<Own>;
						export type WrappedConstrained = InMappedConstrained<Props>;
						export type WrappedInArgument = InArgument<Own>;
						export type WrappedInArgumentConstrained = InArgumentConstrained<Props>;
						export type Mixed = MixOf<Props>;
						export type BaseRemoved = NoBase<Both>;
						export type LocalBeside = BesideLocal<Own>;
						interface OwnGen extends ExtGen<Own> { x: string; y: number }
						type Narrowed<T extends ExtNamed & { y: number }> = Partial<ExtGen<1> & ExtMixin<T>>;
						export type NarrowedInArgument = Narrowed<OwnGen>;
					`
				}
			],
			alias,
			ts.isTypeAliasDeclaration
		).declaration.externalTypes;

	test('records the bag behind the argument, as an unconstrained one does', () => {
		assert.deepEqual(externalTypes('Partially'), ['ExtNamed']);
		assert.deepEqual(externalTypes('Omitted'), ['ExtNamed']);
		assert.deepEqual(externalTypes('Nested'), ['ExtNamed']);
	});

	test('records a bag that the constraint lacks', () => {
		assert.deepEqual(externalTypes('Two'), ['ExtNamed', 'ExtBase']);
		assert.deepEqual(externalTypes('TwoMixed'), ['ExtNamed', 'ExtBase']);
	});

	test('records nothing for an argument that only the project declares', () => {
		assert.strictEqual(externalTypes('AllLocal'), undefined);
	});

	test('keeps the reference where the package’s own members are what dropped', () => {
		assert.deepEqual(externalTypes('External'), ['Partial<ExtNamed>']);
		assert.deepEqual(externalTypes('Generic'), ['ExtGen<Props>']);
		assert.deepEqual(externalTypes('GenericBeside'), ['ExtGen<Props>', 'ExtNamed']);
		assert.deepEqual(externalTypes('GenericBesideMapped'), ['ExtGen<Props>', 'ExtNamed']);
	});

	test('keeps the reference when the parameter gives it no members', () => {
		assert.deepEqual(externalTypes('Wrapped'), ["Omit<ExtGen<Own>, 'x'>"]);
		assert.deepEqual(externalTypes('WrappedConstrained'), ['Partial<ExtGen<Props>>']);
	});

	test('keeps the reference when an outer parameter gives its argument no members', () => {
		assert.deepEqual(externalTypes('WrappedInArgument'), ['Partial<ExtGen<Own>>']);
		assert.deepEqual(externalTypes('WrappedInArgumentConstrained'), [
			'Partial<Partial<ExtGen<Props>>>'
		]);
	});

	test('records the argument’s bag when the reference has project members too', () => {
		assert.deepEqual(externalTypes('LocalInArgument'), ['ExtNamed']);
	});

	test('keeps the reference when its argument gives nothing', () => {
		assert.deepEqual(externalTypes('InlineMapped'), [
			'Partial<{ [K in keyof Props]: Props[K] }>',
			'ExtBase'
		]);
	});

	test('leaves out a bag whose members the reference removed', () => {
		assert.deepEqual(externalTypes('Removed'), ['ExtBase']);
	});

	test('keeps a package type that adds members to the ones its argument gives', () => {
		assert.deepEqual(externalTypes('Mixed'), ['ExtMixin<Props>']);
	});

	test('leaves out a bag that the constraint lacks and the reference removed', () => {
		assert.deepEqual(externalTypes('BaseRemoved'), ['ExtNamed']);
	});

	test('leaves out a project argument beside a package type', () => {
		assert.deepEqual(externalTypes('LocalBeside'), ['ExtGen<1>']);
	});

	test('records the argument’s bag inside another reference’s argument', () => {
		assert.deepEqual(externalTypes('NarrowedInArgument'), ['ExtGen<1>', 'ExtGen<Own>']);
	});

	test('a default can name an earlier parameter', () => {
		assert.deepEqual(externalTypes('NamesEarlier'), ['ExtNamed']);
	});

	test('finishes on a default that names itself or a later parameter', () => {
		assert.deepEqual(externalTypes('NamesItself'), ['ExtNamed']);
		assert.deepEqual(externalTypes('NamesLater'), ['ExtNamed']);
	});

	test('finishes on nested generics over an argument that only the project declares', () => {
		assert.strictEqual(externalTypes('Deep'), undefined);
	});

	test('finishes on two defaults that name each other', () => {
		const { declaration } = run(
			[
				EXT,
				{
					path: '/src/lib/test.ts',
					content: `
						import type {ExtNamed} from './external/ext.js';
						// the test program has no lib
						type Partial<T> = { [K in keyof T]?: T[K] };
						interface X<T extends ExtNamed = U, U extends ExtNamed = T> extends Partial<T> { k: 1 }
						export interface Y extends X { z: 1 }
					`
				}
			],
			'Y',
			ts.isInterfaceDeclaration
		);
		assert.deepEqual(memberNames(declaration), ['z']);
	});
});
