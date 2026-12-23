/**
 * Tests for reading a component as Svelte does where svelte2tsx, or a text
 * match over its output, says something else:
 *
 * 1. script tags — a closing tag with whitespace before its `>`, and a tag
 *    spelled in an attribute value or an expression
 * 2. props — destructured `export let`s, `$bindable` under a cast or a quoted
 *    name, the comment of a prop of a union, and a props type that doesn't
 *    resolve
 * 3. comments — whose comment documents the component and the module
 * 4. `acceptsChildren` — which `{@render}` renders the children
 * 5. `sourceLine` — of the component and of its `<script module>` exports
 * 6. the Svelte version check
 */

import { test, assert, describe, vi } from 'vitest';

import { byKind } from '#lib/diagnostics.ts';

import { findComponent } from './test-helpers.ts';
import { analyzeTestProject } from './test-module-helpers.ts';

const PATH = 'src/lib/Comp.svelte';

/** Analyze one component. `exports` are the module's other declarations, by name. */
const analyzeComponent = async (source: string, files: Record<string, string> = {}) => {
	const { modules, diagnostics } = await analyzeTestProject({ [PATH]: source, ...files });
	const module = modules.find((m) => m.path === 'Comp.svelte')!;
	return {
		module,
		component: findComponent([module]),
		exports: module.declarations.filter((d) => d.kind !== 'component'),
		diagnostics
	};
};

describe('script tags svelte2tsx reads otherwise than Svelte', () => {
	test('a runes script closed with whitespace has its props', async () => {
		const { component, diagnostics } = await analyzeComponent(`<script lang="ts">
	let { a }: { a: string } = $props();
</script >
<div>{a}</div>
`);
		assert.deepStrictEqual(
			component.props.map(({ name, type }) => ({ name, type })),
			[{ name: 'a', type: 'string' }]
		);
		assert.strictEqual(component.sourceLine, 1);
		assert.deepStrictEqual(diagnostics, []);
	});

	test('a legacy script closed with whitespace has its props, beside $$props too', async () => {
		for (const markup of ['{a}', '{a}{$$props.b}']) {
			const { component, diagnostics } = await analyzeComponent(`<div>${markup}</div>
<script>
	export let a = 1;
</script
>
`);
			assert.deepStrictEqual(
				component.props.map(({ name, type }) => ({ name, type })),
				[{ name: 'a', type: 'number' }]
			);
			assert.deepStrictEqual(diagnostics, []);
		}
	});

	test('a module script closed with whitespace has its exports, at their lines', async () => {
		const { component, exports, diagnostics } = await analyzeComponent(`<script module lang="ts">
	export const a = 1;
</script >
<script lang="ts">
	let { b }: { b: string } = $props();
</script>
`);
		assert.deepStrictEqual(
			exports.map(({ name, sourceLine }) => ({ name, sourceLine })),
			[{ name: 'a', sourceLine: 2 }]
		);
		assert.deepStrictEqual(
			component.props.map((p) => p.name),
			['b']
		);
		assert.strictEqual(component.sourceLine, 4);
		assert.deepStrictEqual(diagnostics, []);
	});

	test('scripts with whitespace after an attribute = have their props and exports', async () => {
		const { component, exports, diagnostics } =
			await analyzeComponent(`<script module data-a= "b= c" lang= "ts">
	export const a = 1;
</script>
<script
	data-a=
		'>'
	lang=  ts
	data-b
>
	let { b }: { b: string; c: Missing } = $props();
</script >
{'<script lang= "ts">let { d } = $props();</script>'}
`);
		assert.deepStrictEqual(
			exports.map(({ name, sourceLine }) => ({ name, sourceLine })),
			[{ name: 'a', sourceLine: 2 }]
		);
		assert.deepStrictEqual(
			component.props.map(({ name, type }) => ({ name, type })),
			[
				{ name: 'b', type: 'string' },
				{ name: 'c', type: 'Missing' }
			]
		);
		assert.strictEqual(component.sourceLine, 4);
		// the content keeps its offset
		assert.deepStrictEqual(
			diagnostics.map(({ kind, line, column }) => ({ kind, line, column })),
			[{ kind: 'svelte_prop_failed', line: 10, column: 26 }]
		);
	});

	test('a script closed with whitespace has its props after a byte-order mark', async () => {
		const { component, diagnostics } = await analyzeComponent(`\ufeff<script lang="ts">
	let { a }: { a: string } = $props();
</script >
<b>text1</b>
`);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(
			component.props.map((p) => p.name),
			['a']
		);
		assert.strictEqual(component.sourceLine, 1);
	});

	test('a nested script closed with whitespace runs on, as in Svelte', async () => {
		// Svelte ends a nested script at `</script>` alone, so the second script
		// is text of the first, and the component has none
		const { component, diagnostics } = await analyzeComponent(`<svelte:head>
	<script type="application/ld+json">{"a": 1}</script >
</svelte:head>
<script lang="ts">
	let { a }: { a: string } = $props();
</script>
`);
		assert.deepStrictEqual(component.props, []);
		assert.deepStrictEqual(diagnostics, []);
	});

	test('a script spelled after the real one does not replace it', async () => {
		for (const spelled of [
			`<p title="<script>let z = 1;</script>">text1</p>`,
			`{'<script>let z = 1;</script>'}`
		]) {
			const { component, diagnostics } = await analyzeComponent(`<script lang="ts">
	let { a }: { a: string } = $props();
</script>
${spelled}
`);
			assert.deepStrictEqual(
				component.props.map((p) => p.name),
				['a']
			);
			assert.deepStrictEqual(diagnostics, []);
		}
	});

	test('a spelled module script exports nothing', async () => {
		const { exports } = await analyzeComponent(
			`<p title="<script module>export const z = 1;</script>">text1</p>\n`
		);
		assert.deepStrictEqual(exports, []);
	});

	test('a spelled script keeps its text in the output', async () => {
		const { exports } = await analyzeComponent(`<script module lang="ts">
	export { foo };
</script>
{#snippet foo(a = '<script>1</script>')}{a}{/snippet}
`);
		const [foo] = exports;
		assert.ok(foo?.kind === 'snippet');
		assert.strictEqual(foo.parameters[0]!.defaultValue, `'<script>1</script>'`);
	});
});

