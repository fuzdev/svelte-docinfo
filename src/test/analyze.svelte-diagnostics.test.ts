/**
 * Tests for diagnostic positions on Svelte modules: a published position must
 * be an original `.svelte` one, never the svelte2tsx virtual's, and absent
 * when it can't be mapped. Markup above the script makes the two coordinate
 * systems diverge, so a passing exact-line assertion proves a mapping ran.
 *
 * Two mechanisms, split by which file the diagnostic names: those emitted
 * against the virtual (`<script module>` extraction) remap in batch via
 * `remapVirtualDiagnosticPositions`, while `svelte_prop_failed` names the
 * original `.svelte` and maps at its emission site.
 */

import { test, assert, describe } from 'vitest';
import ts from 'typescript';
import { TraceMap } from '@jridgewell/trace-mapping';
import { dirname, join } from 'node:path';

import { byKind, type Diagnostic } from '#lib/diagnostics.ts';
import {
	analyzeSvelteModule,
	remapVirtualDiagnosticPositions,
	type SvelteVirtualFile
} from '#lib/svelte.ts';

import { lineOf } from './test-helpers.ts';
import {
	analyzeTestProject,
	createCachedAnalysisProgram,
	createTestSourceOptions,
	transformOrThrow
} from './test-module-helpers.ts';

describe('script-module diagnostics carry original .svelte positions', () => {
	test('unknown_param remaps to the declaration line below markup', async () => {
		const source = `<div>text</div>
<div>text</div>

<script module lang="ts">
	/**
	 * Description.
	 *
	 * @param b - Description 1
	 */
	export const fn = (a: string): string => a;
</script>
`;
		const { diagnostics } = await analyzeTestProject({ 'src/lib/Widget.svelte': source });
		const unknownParams = byKind(diagnostics, 'unknown_param');
		assert.strictEqual(unknownParams.length, 1);
		const diagnostic = unknownParams[0]!;
		assert.strictEqual(diagnostic.file, 'src/lib/Widget.svelte');
		assert.strictEqual(diagnostic.line, lineOf(source, 'export const fn'));
	});

	test('misplaced_tag on a non-primary overload remaps to the overload line', async () => {
		const source = `<p>text</p>
<p>text</p>
<p>text</p>

<script module lang="ts">
	export function fn(a: string): string;
	/**
	 * @deprecated Description 1
	 */
	export function fn(a: number): number;
	export function fn(a: string | number): string | number {
		return a;
	}
</script>
`;
		const { diagnostics } = await analyzeTestProject({ 'src/lib/Widget.svelte': source });
		const misplaced = byKind(diagnostics, 'misplaced_tag');
		assert.strictEqual(misplaced.length, 1);
		const diagnostic = misplaced[0]!;
		assert.strictEqual(diagnostic.file, 'src/lib/Widget.svelte');
		assert.strictEqual(diagnostic.line, lineOf(source, 'fn(a: number)'));
	});

	test('a diagnostic emitted against another component virtual remaps through that map', async () => {
		// The rename re-export synthesizes its alias by re-analyzing the
		// canonical in Other's virtual — that diagnostic carries Other's virtual
		// path and must remap through Other's source map, not Widget's.
		const other = `<span>text</span>
<span>text</span>

<script module lang="ts">
	/**
	 * Description.
	 *
	 * @param b - Description 1
	 */
	export const fn = (a: string): string => a;
</script>
`;
		const widget = `<script module lang="ts">
	export { fn as gn } from './Other.svelte';
</script>

<div>text</div>
`;
		const { diagnostics } = await analyzeTestProject({
			'src/lib/Other.svelte': other,
			'src/lib/Widget.svelte': widget
		});
		const unknownParams = byKind(diagnostics, 'unknown_param');
		assert.ok(unknownParams.length >= 1, 'expected unknown_param diagnostics');
		const expectedLine = lineOf(other, 'export const fn');
		for (const diagnostic of unknownParams) {
			assert.strictEqual(diagnostic.file, 'src/lib/Other.svelte');
			assert.strictEqual(diagnostic.line, expectedLine);
		}
	});

	test('TypeScript module diagnostics keep their own positions', async () => {
		const source = `/**
 * Description.
 *
 * @param b - Description 1
 */
export const fn = (a: string): string => a;
`;
		const { diagnostics } = await analyzeTestProject({ 'src/lib/a.ts': source });
		const unknownParams = byKind(diagnostics, 'unknown_param');
		assert.strictEqual(unknownParams.length, 1);
		const diagnostic = unknownParams[0]!;
		assert.strictEqual(diagnostic.file, 'src/lib/a.ts');
		assert.strictEqual(diagnostic.line, lineOf(source, 'export const fn'));
	});
});

