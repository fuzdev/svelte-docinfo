/**
 * The validation that the public `parse*` helpers share.
 *
 * This module imports only fuz_schema, so that any module that declares a schema can use it without
 * importing another.
 *
 * @module
 */

import * as s from '@fuzdev/fuz_schema/schema.ts';

/**
 * The most issues fuz_schema builds for one parse. It doesn't say when it has dropped more, so a
 * result with exactly this many may be cut off.
 *
 * fuz_schema fixes the number and doesn't export it. When it changes there, change it here, or the
 * line saying that there may be more never appears.
 */
const ISSUE_CAP = 100;

/**
 * Validate `value` and return the output, with defaults applied. An object that needed no default
 * is the one in `value`, not a copy.
 *
 * The error's message lists every reported issue, where the message of `s.parse_or_throw` stops at
 * ten. Each is a line written by `s.format_issue_with_value`:
 *
 * - `declarations.0.kind: expected "function" | …, received "funtion"`, or without the path for an
 *   issue at the root.
 * - A string, number, or boolean that failed is shown itself, a long string cut short, and anything
 *   else as its type. So the message can carry pieces of `value`.
 * - The value under an unknown key is never shown, only its type.
 *
 * fuz_schema reports a hundred issues at most. A message with that many ends with a line saying
 * that there may be more.
 *
 * @throws SchemaError when `value` doesn't match. `issues` holds the same issues as objects
 * @internal
 */
export const parseWithSummary = <TSchema extends s.Schema>(
	schema: TSchema,
	value: unknown
): s.Infer<TSchema> => {
	const result = s.parse(schema, value);
	if (result.ok) return result.value;
	const error = new s.SchemaError(result.issues);
	const lines = result.issues.map((issue) => s.format_issue_with_value(issue, value));
	if (result.issues.length === ISSUE_CAP) {
		lines.push(`(only the first ${ISSUE_CAP} issues are reported, there may be more)`);
	}
	error.message = lines.join('\n');
	throw error;
};