describe('props', () => {
	test('a destructured export let makes a prop of each name it binds', async () => {
		for (const lang of ['', ' lang="ts"']) {
			const { component, diagnostics } = await analyzeComponent(`<script${lang}>
	const o = { a: 1, b: 'x', c: [true] };
	export let { a, b: b2 = 'y', c: [d] } = o;
	export const { a: e } = o;
	let { a: f } = o;
	export { f as g };
</script>
`);
			assert.deepStrictEqual(
				component.props.map(({ name, type, optional, bindable, defaultValue }) => ({
					name,
					type,
					optional,
					bindable,
					defaultValue
				})),
				[
					['a', 'number'],
					['b2', 'string'],
					['d', 'boolean'],
					['g', 'number']
				].map(([name, type]) => ({
					name: name!,
					type: type!,
					optional: true,
					bindable: true,
					defaultValue: undefined
				})),
				`lang: ${lang}`
			);
			assert.deepStrictEqual(diagnostics, []);
		}
	});

	test('$bindable is read under a cast and on a quoted name', async () => {
		const { component } = await analyzeComponent(`<script lang="ts">
	let {
		a = $bindable('x') as string,
		'b-c': d = $bindable(1),
		e = ($bindable() satisfies unknown)!,
		f = 'y' as string
	}: { a?: string; 'b-c'?: number; e?: string; f?: string } = $props();
</script>
`);
		assert.deepStrictEqual(
			component.props.map(({ name, bindable, defaultValue }) => ({
				name,
				bindable,
				defaultValue
			})),
			[
				{ name: 'a', bindable: true, defaultValue: `'x'` },
				{ name: 'b-c', bindable: true, defaultValue: '1' },
				{ name: 'e', bindable: true, defaultValue: undefined },
				{ name: 'f', bindable: false, defaultValue: `'y' as string` }
			]
		);
	});

	test('a prop of a union takes the first comment among its branches', async () => {
		const { component } = await analyzeComponent(`<script lang="ts">
	let p: {
		a?: never;
		/** b first */
		b: number;
	} | {
		/** a second */
		a: string;
		/** b second */
		b: number;
	} = $props();
</script>
`);
		assert.deepStrictEqual(
			component.props.map(({ name, description }) => ({ name, description })),
			[
				{ name: 'a', description: 'a second' },
				{ name: 'b', description: 'b first' }
			]
		);
	});

	test("a prop declared in the project does not take a package's comment", async () => {
		const { component, diagnostics } = await analyzeComponent(
			`<script lang="ts">
	import type { Bag } from 'extpkg';
	let { a }: Bag & { a: 'x' } = $props();
</script>
`,
			{
				'node_modules/extpkg/package.json': JSON.stringify({
					name: 'extpkg',
					version: '1.0.0',
					types: 'index.d.ts'
				}),
				'node_modules/extpkg/index.d.ts': `export interface Bag {
	/** Description a */
	a: string;
}
`
			}
		);
		assert.deepStrictEqual(diagnostics, []);
		assert.deepStrictEqual(
			component.props.map(({ name, type, description }) => ({ name, type, description })),
			[{ name: 'a', type: `"x"`, description: undefined }]
		);
	});

	test('a props type that does not resolve is reported at the type', async () => {
		for (const [lang, declaration, typeText] of [
			[' lang="ts"', 'let { a }: Missing = $props();', 'Missing'],
			[' lang="ts"', 'let { a }: Missing & { a: string } = $props();', 'Missing & { a: string }'],
			[' lang="ts"', "import type { P } from './gone.js'; let { a }: P = $props();", 'P'],
			['', '/** @type {Missing} */ let { a } = $props();', 'Missing'],
			[
				'',
				'/** @type {{b: string} & Missing & {a: string}} */ let { a } = $props();',
				'{b: string} & Missing & {a: string}'
			],
			[
				'',
				'/** @type {Missing & {\n *   a: string\n * }} */ let { a } = $props();',
				'Missing & { a: string }'
			]
		] as const) {
			const { component, diagnostics } = await analyzeComponent(
				`<div>text1</div>\n\n<script${lang}>\n\t${declaration}\n</script>\n`
			);
			assert.deepStrictEqual(component.props, []);
			const failures = byKind(diagnostics, 'svelte_prop_failed');
			assert.deepStrictEqual(
				failures.map(({ propName, componentName, line, file }) => ({
					propName,
					componentName,
					line,
					file
				})),
				[{ propName: typeText, componentName: 'Comp', line: 4, file: PATH }],
				declaration
			);
			assert.strictEqual(diagnostics.length, 1);
		}
	});

	test('a long props type that does not resolve is quoted in part', async () => {
		const members = Array.from({ length: 40 }, (_, i) => `member_${i}: string`).join('; ');
		for (const [type, quoted] of [
			[`Missing & { ${members} }`, `Missing & { ${members} }`.slice(0, 79) + '…'],
			[`Missing & { ${'a'.repeat(63)}: 1 }`, `Missing & { ${'a'.repeat(63)}: 1 }`]
		] as const) {
			const { diagnostics } = await analyzeComponent(
				`<script lang="ts">let { a }: ${type} = $props();</script>`
			);
			const [failure] = byKind(diagnostics, 'svelte_prop_failed');
			assert.ok(failure);
			assert.strictEqual(failure.propName, quoted);
			assert.include(failure.message, `"${quoted}"`);
		}
	});

	test('a props type that is any by its author is not reported', async () => {
		for (const declaration of [
			'let { a }: any = $props();',
			'type P = any; let { a }: P = $props();',
			'let { a } = $props();',
			'let props = $props();',
			'let { ...rest } = $props();'
		]) {
			const { diagnostics } = await analyzeComponent(
				`<script lang="ts">\n\t${declaration}\n</script>\n`
			);
			assert.deepStrictEqual(diagnostics, [], declaration);
		}
	});

	test('a JSDoc-only props type is not reported as unresolved', async () => {
		for (const [type, propNames] of [
			['*', []],
			['?', []],
			['!Props', ['a']]
		] as const) {
			const { component, diagnostics } = await analyzeComponent(`<script>
	/** @typedef {{a: string}} Props */
	/** @type {${type}} */
	let { a } = $props();
</script>
`);
			assert.deepStrictEqual(diagnostics, [], type);
			assert.deepStrictEqual(
				component.props.map((p) => p.name),
				[...propNames],
				type
			);
		}
	});
});

