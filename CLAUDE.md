# svelte-docinfo

> static analysis for TypeScript and Svelte

Extracts structured metadata from TypeScript and Svelte 5 source via the TypeScript
compiler API — full type inference instead of manual annotations. Build-tool agnostic;
consumers add package metadata and formatting. Use cases: docs, code search, dev tools.

Conventions: [fuz-stack skill](https://github.com/fuzdev/docs.fuz.dev), with one deliberate
divergence: the API is **camelCase**, since the package serves the broad Svelte ecosystem.
For the same reason `@fuzdev/fuz_util` is dev-only: `src/lib` never imports it, hence the
local `toErrorMessage` and `mapConcurrent`.

**This file is the map.** Behavioral policy lives in TSDoc beside the code; each section
points to the TSDoc that owns it, so read that before changing behavior. User-facing docs
are the tomes in `src/routes/docs/` (guides for the Vite plugin, CLI, and JS API, then
topic guides and references; `tomes.ts` orders them). Examples: `examples/vite/`, `examples/api/`,
`examples/cli/`.

## Capabilities

- **Type resolution** — imported types, generics, inferred types. Every member type is
  checker-backed.
- **Structured types** — optional `typeInfo` (`TypeJson`, a recursive fuz_schema
  schema) beside the flat type strings, on variables, type aliases, variable members,
  component props, parameters, and tuple elements; `returnTypeInfo` on functions, function
  members, and overloads. Types the output carries as source text have trees beside them
  too (`resolveWrittenTypeInfo`): a generic's `constraintInfo`/`defaultTypeInfo`, a braced
  `@throws` entry's `typeInfo` (`applyThrowsTypeInfo`), and `extendsInfo`/`implementsInfo`,
  which hold one node per heritage entry whatever its shape, aligned by index. These trees
  follow the written text: written type arguments and names (as exported), array syntax
  over the written element, computed types (`keyof`, `typeof`, indexed access) as
  terminal text nested and no tree at the root; union members and tuple elements follow
  their written members as annotated sites do (below). Policy: the
  `TypeJson` schema TSDoc (`types.ts`) and `typescript-extract-type-json.ts`.
  - **Absence** — absent when the flat string is the whole story (intrinsics, bare
    references, object/function roots); relaxed at type-alias roots, where the flat string
    is just the alias name, at recovered roots, at an object or function root printed
    from its written literal, and wherever a member followed its written node.
  - **Shape** — union/intersection members keep alias names. Union members take the written
    order (the alias right-hand side, else the site annotation, falling back to the
    checker's order), nullish last. A lost union written as one member (`Lost | null`, at
    the site or in an alias right-hand side) stays one `reference` member at its written
    position. `true | false` collapses to `boolean`; the optional-widening `undefined` is
    dropped. Literal `value`s JSON can't carry (bigint, non-finite) are strings. Named
    generic instantiations are `reference` nodes with `typeArgs`; other callables are
    `function`; a class's, enum's, or namespace's value side (`typeof A`) is terminal
    `other` text, never a `reference` to the instance type. Object literals and functions
    stay terminal `text` (the checker's, with the optional widening stripped inside,
    `printTypeText`, or the written literal's where the checker's loses a written name,
    below), untruncated up to 1000
    chars, then the checker's shortened rendering. Depth caps at 5, degrading to
    `{kind: 'other'}`.
  - **Written annotations** — where a site has a written annotation, the tree follows it
    (`followWrittenAnnotation`): a reference or array reads through
    `resolveWrittenTypeInfo` (written arguments and name, `Uuid` over its branded
    expansion), a computed type is `{kind: 'other', text}` over its source even at the
    root (the flat string can print the expansion; a `typeof` query's head as the name its
    module exports, `opaqueWrittenText`), and a written intersection the checker
    distributed over a union is an `intersection` of the written members. A written union's
    members and a written tuple's elements usually follow their own written nodes
    (`followWrittenMember`; `keyof A | null` keeps `keyof A`),
    where that reads as something other than the usual build (`followedOver`), and a
    followed member keeps a tree its flat string would otherwise stand in for. A written
    union or tuple whose type is written two ways at one site
    (`[keyof A | null, 'a' | null]` over one `'a' | null`) orders but never follows
    (`WrittenUnionEntry.ambiguous`). An object or function type literal
    whose checker printing loses a name the source wrote (a lost alias, a computed type)
    is terminal text printed from the written node (`writtenLiteralNode`: comments dropped,
    import renames resolved, a computed subtype the checker names by that name), at the root
    too; one the checker prints with every written name keeps the checker's text, or stays
    absent at the root. A name the
    usual reading already carries wins: a registry hit over a written generic
    (`Infer<typeof S>` stays `SOutput`), a checker alias or flat-string name over computed
    text (`A['b']` stays `B`). Not followed: a type-alias declaration root (it documents
    its definition), an annotation that isn't the site's own type (a snippet parameter's),
    the names in `JSDOC_REMAPPED_NAMES` when written in JSDoc, a `typeof` over a name from a
    package or `.d.ts`, any `typeof` in a Svelte component's script (svelte2tsx writes its
    own for legacy props), svelte2tsx's names, a module-private alias the checker reads
    through (`type P = Box` reads as `Box`; a dropped one written without type arguments is
    still recovered by name), and the members of an alias's right-hand side (they order
    a union, but only a site's own annotation is followed). A tree the flat string already matches stays absent; a bare written reference whose flat
    string prints filled-in defaults keeps its node.
  - **Default type arguments** — a reference drops trailing type arguments identical to
    their parameter's default (`withoutDefaultTypeArgs`), so `x: A` isn't `A<Default>`.
  - **Name recovery** — TypeScript drops the alias of a type over an indexed access or
    conditional (`z.infer<typeof S>`). svelte2tsx-generated aliases count as none
    (`linkableAliasSymbol`). Two channels recover `{kind: 'reference', name}`: the
    **written** channel resolves the site's annotation through import renames
    (`specifierExportedName`), and the **registry** channel (`buildAliasRegistry`) matches
    by type identity against exported, non-`@nodocs`, non-generic lost aliases of emitted
    modules, so unannotated positions recover too; its hits carry `module`, always an
    emitted module. Never name what
    the project didn't declare. Unrecovered losses emit `alias_lost`. A brand the checker
    names by a generic's instantiation (`Branded<string, "Uuid">` for
    `type Uuid = Infer<typeof Uuid>`, `isGenericallyNamedBrand`) isn't lost, but recovers
    the same way: the registry takes only the alias named by the brand's own literal
    (`isRenamedBrand`), so `type MemberId` over the same brand never claims it, and a
    brand's own non-generic alias (`type H = string & Brand<'H'>`) stays the checker's.
- **Member projection** — type-alias and interface properties share
  `populatePropertyMember`: a callable becomes `kind: 'function'`, anything else gets
  `typeSignature` + `typeInfo`. A callable written as a property (`now: () => number`, or
  one with no method-syntax declaration) carries `property: true`; a method doesn't. A
  callable property written with a named function type (`handler: Handler`) carries its
  `typeInfo` reference, the name its expanded signature loses. External-origin call signatures are filtered first, so
  `run?: typeof spawn` stays a `variable`. Class fields stay `variable` even when
  function-typed. Interfaces enumerate their own members plus what a computed `extends`
  entry contributes (`z.infer<typeof S>`, `Omit<Base, 'a'>`), projected as the alias path
  projects the same type; a named interface or class base keeps its members
  (`extractComputedHeritageMembers`). Literal member names are unquoted
  (`memberNameText`), in brackets too (`['a']`); an interface property with any other computed name is
  skipped, and a method keeps its source text.
  - **JS classes** read as the checker does: JSDoc modifiers (`extractModifiers`),
    `@implements`/`@extends {Base<T>}` heritage, and `this.x = …` assignments as `variable`
    members (`collectThisAssignedMembers`, whose TSDoc owns typing, modifier, and doc
    rules). One departure, toward the TS twin: an inherited name assigned without a written
    field stays the base's.
