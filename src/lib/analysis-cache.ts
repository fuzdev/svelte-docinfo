/**
 * Keeps an analysis's output on disk, for a later start of the Vite plugin to take while it still
 * holds. The plugin's `cache` option (`vite.ts`) says which starts use it.
 *
 * An analysis is a function of its options, the code that runs it, the files discovery hands it,
 * and what the disk and the import resolver answer it. The first three are compared with the
 * entry's. The answers are recorded as the analysis asks, failed lookups included, and asked again
 * before the output is used, so a file that appears where an import looked first counts as a
 * change. Asking them again takes a small part of the time that type checking does.
 *
 * @internal Not a stable API.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION as SVELTE_VERSION } from 'svelte/compiler';
import ts from 'typescript';

import { MAX_FILE_CONCURRENCY, MAX_RESOLVE_CONCURRENCY, mapConcurrent } from './concurrency.ts';
import type { ImportResolver } from './dep-resolver.ts';

/** Changes when the layout of an entry does. */
const FORMAT = 1;

/** The hash of a text, as entries hold it. */
export const hashText = (text: string): string =>
	createHash('sha256').update(text).digest('base64url');

/** What an analysis was told, each question once. */
interface Answers {
	fileExists: Record<string, boolean>;
	directoryExists: Record<string, boolean>;
	/** Each file's content by its hash, or `null` for one that couldn't be read. */
	readFile: Record<string, string | null>;
	realpath: Record<string, string>;
	/** Each directory's subdirectories, joined. */
	getDirectories: Record<string, string>;
	/** The files found, hashed, by the call's arguments as JSON. */
	readDirectory: Record<string, string>;
	/** By importing file, then by specifier. */
	resolve: Record<string, Record<string, string | null>>;
}

/**
 * An analysis's output, as the text the plugin serves. Each text has to be a single line, since an
 * entry is read by line.
 */
export interface CachedOutput {
	modulesJson: string;
	diagnosticsJson: string;
}

/** Records what one analysis asks. */
export interface AnswerRecorder {
	/** `ts.sys`, recording. Until `finish` a repeated question gets its first answer. */
	system: ts.System;
	/** Wraps a resolver to record what it answers. */
	recordResolver: (resolver: ImportResolver) => ImportResolver;
	/**
	 * Ends the recording, after which what it wrapped passes every call through. Returns `null` when
	 * a resolver threw, since that analysis can't be compared.
	 */
	finish: () => Answers | null;
}

const readDirectoryKey = (args: Parameters<ts.System['readDirectory']>): string =>
	JSON.stringify(args);

const callReadDirectory = (key: string): string => {
	// `undefined` arguments are `null` in the key
	const [path, ...rest] = JSON.parse(key) as [string, ...Array<unknown>];
	const args = rest.map((arg) => arg ?? undefined) as [];
	return hashText(ts.sys.readDirectory(path, ...args).join('\n'));
};

/** Starts recording an analysis. */
export const createAnswerRecorder = (): AnswerRecorder => {
	let recording = true;
	let failed = false;
	const memo = <T>(
		ask: (path: string) => T
	): { ask: (path: string) => T; seen: Map<string, T> } => {
		const seen = new Map<string, T>();
		return {
			seen,
			ask: (path) => {
				if (!recording) return ask(path);
				if (seen.has(path)) return seen.get(path)!;
				const answer = ask(path);
				seen.set(path, answer);
				return answer;
			}
		};
	};
	const files = memo((path) => ts.sys.fileExists(path));
	const directories = memo((path) => ts.sys.directoryExists(path));
	const contents = memo((path) => ts.sys.readFile(path));
	const realpaths = memo((path) => ts.sys.realpath?.(path) ?? path);
	const subdirectories = memo((path) => ts.sys.getDirectories(path));
	const listings = new Map<string, Array<string>>();
	const resolved: Answers['resolve'] = Object.create(null);

	const system: ts.System = {
		...ts.sys,
		fileExists: files.ask,
		directoryExists: directories.ask,
		// nothing here reads in another encoding
		readFile: contents.ask,
		realpath: realpaths.ask,
		getDirectories: subdirectories.ask,
		readDirectory: (...args) => {
			if (!recording) return ts.sys.readDirectory(...args);
			const key = readDirectoryKey(args);
			let found = listings.get(key);
			if (!found) {
				found = ts.sys.readDirectory(...args);
				listings.set(key, found);
			}
			// a copy, so a caller that changes its list doesn't change what is recorded
			return found.slice();
		}
	};

	return {
		system,
		recordResolver: (resolver) => ({
			...resolver,
			resolve: async (specifier, fromFile) => {
				try {
					const id = await resolver.resolve(specifier, fromFile);
					if (recording) (resolved[fromFile] ??= Object.create(null))[specifier] = id;
					return id;
				} catch (err) {
					failed = true;
					throw err;
				}
			}
		}),
		finish: () => {
			recording = false;
			const answers: Answers = {
				fileExists: Object.fromEntries(files.seen),
				directoryExists: Object.fromEntries(directories.seen),
				readFile: Object.fromEntries(
					Array.from(contents.seen, ([path, text]) => [
						path,
						text === undefined ? null : hashText(text)
					])
				),
				realpath: Object.fromEntries(realpaths.seen),
				getDirectories: Object.fromEntries(
					Array.from(subdirectories.seen, ([path, names]) => [path, names.join('\n')])
				),
				readDirectory: Object.fromEntries(
					Array.from(listings, ([key, found]) => [key, hashText(found.join('\n'))])
				),
				resolve: resolved
			};
			for (const { seen } of [files, directories, contents, realpaths, subdirectories]) {
				seen.clear();
			}
			listings.clear();
			return failed ? null : answers;
		}
	};
};

