---
'svelte-docinfo': minor
---

deps: depend on `@fuzdev/fuz_schema` `^0.8.0`, its renames taken up (`literals`, `tagged_union`, and `SchemaObjectOutput`/`SchemaObjectInput` for the former `SchemaStrictObject*`); the emitted declarations print the new names, so a consumer reading them needs fuz_schema 0.8
