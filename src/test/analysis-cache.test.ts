/**
 * Tests for the recorder of an analysis's questions (analysis-cache.ts). The
 * cache as the plugin uses it is tested in vite.cache.test.ts.
 */

import { test, assert, describe } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createAnswerRecorder } from '#lib/analysis-cache.ts';

import { withTestDir } from './test-helpers.ts';

describe('createAnswerRecorder', () => {
	test('a repeated `readDirectory` gets its first answer until `finish`', async () => {
		await withTestDir(async (dir) => {
			await writeFile(join(dir, 'a.ts'), '');
			const first = [join(dir, 'a.ts')];
			const recorder = createAnswerRecorder();
			const list = (): Array<string> => recorder.system.readDirectory(dir, ['.ts']);
			assert.deepStrictEqual(list(), first);

			await writeFile(join(dir, 'b.ts'), '');
			assert.deepStrictEqual(list(), first);
			// other arguments are another question
			assert.lengthOf(recorder.system.readDirectory(dir, ['.ts'], ['a.ts']), 1);

			assert.ok(recorder.finish());
			assert.lengthOf(list(), 2);
		});
	});
});