- **TSDoc/JSDoc** (`tsdoc.ts`) — `@param`, `@returns`, `@throws`, `@example`,
  `@deprecated`, `@internal`, `@see`, `@since`, `@default`, `@module`, `@nodocs`,
  `@mutates`, `@cssprop`. `@return` is read as `@returns`, `@defaultValue`/`@defaultvalue`
  as `@default`, and `@cssproperty` as `@cssprop`.
  - `@internal` is a marker (`internalMessage`), not an exclusion. `@nodocs` removes a
    declaration from docs and duplicate checking; it applies to declarations and export
    statements only.
  - Module comments parse through the same `parseComment` (`parseModuleComment` rewraps
    the text, `@module` lines dropped, for TS, Svelte script, and HTML comments alike):
    prose is `moduleComment`, and `@example`/`@deprecated`/`@see`/`@since`/`@internal`
    land on the module's same-named fields (`toModuleDocFields`). Declaration-only tags
    (`@param`, `@returns`, `@mutates`, `@throws`, `@default`, `@nodocs`, `@cssprop`) warn
    `misplaced_tag` and drop (`warnModuleCommentTags`); unknown tags drop silently.
    In a module comment only a line-leading `@` starts a tag (`parseCommentText`);
    declarations follow TS, which also starts one mid-line after whitespace. In both, an
    `@` in a code span or a closed fence starts none (`readBlock`), a departure from TS and
    editor hovers: read a node's tags through `readTags` or `readParameterTags`, not
    `ts.getJSDocTags`. A block is a module comment only by a `@module` line.
  - `@cssprop {<syntax>} [--name=default] - description` (the Custom Elements Manifest
    form, `parseCsspropTagText`; syntax, brackets, and default optional) documents a
    component's CSS custom property, from the component's doc comment only (see Svelte
    Component Analysis). A tag naming no `--` property, and one repeating a name, land in
    `cssPropertyProblems` (doc content still, so a comment of broken tags alone wins the
    slot and gets warned), which the component warns `malformed_tag` / `duplicate_tag`. On any other exported declaration any `@cssprop`, parsed or not, warns
    `misplaced_tag` (`analyzeDeclaration`'s `warnMisplacedCssprop`, off for svelte2tsx's
    generated component, which carries the HTML comment); members and props drop it
    silently.
  - An unbraced `@throws` takes its first word as the type when it is capitalized or in
    backticks; prose (`@throws if …`) is all description.
  - `@mutates` splits target from description at ` - `. Dotted `@param obj.prop` fills
    `ParameterJson.propertyDescriptions`, including the tags TS nests under a braced
    `@param {object} obj` (`collectParamTag`). A destructured parameter takes the `@param`
    in its position, as TS does (`destructuredParamTag`), with its dotted keys, and carries
    the tag's name in `docName`; a callable property's function type, which TS gives no
    JSDoc, takes the property's tag in that position (`callablePropertyParamTag`). An
    array pattern's `@param [a, b] - x` (`isArrayPatternParamTag`) documents an array
    parameter by position with no `docName`.
  - A parameter is `optional` whenever a caller may omit it (`checker.isOptionalParameter`:
    `?`, an initializer, JS `@param {T} [b]` or `{T=}`), in TS and JS alike. A bracketed
    `[b=0]` supplies `defaultValue` when there's no initializer (`jsdocParamTagDefault`).
  - `@default` lands on variables, component props, and function/variable members, never
    on top-level functions, overloads, or constructors.
  - Text is kept raw (inline `{@link}` survives); rendering is the consumer's concern.
- **Signature facts** (`applyReturnType`) — beside `returnType`, which stays the checker's
  `boolean` or `void`, `returnPredicate` (`{parameterName, asserts, type, typeInfo}`) carries
  a type predicate or assertion, and `thisType`/`thisTypeInfo` a declared `this` parameter,
  which `parameters` leaves out. A destructured parameter keeps TypeScript's positional
  `name` (`__0`) and carries its binding pattern, printed on one line, in `pattern`.
  `GenericParamJson.modifiers` lists a type parameter's `const`, `in`, and `out`.
