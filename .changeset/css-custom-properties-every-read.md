---
'svelte-docinfo': minor
---

feat: `cssCustomProperties` lists every CSS custom property a component's styles read through `var()`, not only the likely styling hooks, with two new fields on each entry: `setLocally` (the component sets the property itself, in its style or on one of its elements) and `nestedInFallback` (every read sits inside another read's fallback, as `--b` does in `var(--a, var(--b))`).

feat: `isLikelyStylingHook(property)` picks the styling API out of that list: the documented entries, plus the undocumented ones a consumer was likely meant to set.

**Breaking**: the array used to hold only the reads a consumer was likely meant to set, so rendering it whole now shows design tokens and the component's own plumbing too. Filter it with `isLikelyStylingHook`: a `documented` entry is API on the author's word, and the entries the array held before are the undocumented ones passing `!p.setLocally && !p.nestedInFallback && (p.fallback !== undefined || p.syntax !== undefined)`. A bare read has no `fallback`, as before. The filter and the old list part ways in two places. A name read bare outside any fallback now takes the fallback a nested read of it gives, so it passes the filter where it was unlisted, and an `@property` name registered without an `initial-value` carries that fallback where it carried none. And an `@property` rule with neither `syntax` nor `initial-value` no longer lists a bare read. Names a component sets and never reads still aren't listed.

**Breaking**: the `@internal` `ComponentCss` (`svelte-css.ts`) loses `reads`, since `properties` holds every read; a hand-built `SvelteVirtualFile.css` with no `problem` now means the style was read, so `@cssprop` tags its `properties` lack warn `unknown_cssprop`.

fix: a documented property read only inside fallbacks takes its `sourceLine` from the first such read in source order, where a read in the style came before an earlier one in the markup.

The `css_lang_unsupported` and `css_parse_failed` messages now say the component's CSS custom properties aren't read.
