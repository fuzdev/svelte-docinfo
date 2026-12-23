---
'svelte-docinfo': patch
---

fix: `typeInfo` trees are right for more names and written types

- a type whose own name starts with `__` has the tree that a type of any other name has, where it could be an `object` or have the name of an exported alias of it
- a constructor type (`new () => A`) is always an `object`, where it was a `function` when the tree kept a name inside it
- a position written with a private alias, a renamed import, or a qualified name (`ns.A`, `import('./a.ts').A`) has no tree when the tree is only the name in the flat string
- a recursive alias whose name TypeScript drops (`type Rec = {v: {a: Rec} | null}['v']`) documents its definition, where its tree was a reference to itself
- a recursive type's `text` has `...` where the type repeats inside itself, as the flat string does, where it had `any`
- a tuple inside an object or function type prints on one line
- `typeof import('pkg').v` keeps the checker's expansion, as `typeof v` does
- `keyof typeof v`, or any other type with a `typeof` inside, has the name that the value's module exports, where it kept a local import name
