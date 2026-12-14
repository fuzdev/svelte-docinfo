/**
 * Tests for reading a component's custom properties (`svelte-css.ts`): the `var()`
 * scanner over CSS text, and `analyzeComponentCss` over whole components,
 * for the edges the fixtures can't hold (sources Svelte rejects) or that are
 * clearer one at a time.
 */

import { test, assert, describe } from 'vitest';

import { isLikelyStylingHook } from '#lib/declaration-helpers.ts';
import {
	analyzeComponentCss,
	documentCssProperties,
	findCsspropTagLine,
	scanCssVarReads
} from '#lib/svelte-css.ts';

/** `[name, fallback]` pairs of the reads `scanCssVarReads` returns. */
const readsOf = (text: string) =>
	scanCssVarReads(text).map((read) => [read.name, read.fallback] as const);

/** `[name, fallback, sourceLine]` triples of the custom properties a component reads. */
const propertiesOf = (source: string) =>
	analyzeComponentCss(source).properties.map(
		(property) => [property.name, property.fallback, property.sourceLine] as const
	);

describe('scanCssVarReads', () => {
	test('reads names and fallbacks, trimmed', () => {
		assert.deepEqual(readsOf('var(--a)'), [['--a', undefined]]);
		assert.deepEqual(readsOf('var( --a , 1px  2px )'), [['--a', '1px  2px']]);
		assert.deepEqual(readsOf('var(--a,)'), [['--a', '']]);
	});

	test('reads only the outermost var()', () => {
		assert.deepEqual(readsOf('var(--a, var(--b, var(--c)))'), [['--a', 'var(--b, var(--c))']]);
		assert.deepEqual(readsOf('calc(var(--a, 1px) + var(--b))'), [
			['--a', '1px'],
			['--b', undefined]
		]);
	});

	test('matches the function name case-insensitively, as a whole identifier', () => {
		assert.deepEqual(readsOf('VAR(--a, 1) Var(--b, 2)'), [
			['--a', '1'],
			['--b', '2']
		]);
		assert.deepEqual(readsOf('-var(--a, 1) xvar(--b, 2) my-var(--c, 3)'), []);
	});

	test('keeps a fallback verbatim, comments and strings included', () => {
		assert.deepEqual(readsOf("var(--a, /* b */ 'c, )' d)"), [['--a', "/* b */ 'c, )' d"]]);
	});

	test('skips strings, comments, and unquoted url()', () => {
		assert.deepEqual(readsOf('"var(--a, 1)" \'var(--b, 1)\' /* var(--c, 1) */'), []);
		assert.deepEqual(readsOf('url(var(--a, 1)) url("x") var(--b, 2)'), [['--b', '2']]);
	});

	test('reads nothing from a var() without a custom property name or closing paren', () => {
		assert.deepEqual(readsOf('var(a, 1) var(--, 1)'), []);
		assert.deepEqual(readsOf('var(--a, 1'), []);
		assert.deepEqual(readsOf('var(--a, 1) var(--b, (2)'), [['--a', '1']]);
	});

	test('keeps escaped and non-ASCII name characters', () => {
		assert.deepEqual(readsOf('var(--a\\.b, 1) var(--é, 2)'), [
			['--a\\.b', '1'],
			['--é', '2']
		]);
	});

	test('scans between start and end, with offsets into the text', () => {
		const text = 'a: var(--a, 1); b: var(--b, 2)';
		const reads = scanCssVarReads(text, 2, 14);
		assert.deepEqual(
			reads.map((read) => [read.name, read.offset]),
			[['--a', 3]]
		);
	});
});

