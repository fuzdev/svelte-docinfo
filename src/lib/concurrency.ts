/**
 * A bounded `Promise.all`, and the limits it is used with.
 *
 * @module
 */

/**
 * The most files read at once. A project with thousands of source files could otherwise run out of
 * file descriptors (`EMFILE`), whose limit is often 1024 for a process.
 */
export const MAX_FILE_CONCURRENCY = 100;

/**
 * The most import resolutions in flight at once. Without a limit, a large project would start
 * thousands of calls of an async resolver, such as Vite's, at the same time.
 *
 * It equals `MAX_FILE_CONCURRENCY` by coincidence, so either can change alone.
 */
export const MAX_RESOLVE_CONCURRENCY = 100;

/**
 * Map over `items` with at most `concurrency` calls of `fn` in flight, keeping the results in input
 * order.
 *
 * When a call rejects, the returned promise rejects with that error and no further call starts. The
 * calls already in flight run on, and what they return or reject with is dropped.
 *
 * @param concurrency - at least 1. Below that, `fn` is never called and the results are empty slots
 */
export const mapConcurrent = async <T, R>(
	items: ReadonlyArray<T>,
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>
): Promise<Array<R>> => {
	const results: Array<R> = new Array(items.length);
	let next = 0;
	let failed = false;
	const worker = async (): Promise<void> => {
		while (!failed) {
			const i = next++;
			if (i >= items.length) return;
			try {
				results[i] = await fn(items[i]!, i);
			} catch (err) {
				failed = true;
				throw err;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
	return results;
};
