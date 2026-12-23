/**
 * Tests for how a session resolves imports, in `ModuleJson.dependencies` and in the types the
 * checker reads. The two resolve separately, and each has to find what the session holds:
 *
 * - a component or a stylesheet by any specifier that names it
 * - the current content of a file, whatever its type and whatever was deleted before
 * - a file that arrives after its importer
 */

import { test, assert, describe } from 'vitest';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
	createAnalysisSession,
	type AnalysisSession,
	type AnalysisSessionOptions
} from '#lib/session.ts';
import { createSourceOptions, type ModuleSourceOptions } from '#lib/source-config.ts';
import { getDefaultAnalyzer } from '#lib/source.ts';
import type { AnalyzeResultJson } from '#lib/analyze-core.ts';

import {
	assertHasDeclaration,
	findModule,
	TEST_TSCONFIG_COMPILER_OPTIONS,
	withTestProject
} from './test-helpers.ts';

/** Runs `fn` with an empty session over a project that has `files` on disk. */
const withSession = (
	files: Record<string, string>,
	fn: (session: AnalysisSession, projectRoot: string) => Promise<void>,
	options?: Omit<AnalysisSessionOptions, 'sourceOptions'>,
	sourceOverrides?: Partial<ModuleSourceOptions>
): Promise<void> =>
	withTestProject(files, async (projectRoot) => {
		const session = createAnalysisSession({
			...options,
			sourceOptions: createSourceOptions(projectRoot, sourceOverrides)
		});
		try {
			await fn(session, projectRoot);
		} finally {
			session.dispose();
		}
	});

const typeOf = (result: AnalyzeResultJson, path: string, name: string): string | undefined =>
	assertHasDeclaration(findModule(result.modules, path), name).typeSignature;

const dependenciesOf = (result: AnalyzeResultJson, path: string): ReadonlyArray<string> =>
	findModule(result.modules, path).dependencies;

const COUNTER = '<script module lang="ts">\n\texport const count = 1 as const;\n</script>\n';

/**
 * Maps `$lib` with `paths` and `#lib` with package.json `imports`. `$ui` and `#ui` do the same and
 * add `.svelte`.
 */
const ALIAS_CONFIG = {
	'tsconfig.json': JSON.stringify({
		compilerOptions: {
			...TEST_TSCONFIG_COMPILER_OPTIONS,
			paths: { '$lib/*': ['./src/lib/*'], '$ui/*': ['./src/lib/*.svelte'] }
		}
	}),
	'package.json': JSON.stringify({
		name: 'p',
		type: 'module',
		imports: { '#lib/*': './src/lib/*', '#ui/*': './src/lib/*.svelte' }
	})
};