describe('analyzeComponentCss', () => {
	test('a source without a style reads nothing', () => {
		assert.deepEqual(analyzeComponentCss('<div style:--a="1"></div>'), { properties: [] });
	});

	test('reads the top-level style only, not a style nested in markup', () => {
		const source =
			'<svelte:head><style>a { color: var(--a, 1) }</style></svelte:head>\n<style>b { color: var(--b, 2) }</style>';
		assert.deepEqual(propertiesOf(source), [['--b', '2', 2]]);
	});

	test('a style tag written inside a script is script text', () => {
		const source =
			'<script>\n\tconst a = `<style>a { color: var(--a, 1) }</style>`;\n</script>\n<div></div>';
		assert.deepEqual(analyzeComponentCss(source), { properties: [] });
	});

	test('script syntax never fails the parse', () => {
		const source =
			'<script lang="ts">\n\tconst a: = ;\n</script>\n<style>b { color: var(--b, 2) }</style>';
		assert.deepEqual(propertiesOf(source), [['--b', '2', 4]]);
	});

	test('lines count from the original source, a byte-order mark included', () => {
		const source = '﻿<div></div>\n\n<style>\n\tb {\n\t\tcolor: var(--b, 2);\n\t}\n</style>';
		assert.deepEqual(propertiesOf(source), [['--b', '2', 5]]);
	});

	test('a child component attribute sets nothing', () => {
		const source =
			'<script>\n\timport A from "./A.svelte";\n</script>\n<A --a="1" style="--b: 1" />\n<style>b { color: var(--a, 2) var(--b, 3) }</style>';
		assert.deepEqual(analyzeComponentCss(source).properties, [
			{ name: '--a', fallback: '2', sourceLine: 5 },
			{ name: '--b', fallback: '3', sourceLine: 5 }
		]);
	});

	test('a name the component sets is setLocally, however it sets it', () => {
		const source =
			'<div style:--a={x} style="--b: {y}; color: red"></div>\n<style>\n\t.a { --c: 1px; }\n\t.b { color: var(--a, 1) var(--b) var(--c, 3) var(--d, 4); }\n</style>';
		assert.deepEqual(analyzeComponentCss(source).properties, [
			{ name: '--a', fallback: '1', sourceLine: 4, setLocally: true },
			{ name: '--b', sourceLine: 4, setLocally: true },
			{ name: '--c', fallback: '3', sourceLine: 4, setLocally: true },
			{ name: '--d', fallback: '4', sourceLine: 4 }
		]);
	});

	test('a name the component sets and never reads is not listed', () => {
		assert.deepEqual(analyzeComponentCss('<style>.a { --a: 1px; color: var(--b); }</style>'), {
			properties: [{ name: '--b', sourceLine: 1 }]
		});
	});

	test("the markup's static style text reads count, in source order with the style's", () => {
		const source =
			'<script>\n\timport A from "./A.svelte";\n</script>\n<div style="width: var(--a, 1px); --b: {c}" style:margin="var(--d, 2px) var(--e)"></div>\n<A --f="var(--g, 3px)" style="color: var(--h, red)" />\n<style>b { color: var(--i, 4px); padding: var(--a, 5px) }</style>';
		assert.deepEqual(propertiesOf(source), [
			['--a', '1px', 4],
			['--d', '2px', 4],
			['--e', undefined, 4],
			['--g', '3px', 5],
			['--h', 'red', 5],
			['--i', '4px', 6]
		]);
	});

	test('a style-less source lists its markup reads', () => {
		assert.deepEqual(propertiesOf('<div style="color: var(--a, red)"></div>\n'), [
			['--a', 'red', 1]
		]);
	});

	test('a read inside a dynamic style expression is not a read', () => {
		const source =
			'<div style={`color: var(--a, red)`} style:margin={b ? "var(--c, 1px)" : ""}></div>\n';
		assert.deepEqual(analyzeComponentCss(source), { properties: [] });
	});

	test('an @property rule gives a read its syntax and initial value', () => {
		const source =
			"<div></div>\n<style>\n\t@property --a { syntax: '<color>'; inherits: true; initial-value: red; }\n\t@PROPERTY --b { SYNTAX: \"*\"; inherits: false }\n\t@property --c { syntax: '<length>'; initial-value: 1px }\n\t@property --d { syntax: '<length>'; initial-value: 1px }\n\t@property --e { syntax: '<length>'; initial-value: 1px }\n\t@property c { syntax: '*' }\n\t.a { color: var(--a); margin: var(--b); padding: var(--c, 2px); --d: 3px; width: var(--d); }\n</style>";
		assert.deepEqual(analyzeComponentCss(source).properties, [
			{ name: '--a', syntax: '<color>', fallback: 'red', sourceLine: 9 },
			{ name: '--b', syntax: '*', sourceLine: 9 },
			// a registered property is never unset, so the initial value wins
			{ name: '--c', syntax: '<length>', fallback: '1px', sourceLine: 9 },
			{ name: '--d', syntax: '<length>', fallback: '1px', sourceLine: 9, setLocally: true }
			// `--e` is registered and never read
		]);
	});

	test('the last @property rule for a name wins, and registration reaches nested reads', () => {
		const source =
			"<div></div>\n<style>\n\t@property --a { syntax: '<length>'; initial-value: 1px }\n\t@property --a { syntax: '<color>'; initial-value: red }\n\t.a { color: var(--b, var(--a, blue)) }\n</style>";
		const css = analyzeComponentCss(source);
		assert.deepEqual(css.properties, [
			{ name: '--b', fallback: 'var(--a, blue)', sourceLine: 5 },
			{ name: '--a', syntax: '<color>', fallback: 'red', sourceLine: 5, nestedInFallback: true }
		]);
		// a tagged registered name the component only reads nested keeps the registration
		const { properties, mismatched } = documentCssProperties(
			css,
			[{ name: '--a', default: 'red' }],
			() => 1
		);
		assert.deepEqual(properties[0], {
			name: '--a',
			syntax: '<color>',
			fallback: 'red',
			default: 'red',
			sourceLine: 5,
			documented: true,
			nestedInFallback: true
		});
		assert.deepEqual(mismatched, []);
	});

	test("a child component's style prop is case-sensitive, an element's attribute isn't", () => {
		const source =
			'<script>\n\timport A from "./A.svelte";\n</script>\n<A Style="var(--a, 1)" style="var(--b, 2)" />\n<div STYLE="var(--c, 3)"></div>\n';
		assert.deepEqual(
			propertiesOf(source).map(([name]) => name),
			['--b', '--c']
		);
	});

	test('a style attribute declaration through an expression name sets nothing', () => {
		const source =
			'<div style="{a}: 1; --b : 2"></div>\n<style>b { color: var(--a, 2) var(--b, 3) }</style>';
		assert.deepEqual(analyzeComponentCss(source).properties, [
			{ name: '--a', fallback: '2', sourceLine: 2 },
			{ name: '--b', fallback: '3', sourceLine: 2, setLocally: true }
		]);
	});

	test('malformed CSS warns css_parse_failed at the parser position', () => {
		const result = analyzeComponentCss(
			'<div></div>\n<style>\n\ta {\n\t\t--b: { c };\n\t\tcolor: var(--a, 1);\n\t}\n</style>'
		);
		assert.deepEqual(result.properties, []);
		assert(result.problem?.kind === 'css_parse_failed');
		assert.strictEqual(result.problem.line, 4);
		assert.strictEqual(result.problem.column, 7);
		assert.include(result.problem.message, 'Expected a valid CSS identifier');
		assert.notInclude(result.problem.message, 'https://');
	});

	test('two top-level styles warn css_parse_failed', () => {
		const result = analyzeComponentCss('<style>a{}</style>\n<style>b{}</style>');
		assert(result.problem?.kind === 'css_parse_failed');
		assert.strictEqual(result.problem.line, 2);
	});

	test('a preprocessor language warns css_lang_unsupported, whatever its content', () => {
		for (const [attribute, lang] of [
			['lang="scss"', 'scss'],
			["lang='less'", 'less'],
			['type="text/scss"', 'text/scss']
		] as const) {
			const result = analyzeComponentCss(
				`<div></div>\n  <style ${attribute}>\n\t$a: 1;\n\tb { c { color: var(--a, $a); } }\n</style>`
			);
			assert.deepEqual(result.properties, []);
			assert.deepEqual(result.problem, {
				kind: 'css_lang_unsupported',
				message: `The <style> is "${lang}", not CSS, so its CSS custom properties aren't read.`,
				lang,
				line: 2,
				column: 3
			});
		}
	});

	test('lang="css" and type="text/css" read as CSS', () => {
		for (const attribute of ['lang="css"', 'lang="CSS"', 'type="text/css"']) {
			assert.deepEqual(
				propertiesOf(`<style ${attribute}>b { color: var(--a, 1) }</style>`),
				[['--a', '1', 1]],
				attribute
			);
		}
	});
});

