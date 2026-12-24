# Test fixtures

Fixture sets for `parseComment` (`tsdoc/`), TypeScript module analysis (`ts/`),
and Svelte component analysis (`svelte/`). Each fixture is a directory holding
an input file plus a generated `expected.json`.

Regenerate with `gro task src/test/fixtures/update.task.ts` (runs tsdoc, then
ts, then svelte), or one set via
`gro task src/test/fixtures/{tsdoc,ts,svelte}/update.task.ts`. Never hand-edit
`expected.json`.

## Naming

**Descriptive directories, generic content.** The directory name says what is
tested; the content stays minimal so the structure is what you see.

- ✅ `deprecated-simple`, `props-bindable`, `class-private-excluded`,
  `module-comment-after-imports` — specific about the case
- ❌ `basic-comment`, `two-way-binding`, `advanced-types` — too vague
- ✅ `export class A { a: number; }` — ❌ `export class User { name: string; }`

Layout:

- **svelte** — `svelte/<category>/<case>/`
- **ts** — `ts/<category>/[<sub>/]<case>/`
- **tsdoc** — flat `tsdoc/<tag>-<feature>/` (kebab-case)

A JS case (`input.js`) usually has a TS twin beside it, named with `-ts`, where
TS can write the same.

Generic content names:

| Thing                      | ✅ Use                                          | ❌ Avoid                                  |
| -------------------------- | ---------------------------------------------- | ---------------------------------------- |
| Types, classes, ifaces     | `A`, `B`, `C`                                  | `User`, `Status`, `Props`, `DataService` |
| Generic params             | `T`, `U`, `V`                                  | `TData`, `TItem`                         |
| Functions / methods        | `fn`, `fn1`, `fn2`                             | `greet`, `getData`                       |
| Variables, members, params | `a`, `b`, `c` (`x`, `y` in callbacks)          | `count`, `email`, `options`              |
| Svelte props               | `prop`, `prop1`, `a`                           | `title`, `userName`                      |
| Component names            | derived from the directory (`PropsBasic`)      | custom names in the fixture              |
| Descriptions / tag prose   | `Description 1` (`@mutates a - Description 1`) | `The user's name`, `Use newFn() instead` |
| Union / default values     | `'a' \| 'b'`, `'value'`, `1`, `true`           | `'primary'`, `'John Doe'`                |
| Template text, attributes  | `text1`, `data-attr1`                          | `Hello World`, `data-user-id`            |
| `@since` / `@see` values   | `1.0.0`, `https://fuz.dev`                     | real versions, other domains             |
| Event handlers             | standard names (`onclick`)                     | `handleClick`, `onUserUpdate`            |

Keep structural complexity while making names generic:
`type A = 'a' | 'b' | 'c'`, not `type Status = 'idle' | 'loading'`. Use a
descriptive name only when it explains an edge case (`errors/untyped` uses
`untyped_prop`). All fixtures must be valid Svelte/TypeScript.

## Single-file fixtures

- **tsdoc** — `input.ts` → the raw `TsdocParsedComment` that `parseComment`
  returns for the file's first exported function, variable, type, interface, or
  class, or export assignment, `null` when that has no JSDoc
  (`findAndParseTsdoc` in `tsdoc/tsdoc-test-helpers.ts`).
- **ts** — `input.ts`, analyzed at a synthetic
  `/home/user/project/src/lib/input.ts` (`analyzeFixtureModule` in
  `ts/ts-test-helpers.ts`), so `path` is `input.ts` and diagnostic `file` reads
  `src/lib/input.ts`. An `input.js` (single-file only) analyzes as JS the same
  way, at `src/lib/input.js`, for the JSDoc paths.
- **svelte** — `input.svelte`; `path` is `<Name>.svelte`, where `<Name>` is the
  PascalCased fixture path (`props/basic` → `PropsBasic`).

The ts and svelte sets capture the **whole module plus diagnostics**
(`ModuleFixtureJson` in `module-fixture-helpers.ts`: `ModuleJson` extended with
`diagnostics`). Module comments, `duplicate_comment`, and other warnings are
locked, not just declarations. Output goes through `compactReplacer`, so
defaulted fields are stripped on disk. A fixture with nothing to report is just
`{"path": "..."}`.

## Multi-file fixtures

Sibling files beside the entry turn a fixture into a small project, analyzed
together through `analyzeCore`. `expected.json` then captures the whole
`AnalyzeResultJson` envelope (`{modules, diagnostics}`, same wire rules), since
cross-module facts (`alsoExportedFrom` on the canonical, `dependents` on the
dep) land on more than one module. The loader tells the two shapes apart by the
presence of siblings. Only `input.*` marks a fixture directory, so siblings and
subdirectories are never mistaken for fixtures.

