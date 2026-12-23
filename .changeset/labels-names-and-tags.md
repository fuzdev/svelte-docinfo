---
'svelte-docinfo': patch
---

fix: fewer package types, member names, and tag texts are lost

- `externalTypes` names the package types behind a type that has project members too: `HTMLButtonAttributes` for `Omit<HTMLButtonAttributes & {a: 1}, 'type'>`, for `Omit<Props, 'type'>` where `Props` extends it, and for `WithRef<HTMLButtonAttributes>` where `WithRef<T>` is `T & {ref: 1}`
- a project generic that passes its argument through, or through a utility type when its type parameter has no constraint, is listed in `externalTypes` as the argument (`Bag` for `Id<Bag>` where `Id<T>` is `T`)
- a type argument in `externalTypes` has parentheses where it needs them (`ExtG<(string | number)[]>`)
- an interface lists a property named by a literal in brackets (`['a']: string`), and `['a']` is named `a` on an interface's method and a class's member, as on a type alias
- a `(call)` member has its first signature's `returnDescription`, for an interface, a type alias, and a `@callback`
- `@param [a, [b, c]]`, `@param [a = 1, b]`, and `@param [[a, b], c]` document a destructured array parameter with the whole description and no `defaultValue`, and a nested pattern that matches no parameter warns `unknown_param`
- a blank line in a `@see` no longer leaves a `*`