describe('analyzeComponentCss nested and bare reads', () => {
	test('lists every read, bare and nested ones included, at its first outermost read', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<style>\n\t.a { --c: 1; color: var(--a, var(--b, 1px)); margin: var(--c); }\n\t.b { padding: var(--b, 2px); }\n</style>\n'
			).properties,
			[
				{ name: '--a', fallback: 'var(--b, 1px)', sourceLine: 2 },
				{ name: '--c', sourceLine: 2, setLocally: true },
				// read nested on line 2, but outermost on line 3, whose fallback it takes
				{ name: '--b', fallback: '2px', sourceLine: 3 }
			]
		);
	});

	test('a name read only in fallbacks is nestedInFallback, at any depth', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<style>\n\t.a { color: var(--a, var(--b, var(--c))); margin: var(--d, var(--c, 1px)); }\n</style>\n'
			).properties,
			[
				{ name: '--a', fallback: 'var(--b, var(--c))', sourceLine: 2 },
				{ name: '--b', fallback: 'var(--c)', sourceLine: 2, nestedInFallback: true },
				// the first nested read is bare, so a later one fills the fallback
				{ name: '--c', fallback: '1px', sourceLine: 2, nestedInFallback: true },
				{ name: '--d', fallback: 'var(--c, 1px)', sourceLine: 2 }
			]
		);
	});

	test('a bare outermost read takes a fallback only a nested read gives', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<style>\n\t.a { color: var(--a, var(--b, 1px)); }\n\t.b { margin: var(--b); }\n</style>\n'
			).properties,
			[
				{ name: '--a', fallback: 'var(--b, 1px)', sourceLine: 2 },
				{ name: '--b', fallback: '1px', sourceLine: 3 }
			]
		);
	});

	test('nested reads keep one source order across the markup and the style', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<div style="color: var(--a, var(--b))"></div>\n<style>.a { color: var(--c, var(--b, 1px)) }</style>\n'
			).properties,
			[
				{ name: '--a', fallback: 'var(--b)', sourceLine: 1 },
				{ name: '--b', fallback: '1px', sourceLine: 1, nestedInFallback: true },
				{ name: '--c', fallback: 'var(--b, 1px)', sourceLine: 2 }
			]
		);
	});

	test('a nested read in the markup leaves the entry at a later outermost read in the style', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<div style="color: var(--a, var(--b, 1px))"></div>\n<style>.a { margin: var(--b, 2px) }</style>\n'
			).properties,
			[
				{ name: '--a', fallback: 'var(--b, 1px)', sourceLine: 1 },
				{ name: '--b', fallback: '2px', sourceLine: 2 }
			]
		);
	});

	test('a name set locally and read only in a fallback carries both flags', () => {
		assert.deepEqual(
			analyzeComponentCss('<style>.a { --b: 1; color: var(--a, var(--b, red)); }</style>')
				.properties,
			[
				{ name: '--a', fallback: 'var(--b, red)', sourceLine: 1 },
				{ name: '--b', fallback: 'red', sourceLine: 1, setLocally: true, nestedInFallback: true }
			]
		);
	});

	test('a registered name without an initial value takes a fallback only a nested read gives', () => {
		assert.deepEqual(
			analyzeComponentCss(
				"<style>\n\t@property --b { syntax: '*'; inherits: true; }\n\t.a { color: var(--b); }\n\t.c { color: var(--a, var(--b, red)); }\n</style>\n"
			).properties,
			[
				{ name: '--b', syntax: '*', fallback: 'red', sourceLine: 3 },
				{ name: '--a', fallback: 'var(--b, red)', sourceLine: 4 }
			]
		);
	});

	test('an @property rule with no syntax or initial value adds nothing to a bare read', () => {
		assert.deepEqual(
			analyzeComponentCss(
				'<style>@property --b { inherits: true; } .a { color: var(--b); }</style>'
			).properties,
			[{ name: '--b', sourceLine: 1 }]
		);
	});

	test('isLikelyStylingHook picks unset, outermost names with a fallback or a syntax', () => {
		const { properties } = analyzeComponentCss(
			"<div style:--e={x}></div>\n<style>\n\t@property --f { syntax: '<length>'; inherits: true; initial-value: 1px; }\n\t.a { color: var(--a, red); margin: var(--b); padding: var(--c, var(--d, 1px)); width: var(--e, 2px); height: var(--f); }\n</style>\n"
		);
		assert.deepEqual(
			properties.map(({ name }) => name),
			['--a', '--b', '--c', '--d', '--e', '--f']
		);
		assert.deepEqual(
			properties.filter(isLikelyStylingHook).map(({ name }) => name),
			['--a', '--c', '--f']
		);
		// a documented entry is a hook whatever its read says
		const documented = documentCssProperties(
			{ properties },
			[{ name: '--b' }, { name: '--d' }, { name: '--e' }, { name: '--x' }],
			() => 1
		).properties;
		assert.deepEqual(
			documented.filter(isLikelyStylingHook).map(({ name }) => name),
			['--b', '--d', '--e', '--x', '--a', '--c', '--f']
		);
	});

	test("reads the markup's static style text, without a style", () => {
		assert.deepEqual(
			propertiesOf(
				'<!-- @component\n@cssprop --a -->\n<div style="color: var(--a, red); --b: {c}" style:margin="var(--d)"></div>\n<C --e="var(--f)" />\n'
			),
			[
				['--a', 'red', 3],
				['--d', undefined, 3],
				['--f', undefined, 4]
			]
		);
	});

	test('a style-less source without var( text reads nothing', () => {
		assert.deepEqual(analyzeComponentCss('<div style="--a: red"></div>\n'), { properties: [] });
	});

	test('a style-less source with var( only in a script string is never parsed', () => {
		// duplicate attributes fail the parse, which would warn css_parse_failed
		const source =
			'<script lang="ts">\n\tconst s = "var(--x)";\n</script>\n<div a="1" a="2"></div>\n';
		assert.deepEqual(analyzeComponentCss(source), { properties: [] });
	});

	test('a style-less source with a tag but no var( reads nothing', () => {
		assert.deepEqual(analyzeComponentCss('<!-- @component\n@cssprop --a -->\n<div></div>\n'), {
			properties: []
		});
	});

	test('a style-less source with var( in an HTML comment is parsed and reads nothing', () => {
		assert.deepEqual(analyzeComponentCss('<!-- var(--a, red) -->\n<div></div>\n'), {
			properties: []
		});
	});

	test('a style that is not read has a problem and no properties', () => {
		const css = analyzeComponentCss(
			'<style lang="scss">\n\t.a { color: var(--a, red); }\n</style>\n'
		);
		assert.deepEqual(css.properties, []);
		assert.strictEqual(css.problem?.kind, 'css_lang_unsupported');
	});
});

