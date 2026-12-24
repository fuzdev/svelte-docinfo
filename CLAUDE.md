# svelte-docinfo

> static analysis for TypeScript and Svelte

Extracts structured metadata from TypeScript and Svelte 5 source via the TypeScript compiler
API — full type inference instead of manual annotations. Build-tool agnostic; consumers add
package metadata and formatting. Use cases: docs, code search, dev tools.

Published to npm and pre-1.0. Svelte 5 only: loading a component throws under an older one.

```bash
npm run check     # typecheck, test, gen --check, format --check
```

Run `gro check` and `gro gen` on the Node gro here, as `npm run check` and
`node_modules/.bin/gro gen`. On gro, `extraction_data.gen.json.ts` and
`dependency_graph.gen.json.ts` fail to load (`node:fs/promises`, `node:path`).

The gate doesn't lint, build the package, or build `examples/vite`; CI does all three.
`examples.test.ts`, which runs the example scripts, and the subprocess tests in `cli.test.ts`
run `dist/`, so run `npm run build` first, and again after a change to `src/lib`: they check
only that `dist/` exists, so an old build gets tested without a warning. `examples.test.ts`
also needs `npm run setup-examples`. The `examples/api` scripts run in a temporary copy; the
`examples/vite` build is opt-in, with
`SVELTE_DOCINFO_EXAMPLE_TESTS=1 node_modules/.bin/gro test` (the Node gro, since it spawns
`npx`).

