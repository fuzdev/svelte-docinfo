/**
 * Tests for TSDoc/JSDoc parsing utilities (tsdocHelpers.ts).
 *
 * These tests cover:
 * - Fixture-based parsing (all JSDoc tag types)
 * - Comment cleaning and normalization
 * - Tag extraction (@param, @returns, @throws, @example, @deprecated, @internal, @see, @since, @mutates, @nodocs)
 * - Edge cases (empty comments, no comments, malformed JSDoc)
 * - Multi-line descriptions and tag content
 */

import { test, assert, describe, beforeAll } from 'vitest';
import ts from 'typescript';

import {
	cleanComment,
	findCodeRanges,
	hasModuleTag,
	jsdocParamTagDefault,
	parseComment,
	parseCommentText,
	parseCsspropTagText,
	parseHiddenJSDocImplementationComment,
	parseModuleComment,
	readParameterTags,
	throwsTypeNodes,
	toModuleDocFields
} from '#lib/tsdoc.ts';

import {
	loadFixtures,
	validateTsdocStructure,
	findAndParseTsdoc,
	type TsdocFixture
} from './fixtures/tsdoc/tsdoc-test-helpers.ts';
import { normalizeJson } from './test-helpers.ts';

let fixtures: Array<TsdocFixture> = [];

beforeAll(async () => {
	fixtures = await loadFixtures();
});

/** Parse the JSDoc of `code`'s first statement. */
const parseFirstStatement = (code: string) => {
	const sourceFile = ts.createSourceFile(
		'mod.ts',
		code,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);
	return parseComment(sourceFile.statements[0]!, sourceFile);
};

describe('tsdoc parser (fixture-based)', () => {
	test('all fixtures parse correctly', () => {
		for (const fixture of fixtures) {
			// Create a source file from the input
			const sourceFile = ts.createSourceFile(
				`${fixture.name}.ts`,
				fixture.input,
				ts.ScriptTarget.Latest,
				true,
				ts.ScriptKind.TS
			);

			// Find and parse the exported declaration
			const result = findAndParseTsdoc(sourceFile);

			// Compare with expected (normalize to match JSON serialization)
			assert.deepEqual(
				normalizeJson(result),
				normalizeJson(fixture.expected),
				`Fixture "${fixture.name}" failed`
			);
		}
	});

	test('all fixtures have valid structure', () => {
		for (const fixture of fixtures) {
			if (fixture.expected !== null) {
				validateTsdocStructure(fixture.expected);
			}
		}
	});
});

describe('cleanComment', () => {
	test.each([
		['basic JSDoc', '/** Hello world */', 'Hello world'],
		['single-line JSDoc', '/** Single line comment */', 'Single line comment'],
		['multiline JSDoc', '/**\n * First line.\n * Second line.\n */', 'First line.\nSecond line.'],
		['no space after asterisk', '/**\n *No space here\n */', 'No space here']
	])('%s', (_label, input, expected) => {
		assert.strictEqual(cleanComment(input), expected);
	});

	test.each([
		['empty comment', '/***/'],
		['only asterisks', '/**\n *\n */']
	])('returns undefined for %s', (_label, input) => {
		assert.isUndefined(cleanComment(input));
	});

	test('preserves indentation within content', () => {
		const result = cleanComment('/**\n * Example:\n *   indented code\n *   more code\n */');
		assert.strictEqual(result, 'Example:\n  indented code\n  more code');
	});

	test('handles JSDoc with tags', () => {
		const result = cleanComment(
			'/**\n * Description here.\n * @param x - the value\n * @returns something\n */'
		);
		assert.strictEqual(result, 'Description here.\n@param x - the value\n@returns something');
	});

	test('handles Windows line endings', () => {
		const result = cleanComment('/**\r\n * Line one.\r\n * Line two.\r\n */');
		assert.strictEqual(
			result,
			'Line one.\nLine two.',
			'Should normalize CRLF to LF without leaking \\r'
		);
	});

	test('handles trailing whitespace', () => {
		const result = cleanComment('/** text   */');
		assert.strictEqual(result, 'text');
	});

	test('single-asterisk block comment is not stripped', () => {
		// cleanComment only strips /** (JSDoc), not /* (regular block comments)
		const result = cleanComment('/* not JSDoc */');
		// The /** regex doesn't match /*, so the /* prefix remains in output
		assert.strictEqual(result, '/* not JSDoc');
	});
});

