---
'svelte-docinfo': patch
---

fix: the helpers that read the output give right imports, types, and identities in more cases

- `generateImport` imports a namespace (`export * as ns`) by name, where it gave `import * as ns`, whose `ns` is the module around it
- `generateImport` always binds a default import to a valid identifier (`FooSvelte` for `foo.svelte.ts`, `MyButton` for `my-button.svelte`)
- `typeJsonToTokens` and `typeJsonToText` put a constructor type (`(new () => A) | null`), an unnamed optional `readonly` array (`[(readonly string[])?]`), `keyof` before a line break or a brace, and an unspaced union of a name that doesn't resolve (`(Missing|A)[]`) in parentheses, and leave a function type's name bare (`Handler | null`)
- `resolveExportSurface` and `findDuplicates` tell a renamed re-export of a component from one of a `<script module>` export with the component's name, so `onDuplicates` can report a name that it missed, and `resolveExportSurface` gives a name that two stars bring in the declaration it stands for
- `onDuplicates: 'warn'` works with a logger whose methods need `this`
