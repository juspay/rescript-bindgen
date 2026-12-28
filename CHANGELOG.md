# Changelog

All notable changes to `@juspay/rescript-bindgen` are documented here.
This project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.4.0-beta.12] — 2026-12-28

### Fixed

- **A type that moves file keeps its name even when a former home already re-exports it.** The proof that a moved type
  is unchanged reads its previous body from disk. A compat re-export (`type x = NewHome.x`) in a module sorting before
  the real one was taken as that body, so the proof was refused and the type got a `…2` name. Blend #1932 moved its
  component-token types to a new file and would have lost about 650 public names this way.
- **The same proof no longer fails on unchanged types with renamed fields or anonymous members.** It compared a field's
  JS key with its ReScript label (`&:hover` with `__hover`), and a reference's temporary name (`__type7`) with the
  final one. It also missed an `@as` that the formatter put on its own line, and treated a field that is an
  unresolved `string` placeholder on both sides as a difference.
- **An anonymous type that moves file and only gains optional fields keeps its name.** Its public path must have been
  live in the previous run. Any other change still gets a `…2` name and is reported.

## [1.4.0-beta.11] — 2026-12-04

### Fixed

- **`--subpaths`: `@scope(ns)` is only applied against an entry that exports the namespace** (#248). With a main
  entry `export * as V1 from './v1'` and a subpath re-exporting `V1`'s member directly, the subpath binding was
  emitted as `@module("pkg/sub") @scope("V1")` — `require("pkg/sub").V1` is undefined at runtime. Namespace refs are
  now kept per entry: a binding takes the scope of a namespace ITS entry exports (two entries exporting the same
  namespace each keep theirs, base-ui's `.` + `./accordion`), else binds `@module("pkg/sub")` directly (the
  namespace alias module still points at it). Pre-existing since #147, and made reachable for qualified bindings by
  the change below; output changes only for that broken shape.

### Added

- **`--subpaths`: a shadowed subpath export binds under a subpath-qualified name instead of being dropped** (#248).
  When a subpath exports a DIFFERENT symbol under a name the main entry already binds, bindgen used to keep the main
  binding and report the other as `subpath-name-shadowed`, so it could not be reached from ReScript. This is the
  pattern blend uses to make V2 the default (juspay/blend-design-system#1664): the root `Button` becomes V2 and V1
  stays only under `./deprecated/button`. The shadowed export now binds under a deterministic qualified name with
  its own `@module("pkg/sub")` and its ORIGINAL JS name (`DeprecatedButton` →
  `@module("@juspay/blend-design-system/deprecated/button") … = "Button"`), so consumers can stay on V1 and migrate
  one component at a time. Naming: subpath segments that are the export name itself (case / `-` / `_` insensitive)
  are dropped and the rest PascalCased into a prefix (`./deprecated/button-group` + `ButtonGroup` →
  `DeprecatedButtonGroup`); a lowercase export keeps its case (`./lite` + `clsx` → `liteClsx`). The main entry
  always keeps the bare name, so no existing public path moves (#190). A symbol re-exported by a second subpath
  binds once. A qualified name never takes a name that any entry exports itself (whatever the `exports`-map key
  order), a namespace alias, a generated module (`*Types`, `*Bindings`, `CommonTypes`, `InstanceTypes`, `HtmlAttrs`,
  `JsFn`, …) or a compound-static module (`Menu.Item` → `MenuItem` wins, along with its own statics; statics built
  UNDER a qualified binding are new names too, so they yield the same way and never mint a `…2`). Default exports
  are reserved under their declaration name. A `typeof` compound static never aliases a qualified binding (it gets
  its own scope-bound module, as before), so an eviction can't leave an alias pointing at a different component. In
  any of those cases, and for plain (non-React) classes, non-identifier names and non-ASCII path segments, the old
  reported `subpath-name-shadowed` skip remains. `--subpaths`-only: without the flag the output is byte-identical.
  With it, module names that existed before don't move. Newly reachable types (the shadowed exports' props) can,
  like any upstream addition, re-home or re-suffix a colliding type on a COLD run; a kept `.bindgen-manifest.json`
  (#190) locks existing type names. On the simulated blend #1664 package all 36 V1 components come back
  (`DeprecatedButton` … `DeprecatedUpload`) with the same field sets as today's V1 bindings, and the output
  compiles.

## [1.4.0-beta.10] — 2026-12-04

### Fixed

- **A package whose tree lacks React types no longer binds zero components.** With `--node-modules
  --no-install`, `React.*` types resolved only if the consumer's tree happened to carry `@types/react`.
  When it didn't, every forwardRef component widened to `any`, the run emitted 0/0 components, and
  `--clean` deleted every binding without failing (blend 0.0.39-beta.5 dropped `@types/styled-components`,
  blend-rescript's only route to `@types/react`). When the package imports `react` and it doesn't resolve
  to declarations, bindgen now maps `react`/`react/*` to its own pinned `@types/react` and says so on
  stderr. A tree that has React types is never touched. `@types/react` moves from `devDependencies` to
  `dependencies` (same exact pin, which still drives `gen:attrs`). A consumer without its own `@types/react`
  now gets bindgen's pin hoisted into its tree (and lockfile); one with its own keeps it — npm nests bindgen's.
- **A shifted anonymous member keeps its former-home re-exports** (#190/#232). Inserting a sibling before
  an anonymous member (blend 0.0.39-beta.5 added `section.separator` before `section.header`) re-mints
  its identity; #232 lineage adopted the old row's name and home but not its `formerModules`, so the
  compatibility re-exports were dropped and `removedPublicPaths` did not report it
  (`DirectoryTypes.directoryDirectoryTokenTypeSectionHeaderConfig`, `…SectionItemListConfig`). Same-file
  adopted rows now contribute their former homes like the entry's own rows, and every adopted row counts as
  shipped in the #235 re-home pass (an entry kept only through adoption is never re-homed out of a former
  home). Cross-file adoptions stay behind the #238 shape gate, now applied to EVERY cross-file row an entry
  adopted, not only the one `_reclaim` last named (a type moved twice lost the first row's re-exports).

## [1.4.0-beta.9] — 2026-11-25

### Added

- **Opaque-views modules expose readers for fields every arm shares** (#242). A union of object arms that
  falls back to an opaque-views module (`from*`/`as*` per arm — e.g. blend's `DataTableTypes.ColumnDefinition`,
  20 arms all declaring `field`/`header`) now also emits a `@get` reader for each field that EVERY arm
  declares identically — same name, same emitted type, required in all. Reading such a field is always
  safe, so consumers stop `%identity`-casting `t` to a one-field record just to read it. The gate is tight
  for soundness: only when every arm is a plain record, only REQUIRED fields (a bare `@get` on a maybe-absent
  prop is unsound — an all-optional field is left out, not widened to `option`), and a field whose type or
  optionality differs across arms, or that only some arms declare, gets no reader. A field whose type carries
  a TYPE VARIABLE (generic record arms — `v: T` would emit `@get … : t => 'a`, the universal unsafe cast
  `as*` readers also refuse, #186) is left out. A reader whose ident would collide with an existing
  `from*`/`as*` member is skipped.
- **`DeepPartial`/`Partial` records get a zero-cost full→partial widening** (#243). `DeepPartial<T>` is
  materialized as a fresh record with every field optional, but TypeScript also accepts a complete `T`
  wherever `DeepPartial<T>` is expected — the documented way to theme in blend is to take
  `getButtonTokens(theme)` (a full `ResponsiveButtonTokens`), adjust it and pass it to
  `ThemeProvider.componentTokens` (a `DeepPartial<...>`). The generated ReScript records are distinct
  types, so this forced a consumer `%identity` on every component. When the full source materialized as
  its own record, bindgen now emits `external <partial>FromFull: <full> => <partial> = "%identity"` next
  to the partial, so the cast lives once in the package, checked against the `.d.ts`, instead of as an
  untyped `'a => 'b` in each consumer. The widening is recovered at every level the partial is a named
  record (blend's nested `contextComponentTokens<X>Config` each get one taking the full `responsive<X>Tokens`).
  Only the full→partial direction is emitted (the only sound one), gated on TS assignability plus
  all-fields-optional — so a non-widening mapped type gets nothing (`Required`/`Readonly` are not
  all-optional; `{ [P in keyof T]?: () => T[P] }` is all-optional but a full `T` is not assignable to it).
  The widening is purely additive: it adds no dependency edge, so it never regroups a `type rec`, merges
  modules or moves a public type. It is kept only when the full record is emitted and referencing it closes
  no module cycle (else dropped). Benchmark baselines are refreshed for this and for #242's readers.

### Fixed

- **A former home re-exports a moved enum with its constructors** (#241). The #190 compatibility re-export
  was an abstract alias (`type size = New.size`), which kept annotations resolving but dropped
  `FormerHome.Ctor` and made a consumer's own `type t = FormerHome.size = | …` fail with "Their kinds
  differ". A plain enum is now re-exported as `type size = New.size = | @as("sm") Sm | …`. In a former home
  that is live again, an enum sharing a constructor name with the module's own types stays an alias, so an
  unannotated `Host.Ctor` keeps its type. The same guard now also protects a STANDALONE compat file: two
  enums that shared a former home can relocate to different modules and collide on a constructor name with
  different `@as` (#171 renames per-module, so it never co-analyzes them) — the second colliding enum falls
  back to an abstract alias (a loud "constructor can't be found") rather than silently shadowing the first.
  Records and `@unboxed`/`@tag` variants are unchanged (still aliases). On blend 0.0.39-beta.4 this restores
  constructors for 172 enums across `ContextSharedTypes`, `HighchartsSharedTypes`, `DateRangePickerTypes`
  and `InputsV2Types`; no other generated file changes.

## [1.4.0-beta.8] — 2026-11-23

### Fixed

- **A reclaim that re-homes a type no longer drops its former module path** (#238). #232 restored the clean
  *name* when a same-run declaration move retired an identity to a tombstone and a structurally-identical
  newcomer reclaimed it — but only when the type stayed in the same home module. When the move *also* changed
  the home module (e.g. blend 0.0.39-beta.4 re-homed `chartsBlendChartPropsConstructorType`
  `ChartsSharedTypes` → `ChartsTypes`, the type of `BlendChart`/`ChartV2`'s `constructorType` prop), the old
  `FormerHome.<name>` path vanished with no compatibility re-export, silently breaking every consumer of it.
  Because the reclaimed identity is a *new* manifest id, its prior home lived only on the retired tombstone,
  so the #190 former-home machinery — which keys on the live identity's own prior rows — never saw the move,
  and `removedPublicPaths` stayed empty (nothing was cycle-skipped). The reclaim now carries the tombstone's
  home (and its own former homes) onto the live identity, so the existing #190 machinery writes the compat
  re-export (`FormerHome.<name> = NewHome.<name>`, cycle-guarded) and records the move in the manifest
  (`formerModules`) for the next run. Each former home is **shape-gated**: the reclaim proof matches the live
  type against the first-sorted on-disk body for the leaf, which need not be the former home's *own* body, so
  bindgen re-exports a former home only when its own prior declaration is absent, a pure re-export/abstract
  alias, or a record/variant that structurally matches the live type (the same `reclaimable` proof). A former
  home that historically held a genuinely different type under the same leaf is **not** re-pointed (that would
  be the #190 wrong-bind); its path is dropped and listed in `removedPublicPaths` (gateable) instead of
  silently redirected.

## [1.4.0-beta.7] — 2026-10-25

### Fixed

- **An additive upstream change no longer removes a former home's public paths** (#235). A cycle merge
  (#190) had moved DateRangePicker's 28 types into `HighchartsSharedSharedTypes`, leaving
  `DateRangePickerTypes.res` as a compat file. When blend 0.0.39-beta.1 *added* `RenderDayConfig`, the
  newcomer was homed in `DateRangePickerTypes`, and the merged module referenced it. The compat re-exports
  would then have formed a cycle, so all 28 were skipped and every `DateRangePickerTypes.*` path vanished,
  with only a warning. The newcomers, which have no shipped path, are now homed into the merged module
  instead, and the former home stays a pure compat file. Any path that must still be dropped (because a
  shipped type causes the cycle) is listed on stderr and in `--json-summary` as `removedPublicPaths`
  (always emitted), alongside `formerHomeRehomes`. `removedPublicPaths` is a **stable public contract** for CI
  gating: always present, an empty array when bindgen dropped no path. It covers only paths bindgen itself drops
  (not upstream deletions or refused reclaims; see README, "Gate CI on public-API breaks").

## [1.4.0-beta.6] — 2026-10-25

### Fixed

- **A same-run declaration move no longer renames public types to `…2`** (#232) — when an upstream type kept
  its exported name but its declaration moved (to another file that is still re-exported, or to a new
  `members[N]` index because a sibling was inserted before it), the warm run suffixed the new identity
  (`StepperV2Types.stepperV2Step` → `stepperV2Step2`) and dropped the clean name with no alias. The #222
  reclaim trusted the prior manifest's `active:true` on the old row, although nothing in this run claimed it.
  Liveness is now judged by the current run, so the clean name is reclaimed through the existing structural
  proof in the same run, while the old body is still on disk (a later run could never heal it). A moved type
  whose shape also changed still keeps its suffix with no alias. Cold output is unchanged (127 goldens and the
  11-package benchmark are byte-identical).
- **Lineage adoption keeps re-identified members' names** (#232) — an anonymous member re-identified by a
  sibling insertion (`members[8]` → `members[9]`) or by its parent moving file now inherits its old name
  (same file: like any lock; different file: only on a structural proof), even when a same-shape newcomer
  now names it first. The newcomer's name becomes a transparent alias.
- **The #222 structural proof no longer false-refuses** (#232) — records with a `bool`, `React.element`,
  `JsxDOM.style`, `Date.t`, `Dom.element` or verbatim (`JSON.t`) field were always refused (the live IR kinds
  `boolean`/`reactElement`/… were unmodelled), and a field whose target is spelled by a new alias name
  mismatched its locked spelling on disk. Both now match exactly; nothing is loosened.

## [1.4.0-beta.5] — 2026-09-21

### Added

- **Global-only declaration packages (e.g. `@webgpu/types`)** (#194) — a global-augmentation `.d.ts` with no
  module symbol is no longer skipped; its top-level globals bind import-free (`@val`/`@new`/`@send`/`@get`/
  `@set`/`@val @scope`, never `@module`). Runtime-object interfaces → `<Name>.res` handles; pure-data
  descriptors → records; flag-const namespaces → `@val @scope` consts; DOM singleton augmentations
  (`navigator.gpu`) → scoped entry points in `<Pkg>Globals.res`. `@webgpu/types` now generates 45 compiling
  handle modules with zero imports. The global-mode *routing* is purely additive — module/component/ambient
  routing is unchanged (see the nullable-return fix below for a separate, cross-cutting return-type correction
  that does affect module-mode signatures).

### Fixed

- **Nullable function/method returns are recovered instead of silently emitting a non-null type** (#194
  return-path fix) — with strictNullChecks off, a return typed `T | null` / `T | undefined` resolved to bare
  `T`, so the binding claimed a value is always present when the function can return null/undefined. The
  return is now recovered from the syntactic node: `| undefined` → `option<T>`, `| null` → `Nullable.t<T>`
  (including inside `Promise<…>`). **This is a breaking signature change** for any call site that treated such
  a return as non-null (the previous type was unsound) — it affects standalone function exports and class
  methods alike. Fixing a call site is a local unwrap; reach for the combinator matching the wrapper:
  - **`| null` → `Nullable.t<…>`** (use `Nullable.toOption` / a `switch`): `filterMenuV2Item`,
    `filterSingleSelectV2Item`, `getFilteredMenuItem`.
  - **`| undefined` → `option<…>`** (use `Option.getOr` / a `switch`): `getButtonHeight`, `getAccessibleName`,
    `getSubtextId`, `getAriaLiveValue`, `getButtonGroupPosition`, `toCssValue`, `createKeyboardHandler`,
    `createAvatarKeyboardHandler`, `mergeCheckboxV2AriaDescribedBy`, `mergeSingleSelectV2AriaDescribedBy`,
    `getMenuItemBackgroundColor`, `getMenuItemOptionColor`, `getMenuItemDescriptionColor`.

  (`null` vs `undefined` is preserved deliberately — `option` can't distinguish them and both occur.) The
  recovery also reaches **callback/method returns inside shared type modules** and two syntactic edges a
  later review surfaced: a **parenthesized** `(T | null)` return (e.g. Highcharts `inClass(): (boolean |
  undefined)` → `option<bool>`) and a **`Promise<T | null>`** return (`promise<Nullable.t<T>>`), including in
  a callback-typed field. A handful of anonymous derived type names (`partial…`) shift as a shape-hash
  consequence of a nested return changing — a warm run preserves them via the #190 lock. It fires only on an
  explicit syntactic `| null`/`| undefined`, so a genuinely non-null return is never wrapped. Covered by the
  `nullable-return` golden (top-level, parenthesized, `Promise<…>`, callback-`Promise<…>`, and a non-nullable
  control that must stay bare).

## [1.4.0-beta.4] — 2026-09-04

### Fixed

- **A cold run (no prior `.bindgen-manifest.json`) no longer silently discards the #190 name/home lock**
  (#219) — the manifest is the permanent public-name/home registry, but it only preserves anything when it
  is present on the next run. When absent (a *cold* run — e.g. a CI checkout that gitignores it), every
  identity was treated as new: no locked names, no compatibility re-exports, SCC homes recomputed — and the
  tool said nothing, so a developer's warm local run and CI produced two different public APIs for the same
  inputs (the exact churn #190 exists to end). bindgen now (a) prints a loud cold-run warning when a run
  would discard an existing generation (a genuine first run stays quiet); (b) detects the specific
  misconfiguration where generated `.res` are committed to git but the manifest is gitignored/untracked
  beside them, warning by default and failing under the new `--require-manifest` flag (for CI); (c)
  documents the manifest as a committed source-of-truth input in the README; and (d) records `coldStart`
  and `compatModulesWritten` in `--json-summary` so CI can assert on them. Generated `.res` output is
  unchanged — this is diagnostics + one opt-in flag only.

- **A structurally-identical live type reclaims a clean name that an inactive tombstone was squatting**
  (#222) — #190 reserves a removed identity's public name forever with an `active:false` tombstone, so an
  old annotation can never silently re-bind to a *different* type. But when the tombstone and a live
  newcomer have the SAME ReScript shape, the reservation protected nothing and instead broke every consumer
  of the clean name permanently: in blend-rescript, `CommonTypes.stringOrNumber` (the most-used union in the
  output) was pushed to `stringOrNumber2` — 1,239 references wearing a meaningless suffix that could never
  heal. A live entry whose locked name is a counter suffix `<base>N` now RECLAIMS `<base>` when `<base>` is
  held exclusively by an inactive tombstone in the same scope (no live identity holds it) **and** the tombstone's shape (recovered from the prior `.res` on
  disk — tombstones aren't emitted, and the signature is usually absent) is a *proven* structural match. The
  match tolerates exactly the two asymmetries real upgrades produce — deliberate constructor renames
  (compare `@as` payloads, not constructor identifiers) and the narrow `string`+degrade-flag → structured
  improvement direction — and refuses everything else (a `{...JsxDOM.domProps}` bag never matches a
  structured record, and a genuinely different type keeps its suffix with **no** forwarding alias — the #190
  guarantee). The shipped suffixed name survives as a transparent `type <base>N = <base>` alias, so a
  consumer pinned to it still compiles. Reclaims and refusals are surfaced on stderr and in `--json-summary`
  (`nameReclaims`). Cold runs (no prior manifest) are unaffected. A refusal is NOT a churn regression: the
  refused case is an upstream deletion — the old identity is genuinely gone.

- **A #190-locked merged SCC home no longer double-suffixes to `…SharedSharedTypes`** (#220) — #35 names
  a merged dependency-cycle home `<largest member>.replace(/Types$/,'') + 'SharedTypes'`. #190 then locks
  that merged name as the entries' home, so when the SCC later grows (blend `0.0.38-beta.1`'s DeepPartial
  recovery pulled `ContextSharedTypes` into the Highcharts cycle) the largest member is the *locked merged
  name itself* — and the rule produced `HighchartsShared` + `SharedTypes` = `HighchartsSharedSharedTypes`,
  pushing every `HighchartsSharedTypes.*` reference behind a compat shim. The naming now strips an
  existing `SharedTypes` suffix before re-appending, so a locked merged home that remains its SCC's
  largest member keeps its name. Cold runs were never affected (the largest member is a real `*Types`
  type there). Regression pinned in `test/module-move-compat.mjs`.
- **Former module homes are recovered from the prior `.res` output when the previous manifest predates
  the #190 registry (or the run is cold)** (#221) — #190 derives a moved shared type's `formerModules`
  (and thus its compatibility re-export) *only* from the previous manifest's `publicTypes`. A generation
  produced by bindgen ≤ 1.4.0-beta.1 (before that registry existed) has none, so a type that changed home
  across that boundary got zero re-exports even though the prior output on disk said exactly where it
  lived — in blend-rescript, 45 blend Charts types moved `HighchartsSharedTypes` → `ChartsSharedTypes` and
  every `HighchartsSharedTypes.chartType`/… path silently stopped resolving. The run now snapshots a
  `leaf → module` index from the prior shared `*Types.res` modules **before `--clean` deletes them**, and
  a shared type whose leaf is **unique** there and now homes elsewhere gets its former-home re-export
  automatically — then recorded into the manifest, so it is identity-based from the next run on. Scoped to
  `*Types.res` (never per-component `props`/modules) and gated on leaf uniqueness, so it cannot
  mis-attribute. The recovery is surfaced in the logs (capped at 20 lines) and, in full, as a
  `relocations[]` audit trail in `--json-summary`. Cold runs with no prior output are unaffected.

## [1.4.0-beta.3] — 2026-09-02

### Fixed

- **csstype values and token records reached through `DeepPartial<>` are recovered** (#205, #206) —
  blend `0.0.38-beta.1` added `ComponentTokenOverrides = DeepPartial<ComponentTokenType>`, a homomorphic
  mapped type that re-projects csstype `Property.*` values and **strips their alias/declaration-file
  provenance**, so the path-based `isCssType` missed them. Two regressions followed on identical source:
  csstype value-unions were **enumerated** into ~872 giant `@unboxed` bodies with CSS-keyword
  constructors (`Aliceblue`, `AccentColor`, …) leaking into shared modules (#206), and the wrapping token
  records — first reached past `MAX_DEPTH` — truncated to ~310 all-`string` "ghost" records (#205). Fixed
  with a **structural `isCssType` fallback** (a union whose string literals include the whole `Globals`
  set → `string`) that recovers the mapping no matter how the value was reached; the ghost records are
  then re-resolved by the depth-0 heal. (This is the base #208 then built on.)
- **A constrained type parameter buried in a generic record wrapper resolves to a shaped concrete
  record, not a flagged `string`** (#211, follow-up to #192) — `f<T extends string>(x: Box<T>)` (where
  `interface Box<T>{v:T}`) degraded the whole param to a broken `string` because the type-var
  substitution couldn't reach the `'a` inside `box<'a>`. It now re-classifies the param with the stuck
  var UNREGISTERED — resolving each occurrence to its bound in place — producing `{v: string}`
  (`boxString`); base-ui's `useRender(params: Parameters<State extends Record<string,unknown>,
  RenderedElementType extends Element, …>)` becomes the shaped `{state: Dict.t<JSON.t>, ref:
  React.ref<Dom.element>, props: Dict.t<JSON.t>, enabled: bool, …}` instead of a flat `string`. The
  concrete record is keyed under a boolean `resolveBound` reading dimension so it COEXISTS with the
  generic `box<'a>` that round-trip siblings (`boxRoundTrip<T>(x:Box<T>):Box<T>`) still need; `bySig`
  merges identical concrete shapes. Recurses through nested and self-referential wrappers (`type rec`);
  an enum field reuses the generic enum (no duplicate); a union/overload-shaped wrapper keeps the flagged
  fallback (v1 scope); a return-only buried bound stays flagged (rule #4). Blend is unchanged (its
  constrained generics round-trip); the win lands in base-ui. Fixture: `constrained-type-param-bound`.

- **`(string & {})` / `(number & {})` open-literal idiom reduces to `string` / `float`, not a
  `{ ...JsxDOM.domProps }` bag** (#210) — the `& {}` "keep autocomplete" escape carries no data and is
  semantically just the primitive, but outside a csstype union it was routed to the record builder, where
  `hasHtml` misfired on `String`'s lib.es prototype and minted a confident-but-wrong spread-only DOM bag
  (e.g. a `gap`/`spacing` token, and any such arm inside an opaque-module union). It now reduces to the
  primitive at every depth — standalone, union arm, record field — covering both the raw intersection and
  its `DeepPartial`-projected apparent object. Branded primitives (`string & { __brand }`) keep their
  nominal `@unboxed` variant; csstype value-unions are unchanged. In a mixed union the redundant idiom arm
  is dropped so `string | number | (string & {})` resolves to `stringOrNumber` (previously the two
  string-bucket members bailed the whole union to a loose `string`, dropping `number`). blend/react-rating
  `{ ...JsxDOM.domProps }` junk records fall accordingly; buckets and compile status unchanged. Fixture:
  `open-string-idiom`.

- **Partially-degraded `DeepPartial<>` token records are recovered** (#208) — blend's theme-token
  configs are mostly-good records with a few `DeepPartial`-deepened fields, but the deep-record heal
  only attempted records that were ≥80% fallbacks, so ~71 partially-degraded records stayed flat
  `string` ghosts. The heal now attempts any record with a fallback field (the accept gate already only
  lands a rebuild with strictly fewer fallbacks, so this only turns ghosts into better records). The
  `_heal` handle now **snapshots** the `noPolyTag` suppression flag (and `produced`) — it was a live
  `ctx` reference, so the flag was stale at heal time and a deliberately-flagged ambiguous-overload
  field (#177) would be re-resolved into a fake exact polytag; the snapshot re-suppresses it, so #177
  holds by construction (a suppressed field stays a fallback → the rebuild is rejected →
  byte-identical). blend `0.0.38-beta.1` loose fields drop ~394 → ~182 (recovered as real records);
  everything still compiles.
- **`@set_index` setter no longer breaks a `type rec … and …` chain that carries `@unboxed` members**
  (#208 fallout) — a record with a TS string index signature that is mutually recursive with an
  `@unboxed` union emitted its `@set_index external` *between* the record type and the `@unboxed and`
  member, a syntax error. The setter is now deferred past the `@unboxed and …` members to after the
  whole chain. (Latent; surfaced once #208's heal recovered such a record, e.g. blend's `svgAttributes`.)

- **Constrained generic type parameters now honor their bound instead of accepting anything** (#192) —
  a `<T extends string>` parameter used to emit `('a) => …`, and `'a` accepts *anything*, so
  `fnConstrained(42)` compiled even though TypeScript rejects it — the binding accepted code the
  library refuses. Worse, the same TS shape got four different answers across standalone functions,
  methods, statics, and constructors. Now one shared rule decides all four: a constrained parameter
  resolves to its **bound** (`T extends string` → `string`, `T extends "a"|"b"` → the polyvar union,
  hono's `U extends ContentfulStatusCode` → the readable `CommonTypes.contentfulStatusCode`) **unless
  the parameter round-trips** — appears in a parameter *and* the return — where the type variable `'a`
  is kept so the caller's exact type is preserved in and back out (`echo<T extends string>(x: T): T`
  stays `('a) => 'a`; blend's `getSkeletonDefaults` is unchanged). Return-only vars stay demoted (rule
  #4). hono's `c.text`/`c.json` status, `request.valid`, `parseBody` and several blend editor methods
  flip from 🛑 broken `string` to usable typed bindings. The naming blocker that deferred this
  (a ~60-member union name) was fixed by #190. Design + ReScript-12 grounding in
  `docs/plans/192-constrained-type-params.md`.

### Added

- **Post-emit dangling-reference guard** (#202) — the reachability sweep's root/child allowlist fell
  behind the emitter four times (#191, #195, #197 ×2), each shipping output where a `Module.type` or
  `JsFn.t` reference pointed at a declaration the sweep had dropped — a ReScript **compile error**
  caught only by manual review or downstream validation. A new allowlist-INDEPENDENT check
  (`src/validate.mjs`) scans every written `.res` after generation and asserts each reference into one
  of our own file-modules resolves to a real declaration (plus bare `JsFn.t` requires a written
  `JsFn.res`). It **hard-fails** the golden suite (controlled output must be clean) and **warns**
  (non-fatal) at generation time for real packages, so a text-parse edge case can never break a
  user's build. Validated for zero false positives across every golden + benchmark baseline, and it
  trips on a synthetic dangling ref (`test/dangling-refs.mjs`). It would have caught all four past
  bugs mechanically — "the next reviewer finds it" becomes "CI finds it."

- **Latest-blend pre-release gate** (#203) — the benchmark pins specific blend versions, but blend is
  the primary downstream target and moves faster than the pins; twice a regression compiled on the
  pins yet broke on a newer real blend (#110, and #198's crash-before-emit, invisible to compile
  gates because there is no output to compile). `npm run bench:latest-blend` (and
  `.github/workflows/latest-blend-gate.yml`, weekly + on demand) resolves the live
  `@juspay/blend-design-system@beta` dist-tag, generates with the shipped checkout, and fails on a
  crash, empty output, or a compile break — surfacing a diff vs the newest pinned baseline. Run it
  before cutting any release. Complements pinning the exact failing version as a permanent regression
  lock: the pin catches *that* case forever; this gate catches the *next* one.

## [1.4.0-beta.2] — 2026-08-20

> **Upgrading: regenerate your bindings, and commit `.bindgen-manifest.json` alongside them.** #190
> introduces a permanent public-name registry — the manifest is now the source of truth that keeps your
> generated type names stable across future bindgen upgrades, so check it in next to the generated code
> and regenerate through it. Two name changes land in this beta and only at the affected type sites, with
> no runtime change:
>
> 1. **Large named `@unboxed` unions follow their upstream alias** (#190). A named union with more than
>    four runtime members now emits its source name (`StatusCode` → `statusCode`) instead of enumerating
>    every member (hono's `v100OrV101Or…OrV511OrV1`). The previous structural name stays as a transparent
>    compatibility alias, so existing call sites keep compiling.
> 2. **Bloated anonymous `@unboxed` union names are capped** (#200). An anonymous union mixing dozens of
>    string literals (csstype `Property.*`, surfaced by blend `0.0.38-beta.1`) no longer produces a name up
>    to 2,453 chars; past a length cap it degrades to a readable prefix + shape hash. Cosmetic only — the
>    emitted `@unboxed` type body is unchanged.
>
> This beta also **unblocks generation on the newest blend** (`0.0.38-beta.1`): a public-identity collision
> that previously aborted the whole run with zero output now degrades to a stable manifest id and a warning
> (#190 follow-up). If you pin blend, you can move to `0.0.38-beta.1` after regenerating.

### Fixed

- **Anonymous large `@unboxed` union names no longer bloat to 2,000+ chars** (#200) — a union that mixes
  dozens of string literals (csstype `Property.*` values, exposed by blend `0.0.38-beta.1`'s `DeepPartial`
  token types) enumerated every member into a name up to 2,453 chars. Past a length cap the name degrades
  to a readable prefix + a member-derived shape hash (`mozInitialOrInheritOrInitialOrRevertEtc<hash>`) —
  short, deterministic, and dedup-preserving. Cosmetic only: the emitted `@unboxed` type is unchanged
  (verified — all benchmark packages compile with metrics unchanged; small structural names untouched).

- **Generation no longer hard-crashes on a public-identity collision** (#190 follow-up) — a package
  whose types collapse two genuinely-distinct declarations onto one source anchor+projection (blend
  `0.0.38-beta.1`'s `DeepPartial<ComponentTokenType>` mapping `SEARCH_INPUT`'s and `MODAL`'s `rangeDay`
  configs both to `ThemeProvider.rangeDay`) made `finalizePublicIds` **throw**, aborting the whole run
  with zero output. It now **degrades** to a stable shape-disambiguated manifest id and warns on stderr
  instead of crashing — a generator must never abort on valid input. blend `0.0.38-beta.1` is pinned in
  the benchmark as the regression lock. The two other hard-`throw`s that sit outside the per-export
  degrade net — the public-name registry conflict (`applyPublicNameRegistry`) and the constructor-
  collision assertion (`resolveCtorCollisions`) — are hardened the same way (suffix/drop/warn, never
  abort), closing the crash-on-valid-input class. The per-entry guards (`Could not load source file` /
  `No module symbol`) now **skip** that entry with a recorded reason instead of aborting the whole run,
  so a global/script-only `.d.ts` (`@webgpu/types`-style, #194) or one bad subpath degrades cleanly and
  never kills the other entries.

- **Speculative `@unboxed` classification no longer leaves an orphan `JsFn.res`** (#178) — the
  reachability sweep (#191) already drops orphan records stranded by a discarded speculative build, but
  a bare `Function` in such a build sets `shared.usesJsFn` (a `JsFn.t` raw node the key-based sweep can't
  see), which left an unreferenced `JsFn.res`. `usesJsFn` is now recomputed from the surviving roots +
  entries after the sweep, so the emitted file set stays orphan-free.

- **Return-only generic no longer strands an orphan record** (#191) — a function whose type parameter
  appears only in its return (`jsonBoxed<T>(): BoxOf<T>`) has that return flagged (it can't round-trip),
  but the record `classify` registered while building the discarded return was left in the output as an
  unreferenced type. A post-traversal reachability sweep now drops any registered type unreachable from
  the emitted roots, and a concrete sibling reclaims the clean base name (`readBox(): BoxOf<string>` →
  `boxOf`, not `boxOfV1hnll`). Key-based, so a late-bound keyed ref never loses a live type.

- **Large `@unboxed` unions no longer leak every member into the public type name** (#190) — a named
  union with more than four runtime members now follows its upstream alias (`StatusCode` →
  `statusCode`) instead of producing Hono's 60-member `v100OrV101Or…OrV511OrV1`. The exact previous
  structural name remains a transparent compatibility alias.
- **Generated public type names are permanent across bindgen upgrades** (#190) —
  `.bindgen-manifest.json` now records source-based public identities and their assigned names.
  Existing identities reuse the exact leaf name and qualified type module; removed identities remain reserved tombstones;
  newcomers take suffixes; reappearing identities recover their old names. Shape hashes, TypeScript
  `type.id`, representation choices, and naming-rule changes are not identity. The >4-member threshold
  and naming algorithm are frozen; a bindgen release alone is never permission to rename consumers'
  types.

## [1.4.0-beta.1] — 2026-08-12

> **Upgrading: regenerate your bindings, and expect compile errors at four kinds of call site.** All four
> are deliberate and none change runtime behaviour — the emitted JS shape is unchanged throughout.
>
> 1. **A single string literal is now a polyvar.** `@as("type") type_: string` becomes
>    `@as("type") type_: [#line]`, and the same for brands and menu discriminants. Pass `#line`, not
>    `"line"`. The runtime value is still the bare string (`{type: "line"}`), verified against the
>    compiler.
> 2. **Shared type names churn where a type's content changed.** `menuStoreNuqof` → `menuStoreV1nk2i`,
>    `typesValueConfig` → `typesValueConfigJ1iob`, plus blend's DataTable arm records. The hash follows
>    the content, so anything naming those identifiers must be renamed.
> 3. **hono's `typesValueConfig` no longer exists** — it split into one record per response kind
>    (`body`/`text`/`json`/`redirect`), which is the point of #177.
> 4. **Props that were a dead `string` are now real types.** Anyone passing a string there was already
>    broken (the value never reached the library), so this converts a silent runtime failure into a
>    compile error pointing at real code.
>
> Benchmark buckets are unchanged everywhere (blend 219/7/0, base-ui 174/21/0) — no component moved
> between usable/review/broken.

### Fixed
- **Self-referential discriminated unions crashed extraction** (#170) — a union whose arm referenced the
  union itself (`Poisoned = {ok, children: Poisoned[]} | {bad, …}`) recursed without a cycle guard, so
  extraction threw and the affected components **silently vanished from the output**. The `@tag` variant
  builder now registers its entry BEFORE recursing (the entry *is* the guard) and emits `type rec`.
- **Constructor-name collisions put the wrong string on the wire** (#171) — ReScript scopes variant
  constructors per module, so two enums in one `*Types.res` could both define `Value`; where the expected
  type isn't known, ReScript binds the LAST definition with no error and no warning. In blend this hit 7
  names in Highcharts alone (`Point` = `"point"` vs `"Point"`, which Highcharts treats as case-sensitive)
  and broke the portal dashboard migration (juspay/blend-rescript#133). Colliders whose `@as` values
  differ are now renamed by their owning type; same-value collisions keep their names and are reported.
- **A union bound differently depending on where it appeared** (#181) — a union of anonymous object arms
  became a proper views module as an array element but degraded to a flagged `string` as a prop or record
  field, *while the module it refused was already emitted in the same file*. Every position now agrees.
- **Views modules were write-only for some arms** (#186) — `from<X>` fell back to the arm's kind while the
  `as<X>` reader required a derivable name hint, so an arm could get a one-way door: `fromArray` with no
  `asArray`, `fromNumber` with no `asNumber`. Highcharts' `ColorType` is returned by `color(…).get()` and
  almost always holds a plain string, and the only reader that compiled was `asGradientColorObject` —
  silently reading a string as a record. 95 readers added across 53 modules.
- **Two instantiations of one generic collapsed into one lying record** (#177) — hono's
  `TypedResponse<T, U, F>` is instantiated once per response kind, and all four shared a single record
  claiming `_data: unit` ("there is no data"), true for `redirect` alone and false-and-unflagged for
  `body`/`text`/`json`. Two causes: a post-extraction "twin healing" pass transplanted field types between
  distinct instantiations (removed — it fired 0 times across every fixture and 9 of 10 benchmark packages,
  and its one remaining firing *was* this bug), and flagged literals all hashed alike so the arms deduped.
- **`void` / `undefined` leaves mapped to a dead `string`** (#175) — now `unit`, and a void union maps to
  `option`.
- **Entry-lifecycle correctness** (#179, #180, #182) — speculative builders that bail now restore the
  registry, and a throw can no longer leave a half-built entry that emits as an uninhabitable module.

### Added
- **Method type parameters become real ReScript type variables** (#177) — an *unconstrained* generic on a
  class method now round-trips (`gen: (t, ~x: 'a) => pair<'a>`) instead of being a flagged placeholder.
  Constrained and return-only parameters stay flagged deliberately: `'a` accepts anything, so using it for
  `T extends string` would admit calls the library rejects, and a return-only variable doesn't round-trip
  (contract rule #4).
- **Constructor-collision reporting** — a new "🔤 Constructor name collisions" section lists renamed and
  left-as-is collisions, so a same-value collision can't pass silently.


## [1.4.0-beta.0] — 2026-08-06

> **Upgrading:** regenerate your bindings. A nested discriminated union that previously emitted a
> record (or an opaque views module, in array position) now emits a **`@tag` variant** — construct
> with `Bezier({…})` instead of a bare record literal; pattern match instead of `as*` casts. The
> runtime object is unchanged (flat, real tag included), so only ReScript call sites move, not
> behavior. Everything else is byte-identical on the 9-package benchmark corpus.

### Fixed
- **`Base & (A | B)` silently dropped every arm-specific field** (#167, **hotfix**) — a union of
  intersections sharing a base (blend's `DataTable.RowAnimationConfig`) collapsed to a record built
  from `getProperties()` on the *union*, which returns only the props common to all arms.
  `duration`/`bezier`/`stiffness`/`damping`/`mass` vanished with **no report entry and 0 broken** —
  the first signal was a production crash (juspay/blend-rescript#134). Nested types now get the
  lossless mapping below; the flatten-optional record (union-aware `buildRecordFields`, same model as
  the props path's #63 C2) is the fallback and is itself no longer lossy.
- **Flatten fallback: a field declared by several arms at different types** is typed as the **union
  of its arm types**, never arm 1's alone (react-day-picker's `selected`: `Date`/`Date[]`/`DateRange`
  — first-wins claimed `Date.t`, wrong for two of three arms). **Function-typed multi-arm fields are
  flagged, not unioned** — TS intersects a signature union's parameters, fabricating a callback no
  arm accepts; those emit a bucketed `⚠️ REVIEW` placeholder naming the clashing signatures.

### Added
- **Nested discriminated unions map to `@tag(<field>)` variants** (#167/#169) — one inline-record
  branch per arm, each keeping its **own required fields**: `Bezier` cannot be constructed without
  its curve, closing #167's defect at the type level. `@as(<real literal>)` on every constructor
  drives the runtime tag (never the ctor name), so the emitted value is the same flat object the
  library expects — zero cost, no coercion. Applies in **record-field / prop-type position** and in
  **array-element position**, where it replaces the opaque views module and its unchecked `%identity`
  reads with an exhaustively-matchable variant (blend's `MenuV2FlatRow`; also retires the per-arm
  `⚪ loose` discriminant fields). Component **props** keep the flattened form unless
  `--variant-props` (#65) — a props variant changes how the component is rendered. Gates (each falls
  back to the flattened record): clean string discriminant read **syntactically** (checker resolution
  in a gate measurably reorders unrelated output), arms with **differing member sets** (identical
  sets — `BaseUIChangeEventDetails<R>`, #30 — keep the lossless record collapse), ≤ 12 arms
  (Highcharts' `SeriesOptionsType` is 118), every branch field concretely typed, no inherited DOM
  attrs. The speculative branch build is sandboxed (#39/#33 snapshot/rollback). Fixture:
  `union-arm-record-fields`.

### Changed
- **TypeScript compiler bumped `^5.6.0` → `^6.0.3`** — the last JS-compiler-API line (TS 7 is the
  native Go rewrite and removed the classic `ts.*` API entirely, so it isn't usable as a drop-in;
  the TS-7 migration to the new `typescript/unstable/sync` API is tracked separately). Verified
  **byte-identical**: all 105 goldens match + compile and all 9 benchmark packages are unchanged on
  6.0.3 — the #90 structural-naming work (names no longer embed `type.id`) is what keeps output
  stable across compiler versions.

## [1.3.0] — 2026-07-22

> **Upgrading:** regenerate your bindings. **JSX call sites are unchanged** (`<Button label="x" />`
> works exactly as before). The one output-form change to be aware of: every component now binds as
> `type props = {…}` + `external make: React.component<props>` (record-props, #155) — so a *direct*
> `Button.make(~label="x")` labeled-args call becomes `React.createElement(Button.make, {label: "x"})`.
> If you only use components through JSX (the common case), nothing changes but the generated files.

### Added
- **Every component now emits a nameable `props` type — record-props is THE output form** (#155,
  **output-form change**) — whether a component binds as `type props = {…}` + `external make:
  React.component<props>` or as labeled args was decided solely by "extends `*HTMLAttributes` /
  shares a base": a plain-props component (blend's `AccordionItem`) never got a nameable `props`
  type, blocking the wrapper/override pattern (`type props = Lib.Item.props` + `<Item {...props}
  onClick=mine />`). Every component with ≥1 prop now emits the record form — **no flag, one output
  form only** (a second mode would double the test surface and force every consumer script to carry
  an option; `--record-props` is still accepted as a no-op for scripts that adopted it during the
  preview). Verified: the wrapper pattern compiles against the output; JSX call sites unchanged (v4
  lowers to make/props either way); requiredness + `⚪`/`⚠️` flags carry over (same `propLine`, flag
  counts byte-equal on the benchmark corpus); reserved words keep `@as("type") type_`; a generic prop
  parameterizes the record (`type props<'a>`). Consumers' generated files churn **once** (form-only;
  all 9 benchmark packages compile with identical usable/review/broken metrics). Fixture:
  `record-props`.
- **Discriminated-union props keep per-branch requiredness — `--variant-props`** (#65) — a component
  whose props are a discriminated union with a **clean string discriminant** (`mode: "single" |
  "multi"`, `variant: "aligned" | …`) was flattened into one **all-optional** `@react.component`
  signature, silently losing per-branch requiredness (e.g. that `selected` is required when
  `mode="single"`). With `--variant-props` such a component now binds a ReScript `@tag(<field>)`
  variant — one constructor per branch, `@as(<real literal>)`-tagged (the actual discriminant value,
  never the constructor name — verified against the compiler so the runtime `{mode:"single", …}` is
  correct), with an inline-record payload at each branch's true optionality — and `external make:
  props => React.element`, rendered via `React.createElement(make, Single({…}))`. The compiler now
  **rejects** a branch built without its required fields (*"required record fields are missing:
  selected"*). Only fires when every arm has a single distinct string-literal discriminant; a
  presence-based union (Badge's `children?: undefined` vs `children: ReactElement`) has no literal to
  tag, so it keeps the flattened form. **Off by default**, so existing output and the benchmark are
  byte-identical. Fixture: `discriminated-union-variant-props`.
- **Subpath binding via the `exports` map — `--subpaths`** (#147) — modern packages expose distinct
  modules per subpath (`@mui/material/styles`, per-part Radix, base-ui's `./accordion`/`./button`,
  clsx's `./lite`), each with its own `.d.ts` behind an `exports["./sub"]` condition. Previously only
  the main `.` entry (#104) was bound. With `--subpaths`, every concrete subpath with a resolvable
  `types` condition is now bound too, each stamped `@module("pkg/sub")` — while **shared types are
  emitted once**: all subpaths are rooted in ONE TypeScript program and one shared registry, so a type
  referenced from several subpaths (e.g. `Theme`) is deduped (keyed by `type.id`, homed by its
  declaring file) and referenced from each binding. Wildcard (`"./*"`) and non-type (CSS,
  `package.json`) subpaths are skipped. A symbol re-exported from multiple subpaths binds once, main
  `.` first — so re-exports keep `@module("pkg")` and only subpath-*only* symbols get the subpath
  specifier; a same-name *different* symbol across subpaths is reported (not dropped silently).
  **Off by default** (opt-in via `--subpaths`), so existing single-entry output — and the
  benchmark — is byte-identical. Fixture: `subpath-binding`.
- **`object | Config` chart unions bind to an opaque module** (#120 Part B / #149) — the bare `object`
  keyword (TS `NonPrimitive` — "any non-primitive", no shape) was dropped to a flagged `string`, which
  also collapsed `object | Config` unions (Highcharts `onPoint?: object | PlotXrangeOnPointOptions`).
  The `object` keyword now maps to `JSON.t` (the same opaque-value mapping as `unknown`/`{}`), and as a
  union arm it counts as *structured* — so `object | Config` reaches the opaque-module path:
  `module …OnPoint = { type t; external fromJSON: JSON.t => t = "%identity"; external
  fromPlotXrangeOnPointOptions: … = "%identity"; + as* readers }` (the two arms are both `typeof
  "object"`, so an `@unboxed` can't discriminate them — per-arm `%identity` views can). When the other
  arm IS runtime-disjoint — `string | object` — it instead binds `@unboxed Str(string) |
  Obj(Dict.t<JSON.t>)` (the object arm typed `Dict.t<JSON.t>`, a recognized untagged-variant shape,
  since a bare `JSON.t` can't be an `@unboxed` co-payload with `string`). On the
  `@juspay/blend-design-system` Highcharts surface this creates **115 `onPoint` opaque modules**
  (0 remain `string`) and drops **~360 more `string` placeholders** — additions only, all compiling,
  metrics equal-or-better. Fixture: `object-config-union`.
- **Bare `Function` fields bind to a `JsFn` opaque module — and unblock `boolean|Config` unions**
  (#120, Part A) — a bare untyped global `Function` (Highcharts `proj4`, `pointDescriptionFormatter`,
  record `complete`/`step`) has no call signature to type and was dropped to a flagged `string`. It's
  now bound to a shared hand-authored **`JsFn.res`** opaque module — `type t` with `%identity`
  `fromFn0..3` constructors and `asFn0..3` readers — so the consumer can wrap/read a real function at
  the matching arity (honest, zero-cost, non-imperfect). Because `JsFn.t` is a bounded, non-imperfect
  leaf, records that transitively contain a `Function` now **materialize past `MAX_DEPTH`** instead of
  collapsing: e.g. `animation?: boolean | AnimationOptionsObject` becomes
  `@unboxed Bool(bool) | Options(animationOptionsObject)`. On the Highcharts surface in
  `@juspay/blend-design-system` this recovers **~930 fewer `string` placeholders** and materializes
  many previously-collapsed option records (typed `@this` formatters `20 → 45`) — additions/
  refinements only, all compiling, metrics equal-or-better. A `string | Function` arm stays a loose
  `string` (an abstract `JsFn.t` can't be an `@unboxed` member, same limit as `React.element`).
  Per-subpath `object | Config` unions (`onPoint`) are a tracked follow-up (Part B). Fixtures:
  `bare-function`, `bool-config-union`.
- **Entry resolution honours the `exports` map and `typesVersions`** (#104) — `typesEntry` previously
  read only `types`/`typings`, a few hard-coded conventions (`index.d.ts`, `dist/`, `lib/`), and the
  `main`-with-`.js`→`.d.ts` swap. A modern package whose types are reachable *only* through the
  `exports` map (the `"types"` condition, `.d.mts` dual-emit) failed to resolve. Now `typesEntry` also
  resolves the `.` entry of the `exports` map (preferring the `types` condition, recursing into
  `import`/`require`/`default` which may nest their own `types`), handles both a subpath map and a bare
  condition object, and expands every candidate through `typesVersions` (the `{ ">=4": { "*": [...] } }`
  glob remap). The `main` swap also now covers `.mjs`/`.cjs`. Explicit `types`/`typings` stay
  authoritative when present, so existing resolution is unchanged. Per-subpath binding
  (`@module("pkg/sub")`) remains out of scope (tracked separately). Fixture: `exports-map-entry`.

### Fixed
- **Array-extending hybrid record: spurious `...JsxDOM.domProps`** (#144) — an `interface X extends
  Array<T> { …own fields }` correctly keeps a record for its own fields (only *pure* array-extenders
  flatten, #109.2), but that record wrongly spread `...JsxDOM.domProps`: the Array prototype methods
  are lib-inherited and misfired the domProps heuristic (the same misfire `Map`/`Set` are guarded
  against). The spread is now suppressed for any builtin-container base — the prototype methods were
  already dropped as fields, so the record is just its own fields. Also: `extends ReadonlyArray<T>`
  now behaves like `Array<T>` (pure → `array<T>`, hybrid → own-fields record); `isArrayType` is false
  for `ReadonlyArray`, so it's matched by symbol name. Real-package impact: two `...JsxDOM.domProps`
  lines removed from Highcharts' `timeTicksInfoObject` in `@juspay/blend-design-system` — nothing else
  changed. Fixture: `coverage-papercuts`.
- **Coverage papercuts (batch 2)** (#109) — two more from the audit:
  - **#109.4** class **statics** (`static create()`, `static readonly VERSION`) and **setters**
    (`set value(v)`) were silently dropped. Statics now bind through the class object with
    `@scope("ClassName")`; a read-write accessor emits `@set external <name>Set: (t, V) => unit`
    (get-only accessors / readonly fields stay `@get`-only). A **write-only** accessor emits only the
    `@set` (no spurious `@get` — nothing to read at runtime), and a static whose name **collides** with
    an instance member gets a disambiguated id (`createStatic`) so the two `external`s can't shadow
    each other. Recovers hono's `Context.res` `res` setter.
  - **#109.8** a function with multiple **overload signatures** bound only the first. Every overload
    now binds — first keeps the bare name, others get a deterministic param-derived suffix, all
    sharing one JS name — with overloads that collapse to an identical ReScript signature deduped
    (base-ui's `mergeProps` now exposes all 4 distinct arities instead of 1).

    Additions only — no existing binding changed; metrics equal-or-better on all 9 packages.
    Fixtures: `class-statics-setters`, `top-level-overloads`.
- **Coverage papercuts (batch 1)** (#109) — four independent gaps from the coverage audit:
  - **#109.1** an ambient-module-only `.d.ts` (`declare module "pkg" { … }`, no top-level exports —
    older `@types/*`) **crashed** "No module symbol" and produced nothing; now falls back to the
    ambient module declared in the file and binds its exports.
  - **#109.2** `interface X extends Array<T> {}` (classnames' `ArgumentArray`) was silently a bogus
    `{ ...JsxDOM.domProps }` record; now `array<T>`. A hybrid (`extends Array<T>` + own fields) keeps
    its record so those fields aren't lost.
  - **#109.3** a symbol-keyed prop emitted TS's mangled `@as("__@sym@N")` (an impossible JSX
    attribute); now skipped with an ⓘ note, real props unaffected.
  - **#109.6** a numeric index signature `{ [n: number]: V }` was an opaque `JSON.t`; now `Dict.t<V>`
    (JS object keys are strings at runtime).

    Byte-identical on all 9 benchmark packages. Fixtures: `ambient-module-only`, `coverage-papercuts`.
- **React class components bound as unusable `@new` class modules** (#101) — `class Slider extends
  React.Component<Props>` has construct (not call) signatures, so `isReactComponent` missed it and it
  emitted `@new external make: unit => t` + `@send render` — wrong ctor arity, unusable in JSX, and
  `render` even flagged broken. A class whose heritage matches `^(Pure)?Component$` (or which has a
  `render(): ReactElement/ReactNode` + a constructor `props` param) now binds `@react.component
  external make` from its `Props`, the same path an FC uses. Plain non-React classes are unchanged.
  Still ships in react-slick / react-datepicker / draft-js / recharts v1. Fixture:
  `react-class-component`.
- **Structural type names churned across compiler versions / unrelated upstream edits** (#90) — the
  stable-name hash for colliding shapes was seeded from `entrySig`/`recordSig`, which embed the
  checker's `type.id` (via ref keys). `type.id` is assigned in encounter order, so an unrelated
  upstream edit — or a TypeScript version bump — renumbered it and a byte-identical shape got a
  different name (`fooConfig3` ⇄ `fooConfig`), source-breaking for downstream consumers. The hash is
  now seeded from a new `structuralSig` that encodes STRUCTURE ONLY (recursing into referenced
  shapes, cycle-guarded) with no `type.id`. Identical shape ⇒ identical name across versions and
  edits — verified byte-identical on blend across TypeScript 5.9 and 6.0.3. One-time rename of the
  affected hash-suffixed names in this release; stable thereafter. Guarded by a renumber-invariance
  smoke check.
- **Report buckets were blind to defects inside shared types** (#133) — a flagged field in a
  registered shared record (blend's `themeContextType.foundationTokens`, base-ui's `any[]` values)
  was correctly flagged inline but the CARRYING component read ✅ usable, under-counting the
  headline. The report walk is now registry-aware: it follows typeRefs into shared record fields /
  `@unboxed` members / opaque views (cycle-safe, memoized — the memo is load-bearing, without it
  blend's ~2000-node shared-type DAG re-walks exponentially and generation hangs). A defect reached
  only THROUGH a shared type elevates the component to 🔍 review AT MOST, never 🛑 broken — the
  prop's own surface binds; the review row names the owning type + field (`config.theme`). A direct
  `any`/`unknown` still buckets broken. No generated `.res` changes — report/metrics only. The
  transitive worst is precomputed once per registry via a worklist fixed-point over the shared-type
  graph — correct for cyclic groups (no under-report) and fast on blend's large `--webapi`
  Highcharts SCC where a recursive walk hangs (#139). Fixture: `shared-defect-report`.
- **Error-`any` from unresolvable imports silently became `'a`/`string`** (#107) — a broken
  import in a package's .d.ts (blend's `ThemeType` through the shadowed `../tokens` path) made
  the checker's error type masquerade as author-written `any`, and the implicit-generic salvage
  emitted a silent `~foundationTokens: 'a=?` with `defects=0`. Error-any is now detected via the
  checker's `error` intrinsic and emits a 🛑-flagged placeholder naming the broken-import cause
  everywhere (props, function params/returns, record fields, class members); the report explains
  the type likely exists and can be hand-matched. Author-written `any` behavior is unchanged.
  react-rating's `itemShapes` now names the cause. Fixture: `error-any-unresolved`.

### Changed
- **Benchmark: blend beta pin bumped `0.0.37-beta.5` → `0.0.37-beta.8`** (tracks the `beta`
  dist-tag). Upstream fixed the shadowed `../tokens` import between the two, so
  `ThemeProvider.foundationTokens` and the `getAvatarTokens` family now bind their REAL types
  (`TokensTypes.foundationTokenType`) with no generator change — blend beta.8 scores a clean
  222/222 usable, 0 broken/review/loose.
- **HtmlAttrs spread detection missed indirect attribute surfaces; package CSS bases inlined
  per component** (#130, #82) — blend's `Omit<BlockProps, 'children'>` (attrs reachable only
  through a package-local alias and a nested `Omit`) flattened ~149 labeled args into every
  Block-extending component. The attrs walk is now transitive with omit keys composed across
  layers, and a pure package-local named intersection part (`StyledBlockProps`,
  `BaseSkeletonProps`) becomes ONE shared record spread by every consumer
  (`type props = { ...HtmlAttrs.…, ...BlendTypes.styledBlockProps, own… }`). A shadowed or
  otherwise unprovable base falls back to inline flattening — never a duplicate-label compile
  error. Fixture: `shared-base-records`.
- **Compound-component statics silently dropped** (#100) — `const Menu: FC<MenuProps> &
  { Item: FC<ItemProps> }` bound only `Menu`; `Menu.Item` vanished with no skip entry (antd,
  react-bootstrap, headlessui's dominant idiom). Component-typed statics now bind as sibling
  modules through the parent object (`@scope("Menu") … = "Item"`), the parent file gains
  zero-cost `module Item = MenuItem` aliases (`<Menu.Item />` works), flat-exported twins
  dedupe by type identity, nested statics (`Table.Summary.Row`) bind with a scope path, and
  non-component statics are reported in the skipped list. Fixture: `compound-component-statics`.
- **Callable-with-properties values dropped the object side unflagged** (#103) — i18next's `t`,
  framer-motion's `motion`, axios instances: `interface T { (key: string): string; locale: string }`
  bound as a bare `string => string`, silently losing every carried property. Such a type is now an
  opaque module — a zero-cost `asFn` call view plus runtime-real `@get`/`@send` accessors per
  property — and an exported value of that type binds as `external t: …Translator.t`, not a
  flattened function. Untypeable properties are named in a ⚠️ note instead of vanishing.
  Fixture: `callable-with-properties`.
- **CommonJS `export =` lost the assigned callable/class value** (#102) — TypeScript exposes the
  assignment's namespace/static members through `getExportsOfModule`, but not the module value
  itself. The extractor now follows `checker.resolveExternalModuleSymbol`: a callable root emits
  alongside its merged namespace members, and a class root reuses the normal
  `type t`/`@new`/`@send`/`@get` pipeline instead of producing zero output. When a merged namespace
  member shares the root's name (clsx's `module.exports.clsx = e`), the member's real JS name wins
  over the root's `= "default"`, which is undefined under a CommonJS target. Fixtures:
  `export-equals-callable`, `export-equals-class`, `export-equals-merged-callable`.
- **Rest parameters emitted with the wrong JavaScript calling convention** (#105) —
  `(...args: T[])` was treated as one optional labeled array, so generated calls passed
  `fn([a, b])` instead of `fn(a, b)`. Homogeneous final rests now carry explicit IR metadata and
  emit through `@variadic` for standalone functions, class constructors, and instance methods.
  Heterogeneous tuple rests are explicitly skipped rather than faked; an unsupported class
  constructor or method is isolated and reported without deleting the class's usable siblings.
  Fixture: `rest-parameters`.
- **Branded primitives became fake records and collapsed across aliases** (#106) — intersections such
  as `type UserId = string & {__brand: "user"}` are primitives at runtime; the marker exists only for
  TypeScript's checker. They now emit as distinct zero-cost wrappers (`@unboxed type userId =
  UserId(string)`, with `float` for branded numbers) instead of `{__brand: string}` records. This also
  prevents unrelated branded strings and numbers from being structurally deduplicated into one type.
  Fixture: `branded-types`.

## [1.2.6-beta.1] — 2026-06-25

A **beta** prerelease (npm `beta` dist-tag) fixing standalone-function shape-collapse for
`@juspay/blend-design-system@0.0.37-beta.6`. No CLI/API changes. Promotes to stable `1.2.6` on the
next Monday release.

### Fixed
- **Standalone function exports collapsed object/array/event param & return types to `string`** (#83) —
  the same shape-collapse family as the component-prop fixes, but in function param/return position.
  Three cases now bind faithfully:
  - a **React synthetic event** type in any position (not just `on*` handlers) → `ReactEvent.*.t`;
    `createStubAnchorClickEvent(): React.MouseEvent<…>` → `(string) => ReactEvent.Mouse.t`. Gated to
    `@types/react` decls, so a **DOM** `MouseEvent` still maps to `Dom.event`.
  - a union of **same-keyed anonymous object literals** → one merged record (`useSkeletonBase`'s
    return), instead of `string`. Narrow gate (all anonymous + identical keys) leaves a mixed
    `number | Partial<{…}>` untouched.
  - a **1-tuple** `[T]` / `[T?]` → `array<T>` (ReScript has no 1-tuples; a 0-or-1 sequence is an
    array); `getItemSlots(): [ReactNode?]` → `array<React.element>`.

  A param that is an entire external module namespace (`configureLanguageDefaults(monaco: typeof
  import('monaco-editor'))`) stays an honest `string` (flag-don't-fake). Blast radius audited: base-ui
  byte-identical, other 6 benchmark packages equal-or-better, full blend output compiles. Fixtures:
  `fn-exports`, `tuples`.

## [1.2.5-beta.0] — 2026-06-19

A **beta** prerelease (npm `beta` dist-tag) with three more shape-collapse fidelity fixes for
`@juspay/blend-design-system@0.0.37-beta.5`. No CLI/API changes. Promotes to stable `1.2.5` on the
next Monday release.

### Fixed
- **Three array/object props still collapsed to bare `string`** (#79, follow-up to #77). Each is a
  distinct pattern, now bound to its faithful type:
  - `(keyof T)[]` → **`array<string>`** (was a flat `string`). `keyof T` is an index type with no
    `classify` handler, so the whole prop went opaque; a key is a string at runtime, so an index type
    now maps to `string` and the array survives. (`DataTable.columnManagerAlwaysSelected`)
  - `React.ComponentProps<'div'>` / `DetailedHTMLProps<HTMLAttributes<…>, …>` → **`JsxDOM.domProps`**
    (was `string`). The all-DOM-attrs escape only matched `HTMLAttributes` on the inner name; now the
    `DetailedHTMLProps` / `ComponentProps` / `ComponentPropsWith(out)Ref` wrappers are recognized.
    (`StatCardV2NoData.filteredProps`)
  - `Rec | Rec[]` where the object arm is an **intersection** (`A & {…}`) → an **opaque module**
    (`fromRec` / `fromRecs`), was `string`. An intersection has no own `getSymbol()`, so it was dropped
    from the union's structured arms; it's now counted by its properties. (`TextInputV2.dropdown`)

  Blast radius audited — zero regressions: base-ui byte-identical (the structured-arm change is gated to
  intersections, so `number | Partial<{…}>` stays loose, not review); other 6 benchmark packages
  unchanged; the full beta.5 output compiles (0 broken, 0 review, 209/209 usable). Fixture:
  `shape-collapse`.

## [1.2.4] — 2026-06-18

A fidelity fix for single-array-of-mixed-union props. No CLI/API changes.

### Fixed
- **A single `(A | B | C)[]` array of a mixed enum/record union regressed to `string`** (#65 follow-up).
  When a library simplifies `A[] | B[] | C[] | (A|B|C)[]` to just `(A|B|C)[]` (blend did this to
  DateRangePicker's `PresetsConfig`), 1.2.3 emitted `~customPresets: string` instead of the faithful
  `array<…PresetsConfig.t>` opaque module. The single-array form took a different path than the
  union-of-arrays form and got stuck in `unionNode`'s `isStructured` gate (its record arms are
  `type X = {…}` aliases → `__type` symbol). Now the array branch binds an element union with ≥2
  object/array arms via `opaqueUnion` directly, named after the array's alias — so both forms produce
  the **identical** binding. Also upgrades `DataTable.columns` (`ColumnDefinition<T>[]`: `string` →
  faithful module) and similar array-of-union props (MultiSelect / SingleSelect / Skeleton / Timeline /
  Upload). Fixture: `union-of-arrays` (`presetsSingle`).

## [1.2.3] — 2026-06-18

A fidelity fix for deep SVG-path-data props. No CLI/API changes.

### Fixed
- **A deep `string | <tagged-tuple array>` was truncated to `array<JSON.t>`** (#72). A union whose arms
  are tagged tuples (`[string-literal head, …number]`) and/or `Array<literal>` — Highcharts'
  `SVGAttributes.d` (`string | SVGPathArray`) — is a *provably-bounded* leaf (literals + numbers, no
  nested records), so it's now modelled even past `MAX_DEPTH` (the depth bound only truncates *unbounded*
  record graphs). The deep `d` now binds as the faithful opaque module —
  `@unboxed Str(string) | Arr(array<D.t>)` with `D.fromSVGPathCommands` / `D.fromTupleN` `%identity`
  views — instead of `array<JSON.t>`. Verified: the full generated blend output compiles (408 modules).
  Letting this bounded shape build also lets the richer Highcharts records (e.g. `SVGAttributes` fields)
  win structural dedup over their depth-truncated all-`string` copies. Fixture: `svg-path-array`.

## [1.2.2] — 2026-06-18

More fidelity fixes found validating against `@juspay/blend-design-system@0.0.37-beta.x`. No CLI/API
changes — types that previously mis-mapped now map correctly (a one-time regeneration diff on those props).

### Fixed
- **`bigint` mis-mapped to `string`** (#70). `bigint` (and a `bigint` literal) now → ReScript `bigint`,
  and `string | number | bigint` → a faithful 3-arm `@unboxed Str(string) | Num(float) | Big(bigint)`
  (each arm a distinct JS `typeof`) instead of silently collapsing to bare `string`. Fixture: `bigint`.
- **A `scalar | <array>` union collapsing to a bare scalar** (#72). An array arm whose element can't be
  modelled now keeps the array and types the element as `JSON.t` (`array<JSON.t>`) — never a faked
  `array<string>`, never a dropped arm. Fixture: `string-opaque-array`.
- **Self-recursive unions unrolling into a monster** (#72). `type ClassValue = string | number |
  ClassValue[]` (clsx) now binds as a single `@unboxed Str(string) | Num(float) | Arr(array<JSON.t>)`,
  not a per-`MAX_DEPTH` nested type. Fixture: `recursive-union`.
- **Tagged-tuple arrays modelled faithfully** (#72). A union whose arms are tagged tuples
  (`[string-literal head, …number]`) and/or `Array<literal>` — SVG path data (`string | SVGPathArray`) —
  binds as an opaque module with one zero-cost `%identity` view per arm (`fromTupleN` / `fromCmds`),
  each arm's exact flat shape preserved (not a runtime-wrong `(cmd, array<float>)` nested tuple).
  Construct-only; gated to a string-literal tuple head (plain numeric tuples untouched). Fires for
  shallow occurrences; a deep one past `MAX_DEPTH` stays the honest `array<JSON.t>`. Fixture: `svg-path-array`.

## [1.2.1] — 2026-06-18

A small fidelity fix found while validating generated bindings against
`@juspay/blend-design-system`. No CLI/API changes — the affected props are now correctly shaped
(a one-time regeneration diff limited to those props).

### Fixed
- **Union-of-arrays props emitted as a `{ ...JsxDOM.domProps }` record** (#65). A prop whose type is
  a union whose every arm is an array — `DateRangePreset[] | CustomPresetConfig[] |
  CustomPresetDefinition[] | (DateRangePreset | CustomPresetConfig | CustomPresetDefinition)[]`
  (DateRangePicker's `customPresets`) — collapsed to a bogus record built from `Array`'s lib.es
  prototype methods (all inherited → the domProps catch-all), losing the `array<>` shape entirely.
  Every arm shares the global `Array` symbol, so the "same-generic-record" union collapse (added for
  `BaseUIChangeEventDetails<R>`) wrongly matched; array instantiations are now excluded from it. The
  prop binds correctly as `array<…>` of the element union — here an opaque module with zero-cost
  `from*` views (`array<DateRangePickerTypes.PresetsConfig.t>`), since the element is multiple object
  shapes that can't be `@unboxed`-discriminated. Also fixes the same latent bug in base-ui's
  `filteredItems`/`items`. Follow-up #68 tracks closing the broader builtin-container class
  (`Map<A> | Map<B>`, `Set`, `Promise`, …) in one place.

## [1.2.0] — 2026-06-17

The "fidelity" release, driven by exhaustively validating generated bindings against
`@juspay/blend-design-system@0.0.37-beta.6` (a per-component review of all 212 components,
across several rounds). It fixes an **uncompilable-output** bug, **reorganizes shared types
per component**, and resolves **~16 silent fidelity defects** (bindings that compiled but
mis-typed a prop). No CLI/API changes. Generated *output* is more correct and more faithfully
shaped — but module and anonymous-type **names differ from 1.1.0**, so a regeneration will
produce a sizable (one-time) diff.

### Fixed
- **Uncompilable output from recursive type groups** (#61). A parameterized type referenced
  before it acquired its type argument (e.g. `option<annotation>` where `annotation<'a>`) emitted
  uncompilable ReScript. A post-extraction fixpoint pass propagates type parameters across the
  group and re-syncs every reference, so no constructor is left under-applied.
- **Generated type names never shadow a pervasive** (#61). An upstream interface named `Array`/
  `Option`/… (→ `array`/`option`) is suffixed (`array2`) so it can't shadow the builtin.
- **`key` / `ref` stripped from nested data records** (#63). They're React-reserved only on a
  component's top-level props; a nested data record (Highcharts `colors: { key; color }[]`) keeps
  them.
- **Discriminated-union props dropped** (#63). `Base & (A | B | C)` kept only the props common to
  all arms (`Card`/`Badge`/`SelectItemV2` were unusable) — all arms' props are now emitted, with
  arm-specific ones optional.
- **First-party fields swallowed by the `...JsxDOM.domProps` spread** (#63). Own fields whose names
  collide with DOM attributes (`id`/`size`/`shape`) keep their real types (`AvatarData.id`).
- **Multi-arg / tuple-returning functions bound as `@react.component`** (#63). They now bind as
  functions, so dropped arguments (`renderVariantFallbackValue`'s 2nd arg) are restored.
- **`React.Context<T>` faked as a component** (#63). Binds as the context value `React.Context.t<T>`.
- **Nullability / optionality flips** (#63, #64, #65). `T | null` → `Nullable.t<T>` for any single
  type **and** multi-type unions (`number | string | null`), including callback params/returns;
  `| undefined` (and indexed access into an optional first-party prop) → optional; required props
  (`TimelineHeader.title`, `ResponsiveText.fontSize`, …) are no longer flipped optional; merged-prop
  optionality is taken from the first-party signature (`UnitInput.value`).
- **Numeric enums emitted as string tags** (#63). `enum { vertical = 0 }` → `@as(0)`, not `@as("0")`.
- **Deep self-references truncated to `string`** (#63). A direct self-reference resolves past the
  depth bound (`SingleSelectV2ItemType.subMenu` is recursive), while the bound still protects the
  unbounded Highcharts graph.
- **Global `Error` → unflagged `string`** (#63). Now the stdlib `JsError.t`.
- **Intersection-of-array types built a bogus record** (#63). `Item[] & Array<Item & {…}>`
  (`NestedSelectDrawer.items`) is now `array<…>`, not a `{ ...JsxDOM.domProps }` record.
- **Depth-truncated token ghosts** (#63). An all-`string` ghost is healed from a structurally-richer
  same-module twin (`MenuV2` color tokens).
- **Single-signature functions mis-modelled as overloads** (#65). A function that is one first-party
  signature plus an inherited one (or an optional-param expansion) — `Button.onClick` — is a plain
  callback (`option<…> => unit`), not an opaque overload module; genuine overloads are unaffected.

### Added
- **Fixed-arity TS tuples → ReScript tuples** (#65). `[number, number]` → `(float, float)`,
  `[string, number]` → `(string, float)`. Variadic/optional-element/1-tuples stay the flagged
  `string` fallback (ReScript tuples are fixed-arity).

### Changed
- **Shared types are organized per home module** (#61). Anonymous-record structural dedup is scoped
  per component, so types live in the module the library declares them in instead of fusing dozens
  of unrelated components into one giant catch-all (`HighchartsSharedTypes` held 2409/2578 types for
  blend). Only genuine mutual recursion now merges into a `*SharedTypes` module.
- **Descriptive, version-stable anonymous-record names** (#63). An anonymous `{…}` is named
  `<home><Prop>Config` (e.g. `avatarSizeConfig`) instead of a globally-numbered `<prop>Config`
  (`smConfig19`), so names say which component they belong to and unrelated upstream changes no
  longer renumber them.

## [1.1.0] — 2026-06-15

The "real-world packages" release: the generator now targets **general TypeScript
packages** (not just React), and a 50+ package benchmark drove the binding quality
of `@base-ui-components/react` from **14 → 195 / 195 usable components (0 review,
0 broken)** and unblocked Hono. Driven by community feedback on the
[announcement thread](https://forum.rescript-lang.org/t/introducing-juspay-rescript-bindgen/7210).
No breaking CLI changes; generated *output* is substantially more precise.

### Added
- **General TypeScript support — functions and classes, not just React** (#15).
  A package with no React components (Hono, utilities, SDKs) is no longer rejected
  with "No React components found": standalone functions emit `@module external`
  bindings, and classes emit a `@new` constructor + `@send` methods + `@get`
  accessors over an abstract instance type. Same `TS checker → IR → emit` pipeline.
- **Shared HTML attribute library + record-props emission** (#16, #18, #19). A
  component whose props extend `*HTMLAttributes` (bare, `Omit<…, K>`, `Partial`, or
  heritage `extends`) emits `type props = {...HtmlAttrs.<leaf>, <own>}` +
  `external make: React.component<props>` instead of inlining 70+ labeled attribute
  args. `HtmlAttrs.res` models React's attribute hierarchy (aria → events → globals
  → per-element) via record spread, generated from the exact-pinned `@types/react`
  devDependency (`npm run gen:attrs`). `--no-html-attrs` restores the legacy form.
- **Namespace member bindings + alias modules** (#25). base-ui's documented
  `<Accordion.Root>` idiom now works: namespace members bind through the namespace
  object (`@scope("Accordion") … = "Root"`) and each namespace gets a zero-cost
  alias module (`Accordion.res`: `module Root = AccordionRoot`).
- **`WebTypes.res` sink, `Promise<T>`, and chainable self-returns** (#24).
  Web-platform classes (`Request`, `Response`, `Headers`, `URL`, `AbortSignal`,
  `Blob`, streams, `WebSocket` — lib.dom-declared only) map to abstract types in a
  generated dependency-free module; `Promise<T>` → `promise<t>` (incl.
  `Promise<void>` → `promise<unit>`) and `T | Promise<T>` → `promise<t>`; methods
  returning a non-exported base class chain on the abstract `t` (Hono's
  `app.get(...).post(...)`). Library bases (`Date`, `EventTarget`) are never claimed.
- **Render-prop function form** (#46). `render?: ReactElement | ((props, state) =>
  ReactElement)` keeps the ergonomic `~render: React.element`, plus a zero-cost
  `external renderFn: ((props, state) => React.element) => React.element` wrapper —
  typed with the component's exact state record — for the function form. (An
  `@unboxed Element | Fn` cannot compile: `React.element` is abstract.)
- **Faithful overloads + open string-literal unions** (`LiteralUnion`). An
  overloaded function (intersection of call signatures) becomes an opaque module
  with one zero-cost `as*` accessor per signature (no overload dropped); a
  `'a' | 'b' | (string & {})` / `… | string` widening keeps its literals as an
  `@unboxed` enum + `Custom(string)` catch-all instead of collapsing to `string`.
- **Round-tripping collection generics** (#50). `Record<string, V> | Array<{label,
  value: any}>` (Select's `items`) → `@unboxed Dict(Dict.t<V>) | ItemsConfigArr(
  array<itemsConfig<'a>>)`, where a consumer-supplied `value: any` becomes a real
  generic threaded to the component.
- **Real-world benchmark gate + fixture guard** (#17). A one-click, environment-gated
  CI job regenerates bindings for 8 pinned real packages and diffs against committed
  baselines (compile + bucket metrics); a fixture guard blocks any `src/` mapping
  change that lacks a golden case or a `docs/TYPE_MAPPING.md` row.

### Changed
- **SCC-merged shared modules are named after their largest member** (#35): a cyclic
  type group is now e.g. `PositionerSharedTypes`, not the 40-char
  `ComponentsMenubarRootStoreToastTypes`. Short, and stable — adding/removing a small
  domain to the cycle no longer renames the module and breaks consumers' references.
- **Large string-literal runs collapse to one polyvar arm** (#53): a non-discriminable
  union with ~170 tag-name literals (React's `ElementType`) now emits one
  `external fromTag: [#"a" | #"div" | …] => t` instead of ~2 lines per literal —
  react-tooltip's `DistTypes.res` went 398 → 43 lines, same exactness.
- **`int` vs `float` heuristic narrowed** (#32): `step`/`min`/`max`/`width`/`size`/
  `offset`/`duration` now map to `float` (fractional values are legal, e.g.
  `Slider step={0.1}`); only provably-integral names (`count`, `index`, `tabIndex`, …)
  stay `int`.
- For components emitted as record-props (HTML-attrs), non-JSX direct
  `Module.make(...)` calls change shape (a record instead of labeled args); JSX call
  sites are unchanged and gain the full typed HTML/ARIA surface.

### Fixed
- **State-dependent props** `T | ((state) => T)` → zero-cost `@unboxed Style/Str | Fn`
  instead of a flagged `string` — flipped `@base-ui-components/react` from **14 → 151**
  usable components (#22). `@unboxed` dedup is now structural (two components sharing a
  prop name but differing in payload no longer collapse to the first's type).
- **Prop-position `any` → implicit component generics** (#31): an `any`-typed prop
  becomes a type variable (keyed by its carrying alias, so `value`/`defaultValue`/
  `onValueChange` unify) instead of a broken `string` — base-ui broken **16 → 0**.
- **DOM events + distributed eventDetails records** (#30): a DOM event value maps to
  `Dom.event`, and a union of instantiations of one generic record collapses to a
  single record — NumberField/Select/Slider/Accordion primary callbacks are now fully
  typed (`onValueChange: (float, …changeEventDetails) => unit`). Plus direct-callback
  param salvage: an unmodellable callback PARAM becomes a fresh type variable rather
  than collapsing the whole callback to `string` (a clean RETURN is required).
- **base-ui bindings were broken at runtime** (#25): the flat names (`AccordionRoot`)
  are `export type *` — type-only, `undefined` at runtime; values live on namespace
  objects. Now bound via `@scope` (see Added).
- **Deep all-string "ghost" records healed** (#33): a record first reached at the
  `MAX_DEPTH` boundary had its fields built past the budget → an all-`string` ghost; a
  post-extraction pass re-resolves it at depth 0 (accepting only when it pulls zero new
  entries, so unbounded library graphs stay truncated). Case-only-distinct enum members
  (`'a' | 'A'`) no longer emit two identically-named constructors (a compile error).
- **Unmodellable `@unboxed` fn params no longer fake a `string`** (#41): `{}` empty
  states → `JSON.t`; `File`/`FileList`/`FormData` without rescript-webapi → abstract
  `WebTypes` types; anything else unnameable → a fresh type variable.
- **Exact views for the last review patterns** (#39): `boolean | RefObject | fn` focus
  props → `@unboxed Bool | Ref | Fn`; `collisionBoundary`/`anchor` (incl. @floating-ui's
  `Rect`/`VirtualElement`) → opaque modules with `from*` constructors; `finalFocus`/
  `initialFocus` callback returns → construct-only `<Prop>Target` views. base-ui review
  **28 → 0**.
- **Fidelity polish** (#34): `number | null` value props → `Nullable.t<float>` (so a
  controlled component can be cleared); `Ref<HTMLInputElement>` →
  `React.ref<Nullable.t<Dom.htmlInputElement>>` (element specificity).
- **Bare `--pkg <name>` installs the `latest` dist-tag** instead of `*`, so
  prerelease-only packages (e.g. `@base-ui-components/react`) resolve (#23).


## [1.0.0] — 2026-06-04

First stable release.

### Added
- Deterministic TypeScript → ReScript binding generator driven by the TypeScript
  compiler API (no AI).
- `@react.component external make` emission with the type-checker resolving
  `Omit`/`Pick`/`Partial`, intersections, `RefAttributes`, imported enums, and
  indexed-access types into a flat prop list.
- Type mapping table: string-literal unions / enums → `@as` variants, events →
  `ReactEvent.*`, `ReactNode` → `React.element`, `CSSProperties` → `JsxDOM.style`,
  refs → `React.ref<Nullable.t<Dom.element>>`, `Record` → `Dict.t`, arrays, `Date`,
  and a `number` → `int`/`float` name heuristic.
- **Untagged (`@unboxed`) variants** for multi-type props (`string | number`,
  `string | string[]`, …) — type-safe and zero-cost, with the raw value reaching JS.
  No `%identity`, `@unwrap`, or `Obj.magic`.
- Human-review flagging: undiscriminable unions get a `string` placeholder, an inline
  `// ⚠️ REVIEW` comment, and a report entry — never an unsafe cast.
- Defect flagging: `unknown`/`any` props are reported as upstream type defects, never
  silently typed.
- `rescript-bindgen` — CLI for any typed React package (`--pkg`/`--file`/`--dir`),
  with version-pinned install of `--pkg name@version` into a scratch cache.
- `--report` flag → writes `_REPORT.md`: a component checklist (ready / loose /
  needs-review / broken) with the original TypeScript for each flagged prop.
- Library API (`extractComponent`, `extractModule`, `emit`, `report`) with TypeScript
  types in `types.d.ts`.
- `--compile` flag and a ReScript 12 sandbox to verify generated output builds.

### Verified
- Generates and compiles **71/71** components of
  `@juspay/blend-design-system@0.0.37-beta.4` on ReScript 12.