describe('documentCssProperties', () => {
	const SOURCE =
		'<style>\n\t.a { color: var(--a, red); margin: var(--b); padding: var(--c, 1px); }\n</style>\n';

	test('documented entries come first in tag order, then the rest in read order', () => {
		const { properties, unread, mismatched } = documentCssProperties(
			analyzeComponentCss(SOURCE),
			[
				{ name: '--x', description: 'd1' },
				{ name: '--b', syntax: '<length>' },
				{ name: '--a', default: 'blue' }
			],
			() => 9
		);
		assert.deepEqual(properties, [
			{ name: '--x', description: 'd1', sourceLine: 9, documented: true },
			{ name: '--b', syntax: '<length>', sourceLine: 2, documented: true },
			{ name: '--a', fallback: 'red', default: 'blue', sourceLine: 2, documented: true },
			{ name: '--c', fallback: '1px', sourceLine: 2 }
		]);
		assert.deepEqual(unread, [{ name: '--x', description: 'd1', sourceLine: 9, documented: true }]);
		assert.deepEqual(mismatched, [
			{ name: '--a', fallback: 'red', default: 'blue', sourceLine: 2, documented: true }
		]);
	});

	test('a tag default matching the fallback, whitespace runs aside, is no mismatch', () => {
		const css = analyzeComponentCss(
			'<style>\n\t.a { color: var(--a, var(--b,  1px)); margin: var(--c, 2px); padding: var(--d) }\n</style>\n'
		);
		const { mismatched } = documentCssProperties(
			css,
			[
				{ name: '--a', default: 'var(--b, 1px)' },
				{ name: '--c', default: ' 2px ' },
				{ name: '--d', default: '3px' }
			],
			() => 1
		);
		// `--d` is read only without a fallback, so nothing to disagree with
		assert.deepEqual(mismatched, []);
	});

	test("a tag's syntax wins over an @property rule's, which fills in otherwise", () => {
		const css = analyzeComponentCss(
			"<style>\n\t@property --a { syntax: '<color>'; initial-value: red }\n\t@property --b { syntax: '<length>' }\n\t.a { color: var(--a); margin: var(--b) }\n</style>\n"
		);
		const { properties } = documentCssProperties(
			css,
			[{ name: '--a', syntax: '<color> | none' }, { name: '--b' }],
			() => 1
		);
		assert.deepEqual(properties, [
			{ name: '--a', syntax: '<color> | none', fallback: 'red', sourceLine: 4, documented: true },
			{ name: '--b', syntax: '<length>', sourceLine: 4, documented: true }
		]);
	});

	test('without tags, the reads as they are', () => {
		const css = analyzeComponentCss(SOURCE);
		assert.deepEqual(
			documentCssProperties(css, [], () => 1),
			{
				properties: css.properties,
				unread: [],
				mismatched: []
			}
		);
	});

	test("a documented entry keeps its read's flags", () => {
		const css = analyzeComponentCss(
			'<div style:--a={x}></div>\n<style>\n\t.a { color: var(--a, red) var(--b, var(--c)); }\n</style>\n'
		);
		const { properties, unread } = documentCssProperties(
			css,
			[{ name: '--c' }, { name: '--a' }],
			() => 1
		);
		assert.deepEqual(properties, [
			{ name: '--c', sourceLine: 3, documented: true, nestedInFallback: true },
			{ name: '--a', fallback: 'red', sourceLine: 3, documented: true, setLocally: true },
			{ name: '--b', fallback: 'var(--c)', sourceLine: 3 }
		]);
		assert.deepEqual(unread, []);
	});

	test("a tag default is checked against a nested read's fallback", () => {
		const css = analyzeComponentCss(
			'<style>\n\t.a { color: var(--a, var(--b, red)); }\n</style>\n'
		);
		const { mismatched } = documentCssProperties(css, [{ name: '--b', default: 'blue' }], () => 1);
		assert.deepEqual(mismatched, [
			{
				name: '--b',
				fallback: 'red',
				default: 'blue',
				sourceLine: 2,
				documented: true,
				nestedInFallback: true
			}
		]);
	});

	test('a tagged name the component sets and never reads is unread', () => {
		const css = analyzeComponentCss('<style>\n\t.a { --a: 1px; color: var(--b); }\n</style>\n');
		const { properties, unread } = documentCssProperties(css, [{ name: '--a' }], () => 7);
		assert.deepEqual(properties, [
			{ name: '--a', sourceLine: 7, documented: true },
			{ name: '--b', sourceLine: 2 }
		]);
		assert.deepEqual(unread, [{ name: '--a', sourceLine: 7, documented: true }]);
	});

	test('a style that is not read keeps every tag and reports none', () => {
		const css = analyzeComponentCss(
			'<style lang="scss">\n\t.a { color: var(--a, red); }\n</style>\n'
		);
		assert.deepEqual(
			documentCssProperties(css, [{ name: '--a', default: 'blue' }], () => 4),
			{
				properties: [{ name: '--a', default: 'blue', sourceLine: 4, documented: true }],
				unread: [],
				mismatched: []
			}
		);
	});
});