describe('session import resolution', { timeout: 30_000 }, () => {
	describe('a component by a specifier that is not relative', () => {
		const cases: Array<[label: string, specifier: (projectRoot: string) => string]> = [
			['tsconfig paths', () => '$lib/Counter.svelte'],
			['a paths target that adds .svelte', () => '$ui/Counter'],
			['package.json imports', () => '#lib/Counter.svelte'],
			['an imports target that adds .svelte', () => '#ui/Counter'],
			['an absolute path', (projectRoot) => `${projectRoot}/src/lib/Counter.svelte`]
		];
		test.each(cases)('%s', async (_label, specifier) => {
			await withSession(ALIAS_CONFIG, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{
						id: join(dir, 'main.ts'),
						content: `import { count } from '${specifier(projectRoot)}';\nexport const c = count;\n`
					},
					{ id: join(dir, 'Counter.svelte'), content: COUNTER }
				]);
				const result = session.query();
				assert.strictEqual(typeOf(result, 'main.ts', 'c'), '1');
				assert.deepEqual(dependenciesOf(result, 'main.ts'), ['Counter.svelte']);
			});
		});

		test('one the session was not given is read from disk', async () => {
			await withSession(
				{ ...ALIAS_CONFIG, 'src/lib/internal/Counter.svelte': COUNTER },
				async (session, projectRoot) => {
					await session.setFile({
						id: join(projectRoot, 'src/lib/main.ts'),
						content:
							"import { count } from '$lib/internal/Counter.svelte';\nexport const c = count;\n"
					});
					assert.strictEqual(typeOf(session.query(), 'main.ts', 'c'), '1');
				}
			);
		});
	});

	test('a component with another extension has its types', async () => {
		await withSession(
			{},
			async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{
						id: join(dir, 'main.ts'),
						content: "import { count } from './Counter.svx';\nexport const c = count;\n"
					},
					{ id: join(dir, 'Counter.svx'), content: COUNTER }
				]);
				const result = session.query();
				assert.deepEqual(dependenciesOf(result, 'main.ts'), ['Counter.svx']);
				assert.strictEqual(typeOf(result, 'main.ts', 'c'), '1');
			},
			undefined,
			{ getAnalyzerType: (path) => (path.endsWith('.svx') ? 'svelte' : getDefaultAnalyzer(path)) }
		);
	});

	test('a component wins over a module that adds .ts to its name', async () => {
		await withSession({}, async (session, projectRoot) => {
			const dir = join(projectRoot, 'src/lib');
			await session.setFiles([
				{
					id: join(dir, 'main.ts'),
					content: "import { count } from './Counter.svelte';\nexport const c = count;\n"
				},
				{
					id: join(dir, 'state.ts'),
					content: "import { count } from './Counter.svelte.js';\nexport const c = count;\n"
				},
				{ id: join(dir, 'Counter.svelte'), content: COUNTER },
				{ id: join(dir, 'Counter.svelte.ts'), content: "export const count = 'a' as const;\n" }
			]);
			const result = session.query();
			assert.deepEqual(dependenciesOf(result, 'main.ts'), ['Counter.svelte']);
			assert.strictEqual(typeOf(result, 'main.ts', 'c'), '1');
			assert.deepEqual(dependenciesOf(result, 'state.ts'), ['Counter.svelte.ts']);
			assert.strictEqual(typeOf(result, 'state.ts', 'c'), '"a"');
		});
	});

	test('a component wins over a declaration file for it', async () => {
		await withSession({}, async (session, projectRoot) => {
			const dir = join(projectRoot, 'src/lib');
			await session.setFiles([
				{
					id: join(dir, 'main.ts'),
					content: "import { count } from './Counter.svelte';\nexport const c = count;\n"
				},
				{ id: join(dir, 'Counter.svelte'), content: COUNTER },
				{ id: join(dir, 'Counter.d.svelte.ts'), content: "export const count: 'a';\n" }
			]);
			const result = session.query();
			assert.deepEqual(dependenciesOf(result, 'main.ts'), ['Counter.svelte']);
			assert.strictEqual(typeOf(result, 'main.ts', 'c'), '1');
		});
	});

	test.each([['./main.css'], ['$lib/main.css']])(
		'a stylesheet is a dependency: %s',
		async (specifier) => {
			await withSession(ALIAS_CONFIG, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{ id: join(dir, 'main.ts'), content: `import '${specifier}';\nexport const a = 1;\n` },
					{ id: join(dir, 'main.css'), content: 'a { color: red; }\n' }
				]);
				const result = session.query();
				assert.deepEqual(dependenciesOf(result, 'main.ts'), ['main.css']);
				assert.deepEqual(findModule(result.modules, 'main.css').dependents, ['main.ts']);
			});
		}
	);

	test.each([['svg'], ['css'], ['json']])(
		'a declaration file wins over the file it declares: .%s',
		async (ext) => {
			await withSession({}, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{
						id: join(dir, 'main.ts'),
						content: `import icon from './icon.${ext}';\nexport const i = icon;\n`
					},
					{ id: join(dir, `icon.${ext}`), content: '' },
					{
						id: join(dir, `icon.d.${ext}.ts`),
						content: 'declare const icon: { a: string };\nexport default icon;\n'
					}
				]);
				const result = session.query();
				assert.deepEqual(dependenciesOf(result, 'main.ts'), [`icon.d.${ext}.ts`]);
			});
		}
	);

	const readded: Array<[label: string, name: string, before: string, after: string]> = [
		['a module', 'dep.ts', 'export const count = 1;\n', "export const count = 'a';\n"],
		[
			'a component',
			'Dep.svelte',
			'<script module lang="ts">\n\texport const count = 1;\n</script>\n',
			'<script module lang="ts">\n\texport const count = \'a\';\n</script>\n'
		]
	];
	test.each(readded)(
		'%s deleted and added back has its new types',
		async (_label, name, before, after) => {
			await withSession({}, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				const id = join(dir, name);
				const specifier = `./${name.replace(/\.ts$/, '')}`;
				await session.setFiles([
					{ id, content: before },
					{
						id: join(dir, 'main.ts'),
						content: `import { count } from '${specifier}';\nexport const c = { count };\n`
					}
				]);
				assert.strictEqual(typeOf(session.query(), 'main.ts', 'c'), '{ count: number; }');

				await session.deleteFile(id);
				await session.setFile({ id, content: after });
				assert.strictEqual(typeOf(session.query(), 'main.ts', 'c'), '{ count: string; }');
			});
		}
	);

	describe('files that TypeScript reads and the analysis does not', () => {
		test('a .d.ts types its importers and declares globals from what was set', async () => {
			await withSession(
				{ 'src/lib/env.d.ts': 'declare const VERSION: number;\n' },
				async (session, projectRoot) => {
					const dir = join(projectRoot, 'src/lib');
					await session.setFiles([
						{ id: join(dir, 'main.ts'), content: 'export const v = VERSION;\n' },
						{ id: join(dir, 'env.d.ts'), content: 'declare const VERSION: string;\n' }
					]);
					assert.strictEqual(typeOf(session.query(), 'main.ts', 'v'), 'string');

					// an edit counts too, and a delete goes back to the disk
					await session.setFile({
						id: join(dir, 'env.d.ts'),
						content: 'declare const VERSION: boolean;\n'
					});
					assert.strictEqual(typeOf(session.query(), 'main.ts', 'v'), 'boolean');
					await session.deleteFile(join(dir, 'env.d.ts'));
					assert.strictEqual(typeOf(session.query(), 'main.ts', 'v'), 'number');
				}
			);
		});

		test.each([
			['cjs', 'exports.count = Number(1);\n', 'exports.count = String(1);\n'],
			['cts', 'export const count: number = 1;\n', "export const count: string = 'a';\n"]
		])('a .%s types its importers from what was set', async (ext, onDisk, content) => {
			await withSession({ [`src/lib/dep.${ext}`]: onDisk }, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{
						id: join(dir, 'main.ts'),
						content: "import { count } from './dep.cjs';\nexport const c = { count };\n"
					},
					{ id: join(dir, `dep.${ext}`), content }
				]);
				assert.strictEqual(typeOf(session.query(), 'main.ts', 'c'), '{ count: string; }');
			});
		});

		test('a .json types its importers from what was set', async () => {
			await withSession({ 'src/lib/data.json': '{"on_disk": 1}' }, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFiles([
					{
						id: join(dir, 'main.ts'),
						content: "import data from './data.json';\nexport const d = data;\n"
					},
					{ id: join(dir, 'data.json'), content: '{"set": "a"}' }
				]);
				const result = session.query();
				assert.strictEqual(typeOf(result, 'main.ts', 'd'), '{ set: string; }');
				assert.deepEqual(dependenciesOf(result, 'main.ts'), ['data.json']);
			});
		});

		test('a .json that is only in memory types an importer set before it', async () => {
			await withSession({}, async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				await session.setFile({
					id: join(dir, 'main.ts'),
					content: "import data from './data.json';\nexport const d = data;\n"
				});
				assert.strictEqual(typeOf(session.query(), 'main.ts', 'd'), 'any');
				await session.setFile({ id: join(dir, 'data.json'), content: '{"set": "a"}' });
				assert.strictEqual(typeOf(session.query(), 'main.ts', 'd'), '{ set: string; }');
			});
		});
	});

	test('an import of a component that left the disk resolves once it is set', async () => {
		await withSession(
			{ 'src/lib/Counter.svelte': COUNTER },
			async (session, projectRoot) => {
				const dir = join(projectRoot, 'src/lib');
				const setMain = (suffix: string) =>
					session.setFile({
						id: join(dir, 'main.ts'),
						content: `import { count } from './Counter.svelte';\nexport const c = count;\n${suffix}`
					});
				await setMain('');
				// adding the importer cleared the resolver, so an edit fills its cache again
				await setMain('// 1\n');
				await rm(join(dir, 'Counter.svelte'));
				await setMain('// 2\n');
				await session.setFile({ id: join(dir, 'Counter.svelte'), content: COUNTER });
				assert.deepEqual(dependenciesOf(session.query(), 'main.ts'), ['Counter.svelte']);
			},
			{ contextClosure: false }
		);
	});

	test('an import resolves once its file is set with dependencies', async () => {
		await withSession({}, async (session, projectRoot) => {
			const dir = join(projectRoot, 'src/lib');
			await session.setFile({
				id: join(dir, 'main.ts'),
				content: "import { a } from './dep';\nexport const b = a;\n"
			});
			assert.deepEqual(dependenciesOf(session.query(), 'main.ts'), []);

			await session.setFile({
				id: join(dir, 'dep.ts'),
				content: 'export const a = 1;\n',
				dependencies: []
			});
			assert.deepEqual(dependenciesOf(session.query(), 'main.ts'), ['dep.ts']);
		});
	});
});
