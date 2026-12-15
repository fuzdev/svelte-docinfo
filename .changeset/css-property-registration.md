---
'svelte-docinfo': minor
---

feat: `ComponentCssPropertyJson` carries `registered` (an `@property` rule in the component's style registers the property) and `notInherited` (that rule says `inherits: false`, so a consumer's value never reaches it). `@property` rules read as the CSS Properties and Values editor's draft does: every descriptor optional (`inherits` defaults to `true`), several names per rule (`@property --a, --b {…}`), the short form (`@property --a <length>: 0px;`, its `type(<length> | auto)` read as that syntax), and an unquoted `syntax`; a rule counts at the top level and in the at-rule blocks that hold rules (`@media`, `@supports`, `@container`, `@layer`, `@scope`, `@starting-style`), never inside a style rule, `@keyframes`, or a descriptor block. Browsers that follow the published Level 1 (the Working Draft of 26 March 2024) may not register what a `registered` entry reports.

feat: `groupCssCustomProperties(properties)` splits a component's `cssCustomProperties` into `hooks` (what `isLikelyStylingHook` passes), `local` (undocumented entries the component sets itself), and `reads` (the rest), each entry in exactly one group.

**Breaking**: `isLikelyStylingHook` keys an undocumented entry's registration on `registered` instead of `syntax`, and rejects a `notInherited` one. A rule with no `syntax` and no `initial-value` (`@property --a { inherits: true; }`) now marks its bare reads as likely hooks, and a hook registered with `inherits: false` no longer passes. An undocumented entry with a `syntax` and no `registered`, as in output from earlier versions, no longer passes on its `syntax`: re-analyze rather than filtering stored output.

fix: `@property --a, --b {…}` registers both names, and the short form registers its name, where each registered nothing; an `@property` nested inside a style rule, `@keyframes`, or a descriptor block like `@font-face`, which CSS ignores, no longer registers, while one in a bare `:global { … }` block, which Svelte unwraps, does.