Conventions and standing rules: the
[fuz-stack skill](https://docs.fuz.dev/skills/fuz-stack). Deliberate divergences, since the
package serves the broad Svelte ecosystem: the API is **camelCase**, files in `src/lib` are
kebab-case, and `index.ts` is a barrel. TypeScript in `src/routes` stays snake_case. For the
same reason `@fuzdev/fuz_util` is dev-only: `src/lib` never imports it, hence the local
`toErrorMessage` and `mapConcurrent`.

## Where to read

**This file is the map.** Behavioral policy lives in TSDoc beside the code, so read that
before changing behavior, and put a new fact there. Modules are in `src/lib`. A page is
`src/routes/docs/<page>/+page.svelte`, the user-facing docs, to update with the behavior it
describes.

| Working on | Read | Page |
| --- | --- | --- |
| the JS entry points, `analyze` and `analyzeFromFiles` | `analyze.ts` | `js-api` |
| the output's shape, a field | `types.ts` | `output-format` |
| a diagnostic | `diagnostics.ts` | `diagnostics` |
| extracting a function, class, type, or member | `typescript-extract-*.ts`, which share `typescript-extract-shared.ts` | `js` for JSDoc in JS |
| `typeInfo` trees, alias names TypeScript drops | `typescript-extract-type-json.ts`, `typescript-alias-registry.ts` | `structured-types` |
| exports and re-exports | `typescript-exports.ts`, `postprocess.ts` | `re-exports` |
| doc comments and tags | `tsdoc.ts` | `tags` |
| components | `svelte.ts`, with `svelte-scripts.ts` for script tags and `svelte-legacy.ts` for `export let` | `output-format` |
| CSS custom properties, `@cssprop` | `svelte-css.ts` | `component-styling` |
| the order of an analysis's passes | `analyzeCore` in `analyze-core.ts` | |
| re-analysis, caching, context files | `session.ts` | `session` |
| import resolution for `dependencies` | `dep-resolver.ts` | `session`, `build-tools` |
| tsconfig, program roots, svelte2tsx's shims | `typescript-program.ts` | `source-files` |
| which files are found and documented | `source.ts`, `source-config.ts`, `discovery.ts`, `exports.ts`, `files.ts` | `source-files` |
| the Vite plugin | `vite.ts`, `analysis-cache.ts` | `vite-plugin` |
| the CLI | `cli.ts` | `cli` |
| helpers for reading the output | `declaration-helpers.ts` | `js-api` |
| test fixtures | `src/test/fixtures/CLAUDE.md` | |

In `vite.ts`, the comments on `server` and `adoptedServers` in the plugin's body own the
lifecycle and restart policy; `vite.dev.test.ts` drives real middleware-mode servers.
`analyze.reexport-*.test.ts` and `postprocess.surface.test.ts` lock the re-export encodings.

**Barrel**: `svelte-docinfo` re-exports the common surface; `./*.js` and `./*.ts` subpaths
expose every module's full API.

## Vocabulary

*Owned*: ingested by the session. *Source* (emitted): owned, passing `isSource`, and not a
context file; only these produce a `ModuleJson`. *Gated*: in-root but failing `isSource`
(e.g. `internal/`): visible to the checker, never emitted. *Context*: files the session
reads from disk itself (gated ones, plus source dependencies nobody supplied), and any file
supplied with `context: true`. *External*: a package, an out-of-root file, or a `.d.ts`
outside the source root — a separate axis from gating (`createIsExternalFile`, not
`isSource`). *Virtual*: the `.__svelte2tsx__.ts` file each `.svelte` file becomes, which the
checker sees; the raw `.svelte` never reaches the LS.

## Rules

### Paths, order, and disk

- Every stored, compared, or keyed path is POSIX (`toPosixPath`); native paths are accepted
  at public boundaries.
- `compareStrings` makes every alphabetical order in the output; never bare `localeCompare` or
  a default `.sort()`. Members and props aren't alphabetical: they follow source order, as
  their field docs in `types.ts` say.
- Input order is sorted too (`query()`'s owned set, LS program roots, `globFiles`,
  `discoverFromExports`), so output is a function of the file set, not crawl or ingest
  order. It matters because TS prints an origin-less union in type-creation order, and root
  order sets declaration-merge order. Known limits (an unrelated edit, or `getProgram()`
  checker work before the first `query()`, can reorder such unions) are in the
  `AnalysisSession` "Input order" TSDoc. `analyze.input-order.test.ts` holds it.
- `analysis-cache.ts` keeps the output on disk for a later build, or a server that watches
  nothing, to take. Before it uses an entry, it asks `ts.sys` and the resolver again everything
  the analysis asked, and passes over the entry if an answer changed. So anything new in the
  analysis that reads the disk goes through the session's `system`, or the cache can't see it
  change.
- `dependents` come from `computeDependents` over the emitted set's forward edges, never
  from the caller.
- Exports discovery maps a `dist` `.js` to `.ts`, then `.tsx`, `.js`, `.jsx` sources, and
  `.mjs` to `.mts`, then `.mjs` (`SOURCE_EXTENSION_VARIANTS`); `generateImport` inverts it.
  Globs take every `isTypescript` extension, so one added to `isTypescript` (`source.ts`) also
  goes in `SOURCE_FILE_EXTENSIONS` (`files.ts`). For exports discovery to find it,
  `mapDistToSource` and `SOURCE_EXTENSION_VARIANTS` (`exports.ts`) have to cover it, and
  `toDistModulePath` (`declaration-helpers.ts`), behind `generateImport`, changes with them.
- Every entry point (`analyze`, `analyzeFromFiles`, the session, the Vite plugin) forwards
  `tsconfig`, `compilerOptions`, and `rootFileNames` (the CLI only `tsconfig`, as
  `--tsconfig`/`--no-tsconfig`), each by hand, so a new program option goes in all of them.

### Output shape

- Each object schema is built from a `FooEntries` const and typed by the `@nodocs` interface
  `FooSchema`, over the public interfaces `Foo` (merged with the const, so it documents with
  `mergedValue`, its docs on the const) and `FooInput`. That keeps emitted declarations
  referential and small: unnamed, every container repeats the whole tree below it.
  `diagnostics.ts` and `AnalyzeResultJson` follow suit; `dist-types.test.ts` guards it. A
  comment near the top of `types.ts` has the details.
- Arrays default to `[]`, flags to `false`. `compactReplacer` strips empties and `false`
  (except under `value`, so a literal `false` node survives); the parse helpers
  (`parseAnalyzeResult`, `parseModuleJson`, `parseDiagnostics`) restore them and are the
  stable, library-agnostic contract. So give a schema no other kind of default, and never
  give the name `value` to a field that defaults to `false`.
- The checker prints module objects as `typeof import("<absolute path>")`, which would leak
  local paths. `normalizeModulePathsInTypes` rewrites them in one whole-output pass, so a
  new printing site can't miss it. A new field that holds an author's text belongs in
  `NON_TYPE_TEXT_KEYS` (`analyze-core.ts`), which the pass skips.
- **`Diagnostic.file`** — project-root-relative (`../` for out-of-root). Producers emit the
  absolute id, never a `ModuleJson.path`; `finalizeDiagnostics` remaps virtual positions to
  `.svelte` positions (an unmappable one drops line and column), then
  `normalizeDiagnosticPaths` relativizes `file` and scrubs `message`.
- The virtual module's types live in the root `virtual-svelte-docinfo.d.ts`, never in
  `src/lib`; its header explains why.

### Types

- **Flat strings are the checker's rendering; structured fields are normalized.**
  `typeSignature` keeps the checker's text, truncation and member order included (for
  alias-lost types it isn't what editor hover shows). Two exceptions: module paths are
  rewritten (`normalizeModulePathsInTypes`, above), and the checker's optional-widening
  `undefined` is stripped from every member-type position so `optional: true` carries it
  alone. `null` and an `undefined`-only annotation are kept. Flat strings strip only at top
  level; trees strip at every optional position. Under `exactOptionalPropertyTypes`, property
  sites don't strip (`optionalWidened`); parameters and tuple elements always do. An omittable
  parameter's top-level `undefined` goes whether widened, written, or inferred
  (`b: T | undefined = x` → `T`).
- Trees follow a site's written annotation where one exists (`followWrittenAnnotation`), so a
  tree and its flat sibling can name a type differently (`Uuid` beside
  `string & Brand<"Uuid">`).
- `typescript-extract-type-json.ts` holds the policy primitives the flat-string paths share
  (`optionalWideningTarget`, `referenceSymbolName`, tuple helpers), so strings and trees
  can't drift.
- Name a type through `linkableAliasSymbol`, never `aliasSymbol`: svelte2tsx-generated
  aliases count as none. Where TypeScript drops an alias, a tree takes only a name that the
  site's annotation writes or an alias that the output documents (`recoveredReference`).

### Doc comments

- In a module comment only a line-leading `@` starts a tag (`parseCommentText`);
  declarations follow TS, which also starts one mid-line after whitespace. In both, an `@`
  in a code span or a closed fence starts none (`readBlock`), a departure from TS and editor
  hovers: wrap `ts.getJSDocTags(node)` in `readTags`, and use `readParameterTags` for a
  parameter, never `ts.getJSDocParameterTags`.

### Re-exports

- **Non-emitted canonicals** (gated, a context file, a module left out of `exports`) → a
  full alias even for a same-name re-export, with `aliasOf.module` dangling by design and no
  `reExports` edge. The predicate is `ExtractContext.isEmittedFile`, not `isSource`, so no
  edge or `starExports` entry points at a module the output lacks.
- **Virtual-less components** (transform failed, or never supplied) → read by the path of a
  relative `.svelte` specifier (`ExtractContext.svelteFileStatus`), never through the
  `svelte` package's ambient `*.svelte` module, so unrelated files can't change the reading
  (`virtuallessSvelteReExport`).

### Component styling

- `cssCustomProperties` is a full take, never filtered at analysis; the entries carry the
  facts a consumer picks the styling API by. `isLikelyStylingHook` is a consumer helper the
  analyzer never applies.

## Not Supported

Limits that read as bugs. One that isn't here can still be deliberate: check the field's doc
in `types.ts`, the kind's doc in `diagnostics.ts`, `svelte-legacy.ts` for `export let`, and the
limits on the `introduction`, `js`, `tags`, `component-styling`, `re-exports`, and
`source-files` pages.

- CommonJS isn't modeled. `CommonjsUnsupportedDiagnostic` says which files warn and which
  don't.
- Glob discovery documents same-stem sources side by side (`a.ts` beside `a.tsx` or `a.js`)
  as separate modules, and `generateImport` gives both the one shipped specifier
  (`pkg/a.js`); exports discovery picks one per entry, in TypeScript's order.
- A self-name import through an `exports` entry listing `import`/`default` before `types`
  resolves to the JS target, since `allowJs` is forced on (without it TypeScript tries
  `types` first). List `types` first, as TypeScript recommends.
- A same-name `@typedef {import('./a.js').A} A` documents as a type alias of its own,
  with no `aliasOf`, as its TS twin `type A = import('./a.js').A` does, never as a re-export
  edge.
- A tag in a fence still counts where the checker reads the JSDoc itself: in JS, one such as
  `@typedef`, `@overload`, `@param {T}`, or `@private`. An `@` in a fence in a `@property`'s
  text cuts that text and drops the properties after it.
- JS expando assignments outside a class (`A.prototype.x = …`, `A.x = …`) aren't class
  members, though a type alias over the class lists the instance ones (the checker's
  property set, `@private` ones included).
- Literal member names are unquoted (`memberNameText`), in brackets too (`['a']`); an
  interface property with any other computed name (`[k]: string`) is skipped with no warning,
  and a method keeps its source text (`[k]`).
- A generic call or construct signature an interface's `extends` reaches at two
  instantiations lists at most once, for the first entry to reach its declaration. With
  `type P = Box<number> & {…}` and `type Q = Box<string> & {…}`, `extends P, Q` lists only
  `(v: number)`, and `extends Box<string>, P` lists neither, since a named base keeps its own.
  The alias twin `P & Q` lists both.
- An interface extending an alias of `typeof C`, where neither the project's class `C` nor a
  base of it writes a constructor, lists no `(construct)` (the synthesized signature has no
  declaration); the alias twin lists it.
- An HTML `@component` comment's braced `@throws {T}` resolves only global types, so
  `{Foo[]}` has no `typeInfo` for a project's `Foo`. A mid-line `@` in the comment drops
  every `typeInfo` in it.
- Silently dropped: indirect external re-exports, an `export *` whose specifier doesn't
  resolve, the type-only marker of a `starExports` or `externalStarExports` entry and of a
  synthesized alias (`export type {c as d} from`).
- A named or `export * as` re-export that doesn't resolve (a missing file or package, or a
  name the module lacks) documents as a bare `kind: 'variable'`, with no warning. One from a
  missing relative `.svelte` file documents nothing.