### ts (`analyzeFixtureProject` in `ts/ts-test-helpers.ts`)

```
ts/reexports/gated/
├── input.ts               # → src/lib/input.ts
├── internal/helper.ts     # → src/lib/internal/helper.ts (gated by `**/internal/**`)
└── expected.json
ts/types/external-heritage/
├── input.ts                    # imports `extpkg`
├── external/extpkg/index.d.ts  # → node_modules/extpkg/index.d.ts
└── expected.json
```

- **Local siblings** (any `*.ts` outside `external/`) map to
  `src/lib/<relative path>`. They're importable relatively (`./dep.ts` or
  `./dep.js`; `index` fallbacks work). An `internal/` sibling is gated and
  exercises the gated-canonical machinery.
- **`external/**`** maps verbatim into `node_modules/` (`external/pkg/sub.ts` →
  `pkg/sub`). It classifies as external through the production path predicate,
  with no test-only injection. The directory is named `external/` because
  `.gitignore`'s any-depth `node_modules` match would silently untrack fixture
  files.
- **Repo typecheck** — bare synthetic-package specifiers don't resolve for the
  repo's own `svelte-check`, so `ts/fixture-packages.d.ts` holds ambient
  stand-ins. Keep each `declare module` a superset of every same-named
  `external/` stub. Fixture analysis never loads that file.

### svelte (`analyzeSvelteFixtureModules` in `svelte/svelte-test-helpers.ts`)

```
svelte/reexports/component-renamed/
├── input.svelte    # → src/lib/<Name>/<Name>.svelte (entry, renamed)
├── Other.svelte    # → src/lib/<Name>/Other.svelte
└── expected.json
```

Siblings are `.ts` and `.svelte`, recursive (`SVELTE_EXTRA_FILE_EXTENSIONS`).
All svelte fixtures share one batch program.

- **Namespace dir per fixture** — `src/lib/<Name>/`, so sibling names can't
  collide across fixtures. Siblings keep their position relative to the entry,
  so `./types.ts` resolves the same on disk (repo typecheck) and mapped. Keep
  specifiers inside the fixture dir. One climbing out (`../Other/types.ts`)
  would resolve in the shared program but not in the per-fixture resolver, so
  the type would resolve while the dependency edge silently didn't. Nothing
  guards against this.
- **The entry imports siblings, never the reverse.** The entry is renamed
  (`input.svelte` → `<Name>.svelte`, since the component name derives from the
  filename), so no specifier for it resolves both on disk and mapped.
  Components that import each other are both siblings, with the entry as the
  barrel.
- **`internal/` siblings are gated**, as on the ts side.
- **External shapes use real packages** (`svelte`, `svelte/store`,
  `svelte/elements`). There's no `external/` mapping on this side.

## Where a case goes

Unit and behavior-level mechanics live in `src/test/*.test.ts`; fixtures lock
end-to-end output. To see whether a behavior is already locked, grep the
directory names and the inputs. Some shapes don't fit a fixture:

- `Array<A>`/`ReadonlyArray<A>` need lib types, which the ts fixture host
  lacks. The svelte programs load the real lib.
- Sources Svelte rejects (`css_parse_failed`) and CSS scanner edges are in
  `svelte-css.test.ts`, since svelte-check type-checks fixtures. So are
  `@property`'s multi-name and short forms, which svelte-check's CSS service
  rejects.
- A component whose own top-level `<script>` has to stay below markup is listed
  in `.formatignore`, since the formatter moves scripts to the top.
- A generic component's props type is written inline, since a named one trips
  TS4060 (`types/intersection-component-generic`).

Mechanics behind some sets: `analyze.reexport-*.test.ts` for `reexports/`,
`external-properties.test.ts`, `external-composition.test.ts`, and
`analyze.props-cross-module.test.ts` for `externalTypes`, and
`analyze.type-info-union-order.test.ts` for union order. The tsdoc set leaves
out `@default`, which the ts `jsdoc-default*` fixtures and svelte
`props/jsdoc-tags` cover.

## See also

- `src/test/{tsdoc,typescript,svelte}.test.ts` — fixture loading and validation
- `module-fixture-helpers.ts` and `{tsdoc,ts,svelte}/*-test-helpers.ts` —
  capture, loading, and the guards that throw on a bad fixture
