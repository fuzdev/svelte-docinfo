/**
 * Tests for source options where `node:path` is the Windows one, whose `relative` gives an absolute
 * path between two drives.
 */

import { test, assert, describe, vi } from 'vitest';

import { normalizeSourceOptions, DEFAULT_SOURCE_OPTIONS } from '#lib/source-config.ts';

vi.mock('node:path', async (importOriginal) => {
	const { win32 } = await importOriginal<typeof import('node:path')>();
	return { ...win32, default: win32 };
});

describe('normalizeSourceOptions on Windows', () => {
	const normalize = (options: { sourcePaths?: Array<string>; sourceRoot?: string }) =>
		normalizeSourceOptions({ projectRoot: 'C:\\proj', ...DEFAULT_SOURCE_OPTIONS, ...options });

	test('a source path on the same drive becomes relative', () => {
		assert.deepStrictEqual(normalize({ sourcePaths: ['C:\\proj\\src'] }).sourcePaths, ['src']);
	});

	test('a source path or source root on another drive throws', () => {
		assert.throws(() => normalize({ sourcePaths: ['D:\\src'] }), /escapes projectRoot/);
		assert.throws(() => normalize({ sourceRoot: 'D:\\src' }), /escapes projectRoot/);
	});
});
