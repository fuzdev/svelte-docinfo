/**
 * Tests for a component's custom properties (`cssCustomProperties`) through the
 * analysis entry points: the session's cached reading across queries and
 * edits, a renamed re-export's alias, and a virtual built without one.
 *
 * The extraction rules themselves are locked by the `svelte/css/*` fixtures
 * and `svelte-css.test.ts`.
 */

import { test, assert, describe } from 'vitest';
import { join } from 'node:path';

import { isLikelyStylingHook } from '#lib/declaration-helpers.ts';
import { byKind } from '#lib/diagnostics.ts';
import { createAnalysisSession } from '#lib/session.ts';
import { createSourceOptions } from '#lib/source-config.ts';
import type { ComponentCssPropertyJsonInput } from '#lib/types.ts';

import { findComponent, findModule, withTestProject } from './test-helpers.ts';
import { analyzeDoctored, analyzeTestProject } from './test-module-helpers.ts';

const STYLED = (body: string): string => `<div class="a"></div>
<style>
	.a {
		${body}
	}
</style>
`;

const namesOf = (component: { cssCustomProperties: Array<{ name: string }> }) =>
	component.cssCustomProperties.map((property) => property.name);

// the component-styling tome's example, verbatim: its JSON and its claims about each entry
const TOME_EXAMPLE = `<!--
@component
A card.

@cssprop {<length>} [--card_width=20rem] - the card's width
@cssprop --card_padding - the inner padding
-->
<div class="card"></div>

<style>
	@property --card_padding {
		syntax: '<length>';
		inherits: true;
		initial-value: 1rem;
	}
	.card {
		width: var(--card_width, 20rem);
		padding: var(--card_padding);
		background: var(--card_bg, var(--shade_10));
		border-radius: var(--border_radius, 4px);
		color: var(--text_color);
		--card_gap: 0.5rem;
		gap: var(--card_gap);
	}
</style>
`;

describe('the component-styling tome', () => {
	test("the example's output is what the tome shows", async () => {
		const { modules, diagnostics } = await analyzeTestProject({
			'src/lib/Card.svelte': TOME_EXAMPLE
		});
		assert.deepStrictEqual(diagnostics, []);
		const properties = findComponent(modules, 'Card').cssCustomProperties;
		const flags = {
			documented: false,
			setLocally: false,
			nestedInFallback: false,
			registered: false,
			notInherited: false
		};
		assert.deepStrictEqual(properties, [
			{
				name: '--card_width',
				description: "the card's width",
				syntax: '<length>',
				fallback: '20rem',
				default: '20rem',
				sourceLine: 17,
				...flags,
				documented: true
			},
			{
				name: '--card_padding',
				description: 'the inner padding',
				syntax: '<length>',
				fallback: '1rem',
				sourceLine: 18,
				...flags,
				documented: true,
				registered: true
			},
			{ name: '--card_bg', fallback: 'var(--shade_10)', sourceLine: 19, ...flags },
			{ name: '--shade_10', sourceLine: 19, ...flags, nestedInFallback: true },
			{ name: '--border_radius', fallback: '4px', sourceLine: 20, ...flags },
			{ name: '--text_color', sourceLine: 21, ...flags },
			{ name: '--card_gap', sourceLine: 23, ...flags, setLocally: true }
		]);
		// the tome's reading: `--border_radius` is the false positive it names
		assert.deepStrictEqual(
			properties.filter(isLikelyStylingHook).map(({ name }) => name),
			['--card_width', '--card_padding', '--card_bg', '--border_radius']
		);
	});
});

describe('cssCustomProperties through a session', { timeout: 30_000 }, () => {
	test('each query reports the cached reading, and an edit re-reads it', async () => {
		await withTestProject({}, async (projectRoot) => {
			const id = join(projectRoot, 'src/lib/Comp.svelte');
			const session = createAnalysisSession({ sourceOptions: createSourceOptions(projectRoot) });
			try {
				await session.setFile({ id, content: STYLED('color: var(--a, red);') });
				const first = session.query();
				assert.deepStrictEqual(namesOf(findComponent(first.modules)), ['--a']);
				// mutating one query's output leaves the next one's alone
				findComponent(first.modules).cssCustomProperties[0]!.name = '--mutated';
				assert.deepStrictEqual(namesOf(findComponent(session.query().modules)), ['--a']);

				const scss = STYLED('color: var(--a, red);').replace('<style>', '<style lang="scss">');
				await session.setFile({ id, content: scss });
				for (let i = 0; i < 2; i++) {
					const { modules, diagnostics } = session.query();
					assert.deepStrictEqual(namesOf(findComponent(modules)), []);
					assert.strictEqual(byKind(diagnostics, 'css_lang_unsupported').length, 1);
				}

				await session.setFile({ id, content: STYLED('color: var(--b, red);') });
				const { modules, diagnostics } = session.query();
				assert.deepStrictEqual(namesOf(findComponent(modules)), ['--b']);
				assert.deepStrictEqual(diagnostics, []);
			} finally {
				session.dispose();
			}
		});
	});
});

