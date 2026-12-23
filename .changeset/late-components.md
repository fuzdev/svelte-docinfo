---
'svelte-docinfo': minor
---

fix: components report what they lose, and dev output follows quick deletes

- a syntax error in a component's script warns `script_parse_failed`, a new kind, where it was silent
- a prop whose type doesn't resolve, such as one imported from a missing file, warns `svelte_prop_failed`, and so do a `$props()` type left without props by a missing name (`Omit<Missing, 'a'>`) and a legacy `$$Props` that doesn't resolve
- a `<script>` with whitespace after an attribute's `=` (`data-a= "b"`) no longer loses its props or exports
- `unknown_cssprop`, `malformed_tag`, and `duplicate_tag` give the line of the component's own tag, not of the same tag in another JSDoc of the script
- `import.defer('./a.ts')` adds to `dependencies`
- in dev, a file deleted soon after it is created leaves the output, and an edit made during an analysis that throws is analyzed without waiting for another