describe('findCsspropTagLine', () => {
	const SOURCE = '<!--\n@component\n@cssprop --ab - c\n@cssproperty {<color>} [--a=1] - b\n-->\n';

	test('finds the tag naming the property, by its parsed name', () => {
		assert.strictEqual(findCsspropTagLine(SOURCE, 0, SOURCE.length, '--a'), 4);
		assert.strictEqual(findCsspropTagLine(SOURCE, 0, SOURCE.length, '--ab'), 3);
	});

	test('reads a tag across lines, as the comment parser does', () => {
		const source =
			'<script>\n\t/**\n\t * @cssprop\n\t *   --a - next line\n\t * @cssprop [--b=var(--c,\n\t *   1px)] - d\n\t * @cssprop --e*/\n</script>\n<!-- @component\n@cssprop\n@param x\n@cssprop --f -->\n';
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--a'), 3);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--b'), 5);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--e'), 7);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--f'), 12);
		// the empty tag before `@param` is the one malformed tag
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, undefined), 10);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, undefined, 1), undefined);
	});

	test('finds the nth tag naming the property, and the nth malformed tag', () => {
		const source =
			'<!--\n@component\n@cssprop --a - 1\n@cssprop a - malformed\n@cssprop --a - 2\n@cssprop\n@cssprop --a - 3\n-->\n';
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--a', 1), 5);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--a', 2), 7);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--a', 3), undefined);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, undefined), 4);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, undefined, 1), 6);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, undefined, 2), undefined);
	});

	test('searches only the range', () => {
		assert.strictEqual(findCsspropTagLine(SOURCE, 0, 20, '--a'), undefined);
		assert.strictEqual(findCsspropTagLine(SOURCE, 0, SOURCE.length, '--b'), undefined);
	});

	test('finds line-leading tags only, after a comment opener', () => {
		const source =
			'<script>\n\t// see @cssprop --a below\n\t/** @cssprop --b */\n\t/**\n\t * x @cssprop --c\n\t * @cssprop --a - real\n\t */\n</script>\n<!-- @cssprop --d -->\n';
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--a'), 6);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--b'), 3);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--c'), undefined);
		assert.strictEqual(findCsspropTagLine(source, 0, source.length, '--d'), 9);
	});
});
