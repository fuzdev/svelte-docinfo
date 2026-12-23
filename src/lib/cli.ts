/**
 * The command line: reads the flags, runs `analyzeFromFiles`, and writes the result as JSON.
 *
 * The JSON goes to stdout or a file, and log messages go to stderr. The JSON leaves out empty arrays
 * and `false` values (`compactReplacer`), and `parseAnalyzeResult` restores them.
 *
 * @example
 * ```bash
 * # Analyze current project
 * svelte-docinfo
 *
 * # Analyze specific directory
 * svelte-docinfo ./packages/my-lib
 *
 * # Write to file
 * svelte-docinfo --output docs/library.json
 * ```
 *
 * @module
 */

import { Command, CommanderError, type OptionValues } from 'commander';
import { writeFile, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import picomatch from 'picomatch';

import { analyzeFromFiles } from './analyze.ts';
import type { OnDuplicates } from './analyze-core.ts';
import { DEFAULT_SOURCE_OPTIONS } from './source-config.ts';
import type { Discovery } from './discovery.ts';
import { hasErrors } from './diagnostics.ts';
import { toErrorMessage } from './error.ts';
import type { AnalysisLog } from './log.ts';
import { compactReplacer } from './declaration-helpers.ts';

/** Gathers the values of a repeatable flag, as commander's argument parser for it. */
const collect = (value: string, previous: Array<string> | undefined): Array<string> =>
	previous ? [...previous, value] : [value];

const ON_DUPLICATES_VALUES = [
	'diagnostic',
	'warn',
	'throw'
] as const satisfies ReadonlyArray<OnDuplicates>;
const isOnDuplicatesFlag = (value: string): value is OnDuplicates =>
	(ON_DUPLICATES_VALUES as ReadonlyArray<string>).includes(value);

const DISCOVERY_VALUES = ['auto', 'exports', 'glob'] as const satisfies ReadonlyArray<Discovery>;
const isDiscoveryFlag = (value: string): value is Discovery =>
	(DISCOVERY_VALUES as ReadonlyArray<string>).includes(value);

/** The parsed command-line flags. `svelte-docinfo --help` describes each one. */
export interface CliOptions {
	include?: Array<string>;
	exclude?: Array<string>;
	output?: string;
	resolveDependencies?: boolean;
	discovery?: Discovery;
	distDir?: string;
	sourceDir?: Array<string>;
	sourceRoot?: string;
	onDuplicates?: OnDuplicates;
	tsconfig?: string | false;
	only?: Array<string>;
	quiet?: boolean;
	pretty?: boolean;
}

/**
 * Run the command line. It writes to stdout and stderr, or the `--output` file, and leaves exiting
 * to the caller.
 *
 * With `DEBUG` set in the environment, an analysis that throws prints the stack too.
 *
 * @param argv - in the form of `process.argv`, whose first two entries are skipped
 * @returns the exit code: `0` for success, `--help` and `--version` included, `1` when the
 *   diagnostics have an error (the output is still written), and `2` when the command line is
 *   refused, or when the analysis or writing the file throws
 */
export const runCli = async (argv: Array<string> = process.argv): Promise<number> => {
	// Track exit code from action (commander actions don't return values)
	let exitCode = 0;

	const program = new Command();

	// Read version from package.json using URL resolution (works in both source and dist).
	// Loud throw on lookup failure — silent fallback would let a broken install
	// report `0.0.0` for `--version` indefinitely.
	const pkg = await (async () => {
		const attempted: Array<string> = [];
		for (const relativePath of ['../package.json', '../../package.json']) {
			const pkgUrl = new URL(relativePath, import.meta.url);
			attempted.push(pkgUrl.href);
			try {
				const content = await readFile(pkgUrl, 'utf-8');
				return JSON.parse(content) as { version: string };
			} catch {
				continue;
			}
		}
		throw new Error(
			`svelte-docinfo: failed to load package.json for version. Attempted: ${attempted.join(', ')}`
		);
	})();

	// Commander exits 1 on its own parse errors; throw instead so they map to 2,
	// keeping 1 for analysis errors. Its messages go through `console.error`
	// like the CLI's own errors.
	program.exitOverride();
	program.configureOutput({ writeErr: (s) => console.error(s.trimEnd()) });

	program
		.name('svelte-docinfo')
		.description('Static analysis for TypeScript and Svelte source code')
		.version(pkg.version)
		.argument('[project-root]', 'Project root directory', process.cwd())
		.option(
			'-i, --include <pattern>',
			'Include pattern, relative to project root — absolute inside it accepted ' +
				'(repeatable, replaces exports discovery, widens the source scope; ' +
				'incompatible with --discovery exports)',
			collect
		)
		.option(
			'-e, --exclude <pattern>',
			'Exclude glob (applied at discovery and analysis, repeatable; ' +
				`fully replaces the defaults ${DEFAULT_SOURCE_OPTIONS.exclude.join(', ')} — no merge; ` +
				'node_modules and dot-directories below a source dir are always excluded regardless)',
			collect
		)
		.option(
			'-o, --output <file>',
			'Output file, relative to the working directory ' +
				'(default: stdout; pass `-` for explicit stdout)'
		)
		.option('--no-resolve-dependencies', 'Disable dependency resolution')
		.option(
			'--discovery <mode>',
			`Source file discovery strategy: ${DISCOVERY_VALUES.join('|')} ` +
				'(default: auto — exports first, glob fallback). ' +
				'`exports` is strict and fails if package.json exports is missing ' +
				'or resolves to no files ' +
				'(also incompatible with --include).'
		)
		.option('--dist-dir <dir>', 'Dist directory for exports discovery (default: dist)')
		.option(
			'--source-dir <dir>',
			'Source directory, relative to project root or absolute inside it ' +
				'(default: src/lib). Repeatable for monorepos. Drives the implicit include ' +
				'glob for the glob-discovery fallback when no --include is provided.',
			collect
		)
		.option(
			'--source-root <dir>',
			'Prefix stripped from module paths in output (default: the source-dir, ' +
				'or longest common prefix when multiple). Pass `.` to keep paths project-relative.'
		)
		.option(
			'--only <pattern>',
			'Glob filter applied to module paths in output (repeatable). ' +
				'Full project is still analyzed — re-exports/dependents stay correct — ' +
				'but only matching modules are emitted. Diagnostics are not filtered ' +
				'and may reference modules dropped from output.',
			collect
		)
		.option(
			'--tsconfig <path>',
			'Path to the tsconfig, relative to project root (default: tsconfig.json, ' +
				'searched upward from project root)'
		)
		.option('--no-tsconfig', 'Analyze without a tsconfig, using built-in strict compiler options')
		.option('--pretty', 'Pretty-print JSON output', false)
		.option(
			'-q, --quiet',
			'Suppress info messages on stderr (warnings and errors still print)',
			false
		)
		.option(
			'--on-duplicates <mode>',
			'Opt-in check that declaration names are unique across modules, ' +
				`for packages with a flat export namespace: ${ON_DUPLICATES_VALUES.join('|')} ` +
				'(default: off). Every mode emits duplicate_declaration diagnostics; ' +
				'warn also logs them and throw fails the run.'
		)
		.addHelpText(
			'after',
			`
Examples:
  $ svelte-docinfo                                Analyze current project
  $ svelte-docinfo ./packages/my-lib              Analyze specific directory
  $ svelte-docinfo -o docs.json                   Write to file
  $ svelte-docinfo --source-dir src               Non-SvelteKit project (src/ root)
  $ svelte-docinfo --source-dir src/lib --source-dir src/routes
                                                  Multiple source dirs (source-root auto-derived as 'src')
  $ svelte-docinfo --source-dir src/lib --source-dir lib/utils
                                                  No common prefix — module paths are project-relative
  $ svelte-docinfo --discovery glob               Skip package.json exports
  $ svelte-docinfo --discovery exports            Strict — fail if exports missing
  $ svelte-docinfo --tsconfig tsconfig.lib.json   Use a specific tsconfig
  $ svelte-docinfo --no-tsconfig                  Analyze a project that has no tsconfig
  $ svelte-docinfo --only 'components/**'         Emit only modules under components/
  $ svelte-docinfo --only '*.svelte'              Emit only Svelte modules (top-level)
  $ svelte-docinfo | jq .                         Pipe to jq for readable output`
		)
		.action(async (projectRoot: string, raw: OptionValues) => {
			try {
				// Validate enum-shaped options before constructing the rest of the options.
				// Commander accepts arbitrary strings; we narrow to the allowed sets.
				if (raw.onDuplicates !== undefined && !isOnDuplicatesFlag(raw.onDuplicates)) {
					throw new Error(
						`Invalid --on-duplicates value: "${raw.onDuplicates}". ` +
							`Expected one of: ${ON_DUPLICATES_VALUES.join(', ')}`
					);
				}
				if (raw.discovery !== undefined && !isDiscoveryFlag(raw.discovery)) {
					throw new Error(
						`Invalid --discovery value: "${raw.discovery}". ` +
							`Expected one of: ${DISCOVERY_VALUES.join(', ')}`
					);
				}

				const options: CliOptions = {
					include: raw.include,
					exclude: raw.exclude,
					output: raw.output,
					resolveDependencies: raw.resolveDependencies,
					discovery: raw.discovery,
					distDir: raw.distDir,
					sourceDir: raw.sourceDir,
					sourceRoot: raw.sourceRoot,
					onDuplicates: raw.onDuplicates,
					tsconfig: raw.tsconfig,
					only: raw.only,
					quiet: raw.quiet,
					pretty: raw.pretty
				};

				const resolvedRoot = resolve(projectRoot);
				// Without this, a tsconfig in a parent directory lets a mistyped path pass as an
				// empty project.
				if (!(await stat(resolvedRoot).catch(() => null))?.isDirectory()) {
					throw new Error(`Project root is not a directory: "${resolvedRoot}"`);
				}

				// Stderr logger — `--quiet` only mutes info; warnings and errors always print
				// so silent CI runs still surface actionable signal.
				const log: AnalysisLog = {
					info: options.quiet ? () => {} : (msg: string) => console.error(msg),
					warn: (msg: string) => console.error(`warning: ${msg}`),
					error: (msg: string) => console.error(`error: ${msg}`)
				};

				// Build sourceOptions only when source-dir or source-root is specified,
				// so the default (`['src/lib']`) flows through `createSourceOptions`.
				// `!== undefined` rather than truthy: `--source-root ''` (or `--source-root .`,
				// aliased internally) is a valid opt-in for project-relative module paths
				// when sourcePaths share no common prefix.
				const sourceOptions =
					options.sourceDir !== undefined || options.sourceRoot !== undefined
						? {
								...(options.sourceDir !== undefined ? { sourcePaths: options.sourceDir } : {}),
								...(options.sourceRoot !== undefined ? { sourceRoot: options.sourceRoot } : {})
							}
						: undefined;

				const { modules, diagnostics } = await analyzeFromFiles({
					projectRoot: resolvedRoot,
					include: options.include,
					exclude: options.exclude,
					resolveDependencies: options.resolveDependencies,
					discovery: options.discovery,
					distDir: options.distDir,
					...(sourceOptions !== undefined ? { sourceOptions } : {}),
					...(options.onDuplicates !== undefined ? { onDuplicates: options.onDuplicates } : {}),
					...(options.tsconfig !== undefined ? { tsconfig: options.tsconfig } : {}),
					log
				});

				// diagnostics aren't filtered, since that would hide problems without a word
				const matchOnly = options.only && picomatch(options.only);
				const emittedModules = matchOnly ? modules.filter((m) => matchOnly(m.path)) : modules;

				const jsonOutput = JSON.stringify(
					{ modules: emittedModules, diagnostics },
					compactReplacer,
					options.pretty ? 2 : undefined
				);

				// `-` means stdout
				if (options.output && options.output !== '-') {
					await writeFile(options.output, jsonOutput + '\n');
					log.info(`Wrote output to ${options.output}`);
				} else {
					console.log(jsonOutput);
				}

				exitCode = hasErrors(diagnostics) ? 1 : 0;
			} catch (error) {
				const message = toErrorMessage(error);
				console.error(`error: ${message}`);
				if (process.env.DEBUG) {
					console.error(error);
				}
				exitCode = 2;
			}
		});

	try {
		await program.parseAsync(argv);
	} catch (error) {
		if (!(error instanceof CommanderError)) throw error;
		// `--help` and `--version` throw with exit code 0
		return error.exitCode === 0 ? 0 : 2;
	}
	return exitCode;
};
