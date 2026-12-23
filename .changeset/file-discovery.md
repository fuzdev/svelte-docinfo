---
'svelte-docinfo': patch
---

fix: source files are found from more forms of `exports`, `include`, and paths

- an `exports` that is a string, an array, or conditions alone is read as its `.` entry. A string counted as missing, so with `discovery: 'auto'` such a package now documents only what the string points to, not everything under the source paths. Each element of an array, and each condition, was an entry of its own, and now only one of them is used
- a `svelte` condition that names a `.js` file finds the TypeScript source it was built from
- with `import` and `require` conditions that each nest a `default`, a `.cjs` target no longer hides the source of the other
- a wildcard after part of a name (`./icon-*.js`) finds files in nested directories, as it exports them
- an `include` with escaped glob characters (`src/routes/\[slug\]/**/*.ts`) documents the files it finds, and a source path with glob characters in its name (`src/routes/(app)`) finds its files
- `distDir` can be written `./dist`, `dist/`, or as an absolute path inside the project
- an absolute `include` or `exclude` pattern with a doubled slash after the project root is accepted
- on Windows, a source path or `sourceRoot` on another drive throws, as other paths outside the project do
- an `exports` target that names a directory is skipped as having no source file, where it was an error that the file couldn't be read
- `discovery: 'exports'` says which files couldn't be read when that is why it found none
- the CLI exits with code 2 when the project root isn't a directory, where a tsconfig in a parent directory made it an empty result
