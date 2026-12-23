/**
 * Tests for the output the Vite plugin keeps on disk (analysis-cache.ts,
 * vite.ts), over real projects and entries. A start that took the cache is told
 * from one that analyzed by its log: only an analysis logs the tsconfig it uses.
 *
 * These tests cover:
 * - A start that watches nothing takes the last output, the same text
 * - Every kind of change the output depends on analyzes again: a source's
 *   content, a new and a removed source, a type outside the sources, a file that
 *   appears where an import looked first, the tsconfig, an option
 * - A damaged entry, a warning, a failed analysis, and an option that is a
 *   function are never served from it
 * - A server that watches always analyzes; one that doesn't asks Vite's
 *   resolver again
 */

import { test, assert, describe } from 'vitest';
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { build, createServer, type InlineConfig, type Logger } from 'vite';

import svelteDocinfo, { type VitePluginSvelteDocinfoOptions } from '#lib/vite.ts';
import { getDefaultAnalyzer } from '#lib/source.ts';

import { TEST_TSCONFIG_COMPILER_OPTIONS, withTestProject } from './test-helpers.ts';

const FILES = {
	'package.json': '{"name":"fixture","type":"module"}',
	'src/lib/a.ts':
		"import type { Outside } from '../outside.ts';\nimport { b } from './b.js';\nexport const a = b;\nexport type A = Outside['x'];\n",
	'src/lib/b.js': 'export const b = 1;\n',
	'src/lib/C.svelte':
		'<script lang="ts">\n\tlet { n }: { n: number } = $props();\n</script>\n{n}\n',
	'src/outside.ts': 'export interface Outside { x: number }\n',
	'entry.js': "import { modules } from 'virtual:svelte-docinfo';\nexport default modules;\n"
};

interface Start {
	/** The virtual module's code. */
	code: string;
	/** Whether the start analyzed, rather than taking the cache. */
	analyzed: boolean;
	logs: Array<string>;
}

const createLogger = (logs: Array<string>): Logger => {
	const log = (message: string): void => void logs.push(message);
	return {
		info: log,
		warn: log,
		warnOnce: log,
		error: log,
		clearScreen: () => {},
		hasErrorLogged: () => false,
		hasWarned: false
	};
};

const toStart = (code: string | null | undefined, logs: Array<string>): Start => {
	assert.ok(code);
	return { code, analyzed: logs.some((l) => l.startsWith('using ')), logs };
};

const createConfig = (
	projectRoot: string,
	logs: Array<string>,
	options: VitePluginSvelteDocinfoOptions | undefined
): InlineConfig => ({
	root: projectRoot,
	configFile: false,
	customLogger: createLogger(logs),
	cacheDir: join(projectRoot, 'cache'),
	plugins: [svelteDocinfo({ discovery: 'glob', ...options })]
});

const startBuild = async (
	projectRoot: string,
	options?: VitePluginSvelteDocinfoOptions
): Promise<Start> => {
	const logs: Array<string> = [];
	let code: string | undefined;
	const config = createConfig(projectRoot, logs, options);
	config.plugins!.push({
		name: 'capture',
		transform: (text, id) => {
			if (id === '\0virtual:svelte-docinfo') code = text;
		}
	});
	await build({
		...config,
		build: { write: false, rollupOptions: { input: join(projectRoot, 'entry.js') } }
	});
	return toStart(code, logs);
};

const startServer = async (
	projectRoot: string,
	watch: null | undefined,
	options?: VitePluginSvelteDocinfoOptions,
	config?: InlineConfig
): Promise<Start> => {
	const logs: Array<string> = [];
	const server = await createServer({
		...createConfig(projectRoot, logs, options),
		...config,
		server: { middlewareMode: true, ws: false, watch },
		optimizeDeps: { noDiscovery: true }
	});
	try {
		const result = await server.environments.client.transformRequest('virtual:svelte-docinfo');
		return toStart(result?.code, logs);
	} finally {
		await server.close();
	}
};

const write = async (projectRoot: string, path: string, content: string): Promise<void> => {
	const full = join(projectRoot, path);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, content);
};

const readEntries = async (projectRoot: string): Promise<Array<string>> => {
	const dir = join(projectRoot, 'cache/svelte-docinfo');
	const names = await readdir(dir).catch(() => []);
	return names.map((name) => join(dir, name));
};

const TIMEOUT = 60_000;