describe('svelte_prop_failed positions', () => {
	// Markup above the script so the original line and the virtual line (where
	// svelte2tsx hoists the interface) can't coincide.
	const SOURCE = `<div>text</div>
<div>text</div>

<script lang="ts">
	interface Props {
		a: string;
	}
	let {a}: Props = $props();
</script>
`;
	// rooted in the repo so the component's own props aren't judged external
	const ID = join(process.cwd(), 'src/lib/PropProbe.svelte');

	/**
	 * A checker that throws when asked for the named prop's type, driving
	 * `extractPropsViaChecker`'s catch — the only route to the diagnostic, and
	 * one no real component reaches (all three emission sites are catch
	 * branches).
	 */
	const throwingChecker = (checker: ts.TypeChecker, propName: string): ts.TypeChecker =>
		new Proxy(checker, {
			get(target, key, receiver) {
				if (key === 'getTypeOfSymbolAtLocation') {
					return (symbol: ts.Symbol, node: ts.Node) => {
						if (symbol.name === propName) throw new Error('synthetic resolution failure');
						return target.getTypeOfSymbolAtLocation(symbol, node);
					};
				}
				const value = Reflect.get(target, key, receiver);
				return typeof value === 'function' ? value.bind(target) : value;
			}
		});

	/** Analyze `SOURCE`, optionally with every virtual position made unmappable. */
	const analyzeWithFailingProp = (unmappable: boolean): Array<Diagnostic> => {
		const sourceFile = { id: ID, content: SOURCE };
		const virtual = transformOrThrow(sourceFile);
		const program = createCachedAnalysisProgram(new Map([[virtual.virtualPath, virtual]]));
		const diagnostics: Array<Diagnostic> = [];
		analyzeSvelteModule(
			sourceFile,
			'PropProbe.svelte',
			throwingChecker(program.getTypeChecker(), 'a'),
			createTestSourceOptions(dirname(ID)),
			diagnostics,
			program,
			// a mappings-less map stands in for a node svelte2tsx synthesized:
			// present, but resolving nothing
			unmappable
				? {
						...virtual,
						sourceMap: new TraceMap({ version: 3, sources: [ID], names: [], mappings: '' })
					}
				: virtual
		);
		return byKind(diagnostics, 'svelte_prop_failed');
	};

	test('a mappable prop declaration carries the original .svelte line', () => {
		const failures = analyzeWithFailingProp(false);
		assert.strictEqual(failures.length, 1);
		assert.strictEqual(failures[0]!.line, lineOf(SOURCE, 'a: string;'));
	});

	test('an unmappable prop declaration drops line/column instead of publishing a virtual line', () => {
		const failures = analyzeWithFailingProp(true);
		assert.strictEqual(failures.length, 1);
		const diagnostic = failures[0]!;
		assert.strictEqual(diagnostic.file, ID);
		assert.strictEqual(diagnostic.line, undefined);
		assert.strictEqual(diagnostic.column, undefined);
	});
});