describe('cssCustomProperties on re-exports', () => {
	test("a renamed component re-export carries the canonical's custom properties", async () => {
		const { modules, diagnostics } = await analyzeTestProject({
			'src/lib/Comp.svelte': STYLED('color: var(--a, red);'),
			'src/lib/index.ts': "export { default as Renamed } from './Comp.svelte';\n"
		});
		assert.deepStrictEqual(diagnostics, []);
		const alias = findModule(modules, 'index.ts').declarations.find((d) => d.name === 'Renamed');
		assert(alias?.kind === 'component');
		assert.deepStrictEqual(alias.cssCustomProperties, [
			{
				name: '--a',
				fallback: 'red',
				sourceLine: 4,
				documented: false,
				setLocally: false,
				nestedInFallback: false,
				registered: false,
				notInherited: false
			}
		]);
	});
});

describe('css_parse_failed', () => {
	test('the component still emits, with a warning at the original position', async () => {
		const source = STYLED('--b: { c };\n\t\tcolor: var(--a, red);');
		const { modules, diagnostics } = await analyzeTestProject({ 'src/lib/Comp.svelte': source });
		assert.deepStrictEqual(namesOf(findComponent(modules)), []);
		const [warning, ...rest] = byKind(diagnostics, 'css_parse_failed');
		assert.deepStrictEqual(rest, []);
		assert(warning);
		assert.strictEqual(warning.file, 'src/lib/Comp.svelte');
		assert.strictEqual(warning.severity, 'warning');
		assert.strictEqual(warning.line, 4);
	});
});

describe('cssCustomProperties on the virtual', () => {
	const SOURCE = '<div class="a"></div>\n<style>\n\t.a { color: var(--a, red); }\n</style>\n';

	test('analysis reads the properties the virtual carries, without reading the style again', () => {
		const { component } = analyzeDoctored('CssProbe', SOURCE, {
			virtual: (virtual) => ({ ...virtual, css: { properties: [] } })
		});
		assert.ok(component);
		assert.strictEqual(component.cssCustomProperties, undefined);
	});

	test('a virtual that carries none has it read from the source', () => {
		const { component } = analyzeDoctored('CssProbe', SOURCE, {
			virtual: ({ css: _, ...virtual }) => virtual
		});
		assert.ok(component);
		assert.deepStrictEqual<Array<ComponentCssPropertyJsonInput> | undefined>(
			component.cssCustomProperties,
			[{ name: '--a', fallback: 'red', sourceLine: 3 }]
		);
	});
});

describe('@cssprop warnings', () => {
	test('a comment mentioning the tag above the doc comment leaves the tag its line', async () => {
		const { diagnostics } = await analyzeTestProject({
			'src/lib/Comp.svelte':
				'<script lang="ts">\n\t// see @cssprop --zz below\n\t/**\n\t * Description 1\n\t *\n\t * @cssprop --zz - Description 2\n\t */\n\tconst {}: {} = $props();\n</script>\n<div></div>\n'
		});
		assert.deepStrictEqual(
			byKind(diagnostics, 'unknown_cssprop').map(({ line, propertyName }) => [line, propertyName]),
			[[6, '--zz']]
		);
	});

	test("a tag takes its own line, not that of another JSDoc's", async () => {
		for (const lang of [' lang="ts"', '']) {
			const { diagnostics } = await analyzeTestProject({
				'src/lib/Comp.svelte': `<div></div>
<script${lang}>
	/**
	 * Description 1
	 *
	 * @cssprop --zz - Description 2
	 */
	function fn() {}
	/**
	 * Description 1
	 *
	 * @cssprop --zz - Description 2
	 */
	const { a } = $props();
</script>
`
			});
			assert.deepStrictEqual(
				byKind(diagnostics, 'unknown_cssprop').map(({ line }) => line),
				[12]
			);
		}
	});

	test('a misplaced tag warns once, at the canonical, not again per alias', async () => {
		const { diagnostics } = await analyzeTestProject({
			'src/lib/a.ts':
				'/**\n * Description 1\n *\n * @cssprop --a - Description 2\n */\nexport const fn = (): void => {};\n',
			'src/lib/index.ts':
				"export { fn as renamed } from './a.ts';\nimport { fn as imported } from './a.ts';\nexport { imported };\n"
		});
		assert.deepStrictEqual(
			byKind(diagnostics, 'misplaced_tag').map(({ file, line, functionName }) => [
				file,
				line,
				functionName
			]),
			[['src/lib/a.ts', 6, 'fn']]
		);
	});

	test('an unread tag on the HTML comment line that closes it keeps its line', async () => {
		const { diagnostics } = await analyzeTestProject({
			'src/lib/Comp.svelte': '<!--\n@component\nDescription 1\n@cssprop --abcd -->\n<div></div>\n'
		});
		assert.deepStrictEqual(
			byKind(diagnostics, 'unknown_cssprop').map(({ line, propertyName }) => [line, propertyName]),
			[[4, '--abcd']]
		);
	});
});

describe('loose parsing', () => {
	test('a template error svelte2tsx emits through leaves the custom properties read', async () => {
		const { modules, diagnostics } = await analyzeTestProject({
			'src/lib/Comp.svelte':
				'<div>{a +}</div>\n<style>\n\tdiv { color: var(--a, red); }\n</style>\n'
		});
		assert.deepStrictEqual(byKind(diagnostics, 'css_parse_failed'), []);
		assert.deepStrictEqual(namesOf(findComponent(modules)), ['--a']);
	});
});
