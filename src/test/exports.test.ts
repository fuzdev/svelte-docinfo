import { test, assert, describe } from 'vitest';
import { writeFile, mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';

import {
	parsePackageExports,
	mapDistToSource,
	discoverFromExports,
	type ExportsDiscoveryOptions
} from '#lib/exports.ts';

import { withTestDir } from './test-helpers.ts';

describe('parsePackageExports', () => {
	test('parses object conditions', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { types: './dist/index.d.ts', default: './dist/index.js' }
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries.length, 1);
			assert.strictEqual(result.entries[0]!.specifier, '.');
			assert.ok(!result.entries[0]!.isPattern);
			assert.strictEqual(result.entries[0]!.conditions.types, './dist/index.d.ts');
			assert.strictEqual(result.entries[0]!.conditions.default, './dist/index.js');
		});
	});

	test('parses wildcard patterns', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' }
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries.length, 1);
			assert.ok(result.entries[0]!.isPattern);
		});
	});

	test('skips ./package.json entry', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./package.json': './package.json',
						'.': { default: './dist/index.js' }
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries.length, 1);
			assert.strictEqual(result.entries[0]!.specifier, '.');
		});
	});

	test('null exclusions land in blocked, not entries', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { default: './dist/index.js' },
						'./internal': null,
						'./internal/*': null,
						// conditions objects with no usable target block like a
						// literal null — Node resolves nothing for them
						'./all-null/*': { default: null },
						'./empty/*': {}
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries.length, 1);
			assert.deepStrictEqual(result.blocked, [
				'./internal',
				'./internal/*',
				'./all-null/*',
				'./empty/*'
			]);
		});
	});

	test('fallback arrays take the first usable element', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./direct.js': ['./dist/direct.js'],
						'./conditional.js': [{ default: './dist/conditional.js' }, './dist/fallback.js'],
						'./null-first.js': [null, './dist/second.js'],
						// no usable element — blocks like an all-null conditions object
						'./dead.js': [null],
						'./empty.js': []
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.deepStrictEqual(
				result.entries.map((e) => [e.specifier, e.conditions.default]),
				[
					['./direct.js', './dist/direct.js'],
					['./conditional.js', './dist/conditional.js'],
					['./null-first.js', './dist/second.js']
				]
			);
			assert.deepStrictEqual(result.blocked, ['./dead.js', './empty.js']);
		});
	});

	test('returns hasExports: false when no exports field', async () => {
		await withTestDir(async (dir) => {
			await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'test' }));

			const result = await parsePackageExports(dir);
			assert.ok(!result.hasExports);
			assert.strictEqual(result.entries.length, 0);
		});
	});

	test('returns hasExports: false when no package.json', async () => {
		await withTestDir(async (dir) => {
			const result = await parsePackageExports(dir);
			assert.ok(!result.hasExports);
		});
	});

	test('returns hasExports: false for a package.json that is only `null`', async () => {
		await withTestDir(async (dir) => {
			await writeFile(join(dir, 'package.json'), 'null');
			assert.deepStrictEqual(await parsePackageExports(dir), {
				entries: [],
				blocked: [],
				hasExports: false
			});
		});
	});

	test('parses string export value', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': './dist/index.js'
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries[0]!.conditions.default, './dist/index.js');
		});
	});

	test('a string, an array, or bare conditions are the `.` entry, as in Node', async () => {
		const parse = async (exports: unknown) => {
			let result: Awaited<ReturnType<typeof parsePackageExports>> | undefined;
			await withTestDir(async (dir) => {
				await writeFile(join(dir, 'package.json'), JSON.stringify({ exports }));
				result = await parsePackageExports(dir);
			});
			assert.ok(result);
			return result;
		};
		for (const exports of [
			'./dist/index.js',
			['./dist/index.js'],
			{ types: './dist/index.d.ts', default: './dist/index.js' }
		]) {
			const result = await parse(exports);
			assert.deepStrictEqual(result, await parse({ '.': exports }));
			assert.ok(result.hasExports);
			assert.deepStrictEqual(
				result.entries.map((e) => [e.specifier, e.conditions.default]),
				[['.', './dist/index.js']]
			);
		}
	});

	test('a `.cjs` or `.d.cts` target never replaces another', async () => {
		await withTestDir(async (dir) => {
			const esm = { types: './dist/a.d.ts', default: './dist/a.js' };
			const cjs = { types: './dist/a.d.cts', default: './dist/a.cjs' };
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./a.js': { import: esm, require: cjs },
						'./b.js': { require: cjs, import: esm },
						'./c.js': { require: cjs }
					}
				})
			);

			const { entries } = await parsePackageExports(dir);
			assert.deepStrictEqual(
				entries.map((e) => ({ ...e.conditions })),
				[esm, esm, cjs]
			);
		});
	});

	test('parses mixed concrete and wildcard entries', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./package.json': './package.json',
						'.': { types: './dist/index.d.ts', default: './dist/index.js' },
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' }
					}
				})
			);

			const result = await parsePackageExports(dir);
			assert.ok(result.hasExports);
			assert.strictEqual(result.entries.length, 2);
			assert.ok(!result.entries[0]!.isPattern); // "."
			assert.ok(result.entries[1]!.isPattern); // "./*.js"
		});
	});
});

