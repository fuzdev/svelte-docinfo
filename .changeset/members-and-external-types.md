---
'svelte-docinfo': patch
---

fix: members, `genericParams`, and `externalTypes` follow the type TypeScript sees

- a type over one package class's value (`typeof PkgClass & {k: 1}`, `Omit<typeof PkgClass, 's'>`) no longer lists the class's `prototype`, or its implicit constructor, as members
- `externalTypes` names the package type behind an indexed access whose index is an alias of a literal or a type parameter (`Rec[Key]` with `type Key = 'a'`)
- `externalTypes` names the package type behind the argument of a constrained type parameter (`Partial<T>` with `T extends Bag`), as it does without the constraint, and not the project's own `Partial<Props>`
- a variable annotated with a named function type has that type's `genericParams`, not its initializer's
- a member typed by a generic function with its type arguments given (`typeof f<string>`) has no `genericParams`
- an interface's own index signature with a union or aliased key (`[k: string | number]`) hides the one it would inherit
- an enum member named by a literal in brackets (`['d']`) is `d`
- a type alias over a JS class leaves out a `@private` member declared without an assignment, and an accessor pair with a `@private` setter under `Readonly`, `Pick`, or an intersection
- an interface whose type the checker fails on is `partial` with a warning, where the error could end the analysis
