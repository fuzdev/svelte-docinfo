/**
 * One form for paths: forward slashes, on every platform.
 *
 * Paths are stored, compared, and used as keys only in that form. Windows separators come in from
 * callers and from `node:path`, so both go through `toPosixPath` first. A glob pattern must not,
 * since a backslash there is an escape.
 *
 * Two paths that differ in the case of a drive letter (`C:` and `c:`), or by a `\\?\` prefix, stay
 * different.
 *
 * @module
 */

/**
 * A path with every backslash turned into a forward slash.
 *
 * @example
 * ```ts
 * toPosixPath('C:\\proj\\src\\lib\\foo.ts') // => 'C:/proj/src/lib/foo.ts'
 * toPosixPath('/home/user/proj/foo.ts') // => '/home/user/proj/foo.ts'
 * ```
 */
export const toPosixPath = (p: string): string => (p.includes('\\') ? p.replace(/\\/g, '/') : p);

/**
 * Whether a path with forward slashes is absolute: `/src/x.ts` or `C:/proj/x.ts`, on any platform.
 * `isAbsolute` of `node:path` follows the host, so on Linux it takes `C:/proj/x.ts` for relative.
 *
 * `QUOTED_ABSOLUTE_PATH_RE` in `analyze-core.ts` finds the same paths inside a text. Change the two
 * together.
 *
 * @example
 * ```ts
 * isAbsolutePosixPath('C:/proj/foo.ts') // => true
 * isAbsolutePosixPath('src/lib/foo.ts') // => false
 * ```
 */
export const isAbsolutePosixPath = (p: string): boolean =>
	p.startsWith('/') || /^[A-Za-z]:\//.test(p);