describe('mapDistToSource', () => {
	const defaults = { distDir: 'dist', sourceDir: 'src/lib' };

	test('maps .js to .ts for default condition', () => {
		const result = mapDistToSource('./dist/index.js', 'default', defaults);
		assert.strictEqual(result, 'src/lib/index.ts');
	});

	test('maps .mjs to .mts', () => {
		const result = mapDistToSource('./dist/utils/helpers.mjs', 'default', defaults);
		assert.strictEqual(result, 'src/lib/utils/helpers.mts');
	});

	test('maps nested .js to .ts', () => {
		const result = mapDistToSource('./dist/utils/helpers.js', 'default', defaults);
		assert.strictEqual(result, 'src/lib/utils/helpers.ts');
	});

	test('keeps .svelte for svelte condition', () => {
		const result = mapDistToSource('./dist/Button.svelte', 'svelte', defaults);
		assert.strictEqual(result, 'src/lib/Button.svelte');
	});

	test('maps .js to .ts for svelte condition', () => {
		const result = mapDistToSource('./dist/index.js', 'svelte', defaults);
		assert.strictEqual(result, 'src/lib/index.ts');
	});

	test('keeps .css extension', () => {
		const result = mapDistToSource('./dist/theme.css', 'default', defaults);
		assert.strictEqual(result, 'src/lib/theme.css');
	});

	test('returns null for types condition', () => {
		const result = mapDistToSource('./dist/index.d.ts', 'types', defaults);
		assert.isNull(result);
	});

	test('maps .json files to source', () => {
		const result = mapDistToSource('./dist/data.json', 'default', defaults);
		assert.strictEqual(result, 'src/lib/data.json');
	});

	test('maps .js to .ts for import condition', () => {
		const result = mapDistToSource('./dist/index.js', 'import', defaults);
		assert.strictEqual(result, 'src/lib/index.ts');
	});

	test('maps .js to .ts for require condition', () => {
		const result = mapDistToSource('./dist/index.js', 'require', defaults);
		assert.strictEqual(result, 'src/lib/index.ts');
	});

	test('returns null when path does not start with dist dir', () => {
		const result = mapDistToSource('./other/index.js', 'default', defaults);
		assert.isNull(result);
	});

	test('maps wildcard .js to .ts', () => {
		const result = mapDistToSource('./dist/*.js', 'default', defaults);
		assert.strictEqual(result, 'src/lib/*.ts');
	});

	test('respects custom dist and source dirs', () => {
		const custom = { distDir: 'build', sourceDir: 'src' };
		const result = mapDistToSource('./build/index.js', 'default', custom);
		assert.strictEqual(result, 'src/index.ts');
	});

	test('produces project-relative paths when sourceDir is empty', () => {
		// Empty `sourceDir` is the no-common-prefix sourcePaths contract
		// (`getSourceRoot` returns `''`). The result must be a relative path
		// (no leading slash) so downstream `resolve(projectRoot, ...)` produces
		// `projectRoot/foo.ts` rather than treating `/foo.ts` as absolute.
		const empty = { distDir: 'dist', sourceDir: '' };
		assert.strictEqual(mapDistToSource('./dist/lib/a.js', 'default', empty), 'lib/a.ts');
		assert.strictEqual(mapDistToSource('./dist/index.js', 'default', empty), 'index.ts');
		assert.strictEqual(mapDistToSource('./dist/*.js', 'default', empty), '*.ts');
	});
});

