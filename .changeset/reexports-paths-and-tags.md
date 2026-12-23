---
'svelte-docinfo': patch
---

fix: more re-exports are recognized, fewer local paths are in the output, and tags keep their text

- `resolveExportSurface` lists what a component's `<script module>` re-exports under the component's name (`export {X} from './x.ts'` or `export * from './x.ts'` in `X.svelte`), and a star over the component brings it in, where the component hid it
- a re-export from a declaration file like `x.d.css.ts` outside the source root counts as one from a package, where it was a declaration, usually with an absolute path in its `aliasOf`: `export {a} from` and `export * as ns from` are in `externalReExports`, `export * from` is in `externalStarExports` without its names, and an import that is exported again isn't recorded. `declarationFileRoots` keeps such files
- `mergeReExports` adds a re-exporter to an `alsoExportedFrom` that has a repeat
- `typeof import("…")` of a JSON file has a relative path, where it was absolute
- the default in a destructured parameter's `pattern` stays as written when it is the path of a source file
- a diagnostic's `message` keeps a path that has the project root's path in the middle (`/srv/app/x.ts` with the root `/app`)
- `@see` keeps a `*` at its end (`**a**`, `https://a.com/*`)
- `@mutates the @a/b cache` in a component's HTML comment keeps its `@`, and `@mutates a*/b` its `/`
- a comment with a tag like `@module-foo` is no longer read as a module comment