describe('a start that watches nothing', () => {
	test(
		'takes the last output when nothing changed',
		async () => {
			await withTestProject(FILES, async (root) => {
				const first = await startBuild(root);
				const second = await startBuild(root);
				assert.isTrue(first.analyzed);
				assert.isFalse(second.analyzed, second.logs.join('\n'));
				assert.strictEqual(second.code, first.code);
				assert.include(first.code, 'C.svelte');
				assert.lengthOf(await readEntries(root), 1);
			});
		},
		TIMEOUT
	);

	const changes: Array<[label: string, change: (root: string) => Promise<void>, shows: boolean]> = [
		['a source changes', (r) => write(r, 'src/lib/b.js', "export const b = 'text';\n"), true],
		['a source is added', (r) => write(r, 'src/lib/d.ts', 'export const d = 1;\n'), true],
		['a source is removed', (r) => rm(join(r, 'src/lib/C.svelte')), true],
		[
			'a type outside the sources changes',
			(r) => write(r, 'src/outside.ts', 'export interface Outside { x: string }\n'),
			true
		],
		[
			// `./deep.js` looks for `deep.ts` first, which wasn't there: only the
			// recorded miss shows it, being no source and outside the tsconfig
			'a file shadows an import outside the sources',
			(r) => write(r, 'src/deep.ts', 'export type Deep = string;\n'),
			true
		],
		[
			'a missing package is installed',
			(r) => write(r, 'node_modules/absent/index.d.ts', 'export declare const absent: 1;\n'),
			true
		],
		[
			"a package's `types` moves",
			(r) => write(r, 'node_modules/dep/package.json', '{"name":"dep","types":"b.d.ts"}'),
			true
		],
		[
			'a linked package is linked elsewhere',
			async (r) => {
				await rm(join(r, 'node_modules/linked'));
				await symlink('../real_b', join(r, 'node_modules/linked'));
			},
			true
		],
		[
			'a declaration file that nothing imports appears',
			(r) => write(r, 'types/ambient.d.ts', 'declare type Ambient = 1;\n'),
			true
		],
		[
			'the tsconfig changes',
			async (r) => {
				const path = join(r, 'tsconfig.json');
				const tsconfig = JSON.parse(await readFile(path, 'utf-8'));
				tsconfig.compilerOptions.strict = !tsconfig.compilerOptions.strict;
				await writeFile(path, JSON.stringify(tsconfig));
			},
			false
		]
	];
	test.each(changes)(
		'analyzes again when %s',
		async (_label, change, shows) => {
			const files = {
				...FILES,
				'src/outside.ts':
					"import type { Deep } from './deep.js';\nexport interface Outside { x: number; deep: Deep }\n",
				'src/deep.d.ts': 'export type Deep = number;\n',
				'src/lib/h.ts': 'export const h = null as unknown as Ambient;\n',
				'src/lib/i.ts':
					"import { absent } from 'absent';\nimport { dep } from 'dep';\nimport { linked } from 'linked';\nexport const i = { absent, dep, linked };\n",
				'node_modules/dep/package.json': '{"name":"dep","types":"a.d.ts"}',
				'node_modules/dep/a.d.ts': 'export declare const dep: 1;\n',
				'node_modules/dep/b.d.ts': 'export declare const dep: 2;\n',
				'real_a/index.d.ts': 'export declare const linked: 1;\n',
				'real_b/index.d.ts': 'export declare const linked: 2;\n',
				'tsconfig.json': JSON.stringify({
					compilerOptions: TEST_TSCONFIG_COMPILER_OPTIONS,
					include: ['src/lib', 'types']
				}),
				'src/lib/e.ts':
					"import type { Outside } from '../outside.ts';\nexport const e = null as unknown as Outside['deep'];\n"
			};
			await withTestProject(files, async (root) => {
				await symlink('../real_a', join(root, 'node_modules/linked'));
				const first = await startBuild(root);
				await change(root);
				const cached = await startBuild(root);
				assert.isTrue(cached.analyzed);
				const fresh = await startBuild(root, { cache: false });
				assert.strictEqual(cached.code, fresh.code);
				if (shows) assert.notStrictEqual(cached.code, first.code);
			});
		},
		TIMEOUT
	);

	test(
		'analyzes again under another option, and keeps an output for each',
		async () => {
			await withTestProject(FILES, async (root) => {
				await startBuild(root);
				assert.isTrue((await startBuild(root, { exclude: ['**/b.js'] })).analyzed);
				assert.isFalse((await startBuild(root)).analyzed);
				assert.isFalse((await startBuild(root, { exclude: () => ['**/b.js'] })).analyzed);
			});
		},
		TIMEOUT
	);

	test(
		'analyzes again over an entry that other code wrote',
		async () => {
			await withTestProject(FILES, async (root) => {
				await startBuild(root);
				const [entry] = await readEntries(root);
				const [head, ...rest] = (await readFile(entry!, 'utf-8')).split('\n');
				const parts = JSON.parse(head!) as Array<unknown>;
				parts[1] = 'other';
				await writeFile(entry!, [JSON.stringify(parts), ...rest].join('\n'));
				assert.isTrue((await startBuild(root)).analyzed);
			});
		},
		TIMEOUT
	);

	test(
		'keeps one whole output when several start at once',
		async () => {
			await withTestProject(FILES, async (root) => {
				const starts = await Promise.all([1, 2, 3].map(() => startServer(root, null)));
				for (const { logs } of starts) {
					assert.isFalse(
						logs.some((l) => l.includes("couldn't be cached")),
						logs.join('\n')
					);
				}
				assert.lengthOf(await readEntries(root), 1);
				assert.isFalse((await startServer(root, null)).analyzed);
			});
		},
		TIMEOUT
	);

	test(
		'analyzes again over a damaged entry, and mends it',
		async () => {
			await withTestProject(FILES, async (root) => {
				const first = await startBuild(root);
				const [entry] = await readEntries(root);
				const text = await readFile(entry!, 'utf-8');
				for (const damaged of [
					text.slice(0, text.length / 2),
					text.replace('C.svelte', 'D.svelte'),
					''
				]) {
					assert.notStrictEqual(damaged, text);
					await writeFile(entry!, damaged);
					const mended = await startBuild(root);
					assert.isTrue(mended.analyzed);
					assert.strictEqual(mended.code, first.code);
					assert.isFalse((await startBuild(root)).analyzed);
				}
			});
		},
		TIMEOUT
	);

	test(
		'stores nothing for an analysis that warned, threw, or took a function',
		async () => {
			await withTestProject(
				{ ...FILES, 'src/lib/twice.ts': 'export const a = 2;\n' },
				async (root) => {
					const warned = await startBuild(root, { onDuplicates: 'warn' });
					assert.isTrue(warned.logs.some((l) => l.includes('duplicate declaration name')));
					let threw = false;
					await startBuild(root, { onDuplicates: 'throw' }).catch(() => (threw = true));
					assert.isTrue(threw);
					await startBuild(root, {
						sourceOptions: { getAnalyzerType: (path) => getDefaultAnalyzer(path) }
					});
					await startBuild(root, { rootFileNames: (roots) => roots });
					await startBuild(root, { cache: false });
					assert.deepEqual(await readEntries(root), []);
				}
			);
		},
		TIMEOUT
	);
});