describe('parseComment module-comment filtering', () => {
	test('module comment attached to the first statement is not its own JSDoc', () => {
		// The AST attaches a file's module comment to the first statement —
		// parseComment must not read it (including its @nodocs) as statement docs
		const result = parseFirstStatement(
			'/**\n * Module docs.\n *\n * @module\n * @nodocs\n */\n\nexport {foo} from "./a.js";\n'
		);
		assert.isUndefined(result);
	});

	test('a mid-line `@module` mention leaves the block a declaration doc', () => {
		const result = parseFirstStatement(
			'/**\n * Reads an HTML `<!-- @module -->` comment.\n *\n * @since 1.0.0\n */\nexport const d = 1;\n'
		);
		assert.ok(result);
		assert.strictEqual(result.text, 'Reads an HTML `<!-- @module -->` comment.');
		assert.strictEqual(result.since, '1.0.0');
	});

	test('a `@module` after a second `*` margin is not line-leading, as in `cleanComment`', () => {
		for (const block of ['/**\n * Docs.\n * * @module\n */', '/**\n * Docs.\n ** @module\n */']) {
			const result = parseFirstStatement(`${block}\nexport const d = 1;\n`);
			// the declaration keeps its doc; the text ends where TypeScript starts the tag
			assert.ok(result?.text.startsWith('Docs.'), block);
		}
	});

	test('a line-leading `@module` makes a module block, indented or on the opener line', () => {
		for (const block of [
			'/** @module */',
			'/**\n * Docs.\n *   @module\n */',
			'/**\n@module\n*/'
		]) {
			assert.isUndefined(parseFirstStatement(`${block}\nexport const d = 1;\n`), block);
		}
	});

	test('own JSDoc below a module comment still applies', () => {
		const result = parseFirstStatement(
			'/**\n * Module docs.\n *\n * @module\n * @nodocs\n */\n\n/** Own docs. */\nexport const foo = 1;\n'
		);
		assert.ok(result);
		assert.strictEqual(result.text, 'Own docs.');
		assert.notOk(result.nodocs);
	});
});