describe('condition priority via mapDistToSource', () => {
	test('svelte condition wins over default', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/Button.svelte'), '<div>A</div>');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./Button.svelte': {
							svelte: './dist/Button.svelte',
							default: './dist/Button.js'
						}
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			// svelte condition selected → maps to .svelte, not .ts
			assert.ok(files[0]!.id.endsWith('Button.svelte'));
		});
	});

	test('default condition wins over import', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/index.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': {
							types: './dist/index.d.ts',
							import: './dist/index.mjs',
							default: './dist/index.js'
						}
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			// default condition selected over import
			assert.ok(files[0]!.id.endsWith('index.ts'));
		});
	});

	test('import condition wins over require', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/index.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': {
							types: './dist/index.d.ts',
							import: './dist/index.js',
							require: './dist/index.cjs'
						}
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			// import condition selected over require
			assert.ok(files[0]!.id.endsWith('index.ts'));
		});
	});
});

/**
 * Write `files` plus a package.json carrying `exports`, run discovery, and
 * return the discovered ids dir-relative and sorted.
 */
const discoverWith = async (
	files: Record<string, string>,
	exports: unknown,
	options?: Partial<ExportsDiscoveryOptions>
): Promise<Array<string>> => {
	let discovered: Array<string> = [];
	await withTestDir(async (dir) => {
		for (const [relPath, content] of Object.entries(files)) {
			const absPath = join(dir, relPath);
			await mkdir(join(absPath, '..'), { recursive: true });
			await writeFile(absPath, content);
		}
		await writeFile(join(dir, 'package.json'), JSON.stringify({ exports }));
		const result = await discoverFromExports({ projectRoot: dir, ...options });
		assert.ok(result.files);
		discovered = result.files.map((f) => f.id.slice(dir.length + 1)).sort();
	});
	return discovered;
};

