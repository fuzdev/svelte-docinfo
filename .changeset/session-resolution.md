---
'svelte-docinfo': patch
---

fix: more imports resolve, and a session's types follow the files it's given

- a component imported through tsconfig `paths` (`$lib/Foo.svelte`), package.json `imports`, or an absolute path gives its types, where they were `any`, and by the default resolver it is a dependency
- a re-export from such a component is recorded as one by a relative path is, in `reExports`, `starExports`, or `declarations`, where it was in `externalReExports` or `externalStarExports`, or was a declaration of its own
- a component with another extension, by `getAnalyzerType`, gives its types and is a dependency, where its importers got `any` and no dependency
- a `.css` import adds to `dependencies`, and so does a `.json` import under `resolveJsonModule: false`
- `./Foo.svelte` is the component in `dependencies` when there is a `Foo.svelte.ts`, `Foo.svelte.d.ts`, or `Foo.d.svelte.ts` beside it
- `import` with more than a space, a line break, or a comment before its parenthesis adds to `dependencies`
- a `.d.ts`, `.json`, `.cjs`, or `.cts` set on a session, or passed to `analyze`, informs types with the content given, not the file on disk
- a `.d.ts` among the source files gives its ambient types even when the tsconfig or `rootFileNames` leaves it out, where they were `any`
- a file deleted from a session and set again has its new types without a `query` between
- an import that didn't resolve does so once its file is set with `dependencies`
- in dev, the Vite plugin watches source paths outside Vite's `root`
- a component's import follows the tsconfig's `moduleSuffixes`, so with `['.web']` and no `''`, `./Foo.svelte` is `any`