describe('comments', () => {
	test("JSDoc inside a function above $props() is not the component's", async () => {
		const { component } = await analyzeComponent(`<!-- @component Real -->
<script lang="ts">
	const fn = () => {
		/** Local */
		const z = 1;
		return z;
	};
	let { a }: { a: string } = $props();
</script>
`);
		assert.strictEqual(component.docComment, 'Real');
	});

	test('a comment spelled in an attribute value or an expression documents nothing', async () => {
		for (const spelled of [
			`<p title="<!-- @component Nope -->">text1</p>`,
			`{'<!-- @component Nope -->'}`
		]) {
			const { component } = await analyzeComponent(`${spelled}\n`);
			assert.strictEqual(component.docComment, undefined, spelled);
		}
	});

	test('a comment below the markup, or nested in it, still documents', async () => {
		for (const source of [
			`<p title="<!-- @component Nope -->">text1</p>\n<!-- @component Real -->\n`,
			`<div>\n\t<!-- @component Real -->\n</div>\n`,
			`<script>let a = '{';</script>\n<style lang="scss">$a: {;</style>\n<!-- @component Real -->\n`
		]) {
			const { component } = await analyzeComponent(source);
			assert.strictEqual(component.docComment, 'Real', source);
		}
	});

	test('a bare @module comment does not hide a later one', async () => {
		const { module } = await analyzeComponent(`<!-- @module -->\n<!--\n@module\n\nReal\n-->\n`);
		assert.strictEqual(module.moduleComment, 'Real');
	});
});

