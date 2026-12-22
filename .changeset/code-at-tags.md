---
'svelte-docinfo': minor
---

fix: an `@` in a code span or a closed fence no longer starts a tag, so prose and `@example` code after one (`npm i @a/b`, `// @ts-expect-error`) stay in the docs, and `@throws` takes a bare first word as the error type only when it is capitalized (`@throws if …` recorded `if`)
