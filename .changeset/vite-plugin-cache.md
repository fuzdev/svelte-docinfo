---
'svelte-docinfo': minor
---

feat: the Vite plugin keeps its output in Vite's `cacheDir`, and a build or a `vitest run` takes it when nothing the analysis read has changed

- the `cache` option turns it off
- `createAnalysisSession`, `createAnalysisLanguageService`, and `loadTsconfig` take a `system`, what reads the disk in place of `ts.sys`
