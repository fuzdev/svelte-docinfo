---
'svelte-docinfo': patch
---

fix: re-exported namespaces keep their docs, and `exports` finds more sources

- a re-export of a `namespace Foo {}`, of anything merged with one, or of a function with a property assigned to it (`fn.x = 1`), unless its module sets it with `export =`, is recorded as any other declaration's is: in `reExports` and `alsoExportedFrom`, or as a declaration with its docs and `aliasOf` when it renames. It was a `kind: 'namespace'` declaration without them
- a `namespace Foo {}` exported by a separate statement in its own file (`export {Foo}`, `export default Foo`) is a `variable` with its docs, as `export namespace Foo {}` is. It was a `kind: 'namespace'` declaration that named its own module. A class, function, or interface merged with a namespace and exported that way was one too, as was a function with a property assigned to it, and is now its own kind
- `export {helper as default}` from a component that emits no module, where `helper` is a `<script module>` export, is named `default`, where it had the component's name
- a namespace that `export type * from` brings in from a file that emits no module has `typeOnly` in its `reExports` entry
- `commonjs_unsupported` warns for an export in parentheses or in a comma expression (`exports.a = 1, exports.b = 2`)
- `alias_lost` warns for a right-hand side in parentheses
- an `exports` entry finds its source when another of its conditions names a `.cjs` file (`{"import": "./dist/index.js", "default": "./dist/index.cjs"}`) or is a versioned `types` (`"types@>=5"`)
- an `exclude` that matches the `.ts` path of an `exports` entry no longer drops the `.js`, `.jsx`, or `.tsx` source that the entry has instead
- a package.json that is only `null` counts as having no `exports`, where it threw a `TypeError`
