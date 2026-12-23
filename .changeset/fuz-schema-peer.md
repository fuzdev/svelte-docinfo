---
'svelte-docinfo': minor
---

deps: `@fuzdev/fuz_schema` is a peer (`>=0.8.0`), no longer a dependency. The exported schemas and the `SchemaError`s analysis throws are fuz_schema values, so a consumer that uses fuz_schema shares one copy with svelte-docinfo and `instanceof SchemaError` and schema composition work across the boundary; npm installs the peer for a consumer without it. A consumer with an older fuz_schema has to upgrade it, or npm refuses the install
