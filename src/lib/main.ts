#!/usr/bin/env node
/**
 * The `svelte-docinfo` executable: runs `runCli` and exits with its code. Importing this module
 * runs it.
 *
 * @see `cli.ts` for the flags and the exit codes
 *
 * @module
 */

import { runCli } from './cli.ts';

try {
	const exitCode = await runCli();
	process.exit(exitCode);
} catch (error) {
	console.error('Fatal error:', error);
	process.exit(2);
}