describe('a server', () => {
	test(
		'takes the last output only when it watches nothing',
		async () => {
			await withTestProject(FILES, async (root) => {
				const first = await startServer(root, undefined);
				assert.isTrue(first.analyzed);
				assert.isTrue((await startServer(root, undefined)).analyzed);
				const unwatched = await startServer(root, null);
				assert.isFalse(unwatched.analyzed, unwatched.logs.join('\n'));
				assert.strictEqual(unwatched.code, first.code);
			});
		},
		TIMEOUT
	);

	test(
		"analyzes again when Vite's resolver answers otherwise",
		async () => {
			const files = {
				...FILES,
				'src/lib/f.ts': "import { b } from 'aliased';\nexport const f = b;\n",
				'src/lib/g.ts': 'export const g = 1;\n'
			};
			await withTestProject(files, async (root) => {
				const alias = (to: string): InlineConfig => ({
					resolve: { alias: { aliased: join(root, 'src/lib', to) } }
				});
				const first = await startServer(root, null, undefined, alias('b.js'));
				assert.isFalse((await startServer(root, null, undefined, alias('b.js'))).analyzed);
				const moved = await startServer(root, null, undefined, alias('g.ts'));
				assert.isTrue(moved.analyzed);
				assert.notStrictEqual(moved.code, first.code);
			});
		},
		TIMEOUT
	);
});
