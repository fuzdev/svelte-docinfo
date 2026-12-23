---
'svelte-docinfo': patch
---

fix: components read as Svelte reads them in more cases

- a script closed with `</script >`, or beside a whole `<script>…</script>` spelled in an attribute or a string, no longer loses its props or its `<script module>` exports
- a destructured `export let {a, b: c} = o` gives a prop for each name it binds
- `$bindable()` is found under a cast (`$bindable('x') as string`) and on a quoted prop name
- a prop declared in several members of a union or intersection takes a comment from any of them in the project, where it took only one member's
- a `$props()` type that doesn't resolve warns `svelte_prop_failed`, quoting up to 80 characters of the type, where the props were dropped silently, and the props of a JSDoc `{!Props}` type are read
- `docComment` no longer comes from JSDoc inside a function, or from an HTML comment spelled in an attribute or a string, and a bare `<!-- @module -->` no longer hides a later one
- `acceptsChildren` is no longer set by rendering a name that only starts with `children`, or a `children` that is an `{#each}` item, a `{#snippet}`, or a snippet's parameter, and is set by rendering a renamed one (`let {children: a} = $props()`)
- `sourceLine` is right for a renamed, destructured, overloaded, or `namespace` export of a `<script module>`, and is 1 for a component without an instance script
- every analysis on Svelte 4 throws, where only the first did
