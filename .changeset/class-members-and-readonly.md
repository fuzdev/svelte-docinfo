---
'svelte-docinfo': patch
---

fix: class members, `readonly`, and CommonJS exports read as TypeScript has them

- a class lists its constructor's parameter properties (`constructor(readonly a: string)`) as members, except private ones
- a class lists its index signatures, named as written (`[k: string]`)
- a property of a type alias, or one that an interface gets from a computed `extends`, is no longer `readonly` under `-readonly`, in an intersection with a writable one (`{readonly a: 1} & {a: 1}`), or in the type of an object spread, and is under `Readonly<A> & B`, `Partial<Readonly<A>>`, `typeof` an `as const` object, and `typeof` an enum or a namespace with a `const`, and when it is a getter without a setter
- a property whose type can't be read stays in the members of a type alias, or of an interface with a computed `extends`, with `partial: true` and warns `type_extraction_failed`, where it was dropped silently
- a class exported by `export =`, or set as `module.exports` under `node16`, no longer documents a variable named `prototype`
- `exports = module.exports = …`, `const a = module.exports = …`, and `module['exports'] = …` warn `commonjs_unsupported`, and so does an export through `module` in a file that declares its own `exports`, or the other way around (`var exports = {}; module.exports = exports`)