describe('acceptsChildren', () => {
	const acceptsChildren = async (source: string): Promise<boolean> =>
		(await analyzeComponent(source)).component.acceptsChildren;

	test('a rendered name that starts with children is not it', async () => {
		assert.isFalse(await acceptsChildren(`{@render childrenLeft()}\n`));
	});

	test("a children the template declares is not the component's", async () => {
		for (const source of [
			`{#each [] as children}{@render children()}{/each}\n`,
			`{#each [] as [children]}{@render children()}{/each}\n`,
			`{#snippet children()}text1{/snippet}{@render children()}\n`,
			`{#snippet a(children)}{@render children()}{/snippet}{@render a(1)}\n`
		]) {
			assert.isFalse(await acceptsChildren(source), source);
			assert.isFalse(await acceptsChildren(`<script lang="ts"></script>${source}`), source);
		}
	});

	test('a children that the script sets to an arrow function still counts', async () => {
		for (const source of [
			`<script>export let children = () => {};</script>{@render children()}\n`,
			`<script lang="ts">export let children: () => void = () => {};</script>{@render children()}\n`,
			`<script>const props = $props(); const children = () => props.children();</script>{@render children()}\n`
		]) {
			assert.isTrue(await acceptsChildren(source), source);
		}
	});

	test('a renamed children prop counts by its declaration', async () => {
		for (const source of [
			`<script>let { children: childrenProp } = $props();</script>{@render childrenProp?.()}\n`,
			`<script>let { children: a } = $props();</script>{@render a?.()}\n`,
			`<script lang="ts">let { children: a }: any = $props();</script>{@render a?.()}\n`,
			`<script lang="ts">let { children: a }: Missing = $props();</script>{@render a?.()}\n`,
			`<script lang="ts">let { children: a } = $props() as { children: any };</script>{@render a()}\n`,
			`<script>let props = $props(); const { children: a } = props;</script>{@render a()}\n`,
			`<script>let props = $props(); const { children: a } = $derived(props);</script>{@render a()}\n`
		]) {
			assert.isTrue(await acceptsChildren(source), source);
		}
		for (const source of [
			`<script>let { a: childrenProp } = $props();</script>{@render childrenProp?.()}\n`,
			`<script>let { children: a } = $props();</script>{#each [] as a}{@render a()}{/each}\n`,
			`{#each [] as { children: a }}{@render a()}{/each}\n`,
			`{#each [] as b}{@const { children: a } = b}{@render a()}{/each}\n`,
			`{#snippet b({ children: a })}{@render a()}{/snippet}{@render b({})}\n`
		]) {
			assert.isFalse(await acceptsChildren(source), source);
		}
	});

	test('the children prop still counts, however it is reached', async () => {
		for (const source of [
			`{@render children()}\n`,
			`{@render children?.()}\n`,
			`<script lang="ts">let { children }: any = $props();</script>{@render children!()}\n`,
			`<script>let props = $props(); const { children } = props;</script>{@render children()}\n`,
			`<script>let props = $props();</script>{#if props.a}{@const children = props.children}{@render children()}{/if}\n`,
			`{#each [] as a}{@render children()}{/each}\n`
		]) {
			assert.isTrue(await acceptsChildren(source), source);
		}
	});
});

describe('sourceLine', () => {
	test('a renamed, destructured or overloaded module export maps to its declaration', async () => {
		const { exports } = await analyzeComponent(`<div>text1</div>

<script module lang="ts">
	const q = 1;
	export { q as r };
	export const {
		d1
	} = { d1: 1 };
	export function f(a: string): string;
	export function f(a: number): number;
	export function f(a: unknown): unknown {
		return a;
	}
	export declare namespace D {
		const a: string;
	}
</script>
`);
		assert.deepStrictEqual(
			exports
				.map(({ name, sourceLine }) => ({ name, sourceLine }))
				.sort((a, b) => a.sourceLine! - b.sourceLine!),
			[
				{ name: 'r', sourceLine: 4 },
				{ name: 'd1', sourceLine: 7 },
				{ name: 'f', sourceLine: 9 },
				{ name: 'D', sourceLine: 14 }
			]
		);
	});

	test('a component with only a module script is at line 1', async () => {
		const { component } = await analyzeComponent(`<script module>
	export const a = 1;
</script>
`);
		assert.strictEqual(component.sourceLine, 1);
	});
});

test('every transform throws on a Svelte older than 5', async () => {
	vi.resetModules();
	vi.doMock('svelte/compiler', async (importOriginal) => ({
		...(await importOriginal<object>()),
		VERSION: '4.2.0'
	}));
	try {
		const { transformSvelteSource } = await import('#lib/svelte.ts');
		const transform = () => transformSvelteSource({ id: '/a/A.svelte', content: '' });
		assert.throws(transform, /Svelte 4\.2\.0 detected/);
		assert.throws(transform, /Svelte 4\.2\.0 detected/);
	} finally {
		vi.doUnmock('svelte/compiler');
		vi.resetModules();
	}
});
