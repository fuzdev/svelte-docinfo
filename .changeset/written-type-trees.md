---
'svelte-docinfo': minor
---

fix: `typeInfo` trees keep more of the names written in an annotation

- `import {default as X}` no longer reads as `default`: it has the local name. A default-exported interface or class has its declared name. `externalTypes` has the local name too
- a component imported by default no longer shows svelte2tsx's name for it in a type alias
- a type or value exported by a separate `export {A}` or `export default A` reads as one declared with `export`, under the name exported
- an array of an object or function type keeps the names inside it (`{theme: Theme}[]`)
- an array of a named alias has a tree with the name: `RoleName[]` over `type RoleName = string` had none, and `Handler[]` over a function type had none, or a `function` element inside a union
- an alias defined as another whole union (`type A = B | never`) has its own members, never a reference to `B`
- a dropped union written as an import type, a generic, or a computed type (`A['b'] | null`) has its exported alias's name beside other members (`import('./a.ts').A | null`, `z.infer<typeof S> | null`)
- an optional position over an alias with `null` keeps its written type arguments (`x?: U<string>`), and any other written form: `x?: A['b']` is that text, not the union's members
- a type argument filled in from an earlier parameter (`V = T`) is dropped, and a reference whose only type arguments are empty tuples (`Snippet<[]>`, `Promise<[]>`) has no tree of its own