/** Whether every question still has the answer it had. */
const answersHold = async (answers: Answers, resolver: ImportResolver | null): Promise<boolean> => {
	const same = <T>(asked: Record<string, T>, ask: (key: string) => T): boolean =>
		Object.entries(asked).every(([key, answer]) => ask(key) === answer);
	const holds =
		same(answers.fileExists, (path) => ts.sys.fileExists(path)) &&
		same(answers.directoryExists, (path) => ts.sys.directoryExists(path)) &&
		same(answers.realpath, (path) => ts.sys.realpath?.(path) ?? path) &&
		same(answers.getDirectories, (path) => ts.sys.getDirectories(path).join('\n')) &&
		same(answers.readFile, (path) => {
			const text = ts.sys.readFile(path);
			return text === undefined ? null : hashText(text);
		}) &&
		same(answers.readDirectory, callReadDirectory);
	if (!holds) return false;
	const imports = Object.entries(answers.resolve).flatMap(([fromFile, bySpecifier]) =>
		Object.entries(bySpecifier).map(([specifier, id]) => ({ fromFile, specifier, id }))
	);
	if (imports.length === 0) return true;
	if (!resolver) return false;
	const matches = await mapConcurrent(
		imports,
		MAX_RESOLVE_CONCURRENCY,
		async ({ fromFile, specifier, id }) => (await resolver.resolve(specifier, fromFile)) === id
	);
	return matches.every(Boolean);
};

let codeHash: Promise<string> | undefined;

/**
 * The code an analysis runs: this package's own files, by content since a linked copy changes under
 * one version, and the versions of the packages that read the source.
 */
const hashCode = (): Promise<string> =>
	(codeHash ??= (async () => {
		const dir = dirname(fileURLToPath(import.meta.url));
		const names = (await readdir(dir)).filter((name) => /(?<!\.d)\.[jt]s$/.test(name)).sort();
		const texts = await mapConcurrent(names, MAX_FILE_CONCURRENCY, (name) =>
			readFile(join(dir, name), 'utf-8')
		);
		const { resolve } = createRequire(import.meta.url);
		const manifests = await mapConcurrent(
			['svelte2tsx', '@jridgewell/trace-mapping', 'picomatch'],
			MAX_FILE_CONCURRENCY,
			(name) => readFile(resolve(`${name}/package.json`), 'utf-8')
		);
		return hashText(
			JSON.stringify([
				names,
				texts.map(hashText),
				ts.version,
				SVELTE_VERSION,
				manifests.map(hashText)
			])
		);
	})());

/** One project's entry, for one set of options. */
export interface AnalysisCache {
	/**
	 * The stored output, or `null` when there is none that still holds.
	 *
	 * @param inputs - identifies the files that discovery found, contents included
	 * @param resolver - what answers the imports, or `null` for the session's default. With `null`,
	 *   an entry that recorded imports doesn't hold
	 */
	read: (inputs: string, resolver: ImportResolver | null) => Promise<CachedOutput | null>;
	/**
	 * Stores an output, in place of the last one. Rejects when it can't be written, and the last one
	 * stays.
	 */
	write: (inputs: string, answers: Answers, output: CachedOutput) => Promise<void>;
}

/**
 * Creates the cache of the analyses with these options. An entry that can't be read counts as none.
 *
 * @param dir - the directory of the entries, created when one is written
 * @param options - what the output depends on besides files, as JSON. It names the entry, so
 *   different options don't replace each other's
 */
export const createAnalysisCache = (dir: string, options: string): AnalysisCache => {
	// not `.json`, which a tsconfig can include: the entry would change the program it describes
	const path = join(dir, `${hashText(options).slice(0, 16)}.cache`);
	const head = async (inputs: string): Promise<string> =>
		JSON.stringify([FORMAT, await hashCode(), options, inputs]);

	return {
		read: async (inputs, resolver) => {
			try {
				// a line each, so the output isn't parsed to be served
				const lines = (await readFile(path, 'utf-8')).split('\n');
				const [storedHead, storedHash, answers, modulesJson, diagnosticsJson] = lines;
				if (storedHead !== (await head(inputs))) return null;
				if (storedHash !== hashText(lines.slice(2).join('\n'))) return null;
				if (!(await answersHold(JSON.parse(answers!) as Answers, resolver))) return null;
				return { modulesJson: modulesJson!, diagnosticsJson: diagnosticsJson! };
			} catch {
				return null;
			}
		},
		write: async (inputs, answers, { modulesJson, diagnosticsJson }) => {
			const body = [JSON.stringify(answers), modulesJson, diagnosticsJson].join('\n');
			await mkdir(dir, { recursive: true });
			// renamed into place, so another process never reads half of one
			const temp = `${path}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, `${await head(inputs)}\n${hashText(body)}\n${body}`);
				await rename(temp, path);
			} catch (err) {
				await rm(temp, { force: true });
				throw err;
			}
		}
	};
};