- A virtual-less component re-exported through a non-relative specifier (a `paths` alias
  like `$lib/…`) still depends on the ambient `*.svelte` module: a bare `variable`, or an
  `externalReExports`/`externalStarExports` entry once another component has a virtual.
- **Render mode** — legacy or runes is svelte2tsx's reading (`classifyRenderMode`, off the
  `$$render` return's `bindings`), since analysis never sees the compiler's `runes` option.
  A component whose only rune is `$inspect`, or is in its `<script module>`, reads as
  legacy.

## Dependencies

- **Peers**: `svelte` and `svelte2tsx` (eagerly imported by everything that analyzes, so
  needed even for TS-only analysis); `typescript`, so consumers don't carry a second TS; and
  `@fuzdev/fuz_schema`, since the exported output schemas and the `SchemaError`s analysis
  throws are its values, and a second copy would break `instanceof` and schema composition
  for a consumer that uses it. `vite` is optional, for the Vite plugin only.
- **Not a dependency**: `zod`. Nothing under `src` imports it (a `types.test.ts` guard), and
  it doesn't resolve locally, so a fixture importing it would silently type as `any`; tests
  that need a real schema library use `@fuzdev/fuz_schema`.

## Development

A change to the output changes fixtures' generated `expected.json`. Regenerate with
`gro task src/test/fixtures/update.task.ts`, or one set with
`gro task src/test/fixtures/ts/update.task.ts`. Then run `node_modules/.bin/gro gen`: an
output change can change `extraction_data.json`, and a new module or import in `src/lib`
changes `dependency_graph.json` (`architecture_layout.test.ts` fails on a module it lacks).

`vite.config.ts` imports the plugin from source (`./src/lib/vite.ts`), not the
`svelte-docinfo/vite.js` self-reference: Gro resolves the Vite config before building, so a
`dist/` import breaks `gro check` on a fresh checkout. The dev server
restarts itself when you edit a `src/lib` module that the plugin imports. The examples
exercise the packaged entry.
