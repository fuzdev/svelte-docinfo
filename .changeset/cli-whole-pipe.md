---
'svelte-docinfo': patch
---

fix: the CLI writes its whole output to a pipe, where it stopped after the first 64 KiB or so