- **Overloads** — every public signature with its own JSDoc (`extractOverloads`);
  `@param`/`@returns` flow to their overload, and the primary overload (the one the
  member's docs come from, by identity) documents the symbol. Symbol-scope tags on another
  overload warn `misplaced_tag`; signatures from the parent's type, borrowed (`m: typeof g`)
  or written in it (`m: {(a: A): B}`), have no primary and warn nothing. A documented
  implementation is hidden, as TS hides it, and warns `implementation_doc_hidden` (in JS, of several blocks in a row, only for the last). JS `@overload` (`jsdocOverloadSignatures`) documents like a
  TS overload, on functions, arrows, methods, and constructors, never accessors.
- **Merged value+type symbols** — `const Foo = z.strictObject(...)` +
  `type Foo = z.infer<typeof Foo>` documents the type (`selectDeclarationNode`), with
  `mergedValue: true` (also a runtime value; `generateImport` emits a value import). When
  the type has no JSDoc, the const's is used. Class+interface merges document the class.
- **JSDoc type declarations (JS)** — `@typedef`/`@callback` are type aliases on every alias
  path (`isTypeAliasLike`), `const A` + `@typedef A` merges like `const` + `type`, and an
  `@enum` const is `kind: 'enum'` (`isJSDocEnumSymbol`). Docs follow TS hover: a typedef
  block (`isTypedefBlock`, in `.ts` files too) is the typedef's, never the declaration
  below's; deliberate departures are in the `typedefOwnsBlock` TSDoc. A `@typedef` in a
  component's HTML comment documents nothing (`isStrayComponentTypedef`).
- **JSDoc annotations (JS)** — `@template` tags are `genericParams`
  (`signatureTypeParameters`), and `@type`/`@param`/`@property`/`@returns` types are the
  site's written annotation (`writtenTypeAnnotation`), feeding name recovery and written
  union order. A `.ts` file's JSDoc types annotate nothing.
- **Svelte 5 components** — props, generics, snippets, and `acceptsChildren` via svelte2tsx
  and the checker, including JS components and legacy `export let` components (see Svelte
  Component Analysis).
- **Component custom properties** — `cssCustomProperties`: every CSS custom property a
  component's styles read through `var()`, with the facts that tell a styling hook from a
  token (`fallback`, `setLocally`, `nestedInFallback`, an `@property` `syntax`), plus the
  ones its doc comment documents with `@cssprop` (see Svelte Component Analysis).
- **Runes** — `$state`, `$state.raw`, `$derived`, `$derived.by`, detected syntactically in
  every file (`reactivity`).

## Architecture

### Modules

**Low-level** (compiler API)

- `typescript-program.ts` — `createAnalysisProgram` (one-shot `ts.Program`),
  `createAnalysisLanguageService` (persistent LS), `loadTsconfig`, `RootFileNames`.
  - `loadTsconfig` parses relative to the config's own directory (as `tsc -p` does) and
    throws when the config or its `extends` chain fails to load (SvelteKit's tsconfig before
    `svelte-kit sync`); option-level diagnostics and TS18003 don't throw. `tsconfig: false`
    uses `DEFAULT_COMPILER_OPTIONS` (strict, since TS's own defaults are non-strict before
    6); it's explicit, never a fallback.
  - `rootFileNames` replaces the program's roots, which otherwise scale cold cost with the
    project. Narrowing can lose the ambient types in a file that the session
    doesn't hold and nothing imports (what is typed through them can
    change, often to `any`); `declarationFileRoots` keeps the `.d.ts` roots. Every entry point
    forwards `tsconfig`, `compilerOptions`, and `rootFileNames` (the CLI only `tsconfig`, as
    `--tsconfig`/`--no-tsconfig`).
  - `createIsExternalFile`/`createIsExternalPath`: outside the root, under `node_modules`,
    or a `.d.ts` outside the source root. A different axis from `isSource`.
  - `allowJs` is always forced on (`withAllowJs`, in both program paths; `checkJs` stays as
    configured), so `.js`/`.mjs`/`.jsx` modules document, and type their TS importers, under
    a tsconfig without it. Unconditional, so output is a function of the file set;
    `getCompilerOptions` returns the forced options, so the default resolver matches the
    program on self-name imports, the one resolution path that reads `allowJs`.
  - Virtual files are `VirtualFileEntry` (`{content, scriptKind?}`). Both hosts answer
    `directoryExists` from served files (`createOwnedDirIndex`), so in-memory files in
    directories absent from disk resolve.
  - A program with Svelte virtuals also roots svelte2tsx's `svelte-shims-v4.d.ts`
    (`getSvelteShimRoots`); without it every component is `any`. Generated aliases
    (`$$ComponentProps`, the shims' `__sveltets_2_PropsWithChildren`) are nameless to the
    `TypeJson` builder (`linkableAliasSymbol`, `isSvelteShimPath`), though flat strings
    print them as the checker does.
- `typescript-extract-*.ts` — per-kind extractors, `@internal`, imported directly (no
  barrel):
  - `-shared.ts` — `ExtractContext` (pass-constant: checker, diagnostics,
    `isExternalFile`, `isEmittedFile`, `aliasRegistry`, `exactOptionalPropertyTypes`) via
    `createExtractContext`; declaration kind inference and selection; signature/property
    projection (`populateCallableMember`, `populatePropertyMember`); the optional-widening
    gate (`optionalWidened`); external filtering (`filterDocumentedProperties`,
    `applyHeritageExternalTypes`); class visibility (`isPrivateMemberDeclaration`); rune
    detection.
  - `-function.ts`, `-type.ts` (aliases, interfaces, enums), `-class.ts`,
    `-type-properties.ts` (alias property enumeration, `hasExtractableProperties`).
  - `-type-json.ts` — `resolveTypeInfo` (the `TypeJson` builder), registry types, and the
    policy primitives the flat-string paths share (`optionalWideningTarget`,
    `referenceSymbolName`, tuple helpers), so strings and trees can't drift.
- `typescript-alias-registry.ts` — `buildAliasRegistry(sources, checker)`. `analyzeCore`
  runs it; direct `analyzeModule`/`analyzeSvelteModule` callers run it themselves or get
  written-channel recovery only.
- `typescript-exports.ts` — `analyzeTypescriptModule`, `analyzeExports`,
  `analyzeDeclaration`, `extractModuleComment`: alias chains, namespace classification,
  re-export JSDoc routing, merged symbols, `alias_lost`.
- `tsdoc.ts` — `parseComment`, `applyToDeclaration`, `cleanComment`, `hasDocContent`,
  and the text-level `parseCommentText`/`parseModuleComment`/`toModuleDocFields`.
- `diagnostics.ts` — `Diagnostic` (a union on `kind`), `DiagnosticKind`,
  `DiagnosticSeverity`, `parseDiagnostics`, read helpers (`hasErrors`, `errorsOf`,
  `byKind`, `formatDiagnostic`, …).
- `log.ts` — `AnalysisLog` (`info`/`warn`/`error`): progress, separate from diagnostics.

**Mid-level**

- `svelte.ts` — `analyzeSvelteModule`, `transformSvelteSource`; script and module-comment
  extraction from the *original* source; render mode (`classifyRenderMode`); props anchors
  (`resolveRunesPropsAnchor`, `resolveExportLetPropsAnchor`); snippet helpers;
  `remapVirtualDiagnosticPositions`.
- `svelte-scripts.ts` (`@internal`, not in the barrel) — `findScriptTags`,
  `scanScriptTags`, `isModuleScript`, `findHtmlComments` (skips script and style text,
  attribute values, and expressions), `blankVerbatimContent`, `toSvelte2tsxSource` (the copy
  svelte2tsx reads).
- `svelte-legacy.ts` (`@internal`, not in the barrel) — `scanLegacyExports`,
  `resolveLegacyPropsAnchor`.
- `svelte-css.ts` (`@internal`, not in the barrel) — `analyzeComponentCss` (every
  custom property read, found at transform onto `SvelteVirtualFile.css`), `scanCssVarReads`
  (outermost `var()` reads in CSS text), `documentCssProperties` (the `@cssprop` merge),
  `findCsspropTagLine`.
- `source.ts` — `SourceFileInfo`, file-type predicates (`isTypescript`: `.ts`, `.mts`,
  `.tsx`, `.js`, `.mjs`, `.jsx`; not `.cjs`/`.cts` or `.d.ts`/`.d.mts`), virtual-path helpers
  (`stripVirtualSuffix`, `SVELTE_VIRTUAL_SUFFIX`), `isSvelte2tsxGeneratedExport`,
  `getDefaultAnalyzer`.
- `paths.ts` — `toPosixPath`, `isAbsolutePosixPath`. Every stored, compared, or keyed path
  is POSIX; native paths are accepted at public boundaries.
- `dep-resolver.ts` — `ImportResolver` (`{resolve, identity, invalidate?}`),
  `ResolveImport`, `normalizeResolveImport`, `createDefaultResolver` (TS resolution,
  extended to `.svelte`, `.css`, and other files TS doesn't read by `resolveModuleOrFile`, which
  the checker's hook shares), `lexImports` (syntax-only parse, TSX for a `.tsx`/`.jsx` path),
  `noDepsResolver`.
- `concurrency.ts` — `MAX_FILE_CONCURRENCY`, `MAX_RESOLVE_CONCURRENCY`, `mapConcurrent`.
- `error.ts` — `toErrorMessage`.
- `schema.ts` (not in the barrel) — `parseWithSummary` (the `parse*` helpers throw through
  it, listing every reported issue, with a closing line when fuz_schema's cap of a hundred
  may have cut the list); a leaf importing only `@fuzdev/fuz_schema`.
- `source-config.ts` — `ModuleSourceOptions`, `DEFAULT_SOURCE_OPTIONS`,
  `createSourceOptions`/`normalizeSourceOptions`, `ExcludeOption`, `isSource`,
  `extractPath`, `extractDependencies`, include widening
  (`createSourceOptionsWithInclude`), the baseline exclusions.
- `types.ts` — the output schemas (`@fuzdev/fuz_schema`): `ModuleJson`, `DeclarationJson`,
  `MemberJson`, `TypeJson`, `OverloadJson`, …, plus `parseModuleJson`. Field-level policy
  lives here. Each object schema is built from a `FooEntries` const and typed by the
  `@nodocs` interface `FooSchema`, over the public interfaces `Foo` (merged with the const,
  so it documents with `mergedValue`, its docs on the const) and `FooInput`, extending the
  output and input `s.object` computes, which the interface path documents as members
  (computed heritage); tagged unions go unannotated (fuz_schema types them
  `s.TaggedUnionSchema<…>` over the options' names) and the tagged unions are written out
  over those names; the recursive `TypeJson`/`TupleElementJson` are `s.Schema<…>`.
  That keeps emitted declarations referential and small: unnamed, every container repeats
  the whole tree below it. `diagnostics.ts` (whose shared base fields are a written-out
  `BaseDiagnosticEntries` type) and `AnalyzeResultJson` follow suit; `dist-types.test.ts`
  guards it.
- `declaration-build.ts` — permissive build types (`DeclarationJsonBuild`,
  `MemberJsonBuild`: every field optional but `kind`) and the per-module analysis records
  (`ModuleAnalysis`, …). The schemas validate at `parseModuleJson`.
- `declaration-helpers.ts` — `getDisplayName`, `generateImport` (`specifier: 'source'`
  for a package exporting source extensions), `compactReplacer`,
  `isKind`, `isLikelyStylingHook` (the documented and likely-hook entries of
  `cssCustomProperties`) and `groupCssCustomProperties` (hooks, local, reads), and the
  renderer contract `typeJsonToTokens`/`typeJsonToText` (a corpus test tokenizes every
  fixture tree).
- `postprocess.ts` — pure passes: `mergeReExports`, `resolveComponentAliases`,
  `findDuplicates`, `sortModules` (phase 2), and `computeDependents` (run by
  `session.query` before `analyzeCore`); `resolveExportSurface`; `compareStrings`.
  - `compareStrings` orders all output; never bare `localeCompare` or a default `.sort()`.
  - Input order is sorted too (`query()`'s owned set, LS program roots, `globFiles`,
    `discoverFromExports`), so output is a function of the file set, not crawl or ingest
    order. It matters because TS prints an origin-less union in type-creation order, and
    root order sets declaration-merge order. Known limits (an unrelated edit, or
    `getProgram()` checker work before the first `query()`, can reorder such unions) are in
    the `AnalysisSession` "Input order" TSDoc.

**High-level**

- `analyze.ts` — one-shot `analyze` and `analyzeFromFiles`, each a single-use session.
- `session.ts` — `createAnalysisSession` (see Incremental Analysis).
- `analyze-core.ts` — `analyzeCore` (the two-phase loop), `analyzeModule`,
  `finalizeDiagnostics`, `normalizeDiagnosticPaths`, `normalizeModulePathsInTypes`,
  `OnDuplicates` (the opt-in flat-namespace check; any mode emits `duplicate_declaration`),
  and the envelope schemas `AnalyzeResultJson`/`AnalyzeResultJsonWire` with
  `parseAnalyzeResult`.
- `vite.ts` — default export `svelteDocinfo`, serving `virtual:svelte-docinfo`. Vite 6+,
  one dev server at a time. The comments on `server` and `adoptedServers` in the
  plugin's body own the lifecycle and restart policy; `vite.dev.test.ts` drives real
  middleware-mode servers.
  - Hooks: `configResolved`, `buildStart`, `buildEnd` (disposes the session),
    `resolveId`/`load`, `configureServer` (watch plus debounced re-analysis, gated on
    `isSource(file) || session.has(file)`).
  - Only the files discovery selected are inputs. Other edits pass with the context role,
    and an `add` re-runs discovery, aiming at dev output that matches a cold build of the
    same tree. Changed output reloads the page if the browser loaded the module (no HMR boundary: the module is data).
  - Types live in the root `virtual-svelte-docinfo.d.ts`; its header explains why.
  - `analysis-cache.ts` (`@internal`, not in the barrel) — the output kept on disk for a
    start that watches nothing. It holds by asking again everything the analysis asked
    `ts.sys` and the resolver, so anything new that reads the disk goes through the
    session's `system`, or the cache can't see it change.

**Filesystem helpers** — `discovery.ts` (`discoverSourceFiles`), `files.ts` (`loadFile`,
`globFiles`, `deriveIncludePatterns`), `exports.ts` (`parsePackageExports`,
`discoverFromExports`, `createBlockedSpecifierChecker`).

**CLI** — `cli.ts` (`runCli`, commander) and `main.ts` (shebang entry, `dist/main.js`).

**Other** — `logo.ts` (docs-site SVG data, not in the barrel).

**Barrel**: `svelte-docinfo` re-exports the common surface; `./*.js` and `./*.ts` subpaths
expose every module's full API.

### Two-Phase Analysis

`analyzeCore` runs, in order:

0. **Pre-passes** — a file the dispatch would skip (`findModuleSkip`, `module_skipped`)
   leaves the emitted set with every edge naming it, so no edge points at a skipped file;
   then `buildAliasRegistry` over the emitted set, Svelte modules read through their
   virtuals.
1. **Module analysis** — dispatch by file type (TS, Svelte, CSS, JSON), collecting
   declarations and re-export facts; a Svelte file whose transform failed gets a `partial`
   placeholder.
   - Then owned Svelte files that emit nothing (`contextSvelteFiles`: gated, or ingested as
     context) are analyzed only when an emitted component alias references them, as
     lookup-only context.
2. **Linking** — `mergeReExports`, `resolveComponentAliases`, `sortModules`,
   `findDuplicates` (only with `onDuplicates`), then `normalizeModulePathsInTypes` and
   `finalizeDiagnostics`, which rewrite phase 2's output in place.

### Sources and Scope

- **Vocabulary** — *owned*: ingested by the session. *Source* (emitted): owned, passing
  `isSource`, and not a context file; only these produce a `ModuleJson`. *Gated*: in-root
  but failing `isSource` (e.g. `internal/`): visible to the checker, never emitted.
  *Context*: files the session reads from disk itself (gated ones, plus source
  dependencies nobody supplied), and any file supplied with `context: true`. *External*: a
  package, an out-of-root file, or a `.d.ts` outside the source root — a separate axis
  from gating.
- **`SourceFileInfo`** — `{id, content, dependencies?}`, from disk, memory, or a build
  pipeline. Owned content is served to the checker before the disk fallback; `query()`
  gates emission through `isSource` (under `sourcePaths`, not matching `exclude`).
- **Reverse edges** — `dependents` come from `computeDependents` over the emitted set's
  forward edges, never from the caller.

**Discovery** (`discovery.ts`, `exports.ts`, `source-config.ts`):

- **Modes** — `'auto'` (default: `package.json` exports, falling back to globs),
  `'exports'` (strict: throws when exports is missing or resolves to no source files, or
  when several `sourcePaths` have the project root as their source root), `'glob'`.
  `include` collapses `'auto'` to glob; combining it with `'exports'` throws.
- **Extensions** — exports discovery maps a `dist` `.js` to `.ts`, then `.tsx`, `.js`,
  `.jsx` sources, and `.mjs` to `.mts`, then `.mjs` (`SOURCE_EXTENSION_VARIANTS`);
  `generateImport` inverts it. Globs take every `isTypescript` extension.
- **Include widening** — each include pattern's static base joins `sourcePaths`
  (`createSourceOptionsWithInclude`, shared by `analyzeFromFiles` and the Vite plugin). A
  root-crossing pattern makes the whole project root source, and logs it.
- **`exclude`** — one field, applied at discovery and at `isSource`. Default
  `['**/*.{test,spec}.{ts,mts,tsx,js,mjs,jsx}', '**/internal/**']`; an array replaces it, a
  `(defaults) => patterns` callback extends it.
- **`src/lib/internal/`** — modules that ship for public modules to import but aren't
  documented, usually paired with an `"./internal/*": null` exports key, which exports
  discovery honors with Node's best-match semantics (`createBlockedSpecifierChecker`).
- **Always-on guards** — outside the default `exclude`, since a user `exclude` replaces it
  wholesale. `node_modules` and dot-directory segments below a source path are never
  source, matched relative to that path (an explicit dot-dir `sourcePaths` entry works;
  `dist`/`build` aren't excluded). `sourcePaths`/`sourceRoot` entries and absolute patterns
  outside `projectRoot` throw; in-root absolute paths relativize. `'/src/lib'` is
  filesystem-absolute, not shorthand.

### Svelte Component Analysis

Svelte 5+ only, enforced at runtime (svelte2tsx output changed too much across versions).
The workflow is in the `analyzeSvelteModule` TSDoc; the policies:

- **Virtuals** — each `.svelte` file becomes a `.__svelte2tsx__.ts` virtual the checker
  sees; the raw `.svelte` never reaches the LS. `.svelte` imports, by a relative or absolute
  path, `paths`, or package.json `imports`, map to virtuals via `resolveModuleOrFile`.
  `<script module>` exports analyze through the virtual, with svelte2tsx internals filtered
  (`isSvelte2tsxGeneratedExport`) and positions remapped to the original source.
- **Script tags** — only a top-level `<script>` is the instance or module script, as in
  Svelte. `findScriptTags` (`svelte-scripts.ts` TSDoc) settles the scripts-first case by
  regex (`provenTopLevel`) and otherwise asks Svelte's parser. It runs once at transform;
  the result rides the virtual (`SvelteVirtualFile.scriptTags`).
- **Render mode** — legacy or runes is svelte2tsx's reading (`classifyRenderMode`, off the
  `$$render` return's `bindings`), since analysis never sees the compiler's `runes` option.
- **Props** — `extractPropsViaChecker` projects them from a `PropsAnchor`: the props type
  plus what the script says of each prop, from `$props()` (`resolveRunesPropsAnchor`) or,
  on a legacy component, the exports (`resolveExportLetPropsAnchor`). Local props come in
  source order. External-origin props are filtered (see `externalTypes`), except names the
  script binds (the destructuring's, or the `export let` names), which are admitted with
  their external type and JSDoc, after the local props in destructuring order (a legacy
  component orders everything by its exports). The rest element, a name the type lacks, and
  an index-signature-only name admit nothing. JS
  components read the JSDoc `@type` on `$props()` or svelte2tsx's synthesized typedef.
  `defaultValue` is verbatim source text.
- **Callback props** — a prop whose type has a call signature the project declared
  (`localCallSignature`) carries `returnType`/`returnTypeInfo` and any `parameters`.
  `returnType` is the marker: snippets have `parameters` without it. Full statement: the
  `returnType` field doc in `types.ts`.
- **`acceptsChildren`** — a `Snippet`-typed `children` prop, template use of children, or a
  legacy component's default slot (`<slot />` or a declared `$$Slots`, via
  `hasDefaultSlot`). A runes component's `<slot />` and named slots don't count.
- **`docComment`** — JSDoc on a top-level script variable at or above `$props()` beats the
  HTML `@component` comment (`duplicate_comment` warns when both exist); type-only blocks
  don't count (`hasDocContent`), and `@nodocs` is read from the winner.
- **HTML `@component` comment** — read from the original source, not svelte2tsx's re-emitted
  JSDoc: the first HTML comment with a line starting `@component`, parsed like an HTML
  module comment (`parseHtmlComponentComment`). svelte2tsx, and so editor hover, takes the
  last comment containing `@component` anywhere; when the two picks differ and in-script
  JSDoc doesn't supply the doc, `component_comment_mismatch` warns.
- **Custom properties** (`cssCustomProperties`; `svelte-css.ts` and the `types.ts` field
  doc) — every `var()` read, one entry per name, in the top-level `<style>` at any depth
  (nested rules, at-rule blocks, `:global`, keyframes) and in the markup's static style
  text (elements' `style` attributes and `style:` directives, child components' `style`
  and `--x` attributes). The output is a full take, never filtered at analysis; the
  entries carry the facts a consumer picks the styling API by:
  - `fallback` — verbatim; an outermost read's before a nested one's. An
    `@property --x {…}` rule supplies `syntax` and, as `fallback`, `initial-value` (a
    property with an initial value is never unset, so it wins over a read's fallback; the
    last rule for a name wins). Absent when every read is bare and no rule gives an
    initial value.
  - `registered` / `notInherited` — an `@property` rule registers the name, and says
    `inherits: false`. Rules read as the CSS Properties and Values editor's draft
    (`readPropertyRule`): every descriptor optional (`inherits` defaults to `true`), several
    names per rule, the short form `@property --x <length>: 0px;`; at the top level and in
    the at-rule blocks that hold rules (`PROPERTY_RULE_BLOCKS`: conditional groups, `@layer`,
    `@scope`, `@starting-style`) or a bare `:global {}`, never inside a style rule,
    keyframes, or a descriptor block. Descriptor values aren't checked against the syntax.
  - `setLocally` — the component sets the name itself: a `--x:` declaration in its style,
    a `style:--x` directive, or `--x:` in an element's `style` attribute (a child
    component's `--x` or `style` attribute sets nothing). Per name; where and to what isn't
    recorded.
  - `nestedInFallback` — every read of the name sits in another read's fallback.
  - The likely hooks, by the pattern Svelte's docs give, are the documented entries plus
    `!setLocally && !nestedInFallback && !notInherited && (fallback !== undefined || registered)`:
    `isLikelyStylingHook` (`declaration-helpers.ts`), a consumer helper the analyzer never
    applies; `groupCssCustomProperties` splits the list into those hooks, the undocumented
    entries set locally, and the rest.
  - Entries sit at the name's first outermost read, else its first nested one
    (`sourceLine`), in that order across style and markup. A name set and never read, and
    a registered name nothing reads, aren't listed.
  - One Svelte `parse` (`modern`, `loose`) over the source with script content blanked
    (`blankVerbatimContent`), at transform; a source without `<style` is parsed only when
    its non-script text has `var(`. A non-CSS `lang`/`type` warns `css_lang_unsupported`, a
    rejected parse `css_parse_failed`; either way the component emits without the field
    (`@cssprop` entries aside). Legacy components read the same.
  - **`@cssprop`** (`documentCssProperties` TSDoc) — tags from the source that wins
    `docComment` only (the loser's are ignored, as its other tags are; `duplicate_comment`
    warns whenever both sources carry content, a tags-only JSDoc included). Each tag is an
    entry, `documented: true`, with the tag's `description`/`syntax`/`default`; the style's
    facts (`fallback`, `sourceLine`, `setLocally`, `nestedInFallback`, `registered`,
    `notInherited`) sit beside them, never overwritten, and a `default` the `fallback`
    disagrees with (whitespace runs aside) warns `cssprop_default_mismatch`. Documented entries come first in tag order,
    then the other reads in theirs. A tagged name merges with its read's entry (taking an
    `@property` `syntax` when the tag gives none). An
    unread name stays at the tag's line (`findCsspropTagLine`) and warns
    `unknown_cssprop`, unless the style wasn't read at all
    (`css_lang_unsupported`/`css_parse_failed`), where tags stay unchecked. A tag naming no
    property warns `malformed_tag`, a repeat `duplicate_tag`, each at its own line and
    dropped. Consumers can filter to `documented` entries when a component has any.
- **Legacy `export let`** (`svelte-legacy.ts` TSDoc) — every prop is `bindable`; type and
  optionality come from svelte2tsx's props literal or the author's `$$Props` (an
  `export let` it doesn't declare is dropped; a `$$Props` that doesn't resolve gives no props and a
  `svelte_prop_failed` per export), else (JS, or TS whose exports are all untyped
  and uninitialized) from each binding's JSDoc `@type` and initializer. Accessors and
  type-only exports aren't props; slots and events aren't modeled. An unrecognized mode or
  props value yields no props and a `svelte_prop_failed` per export. `docComment` is the
  HTML comment only.

### Incremental Analysis (`createAnalysisSession`)

A persistent handle backed by a `ts.LanguageService`, for repeated re-analysis (the Vite
plugin, a future LSP); `analyze()`/`analyzeFromFiles()` wrap single-use sessions. Methods:
`setFile`, `setFiles`, `deleteFile`, `has`, `list`, `query`, `allIngestDiagnostics`,
`getProgram`, `dispose`. `session.ts` TSDoc is authoritative.

- **Caching** — owned entries hold content, the svelte2tsx virtual, dependency edges, and
  ingest diagnostics. An ingest compares content plus a mode-specific dependency key: a hit
  does nothing but update the file's role, and a miss ingests the file again. The LS version
  moves only when the content or script kind the checker sees changed. Ingest is additive
  (`deleteFile` removes). `getProgram()` returns the same object until a file the checker
  sees is added, changed, or deleted.
- **Dependency resolution** — by default `lexImports` finds specifiers (type-only
  included), resolved in parallel. Pre-resolved `SourceFileInfo.dependencies` (e.g. a
  build tool's module graph) skip both steps, trusted unchecked. Resolver cache identity
  is `ImportResolver.identity`; the default resolver is built lazily from the session's
  single tsconfig parse, and its host sees owned files and the in-flight batch.
- **Input order** — the same files ingested in any order or batching give identical output
  from a fresh session (limits under `postprocess.ts` above).
- **Context closure** (`contextClosure`, default `true`; `analyze()` passes `false`) — after
  each batch the session ingests, transitively, the in-root analyzable targets it doesn't
  own. They emit nothing and add no edges but stay version-tracked, which keeps
  `internal/` edits live and is the only way an unsupplied Svelte dependency gets a virtual
  (else its types can be lost). Each ingest call sets the role (`SetFileOptions.context`):
  inputs by default, so supplying a context file promotes it.
- **Deferred resolutions** — a specifier that resolved to nothing isn't final. Before it
  next uses a resolver after the owned set changes, the session calls the resolver's
  `invalidate()`; a `setFiles` that adds paths retries earlier null slots
  (`healUnresolvedEdges`).

## Data Model

`ModuleJson[]` → `DeclarationJson[]` → `MemberJson[]`; members never nest.

**ModuleJson** — `path` (relative to `sourceRoot`), `declarations`, `moduleComment` (the
module comment's prose), its tag fields `examples`, `deprecatedMessage`, `seeAlso`,
`since`, `internalMessage` (as on declarations), `dependencies`, `dependents`,
`starExports`, `reExports`, `externalReExports`, `externalStarExports`, `partial` (a
placeholder for a Svelte file whose transform threw).

**DeclarationJson** — `s.tagged_union('kind', …)` over strict variants, narrowed with
`isKind(decl, 'function')`. `DeclarationKind`: `'type' | 'function' | 'variable' | 'class' |
'interface' | 'enum' | 'component' | 'snippet' | 'namespace'`. `MemberKind`:
`'function' | 'variable' | 'constructor'`.

**Shared fields** (all variants and members): `name`, `kind`, `docComment`,
`typeSignature`, `modifiers`, `sourceLine`, `genericParams` (`GenericParamJson`: `name`,
`modifiers`, `constraint`, `constraintInfo`, `defaultType`, `defaultTypeInfo`), `examples`,
`deprecatedMessage`, `internalMessage`, `seeAlso`, `throws`, `since`, `mutates`,
`partial`. Top-level only: `alsoExportedFrom`, `aliasOf`.

**Per-variant fields**:

- `function` — `parameters`, `returnType`, `returnTypeInfo`, `returnPredicate`, `thisType`,
  `thisTypeInfo`, `returnDescription`, `overloads`
- `variable` — `reactivity`, `typeInfo`, `defaultValue`
- `class` — `members`, `extends`, `extendsInfo`, `implements`, `implementsInfo`,
  `externalTypes`
- `interface` — `members`, `extends`, `extendsInfo`, `externalTypes`, `mergedValue`
- `type` — `members`, `externalTypes`, `typeInfo`, `mergedValue`
- `enum` — `members`
- `component` — `props`, `externalTypes`, `acceptsChildren`, `cssCustomProperties`
  (`ComponentCssPropertyJson`: `name`, `description`, `syntax`, `fallback`, `default`,
  `sourceLine`, `documented`, `setLocally`, `nestedInFallback`, `registered`,
  `notInherited`), `lang`
- `snippet` — `parameters`
- `namespace` — `module`
- members: `function` — the `function` variant's fields, plus `optional`, `property`,
  `typeInfo`, `defaultValue`; `variable` — `reactivity`, `typeInfo`,
  `optional`, `defaultValue`; `constructor` — `parameters`, `overloads`

`ComponentPropJson`, `ParameterJson`, and `TupleElementJson` carry `typeInfo`;
`ParameterJson` also `pattern` and `docName`; a callable property member (`property: true`)
also `typeInfo`.
`ComponentPropJson` also carries `parameters` (snippets and callbacks),
`returnType`/`returnTypeInfo` and the signature facts (callbacks only), `description`, `defaultValue`, and the
shared doc fields (`docFields` in `types.ts`); `ParameterJson` carries none of `docFields`.
`OverloadJson` carries `returnTypeInfo` and the signature facts. A `throws` entry is a
`ThrowsJson` (`type`, `typeInfo`, `description`).

**Contracts that span fields** (what a consumer needs of each is on the `types.ts` field docs):

- **Flat strings are the checker's rendering; structured fields are normalized.**
  `typeSignature` keeps the checker's text, truncation and member order included (for
  alias-lost types it isn't what editor hover shows). The one exception: the checker's
  optional-widening `undefined` is stripped from every member-type position so
  `optional: true` carries it alone. `null` and an `undefined`-only annotation are kept.
  Flat strings strip only at top level; trees strip at every optional position. Under
  `exactOptionalPropertyTypes`, property sites don't strip (`optionalWidened`); parameters
  and tuple elements always do. An omittable parameter's top-level `undefined` goes whether
  widened, written, or inferred (`b: T | undefined = x` → `T`).
  Trees follow a site's written annotation where one exists (see Written annotations
  above), so a tree and its flat sibling can name a type differently (`Uuid` beside
  `string & Brand<"Uuid">`); renderers show the tree and keep the flat string as hover text.
- **`externalTypes`** (`typescript-extract-shared.ts`) — contributions from external
  packages are dropped by *declaration origin* at every granularity (named properties,
  index signatures, call/construct signatures, through intersections and utility
  wrappers); a contribution with no declaration is kept, except a package class's `prototype`
  and implicit constructor. Dropped bags are labeled by an AST
  walk that descends through project-local names, so
  `interface Props extends HTMLButtonAttributes` and
  `type Props = HTMLButtonAttributes & {…}` record the same bag. Props the `$props()`
  destructuring names are admitted (`admitNames`), and their bag stays listed. Tests:
  `external-properties.test.ts`, `external-composition.test.ts`.
- **Type-alias `members`** — only for object-like shapes (`hasExtractableProperties`), not
  unions, tuples, or external generic references. Components filter unconditionally, so
  union prop types get `externalTypes` too.
- **Interface/class `externalTypes`** come from the heritage walk
  (`applyHeritageExternalTypes`); `extends`/`implements` stay verbatim own-clause text (in
  JS, the `@extends`/`@implements` tag's), and `extends` is always an array.
- **Class visibility** — public and protected in, `private` (a JS `@private` too) and `#`
  out, by one rule (`isPrivateMemberDeclaration`) for the class and any structural alias
  over it. Getters and setters merge by name, and a pair with either side private is out
  whole.
- **`defaultValue`** — verbatim author text (initializer, `@default`, or a parameter's
  `@param [b=0]`), quotes included.
- **`sourceLine`** — synthesized aliases carry the local export specifier's line; Svelte
  `<script module>` lines are remapped to the original source.
- **Default slot** — `export default …`, `export {x as default}`, and
  `export {default} from './x'` carry `name === 'default'`. Renames out of the slot carry
  the new name plus `aliasOf`, whose `name` is `'default'`, or the local name where a separate
  statement exports it (`export default a`, `export {a as default}`). Svelte components use their
  filename-derived name.
- **Wire format** — arrays default to `[]`, flags to `false`. `compactReplacer` strips
  empties and `false` (except under `value`, so a literal `false` node survives); the
  parse helpers (`parseAnalyzeResult`, `parseModuleJson`, `parseDiagnostics`) restore them
  and are the stable, library-agnostic contract. Array defaults are factories
  (`s.with_default_fn(…, () => [])`), since `s.with_default` returns its value as-is.
  String maps (`mutates`, `propertyDescriptions`) are `s.record(s.string)`, which keeps
  `constructor` and `prototype` keys and drops `__proto__`. Parsing is copy-on-write: an
  object that needed no default comes back as the input itself, keys in input order.

## Key Design Decisions

### Module Paths in Printed Type Text

The checker prints module objects as `typeof import("<absolute path>")`, which would leak
local paths. `normalizeModulePathsInTypes` (`analyze-core.ts`) rewrites each path, and drops the
`resolution-mode` import attribute the checker adds from its context-free reading: an
emitted module becomes its `ModuleJson.path` (usable as a lookup key), a package the tail
after the last `node_modules/`, anything else `relative(projectRoot, …)`. Only paths naming
a loaded file are rewritten, keys in `NON_TYPE_TEXT_KEYS` are skipped, and it runs as one
whole-output pass so a new printing site can't miss it.

### Diagnostic Collection

- **Envelope** — `AnalyzeResultJson` is `{modules, diagnostics}`, round-tripping through
  `JSON.stringify`/`parseAnalyzeResult`. Diagnostics accumulate without halting; a
  declaration or member whose extraction failed mid-flight carries `partial: true`.
- **`Diagnostic.file`** — project-root-relative (`../` for out-of-root). Producers emit the
  absolute id; `finalizeDiagnostics` remaps virtual positions to `.svelte` positions (an
  unmappable one drops line and column), then `normalizeDiagnosticPaths` relativizes `file`
  and scrubs `message`.
- **Dedupe** — `finalizeDiagnostics` collapses identical diagnostics last, since a symbol
  analyzed twice (a renamed alias, a type alias over a class) re-reports at one position.
- **Severity** is fixed per kind: `transform_failed` and `module_unreadable` are errors,
  everything else a warning. `duplicate_declaration` emits only under `onDuplicates`
  (`'warn'` adds a log, `'throw'` a throw).
- **Lifecycles** — *ingest-time* kinds (`transform_failed`, `source_map_failed`,
  `import_parse_failed`, `resolver_failed`) come back from `setFile`/`setFiles` and persist
  on the entry (`allIngestDiagnostics()` is the cumulative view). *Query-time* kinds are
  recomputed every `query()`. *Discovery-time* `module_unreadable` comes from exports
  discovery only (glob discovery throws on an unreadable file) and is merged by
  `analyzeFromFiles`; session consumers own it, and the Vite plugin keeps it in a side
  channel.
- **`commonjs_unsupported`** — a JS file the checker gives no module symbol, with a
  top-level `module.exports`/`exports.x` assignment that `findCommonjsExport` finds (not when a
  top-level declaration of its own binds the `exports` or `module` it assigns to): the module
  emits empty, with the warning.
- **`unknown_cssprop`** — a component's `@cssprop` names a property it never reads
  (`propertyName`, `componentName`, `line` at the tag), mirroring `unknown_param`; the entry
  stays. **`cssprop_default_mismatch`** — its bracketed default differs from the style's
  `fallback` (`default`, `fallback`, `line` at the read); both stay on the entry.
  **`malformed_tag`** / **`duplicate_tag`** (`tagName`, `declarationName`; `key` on the
  duplicate) — a `@cssprop` that names nothing, or repeats a name, dropped; on a
  non-component the same tags warn `misplaced_tag` instead.
- **`alias_lost`** — an exported alias the checker dropped and neither recovery channel
  heals. Gated on a registry being present, a loss-capable right-hand side, not a literal
  union or brand, and not `@nodocs`. The author-side fix is a nominal symbol
  (`interface Foo extends z.infer<typeof S> {}`).

### Re-Export Philosophy

The opt-in `findDuplicates` flags duplicate names by canonical identity after resolving
`aliasOf` chains; `@nodocs` exempts. Encodings (mechanics in `typescript-exports.ts` and
`postprocess.ts`):

- **Import-then-export** (`import {foo as bar} from './x'; export {bar}`, default and
  namespace imports, `export default X`) → encoded as its export-from twin: rename
  detection and the same-name walk step through import bindings (`nextExportHop`).
  `sourceLine` is the export's line. A package import exported again records nothing.
- **Same-name** → `alsoExportedFrom` on the canonical, plus `ModuleJson.reExports`
  (`{name, module, typeOnly, sourceLine}`) on the re-exporter. If the statement has its own
  JSDoc, an alias is *also* synthesized locally, so the local content has a home.
- **Renamed** → a synthesized declaration with `aliasOf`: a full re-analysis of the
  canonical, `sourceLine` at the local specifier.
- **Star** → `starExports` when the target emits a module; its bindings are never
  materialized. A star over a module that emits nothing is read as the named re-exports it
  stands for (`collectMaterializedStars`), with ES star semantics.
- **External** (the immediate target is a package) → `externalReExports` /
  `externalStarExports`, flat statement facts. Indirect chains leave no trace.
- **Non-emitted canonicals** (gated, a context file, a module left out of `exports`) → a
  full alias even for a same-name re-export, with `aliasOf.module` dangling by design and
  no `reExports` edge. The predicate is `ExtractContext.isEmittedFile`, not `isSource`, so
  no edge or `starExports` entry points at a module the output lacks.
- **Virtual-less components** (transform failed, or never supplied) → read by the path of
  a relative `.svelte` specifier (`ExtractContext.svelteFileStatus`), never through the
  `svelte` package's ambient `*.svelte` module, so unrelated files can't change the
  reading (`virtuallessSvelteReExport`). The default re-exports as a `partial` component
  and a namespace as a `partial` namespace — export-from, import-then-export, and
  `export default X`, directly or through other modules (taking a valid chain's edges
  and aliases). A star names the `partial` placeholder when it emits
  (`resolveExportSurface` reports it unresolved), else drops. A missing or out-of-root
  file documents nothing.
- **Namespace** (`export * as ns from './x'`) → `NamespaceDeclarationJson` whose `module`
  points at the projected source, detected by `resolvesToModule` before `analyzeDeclaration`
  (which would leak `typeof import(...)`). A re-exported `namespace Foo {}` is an ordinary
  declaration, unless its module sets it with `export =`.
- **Svelte component** re-exports → a `kind: 'component'` placeholder that phase-2
  `resolveComponentAliases` fills from the canonical (gaps only; gated canonicals supplied
  as lookup-only context). Re-exported `<script module>` functions and types analyze as
  what they are.

Statement-level `@nodocs` suppresses every encoding; one inside a typedef block
(`isTypedefBlock`) is the typedef's, so the statement keeps its encodings.
`resolveExportSurface` combines them into a module's full export surface with ES star
semantics and reports unresolvable stars instead of guessing. Lock-in tests:
`src/test/analyze.reexport-{edges,namespace,forward,gated,star,import}.test.ts` and
`postprocess.surface.test.ts`.

### Not Supported

- CommonJS isn't modeled. Where TypeScript doesn't bind a JS file as a module (no ES syntax under
  `bundler`/`esnext`), its `module.exports`/`exports.x` exports document nothing and
  `commonjs_unsupported` warns; under `node16`/`nodenext` or `moduleDetection: 'force'` the
  checker's own CommonJS reading documents `exports.x`, and `module.exports = {a, b}` when
  every property is shorthand, with no warning. Any other object literal, or a function,
  documents nothing. The warning sees only a `module.exports`/`exports.x`
  assignment that is a top-level statement or variable initializer, chained ones
  (`exports = module.exports = …`, `const a = module.exports = …`), parenthesized ones, and
  operands of a comma expression included. Where TypeScript
  doesn't bind the file, exports made another way emit an empty module silently, such as
  `Object.defineProperty(exports, …)` (tsc's own CommonJS output), UMD wrappers, and
  assignments nested in a block. `.cjs`/`.cts` files aren't
  analyzed by default.
- Glob discovery documents same-stem sources side by side (`a.ts` beside `a.tsx` or `a.js`)
  as separate modules, and `generateImport` gives both the one shipped specifier
  (`pkg/a.js`); exports discovery picks one per entry, in TypeScript's order.
- A self-name import through an `exports` entry listing `import`/`default` before `types`
  resolves to the JS target, since `allowJs` is forced on (without it TypeScript tries
  `types` first). List `types` first, as TypeScript recommends.
- A same-name `@typedef {import('./a.js').A} A` documents as an alias over the import, as its
  TS twin `type A = import('./a.js').A` does, never as a re-export edge. A `@property` after a
  non-`@property` tag has left the typedef's property list and drops silently.
- A tag in a fence still counts where the checker reads the JSDoc itself: in JS, one such as
  `@typedef`, `@overload`, `@param {T}`, or `@private`. An `@` in a fence in a `@property`'s
  text cuts that text and drops the properties after it.
- An `@overload`'s `{...T}` parameter types as `T | undefined` (the checker's own reading;
  signature help prints `T[]`).
- JS expando assignments outside a class (`A.prototype.x = …`, `A.x = …`) aren't class
  members, though a type alias over the class lists the instance ones (the checker's
  property set, `@private` ones included).
- A merged interface documents one block, the first in declaration order
  (`selectDeclarationNode`): its members and `extends` only, own call and construct signatures
  and the overloads of a method it has aside, which come from every block. Another block's
  members and computed heritage document nothing, and a name another block declares drops from the documented block's heritage
  contribution too.
- A generic call or construct signature an interface's `extends` reaches at two instantiations
  lists once, for the first entry to reach its declaration: `extends Box<string>, Box<number> &
  {…}` lists neither, and `extends Box<number> & {…}, Box<string> & {…}` only `(v: number)`,
  where the alias twin lists both.
- An interface extending an alias of `typeof C`, where neither the project's class `C` nor a base
  of it writes a constructor, lists no `(construct)` (the synthesized signature has no
  declaration); the alias twin lists it.
- Standalone `namespace Foo {}` documents as a bare `kind: 'variable'` (`export * as ns` is
  supported). Decorators aren't modeled.
- `@nodocs` on members and component props is ignored with no warning.
- An HTML `@component` comment's braced `@throws {T}` resolves only global types, so `{Foo[]}`
  has no `typeInfo` for a project's `Foo`. A mid-line `@` in the comment drops every
  `typeInfo` in it.
- `@cssprop` drops silently on a prop's or member's JSDoc and on a non-primary overload.
  A tag TS reads mid-line reports the component's line (`findCsspropTagLine` matches
  line-leading tags only).
- A `var()` inside a dynamic attribute expression (`style="color: {c ? 'var(--a)' : ''}"`)
  or in a `<svelte:head>` `<style>` isn't a read, so a `@cssprop` for it warns
  `unknown_cssprop`. So does one on a wrapper component whose child reads the property
  through inheritance: reads aren't resolved across components.
- An `@property` rule registers its property for the whole page (Svelte doesn't scope it),
  but only the component holding the rule marks its reads `registered`.
- `cssprop_default_mismatch` compares text, so an equivalent spelling (`red` against
  `#f00`) warns.
- Silently dropped: indirect external re-exports, an `export *` whose specifier doesn't
  resolve, the type-only marker of a `starExports` or `externalStarExports` entry and of a
  synthesized alias (`export type {c as d} from`).
- A named or `export * as` re-export that doesn't resolve (a missing file or package, or a name
  the module lacks) documents as a bare `kind: 'variable'`, with no warning. One from a missing
  relative `.svelte` file documents nothing.
- A `<script module>` name re-exported from a component with no virtual usually documents as a
  bare `kind: 'variable'`.
- A virtual-less component re-exported through a non-relative specifier (a `paths` alias
  like `$lib/…`) still depends on the ambient `*.svelte` module: a bare `variable`, or an
  `externalReExports`/`externalStarExports` entry once another component has a virtual.
- `ParameterJson` deliberately has no doc fields, unlike `ComponentPropJson`.
- Custom properties: a preprocessor-language `<style>` (`css_lang_unsupported`); custom
  properties set from script (`style.setProperty`), a dynamic `style={…}` value, or an
  expression in a `style` attribute's property position (`style="{a}: 1"`) count as unset,
  so `setLocally` stays false. A name the component sets and never reads isn't listed, and
  a set's selector and value aren't recorded. An `@property` rule is read by the editor's
  draft. Browsers may still follow the published Level 1 (the Working Draft of 26 March
  2024), which ignores a rule missing `syntax` or `inherits`, or missing `initial-value`
  under any syntax but `*`, and has no multi-name or short form and no unquoted `syntax`;
  there, a `registered` entry may register nothing. A registration in `@media` or `@supports`
  counts whatever the condition, where CSS applies it only while the condition holds.
- A runes component's `<slot />` doesn't set `acceptsChildren`.
- Legacy components: named slots, slot props, and events aren't modeled. Two export forms
  follow svelte2tsx where it departs from Svelte: `export let a; export {a as b}` keeps
  only `b`, without the binding's JSDoc (TS reads it as optional, JS by the initializer),
  and an export clause above its binding loses the JSDoc (the type still resolves; in TS it
  reads as optional).

## API

`analyzeFromFiles()` (one-shot, discovers files from disk), `analyze()` (one-shot, you
supply `SourceFileInfo[]`), and `createAnalysisSession()` (incremental) all produce
`AnalyzeResultJson`. The CLI and the Vite virtual module emit it through
`compactReplacer`, so parse through `parseAnalyzeResult` to restore defaults. Consumers own
package metadata; see `LibraryJson` in `@fuzdev/fuz_util` for the fuz pattern.

### CLI

`npx svelte-docinfo [project-root]` writes compact JSON to stdout (`--pretty`,
`-o <file>`). The flag table is in the CLI tome and `cli.ts`, whose help text interpolates
the defaults. `--only <glob>` filters output modules after full analysis; diagnostics
aren't filtered. Exit codes: 0 success, 1 analysis errors, 2 CLI errors or a thrown
analysis error.

### Ecosystem Integration

fuz_ui and fuz_css consume `virtual:svelte-docinfo` directly: a hand-written
`src/routes/library.ts` combines `modules` with `virtual:pkg.json` via fuz_util's
`library_json_from_modules()`, feeding fuz_ui's `Library`. See the fuz-stack skill's
`references/documentation-system.md`.

## Dependencies

- **Runtime**: `commander`, `tinyglobby`, `picomatch`, `@jridgewell/trace-mapping`.
- **Peers** (required): `svelte` 5+ and `svelte2tsx` (eagerly imported by every entry, so
  needed even for TS-only analysis); `typescript` 5.9+ or 6, so consumers don't carry
  a second TS; and `@fuzdev/fuz_schema` `>=0.8.0`, since the exported output schemas and
  the `SchemaError`s analysis throws are its values, and a second copy would break
  `instanceof` and schema composition for a consumer that uses it.
- **Peers** (optional): `vite` 6+, for the Vite plugin only.
- **Not a dependency**: `zod`. Nothing under `src` imports it (a `types.test.ts` guard),
  and it doesn't resolve locally, so a fixture importing it would silently type as `any`;
  tests that need a real schema library use `@fuzdev/fuz_schema`.

## Testing

Tests live in `src/test/` and import source via `#lib/*.ts`. Fixtures
(`src/test/fixtures/{tsdoc,ts,svelte}/`) hold an input plus a generated `expected.json`:
**tsdoc** captures `parseComment` output; **ts** and **svelte** capture the module plus
diagnostics, each fixture run through `analyzeCore` alone. **Multi-file** fixtures
(siblings beside the entry) capture the whole envelope; `internal/` siblings exercise
gated canonicals, and the ts side's `external/` maps to `node_modules/`. Rules and guards:
`src/test/fixtures/CLAUDE.md`. Regenerate with `gro task src/test/fixtures/update.task.ts`,
or one set with `gro task src/test/fixtures/ts/update.task.ts`.

`examples.test.ts` runs the example scripts and needs `npm run build` and
`npm run setup-examples` first. The `examples/api` scripts run in a temporary copy; the
`examples/vite` build is opt-in with `SVELTE_DOCINFO_EXAMPLE_TESTS=1` (CI sets it).

## Development

```bash
gro check     # typecheck, test, gen --check, format --check
gro test      # run tests, skipping the examples/vite build
SVELTE_DOCINFO_EXAMPLE_TESTS=1 node_modules/.bin/gro test # also run it (Node gro: npx)
gro gen       # run code generators
```

`gro check` and `gro gen` run on the Node gro here (`npm run check`,
`node_modules/.bin/gro gen`): on gro, `extraction_data.gen.json.ts` and
`dependency_graph.gen.json.ts` fail to load (`node:fs/promises`, `node:path`).

`vite.config.ts` imports the plugin from source (`./src/lib/vite.ts`), not the
`svelte-docinfo/vite.js` self-reference: Gro resolves the Vite config before building, so
a `dist/` import breaks `gro check` on a fresh checkout. Restart the dev server to pick up
`src/lib` changes. The examples exercise the packaged entry.

**Standards**: TypeScript strict mode, Svelte 5 runes, tabs, 100-char width, tests in
`src/test/` (not co-located), and real source extensions in imports (`.ts`, `.svelte`; the
build rewrites them to `.js` in `dist`).
