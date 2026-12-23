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
	// not `process.exit`, which drops what a pipe hasn't taken yet
	process.exitCode = await runCli();
} catch (error) {
	console.error('Fatal error:', error);
	process.exitCode = 2;
}