describe('svelte_prop_failed for a type that does not resolve', () => {
	/** `[propName, line]` of each failure, and the component's props as `name: type`. */
	const analyzeProps = async (source: string, files?: Record<string, string>) => {
		const { modules, diagnostics } = await analyzeTestProject({
			...files,
			'src/lib/Comp.svelte': source
		});
		const component = modules.find((m) => m.path === 'Comp.svelte')!.declarations[0]!;
		assert(component.kind === 'component');
		const failures = byKind(diagnostics, 'svelte_prop_failed');
		assert.strictEqual(failures.length, diagnostics.length);
		return {
			props: component.props.map(({ name, type }) => `${name}: ${type}`),
			failures: failures.map(({ propName, line }) => [propName, line])
		};
	};

	test('a prop whose own type is missing keeps its place', async () => {
		assert.deepStrictEqual(
			await analyzeProps(`<div>text1</div>
<script lang="ts">
	import type { M } from './gone.js';
	let { a }: {
		a: M;
		b?: Missing;
		c: string;
		d: any;
	} = $props();
</script>
`),
			{
				props: ['a: M', 'b: any', 'c: string', 'd: any'],
				failures: [
					['a', 5],
					['b', 6]
				]
			}
		);
		assert.deepStrictEqual(
			await analyzeProps('<script lang="ts">export let a: Missing; export let b: any;</script>'),
			{ props: ['a: Missing', 'b: any'], failures: [['a', undefined]] }
		);
	});

	test("a type that names the script's own class or enum is not reported", async () => {
		for (const [declaration, type, printed = type] of [
			['class B {x = 1}', 'B'],
			['class B<T> {x?: T}', 'B<string>'],
			['enum B {x = 1}', 'B'],
			['enum B {x = 1}', 'B.x'],
			['class C {x = 1}; type B = C', 'B', 'C']
		] as const) {
			for (const props of [`interface P {b: ${type}}`, `type P = {b: ${type}};`]) {
				assert.deepStrictEqual(
					await analyzeProps(
						`<script lang="ts">\n${declaration}\n${props}\nlet {b}: P = $props();\n</script>`
					),
					{ props: [`b: ${printed}`], failures: [] },
					`${declaration} ${props}`
				);
			}
		}
	});

	test("a missing name is reported beside the script's classes", async () => {
		assert.deepStrictEqual(
			await analyzeProps(
				'<script lang="ts">\nclass B {static x = 1}\ninterface P {b: Missing; c: Missing.B; d: B.Missing; e: B.x}\nlet {b}: P = $props();\n</script>'
			),
			{
				props: ['b: Missing', 'c: Missing.B', 'd: B.Missing', 'e: B.x'],
				failures: [
					['b', 3],
					['c', 3],
					['d', 3],
					['e', 3]
				]
			}
		);
		// the class isn't what the name means in another file
		const { diagnostics } = await analyzeTestProject({
			'src/lib/a.ts': 'export interface P {b: B}',
			'src/lib/Comp.svelte':
				'<script lang="ts">import type {P} from \'./a.js\';\nclass B {}\nlet {b}: P = $props();</script>'
		});
		assert.strictEqual(byKind(diagnostics, 'svelte_prop_failed').length, 1);
	});

	test('a props type left without props by a missing name is reported', async () => {
		for (const [declarations, type] of [
			['', "Omit<Missing, 'b'>"],
			["type P = Omit<Missing, 'b'>;", 'P'],
			['interface P extends Missing {}', 'P'],
			['interface P { a: Missing }', "Omit<P['a'], 'b'>"]
		] as const) {
			assert.deepStrictEqual(
				await analyzeProps(
					`<div>text1</div>\n<script lang="ts">\n\t${declarations}\n\tlet { a }: ${type} = $props();\n</script>\n`
				),
				{ props: [], failures: [[type, 4]] },
				declarations
			);
		}
	});

	test('a props type named through `import()` is reported as one with an import is', async () => {
		const files = {
			'src/lib/p.ts':
				"export type P = Omit<Missing, 'b'>; export interface Q extends Missing {} export interface E {}"
		};
		for (const [type, reported] of [
			["import('./p.js').P", true],
			["import('./p.js').Q", true],
			["Omit<import('./p.js').P, 'z'>", true],
			["import('./p.js').E", false]
		] as const) {
			for (const source of [
				`<script lang="ts">let props: ${type} = $props();</script>`,
				`<script>/** @type {${type}} */ let props = $props();</script>`
			]) {
				assert.deepStrictEqual(
					await analyzeProps(source, files),
					{ props: [], failures: reported ? [[type, 1]] : [] },
					source
				);
			}
		}
	});

	test('a props type without props is not, when none was lost to a missing name', async () => {
		for (const type of [
			'{}',
			'Record<string, never>',
			"Omit<{ a: string }, 'a'>",
			'any',
			'P',
			// a missing name in a member's type leaves the member in place
			'{ a: { b: Missing } } | { c: string }',
			'{ [key: string]: Missing }',
			"Omit<{ a: Missing }, 'a'>"
		]) {
			assert.deepStrictEqual(
				await analyzeProps(
					`<script lang="ts">interface P { [key: string]: P } let props: ${type} = $props();</script>`
				),
				{ props: [], failures: [] },
				type
			);
		}
		assert.deepStrictEqual(
			await analyzeProps(`<script>
	/**
	 * @typedef {Object} P
	 * @property {Missing} a
	 */
	/** @type {Omit<P, 'a'>} */
	let props = $props();
</script>`),
			{ props: [], failures: [] }
		);
	});

	test("a legacy component's missing $$Props is reported at each `export let`", async () => {
		for (const type of ['Missing', "Omit<Missing, 'b'>"]) {
			assert.deepStrictEqual(
				await analyzeProps(`<div>text1</div>
<script lang="ts">
	type $$Props = ${type};
	export let a: string;
	export let b: string;
	export const c = 1;
</script>
`),
				{
					props: [],
					failures: [
						['a', 4],
						['b', 5]
					]
				},
				type
			);
		}
	});
});

