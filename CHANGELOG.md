# svelte-docinfo

## 0.24.0

### Minor Changes

- fix: an `@` in a code span or a closed fence no longer starts a tag, so prose and `@example` code after one (`npm i @a/b`, `// @ts-expect-error`) stay in the docs, and `@throws` takes a bare first word as the error type only when it is capitalized (`@throws if …` recorded `if`) ([d51f8d6](https://github.com/fuzdev/svelte-docinfo/commit/d51f8d6))
- deps: `@fuzdev/fuz_schema` is a peer (`>=0.8.0`), no longer a dependency. The exported schemas and the `SchemaError`s analysis throws are fuz_schema values, so a consumer that uses fuz_schema shares one copy with svelte-docinfo and `instanceof SchemaError` and schema composition work across the boundary; npm installs the peer for a consumer without it. A consumer with an older fuz_schema has to upgrade it, or npm refuses the install ([9bdd1fb](https://github.com/fuzdev/svelte-docinfo/commit/9bdd1fb))
- feat: the Vite plugin keeps its output in Vite's `cacheDir`, and a build or a `vitest run` takes it when nothing the analysis read has changed ([8deaf38](https://github.com/fuzdev/svelte-docinfo/commit/8deaf38))
  
  - the `cache` option turns it off
  - `createAnalysisSession`, `createAnalysisLanguageService`, and `loadTsconfig` take a `system`, what reads the disk in place of `ts.sys`

### Patch Changes

- fix: the CLI writes its whole output to a pipe, where it stopped after the first 64 KiB or so ([96152e5](https://github.com/fuzdev/svelte-docinfo/commit/96152e5))
- fix: a JSDoc function type (`@property {function(string): void} a`) no longer crashes the analysis ([903c12a](https://github.com/fuzdev/svelte-docinfo/commit/903c12a))

## 0.23.0

### Minor Changes

- feat: `ComponentCssPropertyJson` carries `registered` (an `@property` rule in the component's style registers the property) and `notInherited` (that rule says `inherits: false`, so a consumer's value never reaches it). `@property` rules read as the CSS Properties and Values editor's draft does: every descriptor optional (`inherits` defaults to `true`), several names per rule (`@property --a, --b {…}`), the short form (`@property --a <length>: 0px;`, its `type(<length> | auto)` read as that syntax), and an unquoted `syntax`; a rule counts at the top level and in the at-rule blocks that hold rules (`@media`, `@supports`, `@container`, `@layer`, `@scope`, `@starting-style`), never inside a style rule, `@keyframes`, or a descriptor block. Browsers that follow the published Level 1 (the Working Draft of 26 March 2024) may not register what a `registered` entry reports. ([7bb4e43](https://github.com/fuzdev/svelte-docinfo/commit/7bb4e43))
  
  feat: `groupCssCustomProperties(properties)` splits a component's `cssCustomProperties` into `hooks` (what `isLikelyStylingHook` passes), `local` (undocumented entries the component sets itself), and `reads` (the rest), each entry in exactly one group.
  
  **Breaking**: `isLikelyStylingHook` keys an undocumented entry's registration on `registered` instead of `syntax`, and rejects a `notInherited` one. A rule with no `syntax` and no `initial-value` (`@property --a { inherits: true; }`) now marks its bare reads as likely hooks, and a hook registered with `inherits: false` no longer passes. An undocumented entry with a `syntax` and no `registered`, as in output from earlier versions, no longer passes on its `syntax`: re-analyze rather than filtering stored output.
  
  fix: `@property --a, --b {…}` registers both names, and the short form registers its name, where each registered nothing; an `@property` nested inside a style rule, `@keyframes`, or a descriptor block like `@font-face`, which CSS ignores, no longer registers, while one in a bare `:global { … }` block, which Svelte unwraps, does.

## 0.22.0

### Minor Changes

- feat: `cssCustomProperties` lists every CSS custom property a component's styles read through `var()`, not only the likely styling hooks, with two new fields on each entry: `setLocally` (the component sets the property itself, in its style or on one of its elements) and `nestedInFallback` (every read sits inside another read's fallback, as `--b` does in `var(--a, var(--b))`). ([adcc47f](https://github.com/fuzdev/svelte-docinfo/commit/adcc47f))
  
  feat: `isLikelyStylingHook(property)` picks the styling API out of that list: the documented entries, plus the undocumented ones a consumer was likely meant to set.
  
  **Breaking**: the array used to hold only the reads a consumer was likely meant to set, so rendering it whole now shows design tokens and the component's own plumbing too. Filter it with `isLikelyStylingHook`: a `documented` entry is API on the author's word, and the entries the array held before are the undocumented ones passing `!p.setLocally && !p.nestedInFallback && (p.fallback !== undefined || p.syntax !== undefined)`. A bare read has no `fallback`, as before. The filter and the old list part ways in two places. A name read bare outside any fallback now takes the fallback a nested read of it gives, so it passes the filter where it was unlisted, and an `@property` name registered without an `initial-value` carries that fallback where it carried none. And an `@property` rule with neither `syntax` nor `initial-value` no longer lists a bare read. Names a component sets and never reads still aren't listed.
  
  **Breaking**: the `@internal` `ComponentCss` (`svelte-css.ts`) loses `reads`, since `properties` holds every read; a hand-built `SvelteVirtualFile.css` with no `problem` now means the style was read, so `@cssprop` tags its `properties` lack warn `unknown_cssprop`.
  
  fix: a documented property read only inside fallbacks takes its `sourceLine` from the first such read in source order, where a read in the style came before an earlier one in the markup.
  
  The `css_lang_unsupported` and `css_parse_failed` messages now say the component's CSS custom properties aren't read.

## 0.21.0

### Minor Changes

- deps: depend on `@fuzdev/fuz_schema` `^0.8.0`, its renames taken up (`literals`, `tagged_union`, and `SchemaObjectOutput`/`SchemaObjectInput` for the former `SchemaStrictObject*`); the emitted declarations print the new names, so a consumer reading them needs fuz_schema 0.8 ([9ac9740](https://github.com/fuzdev/svelte-docinfo/commit/9ac9740))

## 0.20.1

### Patch Changes

- deps: accept `@fuzdev/fuz_schema` 0.7, beside 0.5.7 and up and 0.6, so a consumer on 0.7 installs one copy ([951a3b7](https://github.com/fuzdev/svelte-docinfo/commit/951a3b7))

## 0.20.0

### Minor Changes

- feat: a brand reads as its own name. A brand whose type the checker names by a generic's instantiation (`Branded<string, "Uuid">` for `type Uuid = Infer<typeof Uuid>`) recovers `{kind: 'reference', name: 'Uuid', module}` at unannotated positions, by the alias registry, and inside written unions (`x: Uuid | null`). Only the alias named by the brand's own literal registers (another alias of the same brand doesn't take its uses), a brand whose alias is its own (`type H = string & Brand<'H'>`) keeps the checker's name, and a brand's declaration still documents its definition. ([8e21e4b](https://github.com/fuzdev/svelte-docinfo/commit/8e21e4b))
  
  fix: terminal `object`, `function`, and `other` text drops the optional widening at every optional property, parameter, and tuple element inside it (`{ a?: string; }` where it read `{ a?: string | undefined; }`), as the tree's own nodes do; under `exactOptionalPropertyTypes` a property's `undefined` stays.
  
  fix: printed `typeof import("…")` text drops the `resolution-mode` import attribute the checker adds (`typeof import("a.ts", { with: { "resolution-mode": "import" } })`).
- feat: a callable property written with a named function type (`handler: Handler`) carries `typeInfo`, a reference to that name, beside the `parameters` and `returnType` its signature expands; methods and inline function types carry none. ([8ba1daa](https://github.com/fuzdev/svelte-docinfo/commit/8ba1daa))
  
  feat: `ParameterJson.docName` carries the name a destructured parameter's `@param` tag gives it (`options` for `fn({a, b}: T)` under `@param options`), so a renderer can anchor it by more than the positional `__0`.
  
  feat: `generateImport` takes `{specifier: 'source'}` to name the module's own file (`@pkg/lib/foo.ts`) for a package whose `exports` map source extensions; the default stays the shipped `.js`.
  
  fix: a callable property's destructured parameter (`m: ({a}: O) => void`) takes the property's `@param` tag in its position, where it warned `unknown_param`; `@param [a, b] - x` on an array pattern no longer reads the description `, b] - x`.
  
  fix: a followed `typeof` query names the import it reads through by the name its module exports (`typeof config`, not `typeof local_config`).
- fix: a destructured parameter takes the `@param` tag in its position, as TypeScript does, so `@param options` documents `fn({a}: Options)` and `@param options.a` fills its `propertyDescriptions`, where both were dropped with a false `unknown_param` ([cc58486](https://github.com/fuzdev/svelte-docinfo/commit/cc58486))
- break: `typeInfo`, `returnTypeInfo`, and predicate trees follow a site's written annotation instead of the checker's reading. A reference keeps the name and type arguments written (`x: Uuid` where it read as `string & Brand<"Uuid">`, `x: Action` where it read as `Action<ActionSpecUnion>`); a computed type (`keyof A`, `typeof a`, `A['b']`, a conditional, mapped, or template literal type) is `{kind: 'other', text}` over its source text, root included, where it read as what it computes to, unless the usual reading already names it; a written intersection over a union (`A & {b: 1}`) is an `intersection` of the written members, where it read as the distributed union. A registry hit still wins over a written generic it stands for. Type-alias declaration roots, a `typeof` over a package's value or in a Svelte component's script, JSDoc's remapped names (`{Object<K, V>}`), and a module-private alias's name keep the checker's reading; a tree the flat string already matches stays absent. ([cc58486](https://github.com/fuzdev/svelte-docinfo/commit/cc58486))
  
  fix: references drop trailing type arguments identical to their parameter's default (`x: Action` where it read as `Action<ActionSpecUnion>`), keeping a bare node where the flat string prints them.
  
  fix: a class's, enum's, or namespace's value side nested in a type (`Array<typeof A>`) is `{kind: 'other', text: 'typeof A'}`, where it read as a `reference` to the instance type.
- feat: an object or function type literal whose checker printing loses a name the source wrote (a lost alias expanded, a computed type) is terminal text printed from the written literal, on one line with comments dropped and import renames resolved, at a site's root too: `selected_theme?: { theme: Theme }` reads `{kind: 'object', text: '{ theme: Theme; }'}` where it had no tree beside a flat string expanding `Theme`. A literal the checker prints with every written name keeps the checker's text. ([5eed0f5](https://github.com/fuzdev/svelte-docinfo/commit/5eed0f5))
  
  feat: a written union's members and a written tuple's elements follow their own written types as an annotated site does (`keyof A | null` keeps `{kind: 'other', text: 'keyof A'}` where it read the keys; `Uuid | null` keeps `Uuid`; `ComponentProps<typeof X>` stays a reference in a tuple), and a tree whose members followed is kept even where its structure alone would leave it absent. An alias's right-hand side orders its union's members but isn't followed.
- fix: the trees beside source-text types (`constraintInfo`, `defaultTypeInfo`, braced `@throws` `typeInfo`, `extendsInfo`, `implementsInfo`) follow the written type instead of what the checker computes it to. A reference keeps its written type arguments, never defaulted or expanded ones (`Cell<typeof A>` where it read as the schema type `typeof A` computes to), and the name written, as its module exports it: a type alias the checker looked through or lost (`L<B>` where `type L<A> = Base<A, A>`, a generic lost alias like `SchemaKeys<T>`), a callable alias or interface (`function` before), and a reference through `import('./a.ts').A<B>`. Array syntax and `Array<A>`/`ReadonlyArray<A>` read as arrays of the written element. A computed type (`keyof A`, `typeof a`, `A['b']`, a conditional, mapped, or template literal type) is `{kind: 'other', text}` over its source text when nested, and has no tree when it's the whole type, where it expanded to the union of keys or the value's whole type. Unions and tuples inside these trees keep the checker's reading, as other trees do. ([83a203c](https://github.com/fuzdev/svelte-docinfo/commit/83a203c))

## 0.19.0

### Minor Changes

- feat: structured fields for what a signature shows and the output dropped, all additive: ([be5eba2](https://github.com/fuzdev/svelte-docinfo/commit/be5eba2))
  
  - `returnPredicate` (`{parameterName, asserts, type, typeInfo}`) for a type predicate or assertion, beside a `returnType` that stays `boolean` or `void`
  - `thisType` and `thisTypeInfo` for a declared `this` parameter
  - `pattern` on a destructured parameter, whose `name` stays `__0`
  - `modifiers` on a generic parameter (`const`, `in`, `out`), which `getDisplayName` now writes
  - `property: true` on a function member written as a property (`now: () => number`) on an interface or type alias, so it can be told from a method
- feat: `TypeJson` trees for the types carried as source text: `constraintInfo` and `defaultTypeInfo` on a generic parameter, `typeInfo` on a braced `@throws` entry, and `extendsInfo` and `implementsInfo`, one node per `extends` and `implements` entry at the same index ([be5eba2](https://github.com/fuzdev/svelte-docinfo/commit/be5eba2))

### Patch Changes

- fix: a class's static and instance methods of one name both document, where the second written was dropped, and so do its static and instance accessors, which merged into one member ([be5eba2](https://github.com/fuzdev/svelte-docinfo/commit/be5eba2))

## 0.18.1

### Patch Changes

- deps: depend on '@fuzdev/fuz_schema' `^0.5.7 || ^0.6.0`, admitting 0.6, so a consumer on 0.6 shares one copy instead of nesting a second; a caret per minor, not `>=`, since as a dependency the newest match installs, and 0.6.0's type changes compile here unchanged ([87dcde8](https://github.com/fuzdev/svelte-docinfo/commit/87dcde8))
- fix: an unbraced `@throws` reads a backticked first word as its type, so `` @throws `TypeError` if … `` records `TypeError` where it recorded no type and kept the backticked word in the description ([00bfddf](https://github.com/fuzdev/svelte-docinfo/commit/00bfddf))

## 0.18.0

### Minor Changes

- feat: replace valibot with `@fuzdev/fuz_schema` for the output schemas ([81aaae4](https://github.com/fuzdev/svelte-docinfo/commit/81aaae4))
  
  **Breaking.** The exported schemas are now [fuz_schema](https://schema.fuz.dev/) schemas, and `@fuzdev/fuz_schema` replaces `valibot` as a regular dependency. Analysis output is unchanged as data: the same values, TypeScript types, and defaults, with the keys of an object sometimes in another order (below). The parse helpers (`parseAnalyzeResult`, `parseModuleJson`, `parseDiagnostics`) are unchanged too, but for stricter line fields (below), and stay the stable entry point.
  
  To migrate code that uses a schema directly:
  
  - `v.parse(Schema, x)` → `s.parse_or_throw(Schema, x)` and `v.safeParse(Schema, x)` → `s.parse(Schema, x)`, with `import * as s from '@fuzdev/fuz_schema/schema.js'`. Composing a schema into one of yours needs fuz_schema too. A range that shares this package's copy (`^0.5.7`) is simplest: a second copy composes and types the same, but `instanceof s.SchemaError` is false across copies, so check `error.name === 'SchemaError'` there.
  - `Schema.entries` → `Schema.def`. `AnalyzeResultJson` is a plain object schema now (`s.object` refuses an array itself), so it has entries again.
  - The output types are interfaces under their public names, each merged with its schema const: `ModuleJson`, `DeclarationJson`'s variants (`FunctionDeclarationJson`, …), `MemberJson`'s, the diagnostic variants, and `AnalyzeResultJson`, so TypeScript's errors and hovers print those names. Each property carries the doc comment of its field, on the output and input types alike, so an editor's hover shows a field's docs. Every object schema's input type is exported as `FooInput` (`ModuleJsonInput`, `FunctionDeclarationJsonInput`, `TypeExtractionDiagnosticInput`, `AnalyzeResultJsonInput`, …), where only some had one before. `AnalyzeResultJsonEntriesInput` is gone; use `AnalyzeResultJsonInput`.
  - The schemas no longer carry a `~standard` property. Where a library asks for a [Standard Schema](https://standardschema.dev/), wrap one: `to_standard_schema(ModuleJson)`, from `@fuzdev/fuz_schema/standard_schema.js`.
  
  Line fields take positive integers only: the declaration and member `sourceLine`, and `ReExportJson.sourceLine` and `ExternalReExportJson.sourceLine`, now reject `0`, negatives, and fractions, like `ComponentCssPropertyJson.sourceLine` and the diagnostics' `line` and `column` already did. The analyzer never produces such a value, so only hand-written JSON is affected.
  
  A parse helper that fails throws fuz_schema's `SchemaError` in place of valibot's `ValiError`, with the structured list on `.issues`. Its `message` has one line per issue, as `path: expected X, received Y`, where `Y` is the value that failed when it's a string, a number, or a boolean (a string quoted, and cut when long) and its type otherwise, and every unknown key of an object is reported, not just the first, by its value's type:
  
  ```
  modules.0.declarations.0.kind: expected "function" | "class" | "interface" | "type" | "variable" | "enum" | "component" | "snippet" | "namespace", received "funtion"
  modules.1.path: expected string, received 1
  modules.1.deps: expected no unknown keys, received array
  ```
  
  The message so holds short pieces of the input's values, which `.issues` never does (both hold its key names).
  
  Parsing is copy-on-write: an object that needed no default comes back as the input itself, so don't mutate a parsed value you also hold as input. Such an object keeps its keys in the order it had, and one that was copied has them in the schema's order, so serialized output can order an object's keys differently than before, the analyzer's own included. A parse reports at most a hundred issues, and a message that holds a hundred ends with a line saying there may be more. String maps (`mutates`, `propertyDescriptions`) accept any non-array object and check the value of a `__proto__` key before dropping it.

### Patch Changes

- fix: declaration maps resolve to the source path, so go-to-definition in a linked checkout lands in `src/lib` ([9429bf5](https://github.com/fuzdev/svelte-docinfo/commit/9429bf5))
  
  A `dist/*.d.ts.map` named its source under a `src/src/lib/` path that never exists, so an editor's go-to-definition stopped at the `.d.ts`. It now names the module in `src/lib`. The package ships `dist` only, not `src/lib`, so this helps where the source sits beside `dist`, as in a linked or workspace checkout; an installed package still goes to the `.d.ts`.
- fix: an interface documents the members a computed `extends` entry gives it ([0b1e1c6](https://github.com/fuzdev/svelte-docinfo/commit/0b1e1c6))
  
  An interface that extends a computed type documented none of the members it gets from it, so `interface Foo extends z.infer<typeof S> {}`, the fix the docs recommend for `alias_lost`, came out with empty `members`. Now each `extends` entry that isn't a named interface or class (a mapped, conditional, or utility-type instantiation such as `Omit<Base, 'a'>` or `Partial<Base>`, an intersection, or an object type behind an alias) contributes what the same type documents as a type alias's members: its properties, its index signatures, and its call and construct signatures, with external-origin ones dropped and labeled in `externalTypes` as on an alias. Own members win a name, and otherwise the first `extends` entry with the name supplies it, as in TypeScript. The contributed members come after the own ones. Members inherited from a named interface or class are still left to that base, which `extends` names.

## 0.17.0

### Minor Changes

- refine a component's styling API (`cssCustomProperties`) ([24991f0](https://github.com/fuzdev/svelte-docinfo/commit/24991f0))

  - **Breaking:** `ComponentCssPropertyJson.fallback` is now the style's fact only: the first `var()` read's fallback, or an `@property` rule's `initial-value`. A `@cssprop` tag's bracketed default lands in the new `default` field instead of overriding it, so a renderer wanting one value takes `default ?? fallback`. The new `cssprop_default_mismatch` warning (`propertyName`, `componentName`, `default`, `fallback`) reports a tag default the fallback disagrees with, compared as text with whitespace runs collapsed. `TsdocCssProperty.fallback` is renamed `default` to match.
  - Fallback reads in the markup's static style text now list like the stylesheet's: elements' `style` attributes and `style:` directives, and child components' `style` and `--a` attributes (`<Child --a="var(--b, 1px)" />` lists `--b`), in source order with the stylesheet's reads. A style-less component with such a read emits the field; one with `var(` only in a script string still isn't parsed.
  - `@property --a {…}` in the component's style lists a bare read of `--a`, with the rule's `syntax` (quotes stripped) as `syntax` and its `initial-value` as `fallback`, which also wins over a read's fallback, since a registered property is never unset; the last rule for a name wins. `syntax` is no longer only on documented entries.
  - New `malformed_tag` warning (`tagName`, `declarationName`): a `@cssprop` whose text names no custom property, at the tag's line; new `duplicate_tag` warning (`tagName`, `declarationName`, `key`): a `@cssprop` repeating an earlier tag's name. Both tags were dropped silently before. On a non-component declaration a malformed `@cssprop` now warns `misplaced_tag` like a well-formed one. `TsdocParsedComment` carries them as `cssPropertyProblems`, which count as doc content, so a comment of broken tags alone still claims the doc slot (and, beside an HTML `@component` comment, warns `duplicate_comment`).
  - `duplicate_comment` now fires whenever both the in-script JSDoc and the HTML `@component` comment carry documentation, a JSDoc of tags alone included (it won before with no warning, and the HTML comment's prose was lost); its message changed.

## 0.16.0

### Minor Changes

- feat: document a Svelte component's styling API as `cssCustomProperties` ([f85df1a](https://github.com/fuzdev/svelte-docinfo/commit/f85df1a))

  - `ComponentDeclarationJson.cssCustomProperties` lists the CSS custom properties a component's styling API offers, the ones a consumer sets as `<Foo --accent="red" />` or on an ancestor, as `ComponentCssPropertyJson` entries (`name`, `description`, `syntax`, `fallback`, `sourceLine`, `documented`). The field defaults to `[]` and is stripped by `compactReplacer`; a renamed component re-export carries its canonical's.
  - **Fallback reads:** a property the component's `<style>` reads through `var()` with a fallback (`var(--accent, blue)`) and doesn't set itself is listed, with the fallback's verbatim source text and the `sourceLine` of its first read. Only the outermost `var()` counts (`var(--a, var(--b))` lists `--a`), in nested rules, at-rule blocks, `:global`, and keyframes alike. A name drops out when the component declares it in its `<style>` (`--accent: …`) or sets it in its markup (`style:--accent`, `style="--accent: …"` on an element). Bare reads without a fallback, mostly global design tokens, aren't listed unless tagged.
  - **`@cssprop` tags:** `@cssprop --name - description` in the component's doc comment (the Custom Elements Manifest form; `@cssproperty` is a synonym) lists the property with `documented: true`, whether or not it's read. An optional braced syntax (`@cssprop {<color>} --a`) lands as `syntax`, and an optional bracketed default (`@cssprop [--a=1px]`) as `fallback`, over the read's. A tagged name the component reads (bare, nested in a fallback, set by itself, or in its markup's static style text) takes the read's `sourceLine` and, without a tag default, its `fallback`. The tags come from whichever source wins `docComment` and never reach it.
  - Documented entries come first, in tag order, then the untagged fallback reads in first-read order. Since the fallback rule also catches global tokens read with a fallback, consumers can show only the `documented` entries of a component that has any.
  - New `unknown_cssprop` warning (`propertyName`, `componentName`, `line` at the tag): a tagged name the component never reads. The entry stays.
  - New `css_lang_unsupported` warning: a `<style>` whose `lang` or `type` names a preprocessor language (`scss`, `postcss`, `text/less`) isn't read. New `css_parse_failed` warning: Svelte's parser rejects the component. Either way the component lists only its `@cssprop` entries, and `unknown_cssprop` isn't checked.
  - `@cssprop` in a module comment, or on an exported declaration other than a component, warns `misplaced_tag` with the new `tagName: 'cssprop'` and is dropped.
  - The `svelte` peer floor is unchanged: the styling API reads through `parse(…, {modern: true, loose: true})`, whose modern AST Svelte has had since 5.0. Before 5.13, which added `loose`, a template error also warns `css_parse_failed`.

- feat: collapse identical diagnostics ([9d0f927](https://github.com/fuzdev/svelte-docinfo/commit/9d0f927))

  Identical diagnostics now collapse to one: a symbol analyzed more than once (a renamed re-export's alias re-analyzes its canonical, a type alias over a class reads its members) no longer repeats the same warning at the same position.

- feat: analyze `.mts`, `.tsx`, `.mjs`, and `.jsx` modules, and JS without `allowJs` ([29b7e05](https://github.com/fuzdev/svelte-docinfo/commit/29b7e05))

  **Breaking:**

  - The default `exclude` is `['**/*.{test,spec}.{ts,mts,tsx,js,mjs,jsx}', '**/internal/**']`, so test and spec files of every module extension stay out; `.ts` ones are excluded as before.
  - `allowJs` is always on for the analysis program (below), which changes output for a TS project that imports JS: a relative import of a `.js` file with no declaration file beside it used to type as `any`, and now reads the file's inferred types. A self-name import (`import … from 'own-pkg/x'`) whose `exports` entry lists an `import`/`default` JS target before `types` now resolves to the `.js` file, not the `types` file a `tsc` without `allowJs` picks; list `types` first.

  Changes:

  - `.mts`, `.tsx`, `.mjs`, and `.jsx` files are modules like `.ts` and `.js` (`isTypescript`, `getDefaultAnalyzer`, the derived glob patterns). Exports discovery maps a `dist` `.js` entry to a `.ts` source, then `.tsx`, `.js`, `.jsx`, and a `.mjs` entry to `.mts`, then `.mjs`; a wildcard entry matches the same extensions. `generateImport` names the shipped file (`.ts`/`.tsx`/`.jsx` → `.js`, `.mts` → `.mjs`). `.cjs` and `.cts` stay out.
  - The analysis program always runs with `allowJs` on, whatever the tsconfig says (`checkJs` stays as configured); `AnalysisLanguageService.getCompilerOptions()` returns the forced options. Under a tsconfig without `allowJs`, `.js` modules used to be skipped with `module_skipped` and every TS import of them typed `any`; they now document, and their importers' types resolve, including JS that only an import reaches. The tsconfig's `include` adds no `.js` roots, and untyped packages stay `any`.
  - New `commonjs_unsupported` warning: a JS module TypeScript doesn't bind as a module (no ES syntax under `bundler`/`esnext`) that exports through `module.exports`/`exports.x` still emits an empty module, now with a warning saying why. Under `node16`/`nodenext` or `moduleDetection: 'force'` the checker's own CommonJS reading documents its named exports (`exports.x`, `module.exports = {a, b}`), with no warning; a `module.exports =` of a function or literal documents nothing.
  - `lexImports` takes an optional path, parsing `.tsx`/`.jsx` content as TSX so imports inside JSX markup are found.
  - Fix: a module dropped with `module_skipped` no longer leaves other modules' `dependencies`/`dependents` naming it.

- feat: document JS classes like their TS twins ([e648e77](https://github.com/fuzdev/svelte-docinfo/commit/e648e77))

  **Breaking:**

  - `@private` on a JS object-literal property no longer hides it in a type alias over the object, since the checker enforces `@private` in classes only.
  - A getter/setter pair with either side private (`private set`, or a JS `@private` setter) is dropped whole on the class, as on a type alias over it, in TS and JS alike.

  In JS files, a class's JSDoc reads as TypeScript's checker reads it:

  - `@private` hides a member, as `private` does, on the class and on any type alias over it; `@protected`, `@public`, and `@readonly` add `modifiers` like the keywords, listed in the order TypeScript requires them written. `@static` and `@abstract` mark nothing, as for the checker.
  - `@implements {A}` fills `implements`, and `@extends {Base<T>}` beside an `extends Base` clause makes `extends` `["Base<T>"]`. In a `.ts` file neither tag adds anything.
  - `this.x = …` assignments in the constructor, a method, or an accessor declare `variable` members (static ones in a static method or block), typed and modified as the checker reads them, and documented by the first documented constructor assignment, else the first documented one anywhere. They slot in just ahead of the constructor, where a TS twin declares its fields. A name the class writes as a field is listed once, by the field. A name a base class already has stays the base's (`this.name = …` in an `Error` subclass lists nothing), whatever JSDoc the assignment carries, as a TS twin that assigns it without redeclaring; to document it on the subclass, write a field.
  - `@readonly` on a JS object-literal property shows `readonly` in a type alias over it (`@typedef {typeof o} T`), as the checker reads it.

- feat: document JSDoc `@overload` signatures like TS overloads ([8e457b1](https://github.com/fuzdev/svelte-docinfo/commit/8e457b1))

  **Breaking:**

  - A JS function with `@overload` tags no longer takes its docs from the implementation's own JSDoc block, as TypeScript ignores an implementation signature's JSDoc: a `docComment` written only there is gone, and an implementation-block `@nodocs` no longer hides the function. Move them to the first `@overload` block. The new `implementation_doc_hidden` warning points at each such implementation.
  - In TS, a later overload that repeats the first overload's prose now warns `misplaced_tag` for its symbol-scope tags (the primary overload is told apart by identity, not prose).
  - Overloads a member borrows through its type (`m: typeof g`, `@property {typeof g} m`) no longer warn `misplaced_tag`: their tags sit where the lender's author put them, and the lender's own analysis checks them.

  In JS files, a function, arrow function, class method, or constructor with `@overload` tags documents each overload as TypeScript reads it:

  - Each overload's `docComment` is the prose of the block holding its `@overload` tag, and its `@param` and `@returns` tags fill `parameters[i].description` and `returnDescription`. Optional (`[b]`, `{T=}`) and defaulted (`[b=0]`) parameters read as on a function's own `@param` tags, and a rest (`{...T}`) parameter is `rest`, though the checker types it `T | undefined`.
  - The first overload documents the function: its prose and tags give the declaration's `docComment` and tag fields, and its `@template` tags its `genericParams`. Each overload carries its own block's `@template` tags as `genericParams`. A symbol-scope tag on a later overload warns `misplaced_tag`.
  - A JS constructor's `@overload` tags are its public signatures.

  New `implementation_doc_hidden` warning (`functionName`), in TS and JS alike: an overloaded function, method, or constructor whose implementation carries prose or doc tags, which the output hides. A block of types alone (`@param {string} a`) doesn't fire.

  When an interface merged ahead of a class lists its method's signatures first, the interface's overload warns `misplaced_tag` rather than the class's.

- feat: read JSDoc `@param` optionality, bracket defaults, and nested `{object}` property docs ([a5fe9c8](https://github.com/fuzdev/svelte-docinfo/commit/a5fe9c8))

  **Breaking:**

  - A TS parameter with an initializer (`b = 0`) is now `optional: true`, unless a required parameter follows it, and its `type`/`typeInfo` drop a top-level `undefined` it already held (`b: number | undefined = 0`, or one inferred from the initializer → `number`); a literal `undefined`-only type is kept. Exported snippets with a default (`{#snippet s(a, b = 0)}`) follow, so their synthesized `typeSignature` reads `b?: number`.

  A parameter is now `optional` whenever a caller may omit the argument, by the checker's `isOptionalParameter`, in TS and JS alike. `type` and `typeInfo` drop the optional-widening `undefined` as they already did for `b?: T`.

  - JS `@param {T} [b]`, `@param {T=} b`, and `@param {T} [b=0]` are `optional`, with `type` no longer ending in `| undefined`.
  - A bracketed default (`@param {number} [b=0]`) fills `defaultValue` when the parameter has no initializer, verbatim with quotes kept. An initializer wins, and a bracket on a parameter a caller can't omit (a TS `b: number`) is ignored.
  - Property tags under a braced `@param {object} opts` (or `{Object}`, `{object[]}`), which TypeScript nests inside the parent tag, now reach `propertyDescriptions`, in `.ts` files too. An array element's `@param arr[].name` keys as `[].name`, and no longer warns `unknown_param`.

- feat: read JSDoc `@template` generics and JSDoc-annotated types like their TS twins ([2b2f0d5](https://github.com/fuzdev/svelte-docinfo/commit/2b2f0d5))

  In JS files:

  - `@template` tags fill `genericParams` on functions, arrow functions and function expressions (`/** @template T @param {T} a */ export const fn = (a) => a`), classes, and class methods, with constraints (`@template {string} K`) and defaults (`@template [K='k']`), as `<T, K extends string = 'k'>` does. A `@type {<T>(a: T) => T}` on a const reads its generics the same way.
  - A `@type`, `@param`, `@property`, or `@returns` type is now the written annotation at its site, as `a: T` is in TS: `typeInfo` and `returnTypeInfo` recover the name of an alias TypeScript dropped (`@param {Lost} x` → `{kind: 'reference', name: 'Lost'}`), and union members take their written order (`/** @type {'b' | 'a'} */`). This covers variables, parameters (`{T=}` and `[b]` included), returns, class fields, getters and setters, and a JS component's typedef props.

  In TS and JS files alike, class methods now carry `genericParams` (`fn<U>(a: U): U`), as interface methods and callable type-alias members already did; an overloaded method takes its first overload's.

- feat: document JSDoc `@typedef`, `@callback`, and `@enum` like their TS twins ([4a7984c](https://github.com/fuzdev/svelte-docinfo/commit/4a7984c))

  **Breaking:**

  - An `@enum {T}` const is `kind: 'enum'` (was `kind: 'type'`).
  - A declaration below a typedef block (a JSDoc block with a `@typedef` or `@callback` and no `@param` or `@returns`) no longer takes that block's prose or tags, in JS and `.ts` files alike, as TypeScript's hover reads it: the block documents its typedef.

  In JS files, `@typedef` and `@callback` declarations now read like `type A = …` aliases on every path:

  - `docComment` and doc tags, read as TypeScript's hover reads them, except as noted: the tag's own comment (`@typedef {number} A - Description`), plus the JSDoc block's prose and tags (`@deprecated`, `@nodocs`, `@see`, `@since`, `@example`) when the block is a typedef block, one with no `@param` or `@returns`. So `/** T. @typedef {string} N @nodocs */ export function f() {}` documents `N` as `@nodocs` and `f` without a description. Module and component comments keep their prose, as does a component's in-script JSDoc above `$props()`, the typedef tag dropping. A block with several typedefs leaves each only its own tag comment, and a function doc block (one with a `@param` or `@returns`) stays the function's, leaving its typedef only its own tag comment (hover would show the block's prose on those typedefs too).
  - `members`: `@property` tags become members with their descriptions, `optional: true` for `[x]` and `{T=}`; a `@callback` gets a `(call)` member whose parameters carry the `@param` descriptions, optionality, rest, and bracket defaults, with `returnDescription` from `@returns`.
  - `typeInfo` on the alias, with union members in written order at the alias and at every use site.
  - `genericParams` from the block's `@template` tags, with constraints (`@template {string} T`) and defaults (`@template [T=D]`). `genericParams` constraints from a `@template` tag drop the braces.
  - `const A = …` with a same-named `@typedef A` documents the typedef with `mergedValue: true`, falling back to the const's JSDoc, as `const` + `type` does.
  - The alias registry and `alias_lost` cover typedefs, and `externalTypes` descends through local typedefs (a JS component's `@typedef {HTMLButtonAttributes & {…}} Props`).
  - Typedefs in a JS `<script module>` carry original-source `sourceLine`s (they read one line off before).
  - A `@typedef` in a JS component's HTML `@component` comment, which svelte2tsx copies into its generated code, no longer documents a type (it carried a `sourceLine` past the end of the file), names one at use sites, or warns `alias_lost`.

  An `@enum {T}` const (`export const A = {a: 'a'}`) is `kind: 'enum'`, with `typeSignature` the tag's type `T` and a member per property the project declares (a string or array initializer lists none of its library members).

  TypeScript binds none of these tags in `.ts` files.

## 0.15.0

### Minor Changes

- fix: read the HTML `@component` comment by line-start tag, warn when svelte2tsx disagrees ([9539cc7](https://github.com/fuzdev/svelte-docinfo/commit/9539cc7))

  The HTML component comment was svelte2tsx's pick: the last HTML comment containing `@component` anywhere. A later comment that merely mentioned it, such as a `@module` comment with a backticked `` `@component` ``, took the slot, and a `@module` comment there left the component with no `docComment`. The analyzer now reads the first HTML comment with a line starting `@component`, the rule `@module` already follows, and parses it like an HTML module comment, so only a line-leading `@` starts a tag.

  - A component with two `@component` comments documents with the first, no longer the last.
  - A comment that only mentions `@component` mid-line no longer documents the component.
  - A `<!--` inside `<script>` or `<style>` text, like a string literal, is no longer read as an HTML comment, for `@component` and `@module` alike.
  - New warning `component_comment_mismatch`: svelte2tsx, and so editor hover, would document the component with a different comment. `line` points at svelte2tsx's pick. Not emitted when in-script JSDoc supplies the doc.

## 0.14.0

### Minor Changes

- fix: document import-then-export like the export-from form ([44f002f](https://github.com/fuzdev/svelte-docinfo/commit/44f002f))

  An imported binding exported again under a name other than the one its module exports it as (`import {foo as bar} from './x.ts'; export {bar}`, `import G from './G.svelte'; export {G}`, `import * as ns from './x.ts'; export {ns}`) documented nothing when the target emits a module. Each import-then-export form now gives the same output as the export-from statement it stands for, with `sourceLine` at the export:

  - A renamed or default import gives a synthesized alias with `aliasOf`, as `export {foo as bar} from` and `export {default as G} from` do. A Svelte component's is a `component` alias.
  - A namespace import gives a `namespace` declaration, as `export * as ns from` does, and a renamed re-export of it from another module is a `namespace` alias with `aliasOf` naming that module, where it used to be a `variable` typed `typeof import(...)`.
  - **breaking:** `export default X` over an import is `export {default} from` (or `export {x as default} from`). `import G from './G.svelte'; export default G` (and `export {G as default}`) used to give a `default` component declaration; it now gives only a `reExports` edge named `G`, as `export {default} from './G.svelte'` does. With JSDoc on the statement, the synthesized alias is named `G` and sits at the `export default` line, which it lacked before. A component that failed to transform documents under its name too, as `export {default} from` did already.
  - A same-name re-export through such a module links to the module that declares the name, so no `reExports` edge points at a module without it.
  - A same-name `export {default} from './c.ts'` over a component that failed to transform no longer depends on unrelated files: it links to `c.ts` whether or not some other component imports `svelte`.
  - JSDoc on an `export default x` statement now applies, as on `export {x as default}`, and `@nodocs` there suppresses.

  A package binding imported and exported again still records nothing.

- **breaking:** parse module-comment tags into `ModuleJson` fields ([e916edb](https://github.com/fuzdev/svelte-docinfo/commit/e916edb))

  A `@module` comment's tags used to stay in `moduleComment` as literal text, so `@see`, `@example`, and the rest rendered verbatim on docs sites. Module comments now parse with the same tag parser as declarations, in TS files and in all three Svelte sources (instance `<script>`, `<script module>`, and the HTML `<!-- @module -->` comment):

  - `moduleComment` holds only the comment's prose, with every tag line removed. It's absent when the comment is tags alone. Prose written after a tag belongs to that tag, as in a declaration's JSDoc.
  - New `ModuleJson` fields, with the same names, defaults, and meaning as on declarations: `examples` and `seeAlso` (default `[]`), `deprecatedMessage`, `internalMessage` (`''` for a bare tag), and `since`.
  - Tags that only describe a declaration (`@param`, `@returns`, `@mutates`, `@throws`, `@default`, and `@nodocs` as before) are dropped from a module comment with a `misplaced_tag` warning. `MisplacedTagDiagnostic.tagName` gains `'param'` and `'returns'`. Unknown tags are dropped silently.
  - In a module comment, only an `@` that starts a line starts a tag, so a mid-line `@` (`` `// @foo` ``, `x @> y`) stays in the text. A declaration's JSDoc still follows TypeScript, which starts a tag at any `@` after whitespace.
  - In a Svelte file, a module comment of tags alone now counts as a source for `duplicate_comment` and can win the priority order. A bare `@module` comment still doesn't count, and one holding only dropped tags (`/** @nodocs @module */`) yields to a lower-priority comment that documents the module. The `duplicate_comment` message names the source used instead of "Using first found."
  - An HTML `<!-- @module -->` comment keeps its relative indentation: the lines' common indentation is removed instead of trimming each line, so an indented `@example` keeps its shape.
  - A JSDoc block is a module comment only when a line starts with `@module`. A mid-line mention (`` an HTML `<!-- @module -->` comment ``) used to make TypeScript's parse treat the block as a module block, so the declaration below lost its whole doc comment while no module comment was extracted either; the declaration keeps it now, up to the mention (a declaration's JSDoc still ends its text at a mid-line `@`, as TypeScript reads it).

  For library users: `extractModuleComment`, `extractSvelteModuleComment`, and `extractHtmlModuleComment` return the parsed comment (`TsdocParsedComment`) instead of a string, `ModuleExportsAnalysis.moduleComment` is replaced by `moduleDoc`, and `warnModuleCommentNodocs` is replaced by `warnModuleCommentTags`. `tsdoc.ts` adds `parseCommentText`, `parseModuleComment`, `hasModuleTag`, `toModuleDocFields`, and the `ModuleDocFields` type.

  Inline `{@link}` tags now keep their source text everywhere, declarations included. TypeScript's reprint added a space to a link whose target isn't an entity name (`{@link ./x.ts}` became `{@link  ./x.ts}`) and before a `|` (`{@link url|text}` became `{@link url |text}`).

### Patch Changes

- fix: CLI usage errors exit 2, as documented ([a45f7fc](https://github.com/fuzdev/svelte-docinfo/commit/a45f7fc))

  An unknown flag or a missing option value now exits 2 like the other CLI errors, leaving 1 for analysis errors. Before, commander exited 1 on its own parse errors.

- fix: record each star-export target once ([a7d8804](https://github.com/fuzdev/svelte-docinfo/commit/a7d8804))

  `export * from './x'` plus `export type * from './x'` now gives one `starExports` entry instead of two, and likewise for `externalStarExports`.

- fix: read re-exports of a component with no virtual by path ([b12f1a5](https://github.com/fuzdev/svelte-docinfo/commit/b12f1a5))

  A re-export of a `.svelte` file that svelte2tsx couldn't transform (or that was never supplied) used to depend on whether some other component in the program imported `svelte`. Only then did TypeScript resolve the specifier, to `svelte`'s ambient `*.svelte` module. A relative `.svelte` specifier is now read by path, so these forms no longer depend on unrelated files: `export * from`, `export {default}` and `export {default as X} from`, `export * as ns from`, import-then-export (`import X from './Bad.svelte'; export {X}`, `export {X as default}`, `import * as ns`), and `export default X`, whether written in the re-exporting module or in a module the re-export goes through. Non-relative specifiers (a `paths` alias like `$lib/Bad.svelte`) still depend on them.

  Output changes, some of them breaking for consumers that read these fields:

  - `export * from './Bad.svelte'` over a component that failed to transform is a `starExports` entry naming its `partial` placeholder module (`'Bad.svelte'`), never an `externalStarExports` entry. A star over one that emits nothing (gated, never supplied) is dropped.
  - `resolveExportSurface` reports a star over a `partial` module in `unresolvedStarExports`, since its bindings are unknown, so that field is no longer always empty for a whole analysis result.
  - The default re-exports as a `partial` component with `aliasOf`, named as a valid component's would be (`default` for `export default X` and `export {X as default}`, the component's name for `export {default} from`), where some forms used to give a bare `variable` or nothing.
  - A namespace over it (`export * as ns from`, `import * as ns` then `export {ns}`) documents as a `partial` namespace, where it used to give a bare `variable` or an `externalReExports` entry.
  - Through another module (`export {X} from './x.ts'` where `x.ts` re-exports the component), a same-name re-export gets a `reExports` edge to that module when it emits, and a renamed or gated one a `partial` alias, as for a valid component, where these used to give bare variables or nothing.
  - A `.svelte` specifier whose file doesn't exist (a typo) or lies outside the project documents nothing, where it used to give a bare `variable`, a `partial` component, or an external entry.

- fix: recover a lost alias written as one member of a larger union ([70aca32](https://github.com/fuzdev/svelte-docinfo/commit/70aca32))

  An alias TypeScript drops (over an indexed access or conditional, like `z.infer<typeof S>`) that is itself a union lost its name in `typeInfo` once other members were written beside it: `a: LostUnion | null` documented as the expanded members plus `null`. The written reference now recovers as one `{kind: 'reference', name: 'LostUnion'}` member at its written position, so `a` reads `LostUnion | null`, wherever the union is written: at the annotated position, nested inside it, or as an alias right-hand side (`type Opt = LostUnion | null`, at every use of `Opt`). The members still expand when they don't all survive as distinct members (`LostUnion | string`, where `string` absorbs string literals), when an earlier written member overlaps it (`'a' | LostUnion`), when a lost union that includes `undefined` sits at an optional position whose `undefined` the optional widening strips (`x?: LostU | 'z'` without `exactOptionalPropertyTypes`, or an optional parameter), and at unannotated positions such as an inferred `cond ? s.out : null`. Flat type strings are unchanged.

## 0.13.0

### Minor Changes

- feat: document the props of legacy `export let` components ([e349ea4](https://github.com/fuzdev/svelte-docinfo/commit/e349ea4))

  A component that declares its props with `export let` instead of `$props()` now has them in `props`, with types, optionality, defaults, JSDoc, and callback or snippet signatures like any other component. Before, it had none.

  A default slot now sets `acceptsChildren` on a legacy component, with or without props: a `<slot />` in the template or a declared `$$Slots`. A named slot alone doesn't, and a runes component's `<slot />` is ignored, so it still needs a `children` snippet prop or `{@render children()}`. Legacy means what svelte2tsx reads as runes-less: no rune in the script and no `<svelte:options runes />`, template-only components included.

  **Breaking:** the `legacy_props` diagnostic kind is removed, along with its `LegacyPropsDiagnostic` schema and type. If you match on that kind, drop the branch; there's no replacement, since the props are extracted now.

  Details:

  - Every legacy prop has `bindable: true`, since any `export let` can be bound.
  - `defaultValue` is the initializer as written, including for the `let a = 1; export {a as b}` rename form.
  - A TypeScript component's reserved `$$Props` type is honored: props it declares without an `export let` are included, and properties from an external type like `HTMLButtonAttributes` are summarized in `externalTypes`, except the ones the script exports.
  - A JavaScript component takes each prop's type from the JSDoc `@type` on its `export let`, and a prop is optional when it has an initializer.
  - An `export let` name that `$$Props` doesn't declare isn't a prop, since a typed consumer can't pass it.
  - Accessors (`export const`, `export function`, `export class`) aren't props.
  - Named slots, slot props, and events aren't modeled.
  - Props are listed in the order the script exports them.
  - If the svelte2tsx output has no props type the analyzer recognizes, the component has no props and each exported one gets a `svelte_prop_failed` warning.

### Patch Changes

- fix: a `<script>` nested in the template is no longer taken for the component's script ([6903aac](https://github.com/fuzdev/svelte-docinfo/commit/6903aac))

  Only a top-level `<script>` is a component's instance or module script, as in Svelte. One nested in an element, a block, or `<svelte:head>` (JSON-LD, an inline snippet) is an ordinary element, and is now ignored. Before, the first `<script>` in the file was read wherever it sat.

  What changes when a nested `<script>` comes before the component's own:

  - A legacy `export let` component gets its real props. Before, it had none, with no diagnostic.
  - A legacy component with a `$$Props` type no longer lists its accessors (`export const`, `export function`) as props.
  - `lang` is read from the component's own scripts, so a nested `<script lang="ts">` no longer makes a JavaScript component read as TypeScript and lose its JSDoc prop types.
  - A `@module` comment is read from the component's own scripts, never a nested one.

  `extractScriptContent` and `extractModuleScriptContent` follow the same rule.

  `SvelteVirtualFile` has a new optional `scriptTags` field: the component's script tags, located once by `transformSvelteSource` and reused by every analysis.

## 0.12.0

### Minor Changes

- feat: describe callback props with `parameters` and `returnType` ([1164b09](https://github.com/fuzdev/svelte-docinfo/commit/1164b09))

  A component prop typed as a function, like `onpick?: (value: string) => void` or a project type alias for one, now carries `returnType` (with `returnTypeInfo` when the flat string isn't the whole story) and `parameters`. `returnType` is what marks a prop as a callback: it's there for a callback with no parameters, where `parameters` stays absent, and never on a snippet prop.

  If you render every prop's `parameters` as snippet parameters, check `returnType` first, since callbacks have them now too.

  Details:

  - `null` and an optional prop's `undefined` are ignored, so `(() => void) | null` is a callback. A union of several function types isn't; `typeInfo` lists its members.
  - Only call signatures your project declares count. A prop typed wholly by a package, like `MouseEventHandler<HTMLButtonElement>` or a `Component`, gets neither field.
  - When a prop redeclares an attribute from an external type, giving `MouseEventHandler<HTMLElement> & (() => void)`, the fields describe your signature.
  - An overloaded callback describes its first signature, and a generic one doesn't record its own type parameters.
  - `@param` and `@returns` in the prop's JSDoc aren't read, so the parameters have no descriptions.

- feat: give a session's files an explicit role, input or context ([942efdf](https://github.com/fuzdev/svelte-docinfo/commit/942efdf))

  `setFile` and `setFiles` take `context: true` to ingest files as context: they feed the type checker and never emit a module, even when they're in the source scope. Without it the files are inputs, as before. The role is set on every call, so passing a file the session read on its own as context makes it an input, and passing an input with `context: true` removes its module. A change of role alone reports `changed`.

  Use it when forwarding edits to files you don't mean to document, such as a watcher refreshing a dependency.

  The Vite plugin does this now. In dev, only the files discovery selected emit modules: an edit to any other file refreshes it without adding a module, and when a file is created the plugin runs discovery again to decide whether it's one. Before, editing a source file that `package.json` `exports` didn't cover added it to the output until the server restarted, so dev and build could disagree.

- feat: analyze without a tsconfig, choose one, and narrow the program's roots ([1164b09](https://github.com/fuzdev/svelte-docinfo/commit/1164b09))

  `tsconfig`, `compilerOptions`, and a new `rootFileNames` are accepted by `analyze()`, `analyzeFromFiles()`, and the Vite plugin, where before only `createAnalysisSession` took the first two. The CLI gains `--tsconfig <path>` and `--no-tsconfig`.

  - `tsconfig: false` analyzes a project that has no `tsconfig.json`. The compiler options are `DEFAULT_COMPILER_OPTIONS`, exported from `svelte-docinfo/typescript-program.js` (strict, bundler resolution, `allowJs` and `checkJs`) with your `compilerOptions` merged on top. It's opt-in: a missing config still throws otherwise.
  - `rootFileNames` replaces the program's root files, which default to everything the tsconfig includes. Pass a list, or a function that filters the tsconfig's roots. Analyzing a few files of a large project no longer has to load all of it. Files you analyze and everything they import are always loaded. The one thing narrowing can change is an ambient type (`declare global`, a module augmentation) declared in a file nothing imports: drop that root and the type resolves to `any`. `declarationFileRoots`, exported beside it, is a ready-made filter that keeps the declaration files, the usual home of those.

  Defaults are unchanged, so existing output is too.

- feat: replace zod with valibot for the output schemas, and add parse helpers ([#45](https://github.com/fuzdev/svelte-docinfo/pull/45))

  **Breaking.** The exported schemas are now [valibot](https://valibot.dev/) schemas. `zod` is no longer a peer, and `valibot` is a regular dependency, so there's nothing to install. Analysis output is unchanged: the same JSON, TypeScript types, and defaults.

  Three new helpers validate output and restore the defaults the compact wire form omits, without your code touching the schema library: `parseAnalyzeResult` for a whole result, `parseModuleJson` for one module, and `parseDiagnostics` for an array of diagnostics.

  To migrate:

  - `AnalyzeResultJson.parse(x)` → `parseAnalyzeResult(x)`, `ModuleJson.parse(x)` → `parseModuleJson(x)`, and `z.array(Diagnostic).parse(x)` → `parseDiagnostics(x)`.
  - Any other schema: `Schema.parse(x)` → `v.parse(Schema, x)` and `.safeParse(x)` → `v.safeParse(Schema, x)`. That needs `valibot` in your own dependencies, as does composing a schema into one of yours, since zod and valibot schemas don't mix.
  - Types: `z.infer<typeof ModuleJson>` → the `ModuleJson` type, and `z.input<…>` → `ModuleJsonInput` from `svelte-docinfo/types.js`. The type names are unchanged.
  - `AnalyzeResultJson` has no `.entries`, because an array guard is piped ahead of the object. Build on `ModuleJson` and `Diagnostic` instead.

  A parse helper that fails throws valibot's `ValiError` in place of a `ZodError`, with the structured list on `.issues`. Catch it with `error instanceof Error`, or `v.isValiError(error)` if you depend on valibot. Its `message` has one line per issue, as `path: message`:

  ```
  modules.0.declarations.0.typeInfo: Invalid key: Expected never but received "typeInfo"
  modules.1.path: Invalid type: Expected string but received 1
  ```

  An object with several unknown keys reports only the first, where zod named them all. `v.parse` called directly throws valibot's own message instead: the first issue, with no path. The wording is valibot's, so don't match on it.

### Patch Changes

- fix: analyze non-finite number literal types instead of throwing ([#45](https://github.com/fuzdev/svelte-docinfo/pull/45))

  A literal type with no finite value (`1e999`, or an enum member initialized to `1 / 0` or `0 / 0`) failed output validation and aborted the whole analysis. Its `TypeJson` literal node now carries `value` as a string (`"Infinity"`, `"-Infinity"`, or `"NaN"`), as a bigint literal already does. `text` is unchanged.

- fix: resolve types through a Svelte component the analysis wasn't given ([1164b09](https://github.com/fuzdev/svelte-docinfo/commit/1164b09))

  A component that imports another component could have types drawn from it, like `ComponentProps<typeof Button>['variant']`, come out as `any` with no diagnostic. It happened whenever the imported component was a source file that wasn't part of the analyzed set: a sibling left out of `package.json` `exports` under exports discovery, or the rest of the project when a session was handed one component. The session now reads the source files your files import from disk, through TS barrels too, and gives the type checker each component's transformed form, as it already did for `internal/` files. These files still emit no module unless you supply them, and a session reports them from `has()` and `list()`.

  Named re-exports of a file outside the analyzed set are documented in the module that re-exports them, as they already were for a file under `internal/`. Before, a same-name re-export of an unanalyzed TS module left only a `reExports` entry pointing at a module the output didn't contain, and the name was documented nowhere; now `export {foo} from './unexported.js'` is a declaration with `aliasOf`. For a component: `export {default as Button} from './Button.svelte'` is a `component` with its props, and a re-exported `<script module>` function, type, or variable keeps its own kind and signature. Before, each was a bare `variable`. A re-exported snippet stays a `snippet`.

  `export * from` such a file follows the same rule, and so does a star over an excluded file such as one under `internal/`: the file is no longer listed in `starExports`, and each name it projects is documented in the re-exporting module, as a declaration with `aliasOf` or, when the name's own module is in the output, a `reExports` entry. Before, the star named a module the output didn't contain and its names appeared nowhere. `starExports` now lists only modules that are in the output. ES rules apply: `default` doesn't project, a local export of the same name wins, and a name two stars disagree on is left out. One kind of name is still not recorded: a binding the starred file itself re-exports from a package.

  If such a component fails to transform, the result now carries a `transform_failed` error for it, where before the failure was silent, and a re-export of it is a `component` marked `partial`.

  Also fixed: a renamed re-export of a `<script module>` export, like `export {helper as renamed} from './Button.svelte'`, was documented as a `component` with the component's props. It's now the function, type, or variable it names.

  `analyze()` is unchanged: it reads nothing you don't pass, so pass every component the checker needs.

## 0.11.0

### Minor Changes

- feat: add `internalMessage` and `mutates` to component props ([2042a66](https://github.com/fuzdev/svelte-docinfo/commit/2042a66))

  `@internal` and `@mutates` in a component prop's JSDoc were dropped. `ComponentPropJson` now carries both, with the same shapes as on declarations and members: `internalMessage` is the tag's trailing prose (an empty string for a bare tag), and `mutates` maps each target to its description. On a prop, `@mutates` declares that the component writes into the object or array it's handed (`@mutates items - appends the selected entry`), the same contract a function declares for a parameter. Additive: output for props without these tags is unchanged.

- feat: document component props the `$props()` destructuring names, even when an external type declares them ([ac38905](https://github.com/fuzdev/svelte-docinfo/commit/ac38905))

  Props contributed by an external type, like the attributes in `HTMLInputAttributes`, are left out of `props` and summarized in `externalTypes`. Now a prop the component names in its `$props()` destructuring is documented anyway, since binding it shows the component handles it: in `let {value, type = 'text', disabled, ...rest}: Props = $props()`, `type` and `disabled` appear in `props` with the external declaration's type and JSDoc and the destructuring's default. Renamed elements (`class: className`) document the prop name, nested patterns their top-level name, and the rest element nothing. A name the props type has only through an index signature (`data-${string}`) isn't added. These props follow the others, in destructuring order. `externalTypes` still lists their bags. Components that don't destructure `$props()` are unchanged.

  A renamed prop's destructuring default is now read: `class: className = 'a'` gives `class` a `defaultValue` of `'a'`, where before the default was keyed by the local name and lost, for local props too. A nested pattern's default is read the same way: `a: {b} = {b: 1}` gives `a` a `defaultValue` of `{b: 1}`.

### Patch Changes

- fix: root svelte2tsx's shims so component types resolve instead of `any` ([71ad3ea](https://github.com/fuzdev/svelte-docinfo/commit/71ad3ea))

  The analysis program never loaded svelte2tsx's ambient declarations (`svelte-shims-v4.d.ts`), so the helpers every Svelte virtual calls didn't resolve and each component's default export typed as `any`. Anything typed through a component degraded with it, in `.svelte` and `.ts` modules alike: `ComponentProps<typeof Button>['variant']` documented as `any`, and so did `export const b = Button`. Programs with Svelte files now root the shims, resolved from svelte-docinfo's own svelte2tsx, and those types resolve: `"primary" | "secondary"`, and `Component<Props, {}, "">` for a component with a named props type. Props without a name of their own (an inline `$props()` annotation, or a JS component's JSDoc) print with svelte2tsx's generated name in flat type strings, `Component<$$ComponentProps, {}, "">`, and legacy components print as svelte2tsx's `__sveltets_2_IsomorphicComponent<…>`. `typeInfo` never names svelte2tsx's generated aliases (`$$ComponentProps`, or `__sveltets_2_PropsWithChildren` for a legacy component with slots): a project alias over such props (`type P = ComponentProps<typeof Button>`) is recovered at use sites like any alias TypeScript dropped, annotated or inferred, and gets `alias_lost` where it can't be; props with no alias show their structure, bare or as an array or tuple element. A generated name nested inside a terminal node's `text` (a printed object or function type, or a node past the depth cap) stays as the checker prints it. Component props were already correct, since they're read from the `$props()` annotation. TS-only programs are unchanged.

- fix: list union members in `typeInfo` in the order they were written ([7061b0c](https://github.com/fuzdev/svelte-docinfo/commit/7061b0c))

  TypeScript orders a union's members by when each member type was first created anywhere in the program, not by how the union was written, so `align?: 'start' | 'end' | 'top' | 'bottom'` could document as `"top" | "start" | "end" | "bottom"`, and an unrelated edit could reorder it. `typeInfo` and `returnTypeInfo` trees now list union members in written order: the alias declaration's order for an aliased union, at every use, inferred ones included, and otherwise the order of the annotation at that position. `null` and `undefined` still come last, and a member written as a named alias still appears as its own node, now at its written position (`Size | 'x'` no longer reads `"x" | Size`). Unions with no written form (inferred types, `keyof`, mapped and conditional results, generic alias instantiations) keep TypeScript's order.

  Flat type strings (`typeSignature`, `type`, `returnType`) are unchanged and still print in TypeScript's order, so a tree and its flat string can list the same members in different orders. Read the tree for the author's order, such as control options.

## 0.10.1

### Patch Changes

- fix: find dependency edges with a syntax-only TypeScript parse instead of es-module-lexer ([18bf001](https://github.com/fuzdev/svelte-docinfo/commit/18bf001))

  The JS lexer misread some TypeScript syntax (a non-null assertion before a division, `a! / b`, or nested generics closing before an arrow, `Promise<Result<A, B>> => {}`) and threw, so the file got an `import_parse_failed` warning and lost all its dependency edges. The parse handles all TypeScript syntax. Edges also now include type-only re-exports (`export type {...} from`, `export type * from`), `import x = require()`, module augmentations, and `import('…')` types, which the lexer dropped. `es-module-lexer` is no longer a dependency.

## 0.10.0

### Minor Changes

- **breaking:** duplicate-name detection is opt-in: without `onDuplicates`, no `duplicate_declaration` diagnostics are emitted ([1a6b18a](https://github.com/fuzdev/svelte-docinfo/commit/1a6b18a))

  The check is for packages that keep a flat export namespace (every exported name unique across modules), and in most packages two modules exporting the same name is ordinary. Pass `onDuplicates: 'diagnostic'` (CLI: `--on-duplicates diagnostic`) for the previous default: the diagnostics, without logging or throwing. `'warn'` and `'throw'` emit the diagnostics too, as before, and `'warn'` now logs through `log.warn` instead of `log.error`.

  The callback form of `onDuplicates` is removed, with its `OnDuplicatesCallback` type: for custom handling, pass `'diagnostic'` and read the records with `byKind(diagnostics, 'duplicate_declaration')`. `throwOnDuplicates` is removed too (use `onDuplicates: 'throw'`). `findDuplicates` and `DuplicateDeclaration` are no longer exported from the main entry; import them from `svelte-docinfo/postprocess.js`. The duplicate error message no longer suggests `@nodocs` as a general fix, only for declarations that aren't public API.

## 0.9.0

### Minor Changes

- **breaking:** `loadTsconfig` (and so `analyze`, `analyzeFromFiles`, `createAnalysisSession`, the Vite plugin, and the CLI) throws when the tsconfig or a config in its `extends` chain fails to load, instead of analyzing with the inherited options silently dropped ([4ee9792](https://github.com/fuzdev/svelte-docinfo/commit/4ee9792))

  A missing `extends` target, like SvelteKit's generated `$app/tsconfig` (or `.svelte-kit/tsconfig.json` before SvelteKit 3) before `svelte-kit sync` has run, previously left out its `lib`, `types`, and `rootDirs`, so external types came out as `any`. The error names the tsconfig and the missing target, and a missing SvelteKit-generated target adds a hint to run `svelte-kit sync`. A tsconfig that fails to parse now throws too. Unknown or invalid compiler options and an `include` that matches no files still don't throw.

  The tsconfig's relative paths (`extends`, `include`, path-valued options) now resolve against the config file's own directory, as `tsc -p` does, instead of `projectRoot`. This matters when the config is found in a parent directory (the CLI run from a subdirectory, or the Vite plugin with a nested `root`) or the `tsconfig` option names a file in a subdirectory. Such a config's `include` now adds its files to the analysis program: global and ambient declarations there resolve where they were `any` before, and the program can be larger. Only files under `projectRoot`'s source paths are still documented.

- **breaking:** the Vite plugin requires Vite 6 or later (now an optional `vite` peer dependency), and in dev a change reloads the page instead of sending an HMR update ([6b90d1b](https://github.com/fuzdev/svelte-docinfo/commit/6b90d1b))

  The HMR update never reached the browser: it named the module by a URL the Vite client doesn't key on, so it was dropped silently, and the module's self-accept would have re-run it while importers (like a layout building a `Library` from `modules`) kept the old values anyway. The module no longer self-accepts, and when the output changes the plugin sends a full reload.

  A change now also invalidates `virtual:svelte-docinfo` in every Vite environment that loaded it, not just `client` and `ssr`. The plugin uses the per-environment module graphs, hot channel, and plugin container instead of the mixed `server.moduleGraph`, `server.hot`, and `server.pluginContainer`, so it runs clean under Vite's `future.removeServerModuleGraph`/`removeServerHot`/`removeServerPluginContainer` flags. The session is now disposed in `buildEnd`, so closing a middleware-mode dev server releases it too.

  When a dev server restart fails before the new server starts (for example a plugin's `configureServer` throws; Vite logs "server restart failed" and keeps the old server running) and the restart reused the plugin (plugins passed inline to `createServer`; a config file is re-evaluated, making a fresh plugin instance), the plugin now stays on the old server: before, it switched to the server that failed to start, so changes stopped reaching the running server's module graphs and browsers until the next successful restart.

## 0.8.1

### Patch Changes

- feat: support TypeScript 6 (`typescript` peer `^5.9.3 || ^6`) ([aebad62](https://github.com/fuzdev/svelte-docinfo/commit/aebad62))

## 0.8.0

### Minor Changes

- **breaking:** rename `map_concurrent` → `mapConcurrent` (`concurrency.ts`) and `to_error_message` → `toErrorMessage` (`error.ts`) to match the camelCase API ([d359d67](https://github.com/fuzdev/svelte-docinfo/commit/d359d67))

### Patch Changes

- fix: make output independent of the order files are discovered or ingested ([8221754](https://github.com/fuzdev/svelte-docinfo/commit/8221754))

  The same files now give the same output whether they come from discovery, one batch,
  or many `setFile` calls. Before, a union with no alias origin, like `z.enum` members,
  could print its members in a different order from run to run.

## 0.7.0

### Minor Changes

- fix: `@mutates` targets split at the first `-` separator ([#40](https://github.com/fuzdev/svelte-docinfo/pull/40))

  Compound paths and multi-word targets parse whole instead of truncating
  at the first word; backticks are stripped so `` `a` `` and `a` are one
  key; a separator-less tag is a bare target (empty description, previously
  dropped) with continuation lines as the description; multiline
  descriptions no longer truncate at the first newline.

### Patch Changes

- fix: `{@link}` preserved in extracted text; `@throws` keeps braced types and multiline descriptions ([#40](https://github.com/fuzdev/svelte-docinfo/pull/40))

  Inline `{@link X}` no longer drops from `docComment` and tag-sourced
  fields (TS renders `{@link A|b}` as `{@link A |b}`). `@throws {TypeError}`
  bare and `@throws {RangeError} - x` now keep their types (unions
  included) instead of losing them or vanishing, and descriptions no
  longer truncate at the first newline.

## 0.6.0

### Minor Changes

- feat: alias registry recovers lost alias names at unannotated positions; new `alias_lost` diagnostic ([#26](https://github.com/fuzdev/svelte-docinfo/pull/26))

  - A pre-pass registers the emitted modules' exported alias-lost type aliases
    (`z.infer<typeof S>`-class right-hand sides) by checker type identity.
    `typeInfo` now emits `{kind: 'reference', name}` at unannotated
    positions too — inferred returns and variables, nested tree positions,
    `Array<Lost>`/`Promise<Lost>` (trees flip from absent to structured), and
    `null`-bearing optionals via a member-set side index. Ambiguous aliases
    over one type resolve to a single global winner. Flat `typeSignature`
    strings are unchanged. `@nodocs`, gated (`internal/`), and generic aliases
    never register; a lost alias's own declaration keeps its structural tree.
  - New `alias_lost` warning (query-time): an exported lost alias the registry
    can't recover, excluding literal-only unions (`z.enum`) and brand
    intersections — the residue is fixable author-side, e.g.
    `interface Foo extends z.infer<typeof S> {}`.
  - Breaking for `@internal` subpath callers: the extractor seams take an
    `ExtractContext` (see the `exactOptionalPropertyTypes` changeset for the
    final field set and the `analyzeExports`/`analyzeTypescriptModule`
    signatures); `resolveTypeInfo`/`restElementForms`/`extractSnippetParameters`
    require an `AliasRegistry | undefined`; `analyzeSvelteModule`/`analyzeModule`
    accept an optional one. `isSvelte2tsxInternal` moved to `source.ts`.

- **breaking:** `ClassDeclarationJson.extends` is an array ([#39](https://github.com/fuzdev/svelte-docinfo/pull/39))

  Was `string | undefined`; now `Array<string>` with 0 or 1 entries
  (TypeScript allows one base class): `"extends": "Base"` → `"extends":
["Base"]`, with `.default([])` like the other array fields so empty arrays
  strip on the wire and `.parse()` restores them. Every heritage field —
  class `extends`/`implements`/`externalTypes`, interface
  `extends`/`externalTypes` — now shares one shape, so consumers iterate
  heritage uniformly instead of branching on declaration kind or normalizing
  with `Array.isArray`. Entries stay verbatim own-clause text.

- feat: `defaultValue` on function members and JSDoc/TSDoc tag spelling synonyms ([#23](https://github.com/fuzdev/svelte-docinfo/pull/23))

  - `FunctionMemberJson` gains optional `defaultValue`: `@default` on a member
    of any container kind now lands there — callable properties
    (`fn: () => void`), method shorthands (`fn(): void`), class methods —
    documenting the behavior used when the callback is omitted. Previously only
    variable-classified members carried the tag, so the same callable option
    documented or silently lost its default depending on spelling and
    container. Top-level function declarations, overloads, and constructors
    still never carry one; `@default` on a non-primary overload keeps its
    `misplaced_tag`. `applyToDeclaration` gains an optional `isMember`
    parameter gating the widened field. Consumers rendering `defaultValue`
    behind a `kind === 'variable'` check should widen it to function members.
  - Divergent JSDoc/TSDoc spellings parse as synonyms everywhere the tags land
    (component props included): `@return` like `@returns`, and `@defaultValue`
    (TSDoc) / `@defaultvalue` (JSDoc) like `@default` — previously all three
    were silently ignored. The docs' tags page now describes the supported set
    as the common JSDoc/TSDoc doc tags instead of "a subset of TSDoc" (whose
    `@defaultValue` wasn't parsed while the JSDoc-only `@default` was).

- fix: respect `exactOptionalPropertyTypes` — stop stripping author-written `undefined` from optional properties ([#38](https://github.com/fuzdev/svelte-docinfo/pull/38))

  - Under the flag the checker never widens optional properties, so every
    `undefined` there is author-written — extraction now reads the flag off
    the program and skips the optional-widening strip at property sites
    (component props, type-alias/interface/class properties), flat strings
    and `typeInfo` trees together. Previously `x?: T | undefined` shipped as
    `"T"`, `x?: T | null | undefined` as `"T | null"`, and `tp?: E | F` was
    corrupted to `"(E & {}) | (F & {})"` by the strip's `getNonNullableType`
    fallback.
  - Callability classification is unchanged by the flag: the callability
    query strips the optional `undefined` in both modes, so a written
    `fn?: (() => void) | undefined` — the spelling the flag forces when a
    possibly-`undefined` handler is assigned to the property — classifies
    `kind: 'function'` like `fn?: () => void`, keeping
    `parameters`/`returnType` and `@param`/`@returns` routing. At an optional
    position an explicit `undefined` is the same runtime observation as
    absence, already carried by `optional: true`; on a callable member that
    flag is also all that survives of the written `undefined` — the signature
    prints without it. `| null` still demotes to `kind: 'variable'` — `null`
    is a real value absence doesn't imply — as does a _required_ property's
    written `undefined` (`fn: (() => void) | undefined`), which has no
    `optional: true` to carry it.
  - Optional parameters and tuple elements keep widening under the flag (it
    governs properties only), so their strips stay unconditional. With the
    flag off, output is unchanged. Note the `getNonNullableType` rewrite above
    still applies at those two positions in both modes — `(c?: E | F)` reports
    `"NonNullable<E> | NonNullable<F>"` — since the flag can't gate a strip
    that genuinely has widening to remove.
  - Breaking for `@internal` subpath callers: `ExtractContext` gains a
    required `exactOptionalPropertyTypes: boolean`, and `analyzeExports` /
    `analyzeTypescriptModule` take the pass's `ExtractContext` in place of
    `(checker, diagnostics, aliasRegistry)` — built by
    `analyzeModule`/`analyzeSvelteModule` via the new `createExtractContext`
    (`typescript-extract-shared.ts`), which owns the fields derived from the
    program and options; direct callers construct their own.

- **breaking:** rename `intersects` to `externalTypes`, put it on interfaces and ([#34](https://github.com/fuzdev/svelte-docinfo/pull/34))
  classes, and make membership and attribution one model

  `TypeDeclarationJson.intersects` and `ComponentDeclarationJson.intersects` are
  now `externalTypes`. The field long since stopped matching its name: it has
  covered bare references and indexed access alongside intersections for some
  time, and now heritage clauses and the local composition behind them. What it
  lists is the external types whose contributions are filtered out of `members` /
  `props`, however the author composed them. Consumers rename the field; the
  shape (`Array<string>`, default `[]`) is unchanged.

  `InterfaceDeclarationJson` and `ClassDeclarationJson` gain the same field. The
  common library shape — export the props interface _and_ use it in the component
  — used to give two answers in one module: the component resolved through local
  bases transitively while the exported interface beside it showed only its
  verbatim `extends`, which dead-ends when the base is local and unexported.
  Interface and class members are own-only, so nothing is filtered there; the
  field names the external types the heritage composition reaches whose
  contributions `members` therefore never enumerates. Classes walk `extends`
  only — an implemented interface adds no members. `extends` / `implements` are
  unchanged verbatim own-clause text; on direct external heritage the two fields
  are textually equal by design, and consumers that render both dedupe at
  display time.

  ### Membership: one rule at every granularity

  External filtering used to be three mechanisms that disagreed — named
  properties filtered everywhere, index signatures only inside intersections,
  call/construct signatures not at all — so `type P = ExtCallable & {a}`
  emitted the package's `(call)` as a member and `type P = ExtIndexOnly`
  emitted the external index signature at a bare root, each with no
  `externalTypes` entry to account for it.

  One rule now decides membership: a contribution — named property, index
  signature, call/construct signature — is dropped when its declaration lives in
  an external file, at roots, in intersections (tested per constituent, since
  merging two same-kind index signatures loses the declaration), and through
  inheritance alike. Declaration-less contributions are kept: the checker
  synthesizes mapped-instantiation index infos (`Record<string, X>`,
  `Partial<Indexed>`, hand-written mapped types) with no declaration, and their
  content flows from the written site.

  The `externalTypes` leaf test is that same predicate applied per branch —
  recorded when the branch's declared contributions are wholly external and at
  least one exists — so a purely structural external branch (index-signature-only,
  callable-only) is attributable where it used to vanish, declaration-less
  contributions stay neutral in both directions, and membership and attribution
  can't disagree.

  Interfaces get the companion coherence fix: call/construct signatures are
  own-only like every other interface member kind — `interface I extends
ExtCallable` used to enumerate the bag's `(call)` while enumerating none of
  its properties. A signature's TSDoc now resolves through its own declaration
  like the type-alias path, so a signature written in a merged `interface`
  block keeps its docs.

  ### Attribution: what the walk records

  The labels come from an AST walk of the written type, so the `&` /
  index-access text is preserved verbatim. Membership filtering is
  inheritance-blind, so the walk is too — a leaf naming a **project-local** type
  descends through that type's own composition, transitively, and contributes
  whatever bags that reaches:

  - a local interface's `extends` entries, a local alias's right-hand side, a
    local class's `extends` chain, imports followed to the declaring module — so
    `interface Props extends HTMLButtonAttributes` records the bag exactly like
    `type Props = HTMLButtonAttributes & {…}`, including behind an intermediate
    local type or a props type imported from a sibling module
  - an indexed access over a _local_ container descends to the accessed
    property's written type: `type P = LocalMap['a']` records the bag the
    property holds rather than emitting the container's own (possibly
    unexported) name, single string/numeric-literal indices supported. An
    external container is unchanged — `SvelteHTMLElements['li']` stays the right
    single entry
  - the root is walked as written, so a bare reference to a local alias reaches
    the leaf fallback with its written type arguments intact

  Only when the descent comes back empty does a leaf fall back to its own text,
  and then only if wholly external by the leaf test. External names are never
  descended into (an external base chain stays one entry, no node_modules-internal
  definition leaks), and a local name surfaces only when it hides a definition the
  walk can't traverse — a mapped or conditional type.

  Two normalizations make an entry mean the same thing at the documented site as
  where it was written, both textual and identifier-scoped so written argument
  lists and the field's `&` / index-access shape survive:

  - **Import renames resolve to the exported name.** `import type {Bag as B}`
    beside `type Props = B & {…}` recorded `B`, a spelling that means nothing
    outside the file that wrote it. Resolution is one hop, deliberately: the
    full alias chain ends at the declaration's own name, which a package
    re-exporting under a new name (`export {Foo as Bar}`) never makes
    importable. A default import has no exported name to recover and is left
    alone.
  - **Type parameters bound inside the descent substitute their written
    argument.** `interface A<T> extends ExtG<T>` reached via `Props extends
A<string>` records `ExtG<string>`, not the wrapper's name. Arguments render
    at their own site first (outer substitutions and renames applied) so
    chained generics compose; an omitted argument takes its declared default. A
    parameter with neither still degrades to no entry rather than emitting text
    that dangles at the documented site.

  A type parameter in scope at the annotation site itself — a generic component's
  own — still emits as written, beside the `genericParams` documenting it.
  Descending in preference to the name is what keeps a local name out of a field
  that names external contributors: an attribute-forwarding `interface Props
extends Bag {}`, every property inherited, records `Bag` rather than `Props`.
  Each distinct contributor appears once, in source order. Entries carry no
  module, so the dedupe that collapses one bag spelled two ways also collapses two
  _distinct_ bags sharing an exported name; membership is unaffected either way.

  The descent is cycle-safe and depth-bounded; past the bound the reference in
  hand names itself, the degradation an untraversable definition already gets.
  Scoping note: an interface's or class's own field reads the processed
  declaration's heritage clauses — the same node `extends` and `members` come
  from — so on a merged interface only the selected block contributes, while a
  _reference_ to that interface descends every block.

  ### Local generic instantiations extract members

  `hasExtractableProperties` gated out every Reference-flagged non-mapped type to
  keep `Array<T>` / `Promise<T>` prototype surfaces out of `members`, which also
  swallowed instantiations of the project's _own_ generic types: `type X =
LocalGen<string>` emitted no members, and when the generic base reached an
  external bag (`interface LocalGen2<T> extends ExtNamed`), the early return ran
  before external filtering, so one type parameter erased the whole declaration —
  no members, no `externalTypes`, no diagnostic, while the non-generic twin
  documented fully.

  The gate now admits generic references whose target declarations are all
  project-local: instantiated members extract (`a: T` documents as `a: string`)
  and external filtering runs. External targets stay gated — a lib type's
  prototype surface is not the author's shape.

  ### Class visibility follows the class through an alias

  `private` and `#` members are excluded from a class's own `members`, but a
  structural container naming that class projected its _type_, which has no such
  filter — `type X = LocalClass` published `secret` and `#hard` beside the public
  shape, and admitting local generic instantiations extended that to
  `type X = LocalGen<string>`. Both paths now share one rule, so an alias hides
  exactly what the class hides; `protected` stays on both, as part of the
  extension API. Only classes can declare either form, so nothing else changes.

  Breaking for `@internal` subpath callers: `filterExternalProperties` →
  `filterDocumentedProperties`, `collectExternalTypesFromHeritage` →
  `applyHeritageExternalTypes`.

- feat: resolve dependency edges for in-memory files; add `ImportResolver.invalidate()` ([#37](https://github.com/fuzdev/svelte-docinfo/pull/37))

  `ModuleJson.dependencies` / `dependents` silently omitted edges whenever the
  target's content lived only in memory — a build tool handing over transformed
  source, an unsaved editor buffer, any `analyze()` input with no disk
  counterpart. The session served that content to the checker, so types resolved
  and nothing warned; only the graph was wrong. Three causes, each fixed:

  - **The default resolver ran against `ts.sys`.** It now resolves through a
    host that answers from the session's owned set plus the in-flight batch
    (dependency resolution runs before a batch commits, so a batch must resolve
    against itself), and the `.svelte` fallback — which TypeScript can never
    resolve on its own — probes the same host, so in-memory components find each
    other. `createDefaultResolver` takes that host as an optional third argument;
    it defaults to `ts.sys`, so disk-only callers are unaffected.
  - **Directory probes answered from disk.** TypeScript asks whether a directory
    exists before trying any file inside it, and treats "no" as "every candidate
    in here failed" without ever calling `fileExists` — so a file in a directory
    the disk doesn't have was unresolvable for the _checker_ too, its imports
    typed as errors with no diagnostic. Both the one-shot and language-service
    hosts now answer from the files they serve as well as the disk.
  - **A specifier that resolved to nothing stayed that way.** The resolver's
    cache stores failed lookups and lived as long as the session, and the
    session's own entry cache is keyed on content — so creating a file that an
    existing module already imports left the edge missing until the importer
    itself was next edited, which is the wrong trigger: the file that changed is
    the dep. That is the shape every watcher-driven consumer has. Resolver caches
    are now dropped when the owned set gains or loses a path, and a `setFiles`
    that adds paths retries the unresolved specifiers of already-owned entries,
    updating their edges and retiring any `resolver_failed` that has since
    resolved. Files whose imports all resolved cost nothing, and pre-resolved
    callers are untouched — their edges are theirs to declare.

  `ImportResolver` gains an optional `invalidate()` for the first of those:
  implement it if your resolver caches failed lookups, and the session will call
  it when its file set changes shape. Resolvers that don't cache need nothing.

- feat: the `src/lib/internal/` convention — default `**/internal/**` exclude, exclude-callback overrides, and null-exports blocking ([#22](https://github.com/fuzdev/svelte-docinfo/pull/22))

  Internal modules ship in a package for public modules to import but aren't
  part of the public surface. Three coordinated changes support the convention
  (gro's exports generation emits the matching `"./internal/*": null` blocker):

  - `DEFAULT_SOURCE_OPTIONS.exclude` gains `'**/internal/**'` — `internal/`
    directories are excluded from discovery and analysis by default. Breaking
    for projects documenting an `internal/` directory: re-include it with the
    new callback form
    (`exclude: (defaults) => defaults.filter((p) => p !== '**/internal/**')`).
  - The exclude override surfaces (`createSourceOptions` overrides,
    `analyzeFromFiles`'s `exclude`/`sourceOptions`, the Vite plugin) accept
    `ExcludeOption`: an array replaces the defaults wholesale (unchanged), a
    `(defaults) => patterns` callback extends them without restating them —
    closing the footgun where any custom `exclude` silently dropped the test
    filters. New exported types `ExcludeOption` and `SourceOptionsOverrides`;
    option types previously written as `Partial<SourceOptionsDefaults>` now use
    `SourceOptionsOverrides`. The CLI's `--exclude` stays array-only.
  - Exports-based discovery honors null-target exports keys with Node's
    resolution semantics (exact-key-wins, then `PATTERN_KEY_COMPARE`
    best-match). Previously null entries were skipped and the generic wildcards
    leaked the "blocked" files into discovery; now a subpath whose
    most-specific matching key resolves nothing — a literal `null`, or any
    object-ish value with no usable target (all-null/empty conditions object,
    fallback array with no usable element) — is never discovered, a more
    specific positive key still beats a broader null key, and concrete
    positive entries are never blocked. `ParsedExports` gains a `blocked`
    array, interpreted by the newly exported `createBlockedSpecifierChecker`
    (a naive membership check is wrong for wildcard keys).

  Plus the follow-through that keeps the convention live end-to-end:

  - **Sessions own the context closure** — new
    `AnalysisSessionOptions.contextClosure` (default `true`; `analyze()` opts
    out, `analyzeFromFiles` and the CLI keep it on): after each ingest batch
    the session reads from disk the in-root non-source files the batch's
    imports resolved to (transitively; `node_modules`/dot-dir segments and
    analyzer-less files excluded) and owns them as version-tracked context
    files. Output is
    unchanged — `query()` still gates them — but their edits now propagate: the
    Vite plugin's watcher gate widened to `isSource(file) || session.has(file)`,
    so editing an `internal/` module re-analyzes the public modules that use it
    instead of serving stale types until a dev-server restart.
  - **Stale-AST fix** — the first `setFile` of a file the session had
    previously resolved from disk was a silent no-op (a version collision in
    the language-service host), serving the stale AST despite new content.
  - **Re-exports from gated modules synthesize instead of misclassifying** —
    re-export classification now splits externality (`createIsExternalPath`,
    newly exported from `svelte-docinfo/typescript-program.js`) from the source
    gate. Previously `export { x } from './internal/helper.js'` landed in
    `externalReExports` with a relative path as its "package" specifier and the
    public name vanished from docs; now the re-exporting module synthesizes a
    full alias declaration (same-name, renamed, and import-then-export forms —
    including a same-name chain through a gated rename hop over a source
    canonical; namespace re-exports classify as namespaces; star exports from
    gated modules land in `starExports` and surface as
    `unresolvedStarExports`).
    `aliasOf` is kept for provenance and duplicate dedupe; its `module` may
    reference a module absent from output — a documented margin. Gated Svelte
    component re-exports document with full props: gated Svelte virtuals are
    analyzed as canonical-fill context at query time (`resolveComponentAliases`
    gains an optional lookup-only `contextModules` argument), so the filled
    alias tracks internal component edits live under the Vite plugin.
  - **Fallback-array exports values parse** — `parsePackageExports` takes the
    first usable element of an array target, so array-valued keys are real
    positive entries: discovered directly, and never out-matched by a broader
    null wildcard (previously they were skipped entirely, and under blocking
    they failed closed against the fail-open intent).
  - `getDefaultAnalyzer` is exported from the main barrel so custom
    `getAnalyzerType` implementations extend the default table by delegation
    instead of restating it.

- feat: `internalMessage` from the `@internal` tag on declarations and members ([#29](https://github.com/fuzdev/svelte-docinfo/pull/29))

  All declaration variants and member kinds gain optional `internalMessage`,
  mirroring `deprecatedMessage`: presence means the tag was written, an empty
  string is a bare tag, and trailing prose (`@internal used during development`)
  is the value — previously tag and prose vanished silently. A marker, not an
  exclusion: the declaration stays documented (`@nodocs` remains the exclusion
  tag). Symbol-scope like `@deprecated`: on a non-primary overload it emits
  `misplaced_tag` (whose `tagName` enum gains `'internal'`) and is dropped.
  Deliberately not on `ComponentPropJson`.

- fix: detect legacy `export let` components instead of failing silently ([#13](https://github.com/fuzdev/svelte-docinfo/pull/13))

  Runes-less components (still-legal Svelte 5 syntax) have no `$props()`
  declaration to anchor prop extraction on, so they produced zero props with no
  diagnostic — and the first documented `export let`'s JSDoc leaked into the
  component `docComment`. Now:

  - a new `legacy_props` warning diagnostic reports the component and its
    legacy prop names (`export let`/`export var` declarations plus
    export-clause renames of mutable bindings like `export {a as b}`;
    `export const`/`export function` accessors and type-only exports are not
    props and stay silent), with `line` pointing at the first legacy export in
    the original `.svelte` source
  - the in-script `docComment` walk is gated on the `$props()` anchor: with no
    `$props()`, the HTML `@component` comment is the only `docComment` source.
    Besides the legacy leak, this also fixes propless runes components, where a
    documented local (`/** ... */ let a = $state(0)`) could claim the component
    doc slot

  Legacy props are still not extracted — migrate to `$props()` for prop
  extraction.

- feat: merged value+type symbols document the type meaning, marked `mergedValue` ([#24](https://github.com/fuzdev/svelte-docinfo/pull/24))

  - A merged value+type export (`const Foo = z.strictObject({...})` +
    `type Foo = z.infer<typeof Foo>`, the schema/type pattern; `const X` +
    `interface X` likewise) now documents the type meaning — structure,
    `members`, `typeInfo`, like the un-merged equivalent — instead of the
    value's type under the type's kind (previously a `ZodObject<...>` husk
    with zero members). JSDoc reads the type declaration first and falls back
    to the const's docs; `@nodocs` on either declaration suppresses;
    `sourceLine` points at the type declaration.
  - `TypeDeclarationJson`/`InterfaceDeclarationJson` gain `mergedValue`
    (default `false`, stripped on the wire): the exported name is also
    importable as a runtime value.
  - `generateImport` emits a plain `import` for merged declarations instead of
    `import type`, which broke value use (`Foo.parse(...)`) when copy-pasted.

- feat: registry-recovered reference nodes carry `module` ([#28](https://github.com/fuzdev/svelte-docinfo/pull/28))

  `{kind: 'reference'}` nodes the alias registry recovers gain `module` — the
  winning alias's declaring `ModuleJson.path` — for collision-exact linking;
  only emitted modules register, so a `(module, name)` lookup can't dangle.
  Registry-only: written-channel recoveries and checker-named references stay
  module-less, so consumers handle absence. `TypeJsonToken` `name` tokens pass
  it through. Additive and wire-compatible.

- feat: `mergeReExports` and `resolveComponentAliases` return new arrays ([#21](https://github.com/fuzdev/svelte-docinfo/pull/21))

  Breaking: the postprocess passes no longer mutate their input
  `modules` — use the return value:

  ```ts
  const processed = resolveComponentAliases(mergeReExports(modules));
  ```

  Unchanged modules and declarations flow through reference-equal (structural
  sharing), so idempotent re-runs return the same objects.

- fix: emit component props in source order ([#15](https://github.com/fuzdev/svelte-docinfo/pull/15))

  Props were emitted in the checker's property order, which visibly
  interleaves the authored declaration order and is unrecoverable
  client-side. `props` now follows declaration position: same-file properties
  by source offset, cross-file groups by file path, declarationless symbols
  last by name. One pick rule decides which declaration represents a prop —
  the symbol's declaration in the component's own file when one exists — and
  the sort key, the prop's JSDoc, the written annotation feeding `typeInfo`
  name recovery, and diagnostic position mapping all read it — so a prop
  redeclared over an external bag (`HTMLAttributes<HTMLElement> &
{onclick?: () => void; …}`) keeps its authored position and the JSDoc
  written on the redeclared name. Cross-file grouping for genuinely-inherited props is by path, not "the
  component's own file first" — a prop inherited from a project-local base
  interface lands before or after the local ones depending on how the two
  paths compare.

- feat: expose `getProgram()` on `AnalysisSession` ([#15](https://github.com/fuzdev/svelte-docinfo/pull/15))

  Incremental consumers doing their own checker work over analyzed
  declarations (e.g., a docgen provider converting `ts.Type`s into its own
  structured model) can now reach the LS-backed `ts.Program` directly instead
  of building a second program. Freshness caveat documented on the method: it
  returns whatever the most recent ingest produced — reference-stable while no
  file version bumps, fresh (with unchanged ASTs reused) after one — so
  retained references go stale after any `setFile`/`setFiles`/`deleteFile`.

- feat: gate the module set through `isSource` at query time, and harden the source scope ([#17](https://github.com/fuzdev/svelte-docinfo/pull/17))

  Output previously trusted its input wholesale: any file handed to `analyze()`
  or a session became a `ModuleJson` — excluded test files, out-of-root files
  with absolute paths, even a root `tsconfig.json`. Now `session.query()`
  filters the emitted module set through `isSource`. Ingest stays ungated on
  purpose: non-source files still feed the checker as in-memory context;
  `session.list()` reports the full owned set and `query()` logs the gated
  count as info.

  Scope changes landing with the gate:

  - **Include patterns widen the source scope.** Each explicit `include`
    pattern's static base joins `sourcePaths`, so include-discovered files pass
    the gate, get module paths relative to the widened set's common root
    (`--include 'src/**'` now yields `lib/a.ts`, not `a.ts`), and get
    dependency edges. The Vite plugin widens identically, which also fixes its
    watcher for those files. A pattern with no base (`'**/*.ts'`, a literal
    root file) scopes the whole project root and logs an info line naming it.
    Absolute include patterns follow the same rule as absolute path entries:
    inside the root they relativize (previously the base scan
    leading-slash-stripped them into silent dead config), outside it they
    throw with the drop-the-slash hint.
  - **Always-on baseline exclusions.** `node_modules` and dot-directories below
    a source path are never source — applied by `isSource` (gate, watcher,
    dependency edges) and as anchored glob ignores at discovery. Matched
    relative to the matched source path, so an explicit dot-dir source path
    (`['.hidden/src']`) still works; `dist`/`build`/`coverage` stay in.
    Independent of `exclude`, which replaces defaults wholesale.
  - **Out-of-root config throws.** A `sourcePaths` entry, `sourceRoot`, or
    widened include base resolving outside `projectRoot` now throws at options
    creation instead of silently emitting nothing. Absolute entries are
    accepted when they resolve inside `projectRoot` (stored root-relative);
    a root-anchored `'/src/lib'` is no longer shorthand for `'src/lib'` — the
    error hints to drop the slash. In-root `.`/`..` segments normalize away
    (`src/../lib` → `lib`, `.` → `''`).
  - **Exclude and glob fixes.** Concrete package.json export entries now
    respect `exclude` at discovery (previously only wildcards did), and
    `deriveIncludePatterns` derives a relative root glob for the `''` source
    path — the old `/**` shape globbed from the filesystem root. Absolute
    exclude globs normalize like the other absolute inputs — in-root
    relativizes, out-of-root throws — closing a stage disagreement where the
    glob `ignore` honored an absolute exclude at discovery while `isSource`
    and the concrete-export check matched root-relative paths and silently
    never excluded (so `analyze()`/session consumers leaked the file into
    output).

- fix: extract props and docs from JS (no `lang="ts"`) components ([#12](https://github.com/fuzdev/svelte-docinfo/pull/12))

  Previously JS components yielded `props: []` silently and lost their HTML
  `@component` comment.

  - props extract from the JSDoc `@type` on `$props()` — typedef references,
    `import('...')` types, optionality, `@property` descriptions, defaults,
    `$bindable`, snippet-typed props; untyped destructuring extracts from the
    typedef svelte2tsx synthesizes
  - the HTML `@component` comment lands as `docComment` again — tags-only
    `@type`/`@typedef` blocks no longer claim the doc slot
  - `@property` descriptions on typedef-declared symbols now flow through
    `parseComment` for all extractors, not just component props
  - a checker throw while resolving the `$props()` type now emits the
    `svelte_prop_failed` diagnostic it always claimed to (previously swallowed)

  Breaking API changes: `SvelteVirtualFile` replaces `lang` with `scriptKind`
  (analysis output unchanged); `virtualFiles` values and
  `AnalysisLanguageService.setFile(path, entry)` take `VirtualFileEntry`
  (`{content, scriptKind?}`).

  Caveats: a description block above a separate `/** @type {...} */` block
  never attaches in the AST — use the HTML `@component` comment, or write the
  description inside a typedef-referencing `@type` block. Legacy `export let`
  components still extract zero props.

- feat: parse the tsconfig once per session; add `getCompilerOptions()` to `AnalysisLanguageService` ([#20](https://github.com/fuzdev/svelte-docinfo/pull/20))

  The session's lazy default `ImportResolver` re-invoked `loadTsconfig`, so a
  cold run with the default resolver parsed the tsconfig twice — duplicating
  the `include` glob's directory walk and doubling the "using
  .../tsconfig.json" log line. It now reuses the merged options the
  `LanguageService` parsed at construction, exposed on the handle as
  `getCompilerOptions()` (cheap — no LS sync, unlike
  `getProgram().getCompilerOptions()`). The tsconfig is a construction-time
  snapshot for the resolver too: after a tsconfig.json edit, create a new
  session.

- feat: `typeJsonToTokens` renders `TypeJson` trees; remove `findTypeReferences`/`buildTypeReferencePatterns` ([#27](https://github.com/fuzdev/svelte-docinfo/pull/27))

  - New `typeJsonToTokens(node)` (+ `TypeJsonToken`) flattens a
    `typeInfo`/`returnTypeInfo` tree into a render-ready token list — `name`
    tokens for linkable references (alias-carrying unions/intersections
    included), `code` tokens for terminal type text, `text` tokens for
    structural punctuation. The tokenizer owns spacing, separators,
    parenthesization, and tuple labels; what a token looks like stays the
    renderer's decision. `typeJsonToText(node)` is the concatenated plain-text
    form.
  - **Breaking**: `findTypeReferences`/`buildTypeReferencePatterns` are removed
    (regex name-matching over flat type strings; unused ecosystem-wide).
    Migrate by rendering `typeInfo` via `typeJsonToTokens`, falling back to
    the flat string where the tree is absent.

- feat: structured type extraction — `TypeJson` via `typeInfo`/`returnTypeInfo` ([#15](https://github.com/fuzdev/svelte-docinfo/pull/15))

  Flat `checker.typeToString()` output can't carry union members, enum values,
  or the named types inside generics — `type A = 'a' | 'b'` surfaced as just
  `"A"`. A new optional `typeInfo` field (`TypeJson`, a recursive Zod schema)
  sits beside the flat strings on component props, parameters (snippet tuple
  elements included), type-alias and interface property members (index
  signatures included), class members, and variable/type-alias declarations,
  plus `returnTypeInfo` beside `returnType` on functions and per overload:

  - unions/intersections recurse into `members`, keeping the alias; union
    members follow the flat string's printed order (nullish last) and written
    sub-aliases survive as nested nodes (`E | null` keeps `E`)
  - enum members carry `{value, text}` pairs (`value: 'a'`, `text: 'E.A'`)
  - references keep `name` plus recursive `typeArgs`; arrays carry `element`;
    tuples carry `elements` (label, `?`/`...` markers, recursive types); arrays
    and tuples mark `readonly` when written so
  - object literals and function types stay terminal `text`, printed with
    `NoTruncation` up to a 1000-char budget, past which the checker's elided
    rendering is used — always a well-formed type string
  - written-name recovery: where TypeScript dropped a type's alias (indexed
    access / conditional right-hand sides — `z.infer<typeof S>`, valibot's
    `InferOutput`), bare references in the written annotation resolve by
    checker type identity and emit `{kind: 'reference', name}` instead of the
    expansion — `(): Promise<AnalyzeResultJson>` documents as named references,
    not a multi-thousand-char dump. Applies to return types (per overload),
    parameters, variables, type-alias declarations and properties, index
    signatures, accessors, component props, and snippet parameters; the flat
    strings keep the checker's rendering
  - anything with a call signature is a `function` node, except named generic
    instantiations (`Snippet<[a: string]>`), which classify as `reference` with
    `typeArgs`

  `typeInfo` is absent when the flat string is the whole story (intrinsics,
  bare references, object/function roots). Type-alias roots relax it — the
  checker prints an aliased type as its bare name, so the tree is emitted
  whatever its shape. Recursion is depth-capped, degrading to
  `{kind: 'other', text}`; written-name recovery still fires at the cap.
  `compactReplacer` exempts the `value` key from `false`-stripping so a literal
  `false` node survives the wire.

  Member `typeSignature`s are checker-backed everywhere now (previously raw
  AST text at annotated interface/class properties, index signatures, and
  setter-only accessors): canonical rendering (`Array<Foo>` prints `Foo[]`,
  import renames resolve to the importable name, the optional-widening strip
  applies — `a?: unknown` now reports `"unknown"` and a bare type parameter
  reports `"E"`), string/numeric-literal member names document unquoted on
  every container kind, `readonly` index signatures keep the modifier, a
  callable property classifies `kind: 'function'` with full signature fields
  (class fields stay `kind: 'variable'`), and a generic callable property
  carries `genericParams`. `@default` on a callable-classified member lands as
  `defaultValue` — function members carry the field (see the function-member
  `defaultValue` changeset in this release).

  Breaking: `isSnippetTypeString(typeString)` is replaced by the structural
  `isSnippetType(type, checker)`; an alias over a `Snippet` instantiation now
  matches, so aliased snippet props gain `parameters`. Snippet `parameters`
  take tuple labels from parameter-derived elements and report rest elements
  faithfully (`rest: true` with the printed array form);
  `synthesizeSnippetTypeSignature` renders the `...` marker.

- chore: move `typescript` to peer dependencies ([#15](https://github.com/fuzdev/svelte-docinfo/pull/15))

  Breaking for consumers without `typescript` installed (npm 7+ auto-installs
  peers, so most setups need no change). Same `^5.9.3` range, now matching how
  `svelte`, `svelte2tsx`, and `zod` are handled — consumers with their own TS
  (build tools, editor tooling) no longer carry a second instance in the tree.

### Patch Changes

- fix: optional class methods keep their signatures under `strictNullChecks` ([#38](https://github.com/fuzdev/svelte-docinfo/pull/38))

  `m?(): void {}` resolves to `(() => void) | undefined`, which reports no
  call signatures — the member shipped as `kind: 'function'` with no
  `typeSignature`/`parameters`/`returnType`, and without `optional: true`.
  The class-method site now strips the widening before querying signatures,
  like the interface-method site, and optional methods carry `optional: true`.

- fix: `Diagnostic.file` honors its project-root-relative contract; the Vite plugin stops publishing absolute paths ([dcac27b](https://github.com/fuzdev/svelte-docinfo/commit/dcac27b))

  - **Six kinds were relative to `sourceRoot`, not the project root** —
    `duplicate_declaration`, `module_skipped`, `legacy_props`,
    `duplicate_comment`, `svelte_prop_failed`, and `misplaced_tag` from a Svelte
    module comment. `sourceRoot` defaults to `src/lib`, so this was the default
    behavior rather than an edge case: one analysis reported the same file as
    both `Widget.svelte` and `src/lib/Widget.svelte`, grouping by `file` gave two
    buckets for one file, and `formatDiagnostic`'s `./${file}` didn't resolve
    from the project root. Producers now emit the absolute id and let
    `normalizeDiagnosticPaths` rewrite it — the path every extractor diagnostic
    already took — and the `module_skipped` messages that name a file now name
    the same string `file` does.
  - **The Vite plugin published absolute paths** — it never normalized its
    _discovery_ diagnostics, so a `module_unreadable` message, which wraps the fs
    error and therefore embeds the developer's absolute path, reached
    `virtual:svelte-docinfo` verbatim and shipped to any bundle importing it.
    `analyzeFromFiles` already normalized it before merging and the plugin now
    does the same; consumers calling `discoverSourceFiles` /
    `discoverFromExports` directly still own that call, now stated on the
    `Diagnostic.file` schema doc.

  `Diagnostic.file` names a file, never a module — `ModuleJson.path` is
  `sourceRoot`-relative, and `DuplicateDeclarationDiagnostic.modules` still holds
  those values, so `file` and `modules` read differently for the same module. A
  consumer matching `Diagnostic.file` against `ModuleJson.path`, which those six
  kinds accidentally allowed, needs to prefix `sourceRoot` (or read
  `duplicate_declaration`'s `modules`, unchanged). Direct `analyzeModule` /
  `analyzeSvelteModule` callers still see the absolute form until they run
  `finalizeDiagnostics`, as every other diagnostic already reached them.

- fix: members typed by external functions stop harvesting the external overload set ([#39](https://github.com/fuzdev/svelte-docinfo/pull/39))

  A property typed by an external function — `run?: typeof spawn` from
  `node:child_process` — classified `kind: 'function'` and enumerated the
  package's whole overload set: 20 overloads carrying Node's full
  documentation (~27KB from one member), plus `misplaced_tag` /
  `unknown_param` warnings pointed at `node_modules` files the user can't act
  on. External-origin call signatures now filter before classification — the
  membership rule at signature granularity — so a wholly-external callable
  documents as the flat type text under `kind: 'variable'`, a mixed callable
  keeps its local signatures, and local callables are unchanged.

- fix: normalize the absolute module paths TypeScript embeds in printed type text ([#25](https://github.com/fuzdev/svelte-docinfo/pull/25))

  The checker prints a module object as `typeof import("<absolute path>")` — from
  an `import()` expression or a `typeof` over a namespace import. It reached
  `typeSignature` (declarations and members), `returnType`, and the `text`/`name`
  of a `TypeJson` node, exposing the svelte2tsx virtual suffix on Svelte targets.
  Output was machine-dependent as a result, and any site rendering
  `typeSignature` published a local filesystem path.

  Paths now normalize in tiers: a module in this output is named by its
  `ModuleJson.path`, so the string doubles as a lookup key — linkify with
  `modules.find((m) => m.path === s)` and read a miss as "not a module here"
  (`typeof import("Wid.svelte")` for a component). A package is named by its path
  below `node_modules/`, and everything else relative to the project root —
  root-relative for an in-project file that emits no module, `../sibling/x.ts`
  for one outside it.

  Only paths naming a file the program loaded are rewritten, leaving author text
  and path-shaped string-literal types (`type P = "/usr/bin"`) untouched.

  Diagnostics get the same treatment. `Diagnostic.message` is now scrubbed
  alongside `Diagnostic.file`, so no field on the record carries an absolute path
  — `import_parse_failed` previously leaked one through the wrapped
  es-module-lexer error. And a `Diagnostic.file` outside the project root now
  takes the `../` form rather than having its leading slash dropped, which had
  produced a string that reads as root-relative but resolves elsewhere; rejoining
  with `projectRoot`, as the docs have always said to, now recovers the original
  path in every case.

- fix: make script-tag scanning quote-aware and attribute-accurate ([#14](https://github.com/fuzdev/svelte-docinfo/pull/14))

  The original-source script scan (module comments, legacy-prop detection,
  `extractScriptContent`/`extractModuleScriptContent`) now ports Svelte's own
  preprocessor regex and decides by parsed attributes instead of
  pattern-matching raw tag text:

  - attribute values containing `>` (`generics="T extends () => void"`) no
    longer truncate the opening tag and mangle the extracted content
  - module scripts are identified by attribute name (`module`, or
    `context="module"`), so the word `module` inside an attribute value no
    longer misclassifies the instance script or shadows a real
    `<script module>`
  - commented-out scripts (`<!-- <script>… -->`) are skipped
  - `</script >` is matched (Svelte's parser accepts it); self-closing
    `<script />` and capitalized `<Script>` component tags are not
  - `lang` is read from script-tag attributes, not a whole-file text search, so
    `lang="ts"` appearing in markup no longer flips a JS component to TS parsing
    and silently discards its JSDoc prop types
  - `lang` detection matches the Svelte compiler: the first script tag with a
    valued `lang` decides the file, and only `lang="ts"` counts —
    `lang="typescript"` is now treated as JS

- fix: correct optional type signatures ([#11](https://github.com/fuzdev/svelte-docinfo/pull/11))

  - `a?: string | null` reported `"string"`
  - `a?: null` reported `"never"`, and so did `a?: undefined`
  - `b?: number` reported `"number | undefined"` as a parameter type
  - `fn?(a: string): number` shipped with no `typeSignature`, `parameters`, or
    `returnType` under `strictNullChecks`, and `fn?: () => void` and
    `fn?: (() => void) | (() => number)` were demoted from `kind: "function"`
    to `"variable"`
  - component props typed `Snippet<[...]> | null` without `?` lost their
    snippet `parameters`
  - optional snippet tuple elements (`Snippet<[a?: string]>`) reported
    `"string | undefined"` alongside `optional: true`, and synthesized snippet
    `typeSignature`s omitted the `?` marker (`Snippet<[a: string]>` for a
    snippet declared `{#snippet greet(a?: string)}`)

  A callable's `typeSignature` still renders the checker's widening
  (`"(b?: number | undefined): void"`) — it comes from `signatureToString`, which
  has no flag to omit it.

- fix: remap Svelte `<script module>` diagnostic positions to the original source ([#30](https://github.com/fuzdev/svelte-docinfo/pull/30))

  Diagnostics emitted from a svelte2tsx virtual (`misplaced_tag`,
  `unknown_param`, `alias_lost`, `type_extraction_failed`,
  `signature_analysis_failed`, `class_member_failed`) had their `file`
  normalized to the `.svelte` path while keeping the virtual's line/column —
  wrong whenever markup or an instance script shifts the `<script module>`
  content. Positions now remap through the source map to the original `.svelte`
  source, and an unmappable position (no source map, or a node svelte2tsx
  synthesized) drops `line`/`column` instead of publishing a virtual line.

  Callers assembling modules themselves through `analyzeModule` /
  `analyzeSvelteModule` get the new `finalizeDiagnostics(diagnostics,
{projectRoot, virtualFiles})`, which runs the position remap and
  `normalizeDiagnosticPaths` in their required order (remap first — path
  normalization strips the virtual suffix the remap matches `file` against).

- fix: `svelte_prop_failed` drops unmappable positions instead of publishing a virtual line ([#31](https://github.com/fuzdev/svelte-docinfo/pull/31))

  The per-prop diagnostic names the original `.svelte` file but took its
  position from the helper that populates declaration `sourceLine`, which falls
  back to the svelte2tsx virtual's own coordinates when the source map can't
  resolve a node — so a prop declaration svelte2tsx synthesized would ship a
  generated-TS line under a `.svelte` path. It now leaves `line`/`column`
  absent, matching the rule the `<script module>` diagnostics already follow.
  Mappable positions are unchanged, as is declaration `sourceLine`, which keeps
  its fallback deliberately. The branch is latent today — every prop
  declaration the extraction anchor reaches maps cleanly — so no output moves.

- fix: written-name recovery stops at the exported name instead of the declaration's ([#33](https://github.com/fuzdev/svelte-docinfo/pull/33))

  Written-name recovery resolved a type reference through its whole alias chain,
  down to the declaration. A module that renames on the way out breaks that:
  with `hop.ts` doing `export type {Inferred as Public}`, an annotation of
  `Public` recovered `{kind: 'reference', name: 'Inferred'}` — a name `hop.ts`
  does not export. Written-channel references carry no `module`, so the name is
  the whole of what a consumer has to go on.

  Recovery now stops at the nearest specifier's published name. `Public` stays
  `Public`, a rename of it (`import type {Public as R}`) resolves one hop to
  `Public` rather than the local `R`, and a namespace-qualified `ns.Public` —
  which reaches the re-export directly rather than through an import binding —
  lands on `Public` as well. Only an alias naming no export, a default or
  namespace import, still falls through to the chain, where the declaration's
  own name is the only name there is. Unrenamed imports, references the checker
  already names, registry-recovered names, and every flat `typeSignature` /
  `returnType` are untouched.

  This is the rule `externalTypes` entries already follow for their import
  renames, now one shared primitive behind both channels.

## 0.5.5

### Patch Changes

- fix: docComment detection should ignore module script ([#9](https://github.com/fuzdev/svelte-docinfo/pull/9))

## 0.5.4

### Patch Changes

- fix: non-root module detection with Node-resolving rules for glob exports ([4570f3e](https://github.com/fuzdev/svelte-docinfo/commit/4570f3e))
- add `to_error_message` and `error.ts` ([d145381](https://github.com/fuzdev/svelte-docinfo/commit/d145381)) ([refactor](https://github.com/fuzdev/svelte-docinfo/commit/refactor))

## 0.5.3

### Patch Changes

- fix: `docComment` and `moduleComment` collision ([40bcb7c](https://github.com/fuzdev/svelte-docinfo/commit/40bcb7c))

## 0.5.2

### Patch Changes

- fix: `.svelte` resolution and dedupe `ModuleJson.dependencies` ([c48e203](https://github.com/fuzdev/svelte-docinfo/commit/c48e203))

## 0.5.1

### Patch Changes

- fix: remove errant `@nodocs` on `index.ts` module comment ([3a96842](https://github.com/fuzdev/svelte-docinfo/commit/3a96842))
- fix: improve `@nodocs` handling to warn on module comments ([3a96842](https://github.com/fuzdev/svelte-docinfo/commit/3a96842))

## 0.5.0

### Minor Changes

- feat: publish re-exports from the re-exporting module's side — ([#3](https://github.com/fuzdev/svelte-docinfo/pull/3))
  `ModuleJson.reExports` (`ReExportJson` — `{name, module, typeOnly, sourceLine}`,
  the forward view of `alsoExportedFrom`), plus `ModuleJson.externalReExports`
  (`ExternalReExportJson`) and `externalStarExports` for statements directly
  referencing an external package. Import-then-export and chains through a source
  module stay silent.

  feat: add `resolveExportSurface(modules, path)` — combines declarations,
  re-export edges, externals, and transitively-resolved stars into one name-sorted
  surface with provenance, applying ES star semantics (explicit beats star, names
  ambiguous between stars excluded, `default` never projects) and reporting
  `unresolvedStarExports`/`externalStarExports` instead of guessing.

  feat: synthesized alias declarations now carry `sourceLine` pointing at the
  local export specifier (previously `undefined`); Svelte `<script module>` lines
  are remapped to the original source.

  Breaking:

  - `mergeReExports(modules, collectedReExports)` → `mergeReExports(modules)`;
    `analyzeModule` returns `ModuleJson` directly (`ModuleAnalyzeResult` removed);
    removed `ReExportEntry`/`ReExportInfo` types (`ModuleExportsAnalysis.reExports`
    entries rename `originalModule` → `module`, now `ReExportJson`)
  - star projection is no longer materialized in the projecting module — value
    symbols, projected specifiers, and namespace bindings alike produce no
    declarations, edges, or back-links; `starExports` is the sole encoding (this
    also removes the spurious `duplicate_declaration` diagnostics star exports
    used to produce)
  - `findDuplicates` compares by canonical identity (resolving `aliasOf` chains),
    so an alias and its canonical no longer flag — fixes false positives on
    documented same-name re-exports and `export {default as Foo} from './Foo.svelte'`
  - statement-level `@nodocs` now suppresses `starExports` entries, consistent
    with the other re-export encodings

## 0.4.1

### Patch Changes

- feat: add `AnalyzeResultJsonWire` for the vite plugin value ([#2](https://github.com/fuzdev/svelte-docinfo/pull/2))

## 0.4.0

### Minor Changes

- chore: fix peer deps ([0e39268](https://github.com/fuzdev/svelte-docinfo/commit/0e39268))

## 0.3.0

### Minor Changes

- fix: improve inferred type output for intersections and unions ([#1](https://github.com/fuzdev/svelte-docinfo/pull/1))

## 0.2.1

### Patch Changes

- fix: use `Object.create(null)` to avoid prototype issues ([7b79be8](https://github.com/fuzdev/svelte-docinfo/commit/7b79be8))

## 0.2.0

### Minor Changes

- feat: capture object-property `@param obj.prop` descriptions ([d52b3d3](https://github.com/fuzdev/svelte-docinfo/commit/d52b3d3))

### Patch Changes

- fix: ignore node builtins ([6848647](https://github.com/fuzdev/svelte-docinfo/commit/6848647))
- fix: accept dotted `@param obj.prop` keys in param validation ([6848647](https://github.com/fuzdev/svelte-docinfo/commit/6848647))

  `@param obj.prop` (documenting a property of an object/destructured parameter)
  no longer emits a spurious `unknown_param` warning when `obj` is a real
  parameter.

- fix: resolve without vite to avoid polluting its detection ([b82e4e4](https://github.com/fuzdev/svelte-docinfo/commit/b82e4e4))

## 0.1.0

### Minor Changes

- init ([7ededbf](https://github.com/fuzdev/svelte-docinfo/commit/7ededbf))
