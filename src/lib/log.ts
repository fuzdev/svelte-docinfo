/**
 * The logger that the analysis functions take, for progress messages.
 *
 * Logging is separate from `diagnostics.ts`. A diagnostic is a structured record of a problem and
 * part of the result. A log message is text for the caller to show or drop.
 *
 * @module
 */

/**
 * Receives messages about an analysis as it runs. `console` and Vite's logger fit as they are.
 *
 * @example
 * ```ts
 * // everything to stderr
 * const log: AnalysisLog = {
 *   info: (msg) => console.error(msg),
 *   warn: (msg) => console.error(`warning: ${msg}`),
 *   error: (msg) => console.error(`error: ${msg}`),
 * };
 * ```
 */
export interface AnalysisLog {
	info: (msg: string) => void;
	warn: (msg: string) => void;
	error: (msg: string) => void;
}
