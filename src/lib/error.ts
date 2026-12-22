/**
 * The message of a caught value: an `Error`'s own, even when it's empty, and for anything else
 * `fallback`, or the value as a string when there is no `fallback`.
 */
export const toErrorMessage = (value: unknown, fallback?: string): string =>
	value instanceof Error ? value.message : (fallback ?? String(value));