describe('discoverFromExports', () => {
	test('finds the source of a package whose `.js` is CommonJS and whose `.mjs` is ESM', async () => {
		assert.deepStrictEqual(
			await discoverWith(
				{ 'src/lib/index.ts': '' },
				{
					'.': {
						import: { types: './dist/index.d.mts', default: './dist/index.mjs' },
						require: { types: './dist/index.d.ts', default: './dist/index.js' }
					}
				}
			),
			['src/lib/index.ts']
		);
	});

	test('discovers concrete exports', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/index.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { types: './dist/index.d.ts', default: './dist/index.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('src/lib/index.ts'));
			assert.strictEqual(files[0]!.content, 'export const a = 1;');
		});
	});

	test('discovers source files at project root when sourceDir is empty', async () => {
		// Mirrors the no-common-prefix sourcePaths case (e.g. ['lib', 'utils']):
		// `getSourceRoot` returns `''` and discovery must still find sources.
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'lib'), { recursive: true });
			await mkdir(join(dir, 'utils'), { recursive: true });
			await writeFile(join(dir, 'lib/a.ts'), 'export const a = 1;');
			await writeFile(join(dir, 'utils/b.ts'), 'export const b = 2;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./a': { default: './dist/lib/a.js' },
						'./b': { default: './dist/utils/b.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir, sourceDir: '' });
			assert.ok(files);
			assert.strictEqual(files.length, 2);
			const paths = files.map((f) => f.id).sort();
			assert.ok(paths[0]!.endsWith('lib/a.ts'));
			assert.ok(paths[1]!.endsWith('utils/b.ts'));
		});
	});

	test('discovers wildcard exports', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/a.ts'), 'export const a = 1;');
			await writeFile(join(dir, 'src/lib/b.ts'), 'export const b = 2;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 2);
			const paths = files.map((f) => f.id).sort();
			assert.ok(paths[0]!.endsWith('src/lib/a.ts'));
			assert.ok(paths[1]!.endsWith('src/lib/b.ts'));
		});
	});

	test('discovers wildcard exports in nested directories', async () => {
		// A package.json `exports` wildcard (`./*.js`) matches subpaths including
		// `/` — `@scope/pkg/auth/session.js` resolves through it — so discovery
		// must recurse into subdirectories, not just the top-level source dir.
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib/auth'), { recursive: true });
			await mkdir(join(dir, 'src/lib/db/deep'), { recursive: true });
			await writeFile(join(dir, 'src/lib/root.ts'), 'export const r = 0;');
			await writeFile(join(dir, 'src/lib/auth/session.ts'), 'export const s = 1;');
			await writeFile(join(dir, 'src/lib/auth/Login.svelte'), '<div>login</div>');
			await writeFile(join(dir, 'src/lib/db/deep/nested.ts'), 'export const n = 2;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' },
						'./*.svelte': { svelte: './dist/*.svelte', default: './dist/*.svelte' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			const paths = files.map((f) => f.id).sort();
			assert.strictEqual(files.length, 4);
			assert.ok(paths.some((p) => p.endsWith('src/lib/root.ts')));
			assert.ok(paths.some((p) => p.endsWith('src/lib/auth/session.ts')));
			assert.ok(paths.some((p) => p.endsWith('src/lib/auth/Login.svelte')));
			assert.ok(paths.some((p) => p.endsWith('src/lib/db/deep/nested.ts')));
		});
	});

	describe('null-target blocking (Node best-match semantics)', () => {
		test('a null wildcard key blocks the subpaths broader wildcards would expose', async () => {
			// The `src/lib/internal/` convention's exports shape: generic
			// wildcards plus `"./internal/*": null`. Node refuses to resolve
			// `pkg/internal/x.js`, so discovery must not find the file either —
			// at every depth, since the exports `*` crosses `/`.
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/public.ts': 'export const p = 1;',
						'src/lib/internal/secret.ts': 'export const s = 2;',
						'src/lib/internal/deep/nested.ts': 'export const n = 3;'
					},
					{
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' },
						'./*.ts': { types: './dist/*.d.ts', default: './dist/*.js' },
						'./internal/*': null
					}
				),
				['src/lib/public.ts']
			);
		});

		test('a nested-directory null key blocks its subtree', async () => {
			// gro emits one null key per internal directory at any depth
			// (exports keys allow a single `*`, so any-depth needs one key each).
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/public.ts': 'export const p = 1;',
						'src/lib/domain/internal/secret.ts': 'export const s = 2;'
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./domain/internal/*': null
					}
				),
				['src/lib/public.ts']
			);
		});

		test('a null wildcard key blocks Svelte components under it', async () => {
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/Public.svelte': '<div>public</div>',
						'src/lib/internal/Secret.svelte': '<div>secret</div>'
					},
					{
						'./*.svelte': { svelte: './dist/*.svelte', default: './dist/*.svelte' },
						'./internal/*': null
					}
				),
				['src/lib/Public.svelte']
			);
		});

		test('a null exact key blocks a single wildcard-discovered file', async () => {
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/a.ts': 'export const a = 1;',
						'src/lib/secret.ts': 'export const s = 2;'
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./secret.js': null
					}
				),
				['src/lib/a.ts']
			);
		});

		test('a more specific positive key beats a broader null key', async () => {
			// PATTERN_KEY_COMPARE: `./pub/*.js` has the longer static base, so it
			// wins over the null `./*.js` for pub files — they stay exported and
			// discovered even though the null key also matches them.
			assert.deepStrictEqual(
				await discoverWith(
					{ 'src/lib/pub/a.ts': 'export const a = 1;' },
					{
						'./pub/*.js': { default: './dist/pub/*.js' },
						'./*.js': null
					}
				),
				['src/lib/pub/a.ts']
			);
		});

		test('a concrete positive entry is never blocked — exact keys win in Node', async () => {
			assert.deepStrictEqual(
				await discoverWith(
					{ 'src/lib/internal/escape.ts': 'export const e = 1;' },
					{
						'./internal/escape.js': { default: './dist/internal/escape.js' },
						'./internal/*': null
					}
				),
				['src/lib/internal/escape.ts']
			);
		});

		test('a null key with a trailer blocks via the equal-base longer-key tie-break', async () => {
			// `./*.gen.js` and `./*.js` share the base `./`; PATTERN_KEY_COMPARE
			// breaks the tie to the longer key, so the null `./*.gen.js` wins for
			// `./b.gen.js` (trailer-matched) while `./a.js` only matches the
			// positive key and stays discovered.
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/a.ts': 'export const a = 1;',
						'src/lib/b.gen.ts': 'export const b = 2;'
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./*.gen.js': null
					}
				),
				['src/lib/a.ts']
			);
		});

		test('a fallback-array exact key is a positive key — a broader null wildcard cannot block it', async () => {
			// Node resolves `./internal/escape.js` via the exact array key, so
			// the file is exported and must stay discovered. Treating the array
			// as unparseable would leave the key out of the checker entirely and
			// let the blocked `./internal/*` out-match it — failing closed
			// against the fail-open intent.
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/public.ts': 'export const p = 1;',
						'src/lib/internal/escape.ts': 'export const e = 1;'
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./internal/escape.js': ['./dist/internal/escape.js'],
						'./internal/*': null
					}
				),
				['src/lib/internal/escape.ts', 'src/lib/public.ts']
			);
		});

		test('the allowlist shape: null wildcard default, array-valued concrete keys', async () => {
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/api.ts': 'export const a = 1;',
						'src/lib/hidden.ts': 'export const h = 2;'
					},
					{
						'./*.js': null,
						'./api.js': ['./dist/api.js']
					}
				),
				['src/lib/api.ts']
			);
		});

		test('an all-null conditions object blocks like a literal null', async () => {
			// `{"default": null}` resolves nothing in Node — same outcome as a
			// literal null target, so it blocks rather than silently failing open.
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/public.ts': 'export const p = 1;',
						'src/lib/internal/secret.ts': 'export const s = 2;'
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./internal/*': { default: null }
					}
				),
				['src/lib/public.ts']
			);
		});
	});

	test('baseline: a concrete export mapping into node_modules or a dot-dir is skipped', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib/node_modules'), { recursive: true });
			await mkdir(join(dir, 'src/lib/.gen'), { recursive: true });
			await writeFile(join(dir, 'src/lib/index.ts'), 'export const a = 1;');
			await writeFile(join(dir, 'src/lib/node_modules/x.ts'), 'export const x = 1;');
			await writeFile(join(dir, 'src/lib/.gen/y.ts'), 'export const y = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { default: './dist/index.js' },
						'./x': { default: './dist/node_modules/x.js' },
						'./y': { default: './dist/.gen/y.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('src/lib/index.ts'));
		});
	});

	test('baseline: wildcard expansion skips node_modules inside the source dir', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib/node_modules'), { recursive: true });
			await writeFile(join(dir, 'src/lib/a.ts'), 'export const a = 1;');
			await writeFile(join(dir, 'src/lib/node_modules/x.ts'), 'export const x = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: { './*.js': { default: './dist/*.js' } }
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('src/lib/a.ts'));
		});
	});

	test('baseline: a dot-dir sourceDir still discovers — ignores anchor below it', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, '.hidden/src/node_modules'), { recursive: true });
			await writeFile(join(dir, '.hidden/src/h.ts'), 'export const h = 1;');
			await writeFile(join(dir, '.hidden/src/node_modules/n.ts'), 'export const n = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: { './*.js': { default: './dist/*.js' } }
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir, sourceDir: '.hidden/src' });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('.hidden/src/h.ts'));
		});
	});

	test('honors exclude for nested wildcard matches', async () => {
		// Recursive wildcard expansion means `exclude` now governs nested files
		// that a non-recursive `src/lib/*.ts` glob never reached. A co-located
		// test file (or any excluded subtree) must still be dropped.
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib/auth'), { recursive: true });
			await writeFile(join(dir, 'src/lib/auth/session.ts'), 'export const s = 1;');
			await writeFile(join(dir, 'src/lib/auth/session.test.ts'), 'export const t = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: { './*.js': { types: './dist/*.d.ts', default: './dist/*.js' } }
				})
			);

			const { files } = await discoverFromExports({
				projectRoot: dir,
				exclude: ['**/*.test.ts']
			});
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('src/lib/auth/session.ts'));
		});
	});

	test('bare-root wildcard (empty sourceDir) does not recurse into subdirectories', async () => {
		// Guard the deliberate non-widening: an empty `sourceDir` maps `./dist/*.js`
		// to a bare `*.ts`. Widening that to a project-root `**` would rake in
		// `node_modules`/`dist`, so it must stay a single-segment match. Only the
		// root-level file is found; the nested one is not.
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'nested'), { recursive: true });
			await writeFile(join(dir, 'root.ts'), 'export const r = 0;');
			await writeFile(join(dir, 'nested/deep.ts'), 'export const d = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: { './*.js': { types: './dist/*.d.ts', default: './dist/*.js' } }
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir, sourceDir: '' });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
			assert.ok(files[0]!.id.endsWith('root.ts'));
			assert.ok(!files.some((f) => f.id.endsWith('deep.ts')));
		});
	});

	test('a string `exports` finds its source', async () => {
		assert.deepStrictEqual(
			await discoverWith({ 'src/lib/index.ts': '', 'src/lib/other.ts': '' }, './dist/index.js'),
			['src/lib/index.ts']
		);
	});

	test('a `svelte` condition that names a built .js finds its TypeScript source', async () => {
		assert.deepStrictEqual(
			await discoverWith(
				{ 'src/lib/index.ts': '', 'src/lib/a.ts': '', 'src/lib/plain.js': '' },
				{
					'.': { types: './dist/index.d.ts', svelte: './dist/index.js' },
					'./a': { svelte: './dist/a.js', default: './dist/a.js' },
					'./plain': { svelte: './dist/plain.js' }
				}
			),
			['src/lib/a.ts', 'src/lib/index.ts', 'src/lib/plain.js']
		);
	});

	test('nested `import` and `require` conditions find the source of the `import` one', async () => {
		assert.deepStrictEqual(
			await discoverWith(
				{ 'src/lib/index.ts': '' },
				{
					'.': {
						import: { types: './dist/index.d.ts', default: './dist/index.js' },
						require: { types: './dist/index.d.cts', default: './dist/index.cjs' }
					}
				}
			),
			['src/lib/index.ts']
		);
	});

	test('a `.cjs` target is passed over while another is left', async () => {
		const files = { 'src/lib/index.ts': '' };
		for (const conditions of [
			{ import: './dist/index.js', require: { default: './dist/index.cjs' } },
			{ import: './dist/index.js', default: './dist/index.cjs' },
			{ default: './dist/index.cjs', node: './dist/index.js' },
			// a versioned `types` target is no source either
			{
				'types@>=5': './dist/index.d.ts',
				default: './dist/index.cjs',
				node: './dist/index.js'
			}
		]) {
			assert.deepStrictEqual(await discoverWith(files, { '.': conditions }), ['src/lib/index.ts']);
		}
		// a `types` target is never the one left
		assert.deepStrictEqual(
			await discoverWith(files, { '.': { types: './dist/index.js', default: './dist/index.cjs' } }),
			[]
		);
	});

	test('a wildcard after part of a name crosses directories', async () => {
		const files = {
			'src/lib/icon-a.ts': '',
			'src/lib/icon-b/c.ts': '',
			'src/lib/icon-b/d/e.ts': '',
			'src/lib/icon-b/node_modules/f.ts': '',
			'src/lib/other/icon-g.ts': '',
			'src/lib/icon-secret/h.ts': ''
		};
		assert.deepStrictEqual(
			await discoverWith(files, {
				'./icon-*.js': './dist/icon-*.js',
				'./icon-secret/*': null
			}),
			['src/lib/icon-a.ts', 'src/lib/icon-b/c.ts', 'src/lib/icon-b/d/e.ts']
		);
		// at the project root it stays in one directory, as `*.ts` does there
		assert.deepStrictEqual(
			await discoverWith(
				{ 'da.ts': '', 'dist/db.ts': '' },
				{ './d*.js': './dist/d*.js' },
				{ sourceDir: '' }
			),
			['da.ts']
		);
	});

	test('takes `distDir` and `sourceDir` in any form that `sourceRoot` accepts', async () => {
		const files = {
			'src/lib/index.ts': '',
			'src/lib/x/a.ts': '',
			'src/lib/x/a.test.ts': '',
			'src/lib/internal/b.ts': ''
		};
		const exports = {
			'.': './build/index.js',
			'./t': './build/x/a.test.js',
			'./*.js': './build/*.js',
			'./internal/*': null
		};
		for (const [distDir, sourceDir] of [
			['./build', './src/lib'],
			['build/', 'src/lib/'],
			['./x/../build/', './src/x/../lib']
		]) {
			assert.deepStrictEqual(
				await discoverWith(files, exports, { distDir, sourceDir, exclude: ['**/*.test.ts'] }),
				['src/lib/index.ts', 'src/lib/x/a.ts'],
				`${distDir} ${sourceDir}`
			);
		}
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/index.ts'), '');
			await writeFile(join(dir, 'package.json'), JSON.stringify({ exports }));
			const { files } = await discoverFromExports({
				projectRoot: dir,
				distDir: join(dir, 'build'),
				sourceDir: join(dir, 'src/lib')
			});
			assert.deepStrictEqual(
				files?.map((f) => f.id),
				[join(dir, 'src/lib/index.ts')]
			);
		});
	});

	test('a source directory with glob characters in its name is matched literally', async () => {
		assert.deepStrictEqual(
			await discoverWith(
				{ 'src/(app)/a.ts': '', 'src/(app)/node_modules/b.ts': '' },
				{ './*.js': './dist/*.js' },
				{ sourceDir: 'src/(app)' }
			),
			['src/(app)/a.ts']
		);
	});

	test('deduplicates across .js and .ts patterns', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/a.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' },
						'./*.ts': { types: './dist/*.d.ts', default: './dist/*.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
		});
	});

	describe('source extensions', () => {
		test('a concrete .js entry falls back through .tsx, .js, and .jsx, in that order', async () => {
			const entry = { '.': { types: './dist/index.d.ts', default: './dist/index.js' } };
			assert.deepStrictEqual(
				await discoverWith({ 'src/lib/index.tsx': '', 'src/lib/index.js': '' }, entry),
				['src/lib/index.tsx']
			);
			assert.deepStrictEqual(
				await discoverWith({ 'src/lib/index.js': '', 'src/lib/index.jsx': '' }, entry),
				['src/lib/index.js']
			);
			assert.deepStrictEqual(await discoverWith({ 'src/lib/index.jsx': '' }, entry), [
				'src/lib/index.jsx'
			]);
			// the mapped .ts wins over every fallback
			assert.deepStrictEqual(
				await discoverWith({ 'src/lib/index.ts': '', 'src/lib/index.tsx': '' }, entry),
				['src/lib/index.ts']
			);
		});

		test('an excluded source gives way to the next extension, as for a wildcard', async () => {
			const files = { 'src/lib/a.js': '', 'src/lib/b.ts': '', 'src/lib/b.js': '' };
			const options = { exclude: ['**/*.ts'] };
			const expected = ['src/lib/a.js', 'src/lib/b.js'];
			assert.deepStrictEqual(
				await discoverWith(files, { './a.js': './dist/a.js', './b.js': './dist/b.js' }, options),
				expected
			);
			assert.deepStrictEqual(
				await discoverWith(files, { './*.js': './dist/*.js' }, options),
				expected
			);
		});

		test('a concrete .mjs entry maps to .mts, falling back to .mjs', async () => {
			const entry = { '.': { types: './dist/index.d.mts', default: './dist/index.mjs' } };
			assert.deepStrictEqual(
				await discoverWith({ 'src/lib/index.mts': '', 'src/lib/index.ts': '' }, entry),
				['src/lib/index.mts']
			);
			assert.deepStrictEqual(
				await discoverWith({ 'src/lib/index.mjs': '', 'src/lib/index.js': '' }, entry),
				['src/lib/index.mjs']
			);
		});

		test('a .js wildcard matches .tsx and .jsx sources, a .mjs one .mts and .mjs', async () => {
			const files = {
				'src/lib/a.ts': '',
				'src/lib/b.tsx': '',
				'src/lib/c.js': '',
				'src/lib/d.jsx': '',
				'src/lib/e.mts': '',
				'src/lib/f.mjs': ''
			};
			assert.deepStrictEqual(
				await discoverWith(files, {
					'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' }
				}),
				['src/lib/a.ts', 'src/lib/b.tsx', 'src/lib/c.js', 'src/lib/d.jsx']
			);
			assert.deepStrictEqual(
				await discoverWith(files, {
					'./*.mjs': { types: './dist/*.d.mts', default: './dist/*.mjs' }
				}),
				['src/lib/e.mts', 'src/lib/f.mjs']
			);
		});

		test('a null key blocks .tsx and .mts sources under it', async () => {
			assert.deepStrictEqual(
				await discoverWith(
					{
						'src/lib/a.tsx': '',
						'src/lib/b.mts': '',
						'src/lib/internal/c.tsx': '',
						'src/lib/internal/d.mts': ''
					},
					{
						'./*.js': { default: './dist/*.js' },
						'./*.mjs': { default: './dist/*.mjs' },
						'./internal/*': null
					}
				),
				['src/lib/a.tsx', 'src/lib/b.mts']
			);
		});
	});

	test('discovers Svelte files from wildcard', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(join(dir, 'src/lib/A.svelte'), '<div>A</div>');
			await writeFile(join(dir, 'src/lib/a.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'./*.js': { types: './dist/*.d.ts', default: './dist/*.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.ok(files);
			// Should find both .ts and .svelte files
			assert.strictEqual(files.length, 2);
			const paths = files.map((f) => f.id).sort();
			assert.ok(paths.some((p) => p.endsWith('.svelte')));
			assert.ok(paths.some((p) => p.endsWith('.ts')));
		});
	});

	test('returns null when no package.json', async () => {
		await withTestDir(async (dir) => {
			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.isNull(files);
		});
	});

	test('returns null when no exports field', async () => {
		await withTestDir(async (dir) => {
			await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'test' }));
			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.isNull(files);
		});
	});

	test('a target that names a directory has no source file', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src/lib/utils'), { recursive: true });
			await writeFile(join(dir, 'src/lib/utils/a.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({ exports: { './utils': './dist/utils' } })
			);
			assert.deepEqual(await discoverFromExports({ projectRoot: dir }), {
				files: [],
				diagnostics: []
			});
		});
	});

	test('returns empty array when no source files match', async () => {
		await withTestDir(async (dir) => {
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { default: './dist/index.js' }
					}
				})
			);
			// No src/lib/index.ts exists
			const { files } = await discoverFromExports({ projectRoot: dir });
			assert.isNotNull(files);
			assert.deepEqual(files, []);
		});
	});

	test('respects custom sourceDir', async () => {
		await withTestDir(async (dir) => {
			await mkdir(join(dir, 'src'), { recursive: true });
			await writeFile(join(dir, 'src/index.ts'), 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { default: './dist/index.js' }
					}
				})
			);

			const { files } = await discoverFromExports({ projectRoot: dir, sourceDir: 'src' });
			assert.ok(files);
			assert.strictEqual(files.length, 1);
		});
	});

	test('returns error diagnostics for unreadable files', async () => {
		await withTestDir(async (dir) => {
			const sourceFile = join(dir, 'src/lib/index.ts');
			await mkdir(join(dir, 'src/lib'), { recursive: true });
			await writeFile(sourceFile, 'export const a = 1;');
			await writeFile(
				join(dir, 'package.json'),
				JSON.stringify({
					exports: {
						'.': { default: './dist/index.js' },
						'./util': { default: './dist/util.js' }
					}
				})
			);
			// Second file so files is not null
			await writeFile(join(dir, 'src/lib/util.ts'), 'export const b = 2;');

			// Remove read permission — file exists but readFile() fails
			await chmod(sourceFile, 0o111);

			try {
				const { files, diagnostics } = await discoverFromExports({ projectRoot: dir });

				// Only the readable file should be returned
				assert.ok(files);
				assert.strictEqual(files.length, 1);

				// Diagnostics should contain an error for the unreadable file
				assert.strictEqual(diagnostics.length, 1);
				assert.strictEqual(diagnostics[0]!.kind, 'module_unreadable');
				assert.strictEqual(diagnostics[0]!.severity, 'error');
			} finally {
				await chmod(sourceFile, 0o644).catch(() => undefined);
			}
		});
	});
});