describe('script_parse_failed', () => {
	test('each script reports its first syntax error, and the component stays', async () => {
		const { modules, diagnostics } = await analyzeTestProject({
			'src/lib/Comp.svelte': `<div>text1</div>
<script module lang="ts">
	export const b = ;
</script>
<script lang="ts">
	let { a }: { a: string } = $props(;
	const c = ;
</script>
`
		});
		assert.deepStrictEqual(
			diagnostics.map(({ kind, file, line, column, message }) => [
				kind,
				file,
				line,
				column,
				message
			]),
			[
				[
					'script_parse_failed',
					'src/lib/Comp.svelte',
					3,
					19,
					'Syntax error in <script module>: Expression expected.'
				],
				[
					'script_parse_failed',
					'src/lib/Comp.svelte',
					6,
					36,
					"Syntax error in <script>: ')' expected."
				]
			]
		);
		assert.strictEqual(modules[0]!.partial, false);
		assert.deepStrictEqual(
			modules[0]!.declarations.map(({ name }) => name),
			['Comp', 'b']
		);
	});

	test('scripts that Svelte compiles report nothing', async () => {
		for (const script of [
			'<script lang="ts">const a = await [1]; await fn(); for await (const b of a) {}</script>',
			'<script>const a = await [1]; await fn(); $: b = a < 1 > (2); const r = /x/v;</script>',
			// without an import or export, as in a module
			'<script>const { a } = await { a: 1 }; const b = await [];</script>'
		]) {
			const { diagnostics } = await analyzeTestProject({ 'src/lib/Comp.svelte': script });
			assert.deepStrictEqual(diagnostics, [], script);
		}
	});
});

describe('remapVirtualDiagnosticPositions', () => {
	const VIRTUAL: SvelteVirtualFile = {
		virtualPath: '/p/src/lib/A.svelte.__svelte2tsx__.ts',
		content: '',
		sourceMap: null,
		scriptKind: ts.ScriptKind.TS
	};
	const diagnosticFor = (file: string): Diagnostic => ({
		kind: 'unknown_param',
		file,
		line: 3,
		column: 5,
		message: 'msg',
		severity: 'warning',
		paramName: 'b',
		functionName: 'fn'
	});

	test('drops unmappable virtual positions, leaves non-virtual files untouched', () => {
		// one batch call — the pass discriminates by `file` within a batch
		const virtualDiagnostic = diagnosticFor(VIRTUAL.virtualPath);
		const plainDiagnostic = diagnosticFor('/p/src/lib/a.ts');
		remapVirtualDiagnosticPositions([virtualDiagnostic, plainDiagnostic], [VIRTUAL]);
		assert.strictEqual(virtualDiagnostic.line, undefined);
		assert.strictEqual(virtualDiagnostic.column, undefined);
		assert.strictEqual(plainDiagnostic.line, 3);
		assert.strictEqual(plainDiagnostic.column, 5);
	});
});