describe('parseComment `@` in code', () => {
	const parse = (...lines: Array<string>) =>
		parseFirstStatement(
			`/**\n${lines.map((l) => ` * ${l}`).join('\n')}\n */\nexport const a = 1;\n`
		);

	test('starts no tag in a code span, of any backtick run', () => {
		const result = parse('Run `npm i @a/b` or ``c ` @default d``, then go on.', '', '@since 1.0.0');
		assert.strictEqual(result?.text, 'Run `npm i @a/b` or ``c ` @default d``, then go on.');
		assert.strictEqual(result?.since, '1.0.0');
		assert.isUndefined(result?.defaultValue);
	});

	test('starts no tag in a fence, line-leading or not', () => {
		const code = ['```ts', '// @ts-expect-error', '@b', 'class C {}', '```'];
		const result = parse('Docs.', '', '@example', ...code, '@since 1.0.0');
		assert.deepStrictEqual(result?.examples, [code.join('\n')]);
		assert.strictEqual(result?.since, '1.0.0');
	});

	test('a fence opened on its tag line, a tilde fence, and a longer fence', () => {
		assert.deepStrictEqual(
			parse('@example ```ts', '// @b', '```', '@since 1', '@example ~~~', '@c', '~~~')?.examples,
			['```ts\n// @b\n```', '~~~\n@c\n~~~']
		);
		assert.deepStrictEqual(parse('@example', '````md', '```', '@b', '```', '````')?.examples, [
			'````md\n```\n@b\n```\n````'
		]);
	});

	test('a tag outside code still starts mid-line', () => {
		assert.strictEqual(parse('Docs, `a @b`. @default true')?.defaultValue, 'true');
		assert.strictEqual(parse('Ends at `` ` `` or `<`, `c @d`. @nodocs')?.nodocs, true);
	});

	test('an unclosed fence or span is prose, so it hides no tag', () => {
		assert.strictEqual(parse('Docs.', '```ts', 'a @b', '', '@since 1.0.0')?.since, '1.0.0');
		assert.strictEqual(parse('A lone ` here @default true')?.defaultValue, 'true');
	});

	test('keeps the text of every other tag, and drops nothing beside one in code', () => {
		const result = parse(
			'Docs `x @y`.',
			'@param b - uses `c @d` {@link e}',
			'@returns `f @g`',
			'@throws {TypeError} when `h @i`',
			'@see `j @k` for more',
			'@mutates l - `m @n`'
		);
		assert.strictEqual(result?.text, 'Docs `x @y`.');
		assert.deepStrictEqual({ ...result?.params }, { b: 'uses `c @d` {@link e}' });
		assert.strictEqual(result?.returns, '`f @g`');
		assert.deepStrictEqual(result?.throws, [{ type: 'TypeError', description: 'when `h @i`' }]);
		assert.deepStrictEqual(result?.seeAlso, ['`j @k` for more']);
		assert.deepStrictEqual({ ...result?.mutates }, { l: '`m @n`' });
	});

	test('a braced `@throws` keeps its type node in the original file, for the checker', () => {
		const sourceFile = ts.createSourceFile(
			'a.ts',
			'/**\n * Docs `x @y`.\n * @throws {B} c\n */\nexport const a = 1;\n',
			ts.ScriptTarget.Latest,
			true
		);
		const [entry] = parseComment(sourceFile.statements[0]!, sourceFile)!.throws!;
		assert.strictEqual(throwsTypeNodes.get(entry!)?.getSourceFile(), sourceFile);
	});

	test('an indented block reads its code as an unindented one does', () => {
		const code =
			'interface A {\n\t/**\n\t * Docs.\n\t * @example\n\t * ```ts\n\t * a({\n\t * \tb: 1 // @c\n\t * });\n\t * ```\n\t */\n\ta: 1;\n}\n';
		const sourceFile = ts.createSourceFile('a.ts', code, ts.ScriptTarget.Latest, true);
		const member = (sourceFile.statements[0] as ts.InterfaceDeclaration).members[0]!;
		assert.deepStrictEqual(parseComment(member, sourceFile)?.examples, [
			'```ts\na({\n\tb: 1 // @c\n});\n```'
		]);
	});

	test('a stray fence swallows no tag, before a real fence or alone', () => {
		const tags = ['@param b - c', '@returns d', '@example', '```ts', 'e();', '```'];
		for (const stray of ['Strips a leading ```', '```ts', '```ts\n * f\n * ``` then']) {
			const result = parse(stray, '', ...tags);
			assert.deepStrictEqual({ ...result?.params }, { b: 'c' }, stray);
			assert.strictEqual(result?.returns, 'd', stray);
			assert.deepStrictEqual(result?.examples, ['```ts\ne();\n```'], stray);
		}
		assert.isTrue(hasModuleTag('Strips a leading ``` from text.\n\n```\na\n```\n@module'));
	});

	test('a fence closes on its own character, and opens in a list item', () => {
		assert.deepStrictEqual(parse('@example', '```md', '~~~', '@b', '```')?.examples, [
			'```md\n~~~\n@b\n```'
		]);
		assert.strictEqual(parse('1. ~~~', '   @b', '   ~~~', '@since 1')?.since, '1');
		assert.include(parse('1. ~~~', '   @b', '   ~~~', '@since 1')?.text, '@b');
	});

	test('a quoted fence swallows no tag', () => {
		const result = parse(
			'> ```',
			'> a',
			'> ```',
			'',
			'@param b - c',
			'@example',
			'```',
			'd',
			'```'
		);
		assert.deepStrictEqual({ ...result?.params }, { b: 'c' });
		assert.deepStrictEqual(result?.examples, ['```\nd\n```']);
	});

	test('a fenced tag TypeScript nests under another starts none', () => {
		const result = parse(
			'@param {object} opts - like',
			'```ts',
			'@param {string} opts.a - fake',
			'```',
			'more',
			'@param {string} opts.b - real'
		);
		assert.deepStrictEqual(
			{ ...result?.params },
			{ opts: 'like\n```ts\n@param {string} opts.a - fake\n```\nmore', 'opts.b': 'real' }
		);
	});

	test('a tag beside a `@typedef` or `@overload` reads its fence as code', () => {
		const example = '```\n// @x\n```';
		const lines = ' * @example\n * ```\n * // @x\n * ```\n';
		const parseJs = (code: string) =>
			ts.createSourceFile('a.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
				.statements[0]!;
		const typedef = ts
			.getJSDocTags(parseJs(`/**\n * @typedef {string} A\n${lines} */\nexport const b = 1;\n`))
			.find(ts.isJSDocTypedefTag)!;
		assert.deepStrictEqual(parseComment(typedef)?.examples, [example]);
		const overloaded = parseJs(
			`/**\n${lines} * @overload\n * @param {string} b\n */\nexport function f(b) {}\n`
		);
		assert.deepStrictEqual(parseComment(overloaded)?.examples, [example]);
	});

	test('an escaped backtick opens no span', () => {
		assert.strictEqual(parse('A \\` lone @default 1 and ` here')?.defaultValue, '1 and ` here');
	});

	test('a long line of whitespace parses in linear time', () => {
		const start = performance.now();
		findCodeRanges(`${' '.repeat(20_000)}a`);
		assert.isBelow(performance.now() - start, 1000);
	});

	test('indentation is measured from the column the block starts at', () => {
		const result = parseFirstStatement(
			`${' '.repeat(8)}/** Docs\n${' '.repeat(12)}and \`a @b\`.\n */\nexport const a = 1;\n`
		);
		assert.strictEqual(result?.text, 'Docs\nand `a @b`.');
	});

	test('a typedef block reads its fences as code', () => {
		const typedefOf = (...lines: Array<string>) => {
			const block = `/**\n${lines.map((l) => ` * ${l}`).join('\n')}\n */\nexport const a = 1;\n`;
			const file = ts.createSourceFile(
				'a.js',
				block,
				ts.ScriptTarget.Latest,
				true,
				ts.ScriptKind.JS
			);
			const tag = ts.getJSDocTags(file.statements[0]!).find(ts.isJSDocTypedefTag)!;
			return { typedef: parseComment(tag), statement: parseComment(file.statements[0]!) };
		};
		// the fenced `@param` makes it no function's block, so the typedef owns it
		const fenced = typedefOf('Docs.', '```', '@param b', '```', '@typedef {string} C');
		assert.strictEqual(fenced.typedef?.text, 'Docs.\n```\n@param b\n```');
		assert.isUndefined(fenced.statement);
		const own = typedefOf('Docs `x @y`.', '@typedef {string} C - d', '```', '// @e', '```');
		assert.strictEqual(own.typedef?.text, 'Docs `x @y`.\nd\n```\n// @e\n```');
	});

	test('an `@overload` keeps the tags after a fence', () => {
		const file = ts.createSourceFile(
			'a.js',
			'/**\n * @overload\n * @param {number} x - b\n * ```ts\n * // @c\n * ```\n * @param {string} y - d\n * @returns {number} e\n */\nexport function f(x, y) {}\n',
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		);
		const result = parseComment(file.statements[0]!);
		assert.deepStrictEqual({ ...result?.params }, { x: 'b\n```ts\n// @c\n```', y: 'd' });
		assert.strictEqual(result?.returns, 'e');
	});

	test('a `@callback` signature and a hidden implementation keep the tags after a fence', () => {
		const tags = ' * @param b - c\n * ```\n * // @d\n * ```\n * @param e - f\n */\n';
		const parsed: Record<string, string> = { b: 'c\n```\n// @d\n```', e: 'f' };
		const parseJs = (code: string) =>
			ts.createSourceFile('a.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
				.statements[0]!;
		const callback = ts
			.getJSDocTags(parseJs(`/**\n * @callback A\n${tags}export const g = 1;\n`))
			.find(ts.isJSDocCallbackTag)!;
		assert.deepStrictEqual({ ...parseComment(callback.typeExpression)?.params }, parsed);
		const implementation = parseJs(`/** @overload */\n/**\n${tags}export function f(b, e) {}\n`);
		assert.deepStrictEqual(
			{ ...parseHiddenJSDocImplementationComment(implementation)?.params },
			parsed
		);
	});

	test('a default holding an `@` in code reads as written', () => {
		const file = ts.createSourceFile(
			'a.js',
			'/**\n * Docs `x @y`.\n * @param [b=`@c`] - d\n */\nfunction f(b) {}\n',
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		);
		const [b] = (file.statements[0] as ts.FunctionDeclaration).parameters;
		assert.deepStrictEqual(
			readParameterTags(b!).map((t) => jsdocParamTagDefault(t)),
			['`@c`']
		);
	});

	test('a parameter takes its own tags only, never a fenced one', () => {
		const file = ts.createSourceFile(
			'a.js',
			'/**\n * Docs `x @y`. @default 1\n * ```\n * @param [b=9] - fake\n * ```\n * @param [b=2] - real\n * @param c - other\n */\nfunction f(b, {c}) {}\n',
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		);
		const [b, c] = (file.statements[0] as ts.FunctionDeclaration).parameters;
		assert.deepStrictEqual(
			readParameterTags(b!).map((t) => jsdocParamTagDefault(t)),
			['2']
		);
		assert.deepStrictEqual(
			readParameterTags(c!).map((t) => t.name.getText()),
			['c']
		);
		assert.deepStrictEqual({ ...parseComment(b!)?.params }, { b: 'real' });
		assert.isUndefined(parseComment(b!)?.defaultValue);
	});

	test('a `@module` or `@typedef` in a fence declares neither', () => {
		const lines = ['Docs.', '@example', '```ts', '@module', '@typedef {string} B', '```'];
		assert.strictEqual(parse(...lines)?.text, 'Docs.');
		assert.isFalse(hasModuleTag(lines.join('\n')));
	});

	test('module comment text keeps a line-leading `@` in a fence', () => {
		const code = '```ts\n@b\n@module\nclass C {}\n```';
		const result = parseModuleComment(`Docs.\n\n@example\n${code}\n@since 1.0.0\n@module`);
		assert.deepStrictEqual(result?.examples, [code]);
		assert.strictEqual(result?.since, '1.0.0');
	});
});

describe('parseComment unbraced `@throws` types', () => {
	const throwsOf = (text: string) =>
		parseFirstStatement(`/** @throws ${text} */\nexport const a = 1;\n`)?.throws;

	test('a capitalized first word is the type, and so is any backticked one', () => {
		assert.deepStrictEqual(throwsOf('TypeError if b'), [
			{ type: 'TypeError', description: 'if b' }
		]);
		assert.deepStrictEqual(throwsOf('Error - if b'), [{ type: 'Error', description: 'if b' }]);
		assert.deepStrictEqual(throwsOf('`invalid_b` when c'), [
			{ type: 'invalid_b', description: 'when c' }
		]);
	});

	test('prose has no type', () => {
		for (const text of ['if the file is missing', "the signal's reason"]) {
			assert.deepStrictEqual(throwsOf(text), [{ description: text }]);
		}
	});
});

describe('parseComment inline links', () => {
	test('keeps each `{@link}` as written, targets that are not entity names included', () => {
		const result = parseFirstStatement(
			'/**\n * a {@link ./b.ts} c {@link} d {@link E} f {@link https://fuz.dev g}\n *\n * @see {@link ./h.ts}\n * @since {@link ./i.ts}\n */\nexport const a = (): number => 1;\n'
		);
		assert.ok(result);
		assert.strictEqual(
			result.text,
			'a {@link ./b.ts} c {@link} d {@link E} f {@link https://fuz.dev g}'
		);
		assert.deepStrictEqual(result.seeAlso, ['{@link ./h.ts}']);
		assert.strictEqual(result.since, '{@link ./i.ts}');
	});

	test('joins a link that spans lines onto one', () => {
		const result = parseFirstStatement('/**\n * a {@link B\n * c} d\n */\nexport const a = 1;\n');
		assert.strictEqual(result?.text, 'a {@link B c} d');
	});
});

describe('parseComment tag spelling synonyms', () => {
	test('`@defaultValue` (TSDoc) and `@defaultvalue` (JSDoc synonym) parse like `@default`', () => {
		for (const spelling of ['default', 'defaultValue', 'defaultvalue']) {
			const result = parseFirstStatement(
				`/**\n * Docs.\n *\n * @${spelling} 42\n */\nexport let foo = 42;\n`
			);
			assert.ok(result, `expected a parsed comment for @${spelling}`);
			assert.strictEqual(result.defaultValue, '42', `@${spelling} did not populate defaultValue`);
		}
	});

	test('`@cssproperty` parses like `@cssprop`, one entry per name across both', () => {
		const result = parseFirstStatement(
			'/**\n * Docs.\n *\n * @cssproperty --a - b\n * @cssprop --a - c\n * @cssprop --d\n */\nexport const foo = 1;\n'
		);
		assert.ok(result);
		assert.strictEqual(result.text, 'Docs.');
		assert.deepEqual(result.cssProperties, [{ name: '--a', description: 'b' }, { name: '--d' }]);
	});

	test('`@return` (JSDoc synonym) parses like `@returns`', () => {
		const result = parseFirstStatement(
			'/**\n * Docs.\n *\n * @return the answer\n */\nexport const foo = (): number => 42;\n'
		);
		assert.ok(result);
		assert.strictEqual(result.returns, 'the answer');
	});
});

describe('parseCsspropTagText', () => {
	test.each([
		['a bare name', '--a', { name: '--a' }],
		['a dash-separated description', '--a - b c', { name: '--a', description: 'b c' }],
		['a description without the dash', '--a b', { name: '--a', description: 'b' }],
		['a braced syntax', '{<color>} --a - b', { name: '--a', description: 'b', syntax: '<color>' }],
		['an empty syntax', '{} --a', { name: '--a' }],
		['a bracketed name', '[--a] - b', { name: '--a', description: 'b' }],
		['a default', '[--a=1px] - b', { name: '--a', description: 'b', default: '1px' }],
		['a spaced default', '[ --a = 1px 2px ]', { name: '--a', default: '1px 2px' }],
		['an empty default', '[--a=]', { name: '--a' }],
		[
			'a default with nested brackets and strings',
			"[--a=var(--b, [c]) ']'] - d",
			{ name: '--a', description: 'd', default: "var(--b, [c]) ']'" }
		],
		['a non-ASCII name', '--é', { name: '--é' }],
		['a multi-line description', '--a - b\nc', { name: '--a', description: 'b\nc' }]
	])('%s', (_label, text, expected) => {
		assert.deepEqual(parseCsspropTagText(text), expected);
	});

	test.each([
		['an empty text', ''],
		['a name without `--`', 'a - b'],
		['a bare `--`', '-- - b'],
		['an unclosed brace', '{<color> --a'],
		['an unclosed bracket', '[--a=1px - b'],
		['a description only', '- b']
	])('names nothing: %s', (_label, text) => {
		assert.strictEqual(parseCsspropTagText(text), undefined);
	});
});

describe('jsdocParamTagDefault', () => {
	/** The bracket default of `tagText`, the one `@param` tag on a JS function's JSDoc. */
	const defaultOf = (tagText: string): string | undefined => {
		const sourceFile = ts.createSourceFile(
			'mod.js',
			`/**\n * ${tagText}\n */\nexport function fn(a) {}\n`,
			ts.ScriptTarget.Latest,
			true,
			ts.ScriptKind.JS
		);
		const tag = ts.getJSDocTags(sourceFile.statements[0]!).find(ts.isJSDocParameterTag);
		assert.ok(tag, `expected a @param tag in ${tagText}`);
		return jsdocParamTagDefault(tag, sourceFile);
	};

	test('slices the written default verbatim', () => {
		assert.strictEqual(defaultOf('@param {number} [a=0] - d'), '0');
		assert.strictEqual(defaultOf('@param {string} [a = "b c"] - d'), '"b c"');
		assert.strictEqual(defaultOf('@param [a=0] {number} d'), '0');
	});

	test('skips brackets and quoted brackets inside the default', () => {
		assert.strictEqual(defaultOf('@param [a=[1, [2]]] - d'), '[1, [2]]');
		assert.strictEqual(defaultOf("@param [a='b]'] - d"), "'b]'");
		assert.strictEqual(defaultOf("@param [a='b\\'] ]'] - d"), "'b\\'] ]'");
		assert.strictEqual(defaultOf('@param [a={ b: () => 1 }] - d'), '{ b: () => 1 }');
	});

	test('drops the JSDoc margin from a multi-line default', () => {
		assert.strictEqual(defaultOf('@param [a={\n *   x: 1\n * }] - d'), '{\n  x: 1\n}');
	});

	test('reads a regex literal containing `]` short (a named limit)', () => {
		assert.strictEqual(defaultOf('@param [a=/]/] - d'), '/');
	});

	test('returns undefined without a written default', () => {
		assert.strictEqual(defaultOf('@param {number} [a] - d'), undefined);
		assert.strictEqual(defaultOf('@param {number} a - d'), undefined);
		assert.strictEqual(defaultOf('@param {number} [a=] - d'), undefined);
	});

	test('keeps a default with a comma', () => {
		assert.strictEqual(defaultOf('@param {any} [a=John, Jane] - d'), 'John, Jane');
	});
});

describe('parseComment array pattern @param tags', () => {
	test.each([
		['[a, b]', 'a'],
		['[a, [b, c]]', 'a'],
		['[a, b = "]"]', 'a'],
		['[a = 1, b]', 'a'],
		['[a = foo bar, b]', 'a'],
		['[[a, b], c]', '[[a, b], c]'],
		['[[a, b] = [1], c]', '[[a, b] = [1], c]'],
		['[[a,\n *  b], c]', '[[a, b], c]'],
		['[[a, b]]', '[[a, b]]'],
		['[{a}, b]', '[{a}, b]'],
		['[{a, b}, c]', '[{a, b}, c]'],
		['[{a: x}, b]', '[{a: x}, b]'],
		['[{a = 1, b}, c]', '[{a = 1, b}, c]'],
		['[{a, b}]', '[{a, b}]'],
		['[[{a, b}], c]', '[[{a, b}], c]'],
		['[{a,\n *  b}, c]', '[{a, b}, c]'],
		['[, b]', '[, b]'],
		['[\n *  a,\n *  b\n * ]', '[ a, b ]']
	])('`%s` is recorded as `%s`, without the pattern in its description', (pattern, name) => {
		const result = parseFirstStatement(
			`/**\n * @param ${pattern} - Description [1]\n */\nfunction fn() {}\n`
		);
		assert.deepStrictEqual({ ...result?.params }, { [name]: 'Description [1]' });
	});
});

describe('parseComment array pattern descriptions', () => {
	test('keep their own lines, blank ones and lists included', () => {
		const result = parseFirstStatement(
			'/**\n * @param [{a, b}, c] - one\n *\n * - two\n *   - three\n */\nfunction fn() {}\n'
		);
		const plain = parseFirstStatement(
			'/**\n * @param a - one\n *\n * - two\n *   - three\n */\nfunction fn() {}\n'
		);
		assert.strictEqual(result?.params?.['[{a, b}, c]'], plain?.params?.a);
		assert.include(plain?.params?.a, '\n\n- two\n- three');
	});
});

describe('parseComment @see lines', () => {
	test('text that starts on a later line has no `*`', () => {
		const result = parseFirstStatement(
			'/**\n * @see\n *\n * foo\n * @see\n * bar\n * @see baz\n * **bold** x\n */\nconst a = 1;\n'
		);
		assert.deepStrictEqual(result?.seeAlso, ['foo', 'bar', 'baz **bold** x']);
	});

	test('a blank line joins like any other', () => {
		const result = parseFirstStatement(
			'/**\n * @see a\n *\n * b\n *\n *\n * c * d\n */\nconst a = 1;\n'
		);
		assert.deepStrictEqual(result?.seeAlso, ['a b c * d']);
	});
});

describe('parseComment @see ending in `*`', () => {
	test('keeps the author’s, and drops those of a `**/` closer', () => {
		const cases: Array<[comment: string, seeAlso: Array<string> | undefined]> = [
			['/** @see **foo** */', ['**foo**']],
			['/** @see **foo***/', ['**foo**']],
			['/** @see x * */', ['x *']],
			[
				'/**\n * @see https://x.com/*\n * @see **a**\n * @since 1\n */',
				['https://x.com/*', '**a**']
			],
			['/**\n * @see x *\n */', ['x *']],
			['/** @see x **/', ['x']],
			['/** @see {@link a} **/', ['{@link a}']],
			['/** @see x**/', ['x*']],
			['/** @see x ****/', ['x']],
			['/** @see x *****/', ['x']],
			['/**\n * @see x\n **/', ['x']],
			['/**\n * @see\n **/', undefined]
		];
		for (const [comment, seeAlso] of cases) {
			assert.deepStrictEqual(
				parseFirstStatement(`${comment}\nconst a = 1;\n`)?.seeAlso,
				seeAlso,
				comment
			);
		}
	});
});

describe('parseComment nested @param tags', () => {
	test('property tags under a braced `{object}` parent key by their full name', () => {
		const result = parseFirstStatement(
			[
				'/**',
				' * @param {object} a - d1',
				' * @param {object} a.b - d2',
				' * @param {string} a.b.c - d3',
				' * @param {object[]} d - d4',
				' * @param {string} d[].e - d5',
				' */',
				'export function fn(a: unknown, d: unknown): void {}'
			].join('\n')
		);
		assert.ok(result);
		assert.deepEqual(
			{ ...result.params },
			{ a: 'd1', 'a.b': 'd2', 'a.b.c': 'd3', d: 'd4', 'd[].e': 'd5' }
		);
	});
});

describe('parseCommentText', () => {
	test('parses the same as the JSDoc block the text came from', () => {
		const block = [
			'/**',
			' * Docs with {@link a} and a list:',
			' *',
			' * - a',
			' *   - b',
			' *',
			' * @example',
			' * ```ts',
			' * fn({',
			' * \ta: 1',
			' * });',
			' * ```',
			' * @see https://fuz.dev/a',
			' *   continued',
			' * @see {@link b}',
			' * @throws {Error} when it fails',
			' * @mutates a - Description 1',
			' * @internal',
			' * @since 1.0.0',
			' */'
		].join('\n');
		const fromNode = parseFirstStatement(`${block}\nexport const a = 1;\n`);
		const fromText = parseCommentText(cleanComment(block)!);
		assert.ok(fromNode);
		assert.deepStrictEqual(fromText, fromNode);
		assert.deepStrictEqual(fromText?.seeAlso, ['https://fuz.dev/a continued', '{@link b}']);
	});

	test('restores a `*/` in the text, in prose and tags alike', () => {
		const result = parseCommentText('a */ b\n\n@see c */ d\n@example\n/* e */');
		assert.ok(result);
		assert.strictEqual(result.text, 'a */ b');
		assert.deepStrictEqual(result.seeAlso, ['c */ d']);
		assert.deepStrictEqual(result.examples, ['/* e */']);
	});

	test('a mid-line `@` stays text, where TypeScript would start a tag', () => {
		const result = parseCommentText('a `// @b c` d\ne @> f\n\n@see g @h {@link i}');
		assert.ok(result);
		assert.strictEqual(result.text, 'a `// @b c` d\ne @> f');
		assert.deepStrictEqual(result.seeAlso, ['g @h {@link i}']);
	});

	test('restores an `@` and a `*/` in a `@mutates` target and a `@param` name', () => {
		const result = parseCommentText(
			'@mutates the @a/b cache - c\n@mutates d*/e - f\n@param [[a="@x"], b] - g'
		);
		assert.ok(result);
		assert.deepStrictEqual({ ...result.mutates }, { 'the @a/b cache': 'c', 'd*/e': 'f' });
		assert.deepStrictEqual({ ...result.params }, { '[[a="@x"], b]': 'g' });
	});

	test('escape placeholders never collide with private-use characters in the text', () => {
		const text = `a ${String.fromCharCode(0xe000)} ${String.fromCharCode(0xe001)} b @ c */ d`;
		const result = parseModuleComment(`${text}\n@module`);
		assert.strictEqual(result?.text, text);
	});

	test('text with a `@module` line parses to undefined, like a module block on a node', () => {
		assert.isUndefined(parseCommentText('Docs.\n@module'));
	});
});

describe('hasModuleTag', () => {
	test('a longer tag is no `@module`', () => {
		for (const line of ['@module', '@module foo', '  @module', '@module: a', '@module.a']) {
			assert.isTrue(hasModuleTag(`Docs.\n${line}`), line);
		}
		for (const line of ['@module-foo x', '@module$x', '@modules', '@module_a', '@moduleé']) {
			assert.isFalse(hasModuleTag(`Docs.\n${line}`), line);
		}
	});
});

describe('parseModuleComment', () => {
	test('drops `@module` lines, renames included, keeping prose after them', () => {
		const result = parseModuleComment('@module custom-name\nDocs.\n\n@since 1.0.0');
		assert.ok(result);
		assert.strictEqual(result.text, 'Docs.');
		assert.strictEqual(result.since, '1.0.0');
	});

	test('a bare `@module` parses to undefined', () => {
		assert.isUndefined(parseModuleComment('@module'));
	});

	test('a tag-only comment parses, with empty prose', () => {
		const result = parseModuleComment('@see https://fuz.dev\n@module');
		assert.ok(result);
		assert.strictEqual(result.text, '');
		assert.deepStrictEqual(toModuleDocFields(result), { seeAlso: ['https://fuz.dev'] });
	});

	test('toModuleDocFields keeps only the tags a module carries', () => {
		const result = parseModuleComment(
			'Docs.\n\n@param a - b\n@returns c\n@throws {Error} d\n@mutates e - f\n@default 1\n@nodocs\n@deprecated\n@module'
		);
		assert.ok(result);
		assert.deepStrictEqual(toModuleDocFields(result), {
			moduleComment: 'Docs.',
			deprecatedMessage: ''
		});
	});
});
