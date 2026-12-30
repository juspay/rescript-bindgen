# TypeScript → ReScript mapping reference

> **The bible.** This is the canonical, executable contract for how
> `@juspay/rescript-bindgen` turns a TypeScript `.d.ts` into ReScript bindings.
> Every rule below is backed by a fixture in [`test/golden/cases/`](../test/golden/cases)
> whose committed output is diffed **and** compiled in CI. If you change a mapping,
> you change a row here, a fixture, and its golden — together. See [Maintenance](#maintenance).

## The contract (read this first)

**Goal: maximum ReScript fidelity.** `%identity` is not something to avoid — used inside an
opaque module it is a principled, zero-cost tool (the value passes straight through unchanged),
exactly as hand-written official bindings use it. Prefer fidelity over a `string` placeholder.
The **fidelity ladder**, best first:

1. an **exact** native ReScript type;
2. an [`@unboxed`](#unboxed-unions) untagged variant when members are runtime-discriminable;
3. an [**opaque-type module**](#opaque-module-unions) with zero-cost `%identity` views — forward
   `from*` constructors (concrete→opaque) and/or reverse `as*` accessors (opaque→concrete, e.g. the
   per-signature views of an overloaded function) — when `@unboxed` can't express it;
4. only then a `string` placeholder + a bucket flag (⚪ loose / 🔍 review / 🛑 broken).

The rules:

1. **No unsafe casts.** Never `Obj.magic`, `@unwrap`, or a *bare* `%identity`. The *only* permitted
   `%identity` is the zero-cost `external from*` constructor **or `as*` accessor** of an
   [opaque-type module](#opaque-module-unions), where the value genuinely passes through unchanged.
2. **Flag, don't fake.** If a type can't reach rung 1–3, emit a `string` placeholder with a comment
   and bucket it (⚪ loose / 🔍 review / 🛑 broken) — never a plausible-but-wrong type.
3. **Multi-type props** become an [`@unboxed`](#unboxed-unions) untagged variant when the members
   have distinct runtime tags (`typeof`/`Array.isArray`), else an [opaque module](#opaque-module-unions).
4. **`unknown` is an opaque value → `JSON.t`**, never a type variable (a type variable in
   callback position is unsound). A type variable `'a` is reserved for a genuine generic that
   round-trips. See [Generics](#generics--erased-generics).

The report buckets a prop by the *worst* imperfection in its **own** type tree. In module mode it
*also* looks THROUGH typeRefs into shared types (#133), but with a deliberate cap: a defect reached
only *through* a shared type elevates the carrying component to **🔍 review AT MOST, never 🛑
broken** — the prop's own surface binds; a shared type it references carries a flagged field a human
should check. A *direct* `any`/`unknown` on the prop still buckets 🛑 broken. The review row names
the owning type + field (`config.theme`). This keeps a flagship component off the "broken" list over
a leaf buried deep in a library type, while still pulling it out of "✅ use directly" so nothing
reads silently usable. A nested ⚪ loose field doesn't elevate at all (it doesn't change usability;
the shared type's own inline comment covers it). Fixture:
[`shared-defect-report`](../test/golden/cases/shared-defect-report).

| Bucket | Meaning | Emitted as |
|---|---|---|
| ✅ exact | maps precisely | the real ReScript type |
| ⚪ loose | a real but complex type widened | `string` + `// ⚪ loose — was …` |
| 🔍 review | a multi-type prop we refuse to bind unsafely, **or** a prop that binds but references a shared type with a flagged field (#133) | `string` + `// ⚠️ REVIEW` |
| 🛑 broken | the prop's OWN type resolved to `any` (untyped) | `string` + `// 🛑 BROKEN` |

---

## Primitives & opaque values
Fixtures: [`primitives`](../test/golden/cases/primitives), [`branded-types`](../test/golden/cases/branded-types)

| TypeScript | ReScript | Notes |
|---|---|---|
| `string` | `string` | |
| `number` | `int` *or* `float` | name heuristic: count-like names (`count`, `width`, `index`, `size`, `length`, `tabIndex`, …) → `int`; else `float` |
| `boolean` | `bool` | |
| `bigint` (and a `bigint` literal `123n`) | `bigint` | first-class ReScript 12 type (`Stdlib_BigInt`). A bigint literal folds into the `bigint` type (no `@as` for bigint literals). (#70) |
| branded primitive — `type UserId = string & {readonly __brand: "user"}` | `@unboxed type userId = UserId(string)` | the marker object is phantom; the runtime value remains a primitive. A single-constructor `@unboxed` wrapper is zero-cost while preserving nominal separation. Each alias keeps its own type, so branded strings and numbers cannot collapse into one fake marker record. A branded `number` payload uses `float`. Fixture: [`branded-types`](../test/golden/cases/branded-types). (#106) |
| open-literal idiom — `(string & {})` / `(number & {})` (the `& {}` autocomplete escape, with **no** marker prop) | `string` / `float` | semantically JUST the primitive — the `& {}` only stops TS widening the literal hints in an editor; it carries no data. Reduced at ALL depths (standalone, opaque-module union arm, record field), and both the raw intersection and its `DeepPartial`-projected apparent object (String/Number prototype). Distinct from a **branded** primitive (which has a marker prop → its own `@unboxed`) and untouched inside a **csstype** value union (already `string` via the `Globals` collapse). Prevents a bogus `{ ...JsxDOM.domProps }` bag (`hasHtml` used to misfire on String's lib.es prototype). In a MIXED union a redundant idiom arm is dropped: `string \| number \| (string & {})` → `stringOrNumber`. Fixture: [`open-string-idiom`](../test/golden/cases/open-string-idiom). (#210) |
| `keyof T` (an index type, incl. over a generic `T`) | `string` | a key is a string at runtime; keeps an array faithful — `(keyof T)[]` → `array<string>` instead of collapsing the whole prop to a flat `string`. Fixture: [`shape-collapse`](../test/golden/cases/shape-collapse). (#79) |
| `React.ComponentProps<'div'>` / `DetailedHTMLProps<HTMLAttributes<…>, …>` / `ComponentPropsWith(out)Ref` (all DOM attrs of an element) | `JsxDOM.domProps` | the DOM-attribute bag bindgen already uses for HTML-attr spreads — never a flagged `string`. Fixture: [`shape-collapse`](../test/golden/cases/shape-collapse). (#79) |
| `unknown` | `JSON.t` | opaque value you build/decode — **not** a defect, **not** a type variable |
| `any` | 🛑 `string` | genuinely untyped → flagged broken |
| `Date` | `Date.t` | |
| `T[]` / `Array<T>` | `array<…>` | element classified recursively |
| `[number, number]` / `[string, number]` (fixed-arity tuple) | `(float, float)` / `(string, float)` — a ReScript tuple; elements classified recursively (no prop name, so `number`→`float`). A variadic/rest tuple (`[number, ...string[]]`) or an optional-element tuple (`[number, number?]`) stays the flagged `string` fallback (ReScript tuples are fixed-arity with no optional slots). A **1-tuple** (`[T]` / `[T?]`) has no ReScript tuple form either, but IS faithfully an `array<T>` (a 0-or-1 sequence) — `[ReactNode?]` → `array<React.element>`, not `string`. Fixture: [`tuples`](../test/golden/cases/tuples) (`single`). (#65 B5, #83) |
| `[boolean] \| [boolean, boolean] \| [boolean, boolean, boolean]` (union of fixed tuples over ONE primitive — highcharts-react's `updateArgs`) | `array<bool>` — every arm is a runtime array of the same element, differing only in **length**, which ReScript can't express anyway. Was: fell through `unionNode` to a loose `string`, which can never carry the array. Same-primitive only — a mixed tuple union (`[string] \| [string, number]`) stays the flagged fallback. Fixture: [`module-object-and-tuple-union`](../test/golden/cases/module-object-and-tuple-union). (#98) |
| `typeof Highcharts` / `typeof import("…")` (a module/namespace OBJECT in value position — highcharts-react's `highcharts` prop) | an abstract **nominal type** in the `InstanceTypes` sink (`InstanceTypes.highchartsModule`), deduped per module symbol. The module object's hundreds of members are useless to model structurally, but the value must be **passable** — the consumer holds it via their own import binding and threads it through untouched. Was: opaque → loose `string`, forcing an `%identity` cast downstream. Fixture: [`module-object-and-tuple-union`](../test/golden/cases/module-object-and-tuple-union). (#98) |
| `Item[] & Array<Item & { nestedItems?: … }>` (intersection of array types) | `array<…>` of the **intersected element** — `isArrayType` is false for an intersection, so this is detected via the number-index type; otherwise it fell to a record built from the array's prototype methods (`{ ...JsxDOM.domProps }`, array wrapper lost — NestedSelectDrawer's `items`). Fixture: [`intersection-of-arrays`](../test/golden/cases/intersection-of-arrays). (#63 review) |
| `Preset[] \| RangeConfig[] \| RangeDefinition[] \| (Preset \| RangeConfig \| RangeDefinition)[]` (union of array types — DateRangePicker's `PresetsConfig`) | `array<«element union»>`. The distinct element types are collected (an enum arm re-grouped to its enum, **not** expanded to its literals), then bound by the usual union machinery — here multiple object shapes → an [opaque module](#opaque-module-unions) with one `from*` view each (`array<…PresetsConfig.t>`). Every arm shares the global `Array` symbol, so the same-generic-record union collapse (added for `BaseUIChangeEventDetails<R>`) wrongly matched and built a record from `Array`'s prototype methods (`{ ...JsxDOM.domProps }`, array shape lost). Closed by an `isBuiltinContainer` guard that excludes the WHOLE class of lib.es containers whose instantiations share one global symbol — `Array`, `Map`, `Set`, `Promise`, `WeakMap`, `WeakSet`, `Readonly*` (`Map<A> \| Map<B>` fell into the identical trap). It's narrower than `!isLibraryType` on purpose: that would also block `@types`/csstype records that legitimately collapse (regressed hono's `headerRecord`, react-markdown's `HastTypes.readonly`). A first-party record (`BaseUIChangeEventDetails<R>`) is no container, so its real collapse survives. Fixtures: [`union-of-arrays`](../test/golden/cases/union-of-arrays), [`union-of-maps`](../test/golden/cases/union-of-maps). (#65, #67, #68) |
| `Map<string, OnClick> \| Map<string, OnHover>` (union of non-array lib.es containers — `Map`/`Set`/`Promise`/…) | an [opaque module](#opaque-module-unions) with one construct-only `from*` view per arm — `Handlers.t` with `external fromMapOnClick: Map.t<string, string => unit> => t` / `fromMapOnHover: Map.t<string, string => bool> => t`. Each arm types cleanly alone (a single `Map<K,V>` → `Map.t<K,V>`), but the arms are runtime-indistinguishable (all `object`), so an `@unboxed` variant can't tell them apart and the union would drop to `string`. The opaque module is construct-only (build a typed `Map.t` and cast) — the SAME faithful treatment the union-of-arrays case gets. Arms are named by value/element type (`fromMap<Value>`) since the bare container name repeats. Fixture: [`union-of-maps`](../test/golden/cases/union-of-maps). (#68) |
| `(Preset \| RangeConfig \| RangeDefinition)[]` — the **single-array** form (what the union above reduces to when a library simplifies the type) | the SAME `array<…opaque module>` as the union-of-arrays form. The array branch detects an element union with ≥2 object/array arms and calls `opaqueUnion` on its distinct members directly — needed because the element's record arms are `type X = {…}` aliases (`__type` symbol) that `unionNode`'s `isStructured` gate rejects (else `string`). Named after the array's alias, so the single form and the union-of-arrays form yield an identical binding. Fixture: [`union-of-arrays`](../test/golden/cases/union-of-arrays) (`presetsSingle`). (#65 ↩) |
| `Rec \| Rec[]` — an object (incl. an **intersection** `A & {…}`) OR an array of it (TextInputV2's `dropdown`) | an [opaque module](#opaque-module-unions) with a `from<Rec>` (object) + `from<Rec>s` (array) view. An intersection arm has no own `getSymbol()`, so it was dropped from the union's structured arms → `string`; now counted by its properties. Fixture: [`shape-collapse`](../test/golden/cases/shape-collapse). (#79) |
| `Record<string, V>` | `Dict.t<…>` | `Record<string, unknown>` → `Dict.t<JSON.t>`; `Record<string, string>` → `Dict.t<string>` |
| **Record with a string index signature AND named props** — `CSSObject`: `{ [key: string]: bool\|number\|string; backgroundColor?: … }` | the named fields stay a **typed record** `type cssObjectHighcharts = {…}`, PLUS a `@set_index` setter `@set_index external cssObjectHighchartsSet: (cssObjectHighcharts, string, boolOrStringOrNumber) => unit = ""`. Consumers set an **un-named** key at a FLAT runtime position: `style->cssObjectHighchartsSet("zIndex", Num(100000.))` → `style["zIndex"] = 100000`. Keeps named typing (a plain `Dict.t` would drop the 25 named CSS fields) with **no unsafe cast** (`@set_index` is a first-class ReScript primitive, as used by `rescript-webapi` itself). Value type is the index sig's, `JSON.t` when imperfect. A PURE index object (no named props) still maps to `Dict.t` (row above). Fixture: [`index-signature-setter`](../test/golden/cases/index-signature-setter). (#119) |
| `Map<K, V>` / `ReadonlyMap` / `WeakMap` | `Map.t<k, v>` | detected on the resolved symbol, so a first-party alias (`type EventHandlerMap = Map<…>`) is caught too — never a `{...JsxDOM.domProps}` record ([`builtin-map-set`](../test/golden/cases/builtin-map-set)) |
| `Set<T>` / `ReadonlySet` / `WeakSet` | `Set.t<t>` | as above |

---

## String-literal unions & enums
Fixtures: [`string-enums`](../test/golden/cases/string-enums), [`literal-union-open`](../test/golden/cases/literal-union-open)

| TypeScript | ReScript |
|---|---|
| `'sm' \| 'md' \| 'lg'` | `type size = \| @as("sm") Sm \| @as("md") Md \| @as("lg") Lg` |
| `'a' \| 'A' \| 'm' \| 'M'` (case-only-distinct) | `\| @as("a") A \| @as("A") A2 \| @as("m") M \| @as("M") M2` — constructors that PascalCase to the same name get a numeric suffix (the `@as` keeps the real value). Fixture: [`enum-case-collision`](../test/golden/cases/enum-case-collision) |
| `'a' \| 'b' \| (string & {})` | a plain enum — the `string & {}` "open" escape is dropped (this is the `HTMLInputTypeAttribute` shape) |
| `'a' \| 'b' \| string` (plain `\| string` widening) | `@unboxed type <base>OrString = \| @as("a") A \| @as("b") B \| Custom(string)` — the literals as `@as` arms + a `Custom(string)` catch-all. Zero-cost, typo-safe on the known values, still accepts any other string. (TS collapses the union to bare `string`, so the literals are recovered from the **syntactic** node — component-prop level only for now.) |
| a **single** string literal — `_format: 'body'`, a brand `__brand: 'element'`, base-ui's `@as("type") type_: 'context-menu'` | a single-tag **polyvar**, `[#"body"]`. The tag's runtime value IS the bare string (compiler-verified: `{_format: #"body"}` emits `{_format: "body"}`), so this is exact and zero-cost where the previous flagged `string` both lost the value and accepted any string at all. A non-identifier value is quoted — `[#"context-menu"]`, `[#"2xl"]` — since `#context-menu` does not parse. **Enum members are excluded**: TS sets `StringLiteral` on `Size.Sm` too, and an enum member keeps its enum ref (same `EnumLike` trap the const-widening guards against — see [`enum-member-literal`](../test/golden/cases/enum-member-literal)). Also load-bearing for CORRECTNESS: as a flagged opaque the literal survived only as comment *text* while `typeSig` hashed the *kind*, so records differing solely in such a field deduped onto one entry. <br><br>**Three exclusions, each compiler-verified rather than assumed.** (a) An **all-digit** literal (`'2'`, `'0'`) falls back to the flagged `string`: ReScript compiles an all-digit tag to a JS **number** — `{v: #"2"}` emits `{v: 2}` — so a TS *string* literal would put a number on the wire silently. `'-1'`/`'1.5'` stay strings and so still narrow. (b) A **reserved word** (`'type'`, `'open'`, `'in'`, `'to'`, `'as'`) is **quoted**, not excluded: bare `[#type]` is a parse error that takes the whole file down, while `[#"type"]` compiles and emits `"type"`. (c) An **ambiguous slot of a collapsed overload set** keeps the flagged `string`. We bind only the first call signature, so any literal in a slot the overloads DISAGREE about is an artifact of that choice: narrowing a param there rejects code the library accepts (hono's `SetHeaders` first overload pins `name: 'Content-Type'`, making `c.header("X-Message", "Hello!")` inexpressible), and narrowing a return there claims a value the library will not produce (`header(~name="X-Foo")` typed `[#"set-content-type"]` while the runtime value is `"set-other"`, so a `switch` compiles away to an arm that can never match). `collapseAmbiguity` decides this **per slot** by comparing the source TEXT of each signature declaration's type nodes — syntactically, since resolving types in a gate perturbs ordering, and resolved-type *identity* is wrong for generics (each overload owns its own `T`, so hono's two `TextRespond` signatures look different while saying the same thing). `ctx.noPolyTag` then suppresses narrowing for that slot's whole SUBTREE, so a literal nested in a param's record field or inside the returned record is covered too, and it participates in the registry key — otherwise the memoized record would be built once at whichever site reached it first and the suppression would depend on visit order. Per slot and not per signature is load-bearing: hono's `c.body` overloads differ only in arity and return the identical `TypedResponse<T,U,'body'>`, which must keep `[#"body"]` or `body`/`text`/`json` re-fuse. Record-field positions and unambiguous slots are unaffected. <br><br>Fixture: [`generic-instantiation-distinct`](../test/golden/cases/generic-instantiation-distinct). (#177, #189 review) |
| real `enum` | same `@as` variant form |

Constructors are PascalCased from the literal (`"icon-only"` → `IconOnly`, `"2xl"` → `V2xl`). A
prop literally named `type` becomes `@as("type") ~type_` (reserved-word escaping). The open
`<base>OrString` form is named to match the `boolOrString` / `stringOrNumber` convention, leaving the
bare name free for a co-occurring **pure** (closed) enum of the same literals.

> **`(string & {})` vs `\| string` — both keep the literals, differently.** The branded `(string & {})`
> form preserves its literals at the type level (TS does *not* collapse it) → a **closed** enum. The
> plain `\| string` form *is* collapsed by TS to `string`, so the literals are recovered from the
> syntactic union node → an **open** `@unboxed` variant with a `Custom(string)` catch-all. Caveat: a
> `\| string` may be a *genuine* escape hatch or merely *loose typing* (only the literals actually work
> at runtime) — a runtime question the type-only tool can't answer, so the catch-all (a strict superset
> of `string`) is the safe default; humans tighten to a closed enum when the runtime confirms it.

---

## `@unboxed` unions
Fixture: [`unboxed-unions`](../test/golden/cases/unboxed-unions)

A union whose members have **distinct runtime types** becomes a zero-cost `@unboxed` untagged
variant (discriminated at runtime). **At most one member may be an object type.**

| TypeScript | ReScript |
|---|---|
| `string \| number` | `@unboxed type stringOrNumber = Str(string) \| Num(float)` |
| `string \| number \| bigint` (SingleSelectV2 `VirtualItemShape.key`) | `@unboxed type stringOrNumberOrBigInt = Str(string) \| Num(float) \| Big(bigint)` — `bigint` is its own JS `typeof` bucket, so it discriminates cleanly alongside string/number. Previously the unrecognized `bigint` arm bailed the whole `@unboxed` build and the union silently became bare `string` (dropping `number` too). `number \| bigint` → `numberOrBigInt`. Fixture: [`bigint`](../test/golden/cases/bigint). (#70) |
| `string \| string[]` | `@unboxed type stringOrStringArray = Str(string) \| StrArr(array<string>)` |
| `boolean \| 'indeterminate'` | `@unboxed type boolOrIndeterminate = Bool(bool) \| @as("indeterminate") Indeterminate` |
| `number \| ((i: number) => number)` | `@unboxed type itemHeight = Num(float) \| Fn(float => float)` |
| `boolean \| RefObject<HTMLElement> \| ((t) => bool)` (clean-return fn) | `@unboxed type toggleFocus = Bool(bool) \| Ref(React.ref<…>) \| Fn(bool => bool)` — bool/object/function are distinct runtime tags. An unmodellable fn PARAM is salvaged to a fresh type variable (`Fn('x => …)` — the hole the consumer must annotate; params flow library→consumer). A fn member whose RETURN can't be modelled (`=> boolean \| void \| HTMLElement`) keeps the honest ⚠️ REVIEW flag instead: a fake `=> string` inside a shared `@unboxed` would render unflagged and feed wrong values INTO the library. Fixture: [`ref-union-views`](../test/golden/cases/ref-union-views) |
| `string \| <opaque>[]` — an array whose ELEMENT can't be modelled (NOT a tagged tuple) | `@unboxed Str(string) \| Arr(array<JSON.t>)` — the array arm is KEPT and the opaque element typed honestly as `JSON.t` (never faked as `array<string>`, never dropped to a bare scalar). Fixture: [`string-opaque-array`](../test/golden/cases/string-opaque-array). (#72) |
| `string \| Array<(Array<Cmd> \| [Cmd, number] \| [Cmd, number, number] \| …)>` — a union whose arms are **tagged tuples** `[string-literal head, …number]` and/or `Array<literal>` (Highcharts `SVGAttributes.d` = `string \| SVGPathArray`) | `@unboxed Str(string) \| Arr(array<Seg.t>)` where `Seg` is an OPAQUE MODULE with one zero-cost `%identity` view per arm — `external fromTupleN: ((cmd, float, …)) => t` (named by **arity**, since tuples are anonymous) and `external fromCmds: array<cmd> => t` for the `Array<Cmd>` arm. Each arm keeps its EXACT flat shape (`(#M, 10., 20.)` → `["M",10,20]`); construct-only (the prop is supplied). The `(cmd, array<float>)` tuple form is NOT used — a ReScript tuple `(#M, [10.,20.])` is the NESTED `["M",[10,20]]`, mismatching the flat path data. Detection requires a **string-literal tuple head**, so a numeric tuple (`[number, number]`) is untouched. Such a union is a **provably-bounded leaf** (literals + numbers, no nested records), so it's classified even **past `MAX_DEPTH`** — the depth bound (which truncates UNBOUNDED record graphs) is bypassed *only* for this bounded shape, so the deep Highcharts `d` gets the real module, not a truncated `array<JSON.t>`. Fixture: [`svg-path-array`](../test/golden/cases/svg-path-array). (#72 rule 2) |
| **self-recursive** union — `type ClassValue = string \| number \| ClassValue[]` (clsx) | a SINGLE finite `@unboxed Str(string) \| Num(float) \| Arr(array<JSON.t>)` — the self-recursion guard terminates the cycle at first re-entry as `JSON.t` (so the self `ClassValue[]` arm is `array<JSON.t>`), instead of unrolling once per `MAX_DEPTH` into a nested monster. Fixture: [`recursive-union`](../test/golden/cases/recursive-union). (#72) |
| `CSSProperties \| ((state: S) => CSSProperties)` (base-ui's state-dependent style; also the checker-resolved `CSSProperties \| (CSSProperties & ((state: S) => CSSProperties))` form) | `@unboxed type sStyle = Style(JsxDOM.style) \| Fn(s => JsxDOM.style)` — an **intersection arm with a call signature counts as the function** (at runtime the value IS a function). Fixture: [`callable-intersection-union`](../test/golden/cases/callable-intersection-union) |
| `Record<string, V> \| Array<{ label, value: any }>` (Select's `items`) | `@unboxed type items<'a> = Dict(Dict.t<V>) \| ItemsConfigArr(array<itemsConfig<'a>>)` — a dict (object) and an array are runtime-distinct (`Array.isArray`). The element record's `value: any` becomes a generic `itemsConfig<'a>` threaded to the component — but **only** in a consumer-**SUPPLIED (input)** position (a prop, a method/constructor param). An `any` in a consumer-**RECEIVED (output)** position — a getter / method return (hono's `routes(): RouterRoute[]` whose `handler` returns `any`) — stays a flagged `string`, since an output-only `'a` unifies with anything (rule #4: a type var must round-trip). Also excluded: a plain record-field `any` (a state record consumed by `className`/`style`, per #31). Fixture: [`items-dict-array`](../test/golden/cases/items-dict-array). (#50) |

### Large `@unboxed` unions and the permanent naming contract (#190)

A structural `@unboxed` union with at most **4 runtime members** keeps the compact convention
(`stringOrNumber`, `v1OrV2OrV3OrV4`). More than 4 members follows the upstream alias when one exists;
anonymous/checker-synthetic unions keep their existing structural or path-derived convention — **unless
the enumerated name exceeds a length cap** (#200), in which case it degrades to a readable prefix + a
member-derived shape hash (`mozInitialOrInheritOrInitialOrRevertEtc<hash>`) so a csstype `Property.*`
mix (blend's `DeepPartial` token types) no longer produces a 2,000+ char name. The cap is dedup-stable
(the hash is a pure function of the members) and cosmetic (the emitted `@unboxed` type is unchanged);
small structural names are untouched. Fixture: [`unboxed-name-cap`](../test/golden/cases/unboxed-name-cap).
The threshold and rule are frozen public API;
they are not tuning knobs for later bindgen releases. If that alias is already another generated
declaration's public name, the union keeps its existing name rather than displacing the owner. Hono therefore emits:

```rescript
@unboxed type statusCode = @as(100) N100 | @as(101) N101 | /* … */ @as(511) N511
type v100OrV101OrV102OrV103OrV200Or/* … */OrV511OrV1 = statusCode
```

Generated signatures use `CommonTypes.statusCode`, while the exact former member-list name remains a
transparent alias, so existing consumer annotations continue to compile. See the
[`large-literal-union-names`](../test/golden/cases/large-literal-union-names) fixture.

For module/package generation, `.bindgen-manifest.json` is also an append-only public-name registry.
Its identity is source-based—declaration path plus qualified upstream symbol, generic arguments, or an
anonymous declaration/property path—and deliberately excludes TypeScript `type.id`, generated shape,
home-module heuristics, and record-vs-variant decisions. On every later run:

- the same upstream identity receives the exact previously assigned leaf name **and qualified type
  module**, even if its members or generated representation change;
- all prior names are emitted as aliases when a representation supports them;
- removed or moved/renamed upstream declarations become inactive tombstones instead of freeing names;
- a new identity that requests a reserved name takes a suffix; it never renumbers the existing type;
- a removed identity that reappears recovers its assignment;
- **but** a live entry forced to a counter suffix `<base>N` by a same-module inactive tombstone
  RECLAIMS the clean `<base>` when the tombstone is a **proven structural match** — the reservation
  protected nothing (same runtime shape) and only broke the clean path (#222). The tombstone's shape is
  recovered from the prior `.res` on disk (a tombstone is never emitted, and its signature is usually
  absent); the match normalises counter suffixes cluster-wide, compares `@as` payloads + field-name sets
  (never constructor identifiers, which are renamed on purpose), and tolerates ONLY the narrow
  `string`+degrade-flag → structured improvement direction — so a `{...JsxDOM.domProps}` bag or a
  genuinely different type keeps its suffix, with **no** forwarding alias. The shipped `<base>N` survives
  as a transparent `type <base>N = <base>` alias; reclaims/refusals appear in `--json-summary`
  (`nameReclaims`). Refusing is not a churn regression — the refused base is an upstream deletion.
- a tombstone is judged by **this run**, not the prior manifest's `active` flag (#232): a prior row that
  no entry of the current run carries is dead, even if it was `active:true` last run. So a **same-run
  declaration move** — `Step` re-homed from `stepper.types.d.ts` to `stepper.base.types.d.ts` but still
  re-exported, or a sibling inserted before an anonymous member (`members[8]` → `members[9]`) — reclaims
  the clean name (`step`, not `step2`) via the same structural proof, while the old body is still on disk.
  A moved type whose shape also changed keeps its suffix with no alias, as above.
- **lineage adoption** (#232): a live entry with no lock of its own adopts the dead row whose id equals its
  own modulo the declaring file and `members[N]` indices. Same file (only a sibling insertion shifted the
  index) → adopted outright, like any lock (the same declaration). Different file (a move) → adopted only
  on the structural proof, resolved to a fixpoint so a nested anonymous member (`Step.size` →
  `pkgStepSizeConfig`) keeps its old name even when a same-shape newcomer now names it first
  (`type pkgAaaPropsDimsConfig = pkgStepSizeConfig`). Never adopted: a row two live entries could claim, or a
  name a live row holds.
- the structural proof canonicalises every leaf by its **emitted spelling** (`boolean` → `bool`,
  `reactElement` → `React.element`, `style`, `date`, `domElement`, verbatim `raw`), and on a mismatch retries
  with each live ref spelled by its target's **locked** name — the spelling the prior body used for that same
  identity (#232).
- the prior body the proof reads is the leaf's **definition**. A former home's compat re-export
  (`type step = NewHome.step`) carries no shape, so it is used only when no module defines the leaf. Fields
  compare by **JS key** (`@as("&:hover") __hover` is `&:hover`), refs by their target's **final** name (not the
  temporary `__type7`), and a flagged `string` placeholder on both sides matches.
- **additive move**: an **anonymous** type (`path:…` identity) that moved file and only gained **optional**
  fields also keeps its name, if its row was `active` in the previous manifest. This is the one move adopted
  without the full proof: the public path is the same, and code written against the old record still compiles.
  A new required field, a removed or retyped field, or a named type gets the `N` suffix as above.

If two **genuinely-distinct** types still collapse onto one source anchor+projection — the anchor
couldn't separate them, as with blend's `DeepPartial<ComponentTokenType>` mapping `SEARCH_INPUT`'s and
`MODAL`'s `rangeDay` configs both to `ThemeProvider.rangeDay` — identity assignment **degrades** to a
stable shape-disambiguated id and warns on stderr, rather than aborting generation. (An earlier revision
threw here; a binding generator must never crash on valid input. The cost is that such a type's manifest
id is shape-tied — it can churn if its shape changes — not name-stable.) blend `0.0.38-beta.1` is pinned
in the benchmark as the regression lock for exactly this collision.

Two consequences of source-based identity worth knowing: (1) the **declaration file path** is part of
the identity, so an upstream refactor that MOVES a type to a different `.d.ts` is a new identity and
drops the old frozen name (the deliberate cost of keeping names stable across bindgen upgrades — the
primary goal); (2) the `@module` **scope** (`--from`) is part of each anchor ID, so several scopes'
assignments **co-exist** in one manifest — regenerating the same output dir under a different `--from`
adds a scope's rows alongside the others and never wipes them.

**Representation flips (record ⇄ opaque).** ReScript ties casing to representation: an opaque type is a
`module Name` (upper-case), every other kind is a lowercase `type name`. If an identity's representation
changes across bindgen versions, reusing the frozen name verbatim would emit uncompilable `module boundary`
/ `type Boundary`. Instead the canonical name is re-cased to the current representation, and the frozen name
is kept as a **case-aware compatibility shim** so existing annotations keep compiling:

```rescript
// record → opaque: canonical is the module; the old lowercase type name aliases its `.t`
module Boundary = { type t /* … */ }
type boundary = Boundary.t
// opaque → record: canonical is the record; the old module name re-exposes `.t`
type boundary = { /* … */ }
module Boundary = { type t = boundary }
```

The shim is retained in the manifest `aliases`, lands in the **frozen qualified module** (so `Home.old`
annotations still resolve), forwards any `.t` type parameters, and persists on later runs. A representation
change is warned on stderr, since a former opaque module's `from*`/`as*` constructors/accessors may not be
reproducible on the new shape. Executable contract: [`test/representation-flip.mjs`](../test/representation-flip.mjs).

**Cycle-forced module moves.** A dependency cycle between two home modules forces an SCC merge
(`LeftTypes` + `RightTypes` → `LeftSharedTypes`) — a circular module dependency is otherwise
uncompilable. Since the qualified module is public, each prior home is re-emitted as a **compatibility
module** that re-exports the moved types (`LeftTypes.res` → `type left = LeftSharedTypes.left`), and the
merged home is then pinned by the manifest lock so it never churns again. Every historical qualified
path keeps resolving. Prior homes accumulate in each row's `formerModules`. Executable contract:
[`test/module-move-compat.mjs`](../test/module-move-compat.mjs).

**Concrete former-home type equations (#241).** Plain enums repeat their final constructors. Records,
`@unboxed` variants and `@tag` variants use a type equation with a spread of the canonical type,
e.g. `type t = NewTypes.t = {...NewTypes.t}` or `@unboxed type u = NewTypes.u = | ...NewTypes.u`.
This preserves nominal identity, field/constructor access and runtime attributes without duplicating the
canonical declaration. If a new concrete equation would introduce a colliding label or constructor, or
inherited record labels cannot be checked against another record, retain the abstract compatibility alias.
Generic payload variants also retain abstract aliases because ReScript 12 does not allow
type parameters in variant spreads; generic record spreads remain supported.
Existing enum and module aliases and the module-cycle guard retain their behavior.

The `+ SharedTypes` naming strips an **existing** `SharedTypes` suffix before re-appending, so when the
locked merged home is itself the largest member of a later, grown SCC it stays `HighchartsSharedTypes`
rather than compounding to `HighchartsSharedSharedTypes` (the #35 rule applied to its own prior output
under #190 locking). Cold runs never hit this (the largest member is a real `*Types` type there). Two
bounded edges remain: (a) if the SCC later absorbs a domain *larger* than the locked merged home, the
merged module renames to that larger member's `*SharedTypes` (one rename, then stable; the compat
re-export keeps old qualified paths resolving) — preferring the incumbent locked home regardless of size
is a possible follow-up; (b) a manifest that already locked a doubled `…SharedSharedTypes` from a prior
buggy run keeps that name (the #190 freeze treats any public-name rename as a break) — heal it by editing
that row's `module` by hand if desired. (#220)

When the *previous* generation predates the #190 registry (bindgen ≤ 1.4.0-beta.1) or was cold, it has no
`publicTypes` to read former homes from — so a home move across that boundary is recovered by scanning the
prior shared `*Types.res` output **on disk** (snapshotted before `--clean` deletes it): a shared type
whose leaf name is *unique* there and now homes elsewhere gets its former-home re-export, then recorded in
the manifest (identity-based thereafter). Scoped to `*Types.res` and uniqueness-gated so a per-component
`props` leaf never mis-attributes. (#221)

A **brand-new** type homed in a former home revives it. If the merged module references that newcomer,
the former home's compat re-exports (`type x = Merged.x`) would close a module cycle and must be skipped,
which would remove every `FormerHome.x` path on a purely additive upstream change (blend 0.0.39-beta.1
added `RenderDayConfig` to DateRangePicker; 28 `DateRangePickerTypes.*` paths vanished). Instead the
modules are re-planned: the former home's **newcomers**, which have no shipped path yet, are homed into the
module its old identities moved to, so the former home stays a pure compat file. This happens only when the
cycle would really form, only when nothing shipped lives in the former home, and only to a unique successor;
the lock pins the newcomers there on the next run. If shipped types cause such a cycle, nothing can move.
Every removed `Module.name` is then listed on stderr and in `--json-summary` `removedPublicPaths` (always
emitted, so CI can gate on it being empty). (#235)

Keep the manifest with generated bindings (and version-control it when the bindings are versioned).
Legacy manifests containing only `files` bootstrap this registry on their first run. `--clean` does not
delete it. An upstream declaration rename/move is a new identity and removal is recorded, but a bindgen
upgrade alone is never permission to rename an existing identity. The multi-run executable contract is
[`test/public-name-stability.mjs`](../test/public-name-stability.mjs).

These synthesized variants are de-duplicated into `CommonTypes.res` (module mode) — **by
structure, not by name**: two components sharing a prop name (`style`) but differing in
payload (per-component state records) get two distinct types. A function-bearing union over
exactly one record/enum is named after that dep (`accordionRootState` + `style` →
`accordionRootStyle`); other function-bearing unions keep the prop name.

---

## React-valued & DOM-valued props
Fixture: [`react-dom`](../test/golden/cases/react-dom)

| TypeScript | ReScript | Notes |
|---|---|---|
| `ReactNode` / `ReactElement` / `JSX.Element` | `React.element` | |
| `ReactNode \| ReactNode[]` | `React.element` | React nodes already cover lists/strings |
| `ReactElement \| ((props, state) => ReactElement)` (a `render` prop) | `React.element` (common case unchanged: `render={<Foo/>}`) **+ a zero-cost `renderFn` `%identity` wrapper** in the component module for the function form — `render={renderFn((props, state) => …)}` — typed with the signature's **exact** extracted types (e.g. `(PositionerSharedTypes.htmlProps, RootSharedTypes.accordionRootState) => React.element`); imperfect params salvage to type variables, an imperfect return drops the wrapper (note-only). An `@unboxed Element \| Fn` cannot compile: `React.element` is abstract, and untagged variants need each payload's runtime shape statically known. Fixture: [`fidelity-polish`](../test/golden/cases/fidelity-polish). (#34/#46) |
| `number \| null` value prop (e.g. controlled `value`) | `Nullable.t<float>` — passing `null` (controlled-clear) is distinct from omitting; recovered from the **syntactic** node (strictNullChecks is off), value-position primitives only. (#34) |
| `ComponentType<P>` / `FC<P>` / `FunctionComponent<P>` / `ComponentClass<P>` | `React.component<p>` | `P` becomes a generated props record; only when `P` classifies cleanly |
| `Element` | `Dom.element` | a real DOM node (refs, portal targets) |
| `Node` | `Dom.node` | broader than Element (covers DocumentFragment/Text/…) |
| `HTMLDivElement`, `HTMLInputElement`, … | `Dom.htmlDivElement`, … | specific DOM elements, no dependency |
| `RefObject<T>` / `Ref<T>` / `MutableRefObject<T>` | `React.ref<Nullable.t<Dom.element>>` | configurable via `refType` |
| `Ref<HTMLInputElement>` (concrete element arg) | position-dependent (#34, #98): in **component-prop position** → the generic `React.ref<Nullable.t<Dom.element>>` — the consumer must CREATE the ref, and ReScript JSX can only produce the generic one (`ReactDOM.Ref.domRef`), so an element-specific ref prop forced an `%identity` widening in every consumer; reads of the node don't need the specific element type. In **nested positions** (record fields, callback params — the read side) → `React.ref<Nullable.t<Dom.htmlInputElement>>` for specificity (a `HTMLElement \| null` arg strips null); falls back to `Dom.element`. |
| `Element \| DocumentFragment` (all DOM nodes) | `Dom.element` **+ note** | collapses to one node type; an `// ⓘ` note records that DocumentFragment isn't covered |
| `ShadowRoot` | `Dom.shadowRoot` | base-ui portal `container` targets |
| `HTMLElement \| ShadowRoot \| RefObject<…>` (multi-object union) | opaque module with **`from*` views** — `Container.fromHTMLElement / fromShadowRoot / fromRefObject` | objects can't be `@unboxed`-discriminated; views are zero-cost. Fixture: [`ref-union-views`](../test/golden/cases/ref-union-views) |
| `Intl.LocalesArgument` | `string` **+ note** | a BCP-47 tag (`"en-US"`) is the 99% case; `Intl.Locale` objects not modelled |

> `Dom.element` vs `Dom.node`: `Element ⊂ Node`. We use `Dom.element` (ergonomic, no `asNode` cast)
> and note the rare loss; an opaque module is *not* used here because a single native type fits — see
> [opaque modules](#opaque-module-unions) for when no single type fits.

---

## Events & callbacks
Fixtures: [`events-callbacks`](../test/golden/cases/events-callbacks), [`overload-intersection`](../test/golden/cases/overload-intersection)

| TypeScript | ReScript |
|---|---|
| `(e: MouseEvent) => void` (inline) | `ReactEvent.Mouse.t => unit` |
| `(e: ChangeEvent<T>) => void` (inline) | `ReactEvent.Form.t => unit` |
| `ChangeEventHandler<T>` (alias) | `ReactEvent.Form.t => unit` |
| `KeyboardEventHandler<T>` (alias) | `ReactEvent.Keyboard.t => unit` |
| a React event TYPE in any position — `createStubAnchorClickEvent(): React.MouseEvent<…>` (return), or a field/param | `ReactEvent.Mouse.t` (etc.) — the same name→`ReactEvent.*.t` map, now reached from general `classify()`, not only `on*` handlers. Gated to `@types/react` decls, so a **DOM** `MouseEvent` (lib.dom) still maps to `Dom.event`. Fixture: [`fn-exports`](../test/golden/cases/fn-exports) (`makeClick`). (#83) |
| `(value: string, index: number) => void` | `(string, int) => unit` |
| `(e: Error) => void` (the global `Error`, lib.es) | `JsError.t => unit` — mapped to the stdlib JS-error type rather than degrading to a bare/unflagged `string` (in a shared record an `Error` param can't salvage to a component type variable). Guarded on a lib.es declaration so a package's own `Error` interface is unaffected. (#63 validation) |
| `() => void \| Promise<void>` | `unit => 'a` — polymorphic return covers sync **and** async |
| `(item: Unmodellable, label: string) => void` (callback PARAM can't be typed, return is clean) | `('a, string) => unit` **+ ⓘ note** — the bad param becomes a type variable (consumer RECEIVES it, so a hole they annotate is honest) instead of dropping the whole prop to `string`. A callback with an unmodellable **return** is NOT salvaged (a fake return feeds wrong values into the library) and stays flagged. Fixture: [`callback-param-salvage`](../test/golden/cases/callback-param-salvage). (#30 I-1a) |
| `(reason?: boolean \| string) => void` (**optional** param) | `option<boolOrString> => unit` — an optional param becomes `option<…>` (`None` = omitted), never a required arg. |
| `(item: string \| null) => void` (callback PARAM `\| null`) / `(row) => Row \| null` (single-typed nullable RETURN) | `Nullable.t<string> => unit` / `row => Nullable.t<row>` — `\| null` on a callback boundary is kept (recovered from the syntactic node, strictNullChecks-off strips it): a param the library passes must let the consumer handle null, and a single-typed nullable return (collapsed from a union) the consumer must be able to produce. Fixture: [`callback-nullable`](../test/golden/cases/callback-nullable). (#63 validation) |
| `children: string \| number` (own, narrowing an inherited `children?: ReactNode`) | `~children: CommonTypes.stringOrNumber` — the merge resolves to `ReactNode & (string \| number)`, which TS distributes to `string \| number \| (ReactElement & string) \| …`; the `<reactType> & <primitive>` parts are uninhabitable distribution artifacts, so the real (narrowed) type `string \| number` wins over the lossy `React.element`. A genuine `children?: ReactNode` (a plain `ReactElement` part) stays `React.element`. Fixture: [`narrowed-children`](../test/golden/cases/narrowed-children). (#64) |
| `((reason?: …) => void) & ((e: MouseEvent) => void)` (overload = intersection of call sigs, or a multi-call-signature interface) | an **opaque module with one zero-cost `%identity` accessor per signature** — `module CloseToastFunc = { type t; external asReason: t => (option<boolOrString> => unit) = "%identity"; external asMouse: t => (ReactEvent.Mouse.t => unit) = "%identity" }`; the prop is typed `…CloseToastFunc.t` with an `ⓘ` note. **No overload is dropped.** Falls back to 🔍 review only if a signature has an untypeable param. See [`overload-intersection`](../test/golden/cases/overload-intersection). |
| `onClick?: (event?: React.MouseEvent) => void` merged with an inherited `MouseEventHandler` (Button) | a plain callback `option<ReactEvent.Mouse.t> => unit`, **not** an opaque overload module — a multi-call-signature type that is really one FIRST-PARTY signature plus an inherited one (or one declaration's optional-param expansion) is not a genuine overload. The first-party signature wins; a genuine overload (≥2 separate first-party declarations) still uses the views module above. (#65 B4) |
| `interface Translator { (key: string): string; locale: string; setLocale(l: string): void }` (**callable-with-properties** — i18next's `t`, framer-motion's `motion`, axios instances) | an **opaque module**: `module Translator = { type t; external asFn: t => (string => string) = "%identity"; @get external locale: t => string = "locale"; @send external setLocale: (t, string) => unit = "setLocale" }`. The `asFn` view is the sanctioned zero-cost `as*` accessor; `@get`/`@send` are runtime-real property reads/method calls. Previously the object side was **silently dropped** (bound as a bare `string => string`). An EXPORTED value of such a type binds as `external t: …Translator.t = "t"` (not a flattened function). A carried property that can't be typed is dropped from the module but **named in the ⚠️ note** — flagged, never faked. A self-returning method (axios' `create(): Client`) resolves to `t` through the registry. Function+namespace merges (clsx's `export=` shape) are NOT callable-with-properties — the namespace members emit separately and the root stays a plain function. Fixture: [`callable-with-properties`](../test/golden/cases/callable-with-properties). (#103) |
| **bare, untyped `Function`** (the global `Function` — 0 call signatures; Highcharts `proj4`, `pointDescriptionFormatter`, `complete`/`step`) | `JsFn.t` — a reference to the shared hand-authored **`JsFn`** opaque module (`type t`; `external fromFn0/1/2/3: (…args) => 'r) => t = "%identity"` + matching `asFn0/1/2/3` readers). There is no signature to type, but a `Function` IS a callable runtime leaf: the consumer wraps their own function at the matching arity (`JsFn.fromFn2(myCb)`) — honest, zero-cost, and **non-imperfect**, versus the old flagged `string` that could carry nothing. Emitted once per package (like `HtmlAttrs.res`) only when referenced. Module mode only. Fixture: [`bare-function`](../test/golden/cases/bare-function). (#120) |
| `boolean \| Config` where `Config` is a named record that *transitively contains* a bare `Function` (Highcharts `animation?: boolean \| AnimationOptionsObject`) | `@unboxed Bool(bool) \| Config(config)` — a discriminable variant (boolean vs object are distinct runtime tags). Previously the whole union collapsed to `string`: the bare `Function` inside `Config` made `Config` fail the past-`MAX_DEPTH` bounded-materialization check, so the union never re-formed. Binding `Function` to `JsFn.t` (a bounded, non-imperfect leaf) lets `Config` materialize. A `string \| Function` arm is NOT given an `@unboxed` member (its `JsFn.t` payload is abstract, so an untagged variant can't discriminate it — same limit as `React.element`, #46); such a union stays a loose `string`. Fixture: [`bool-config-union`](../test/golden/cases/bool-config-union). (#120) |

Both forms work: an **inline** event param maps by the event's **name** (`MouseEvent`→`ReactEvent.Mouse.t`,
`ChangeEvent`→`ReactEvent.Form.t`, `KeyboardEvent`→`ReactEvent.Keyboard.t`, …); a `*EventHandler<T>`
**alias** maps by the alias name (`ChangeEventHandler`, `MouseEventHandler`, `KeyboardEventHandler`, …).

### Event values & distributed eventDetails records
Fixture: [`dom-event-union`](../test/golden/cases/dom-event-union)

| TypeScript | ReScript |
|---|---|
| `event: FocusEvent` (a DOM event as a VALUE, lib.dom-declared) | `Dom.event` — the built-in supertype |
| `event: InputEvent \| FocusEvent \| … \| Event` (base-ui's distributed `ReasonToEvent<R>`) | `Dom.event` — every member is `typeof "object"`, so `@unboxed` could never discriminate; one such field used to poison its whole record/callback into a `string` placeholder |
| `BaseUIChangeEventDetails<'a' \| 'b' \| …>` (a union of instantiations of the SAME generic record) | **one record** over the union's apparent members — `reason` becomes the literal-union variant, `event` becomes `Dom.event`, `cancel: unit => unit` — so `onValueChange: (float, …changeEventDetails) => unit` instead of a loose `string` |
| `{a; b: string} \| {a; b: number}` — a union of ANONYMOUS object literals with an IDENTICAL key set (`useSkeletonBase`'s return) | **one merged record** over the arms (each field unioned across arms). Each anonymous `{…}` has its own `__type` symbol (so the same-generic-record collapse above misses them) and `isStructured` rejects `__type` objects, so it used to fall to `string`. Narrow gate (all anonymous objects + identical keys) so a mixed `number \| Partial<{…}>` is unaffected. Fixture: [`fn-exports`](../test/golden/cases/fn-exports) (`useThing`). (#83) |

---

## ARIA / role attributes
Fixture: [`aria`](../test/golden/cases/aria)

A **numeric** TS enum (`enum Orientation { vertical = 0, horizontal = 1 }`) or numeric literal
union emits **unquoted** `@as(0)` / `@as(1)` — the int runtime value. A string tag (`@as("0")`)
would silently mismatch the library at runtime (it compares against the number `0`). String-literal
members stay quoted (`@as("sm")`). Fixture: [`numeric-enum`](../test/golden/cases/numeric-enum). (#63)

ARIA props map to their exact `JsxDOM` types verbatim, bypassing the generic union logic:

| TypeScript | ReScript |
|---|---|
| `aria-checked: boolean \| 'false' \| 'mixed' \| 'true'` | `[#"true" \| #"false" \| #mixed]` |
| `aria-disabled: boolean` | `bool` |
| `aria-level: number` | `int` |
| `role: string` | `string` |

The prop name is camelCased with the original kept: `@as("aria-checked") ~ariaChecked`.

---

## Components extending HTML attributes (record-props + `HtmlAttrs.res`)
Fixtures: [`html-attrs-component`](../test/golden/cases/html-attrs-component), [`html-attrs-omit`](../test/golden/cases/html-attrs-omit), [`html-attrs-collision`](../test/golden/cases/html-attrs-collision), [`html-attrs-no-match`](../test/golden/cases/html-attrs-no-match), [`shared-base-records`](../test/golden/cases/shared-base-records)

A **symbol-keyed prop** (`[kSecret]?: string`, #109.3) surfaces as TypeScript's mangled internal name
(`__@kSecret@69`) — a JSX attribute that can't exist at runtime. It is skipped (never emitted as a
broken `@as("__@…")` binding), with an ⓘ note above `make` listing the skipped names so the surface
is known-incomplete rather than silently missing. Fixture: [`coverage-papercuts`](../test/golden/cases/coverage-papercuts).

A component whose props intersect (or whose interface `extends`) a React attribute
interface — `ButtonHTMLAttributes<T>`, `InputHTMLAttributes<T>`, any `*HTMLAttributes`,
optionally wrapped in `Omit<…, K>` / `Partial<…>` — does NOT inline the attribute
surface as labeled args. It emits the **record-props form** with one shared spread.
Detection is **transitive** (#130): the attrs interface may arrive through package-local
aliases and nested `Omit<>` wrappers (blend's `Omit<BlockProps, 'children'>` where
`BlockProps = StyledBlockProps & Omit<React.HTMLAttributes<HTMLElement>, 'as'|'color'> & {…}`)
— omit keys compose across every layer, and interface heritage recurses through
package-local bases (a `React.` qualifier on the heritage name is stripped):

| TypeScript | ReScript |
|---|---|
| `OwnProps & ButtonHTMLAttributes<HTMLButtonElement>` | `type props = { ...HtmlAttrs.buttonHTMLAttributes, <own fields> }` + `external make: React.component<props>` |
| `OwnProps & Omit<ButtonHTMLAttributes<…>, 'style' \| 'className'>` | spread of a **narrowed variant** `HtmlAttrs.buttonHTMLAttributesOmitClassNameStyle` — only the hierarchy slice containing the removed keys is re-materialized; aria + events stay shared. Variants are deduped by removed-set. |
| own prop colliding with a chain field (e.g. own `onClick: (v, i) => void`) | the own prop WINS with its own mapping; the base spread is narrowed (`…OmitOnClick`) so a duplicate-field compile error is impossible |
| `Base & Omit<BlockProps, 'children'>` — the attrs interface nested INSIDE `BlockProps`, behind a second `Omit` | the leaf is still found; the slice composes ALL layers' keys: `...HtmlAttrs.htmlAttributesOmitChildrenColor` (#130) |
| `& SVGAttributes<…>` / `& AllHTMLAttributes<…>` / non-literal `Omit` keys / generic component / `--file`/`--stdout` mode | no shared `HtmlAttrs` spread — the record-props form with the fields **inline** (#155: record-props is the only output form; these cases just skip the spread) |

**Record-props is THE output form (#155):** EVERY component with ≥1 prop emits
`type props = { <fields> }` + `external make: React.component<props>` — not just HTML-attrs /
shared-base ones, and with **no flag** (one output form only; a second mode would double the test
surface and force every consumer script to carry an option). The two forms are behaviorally identical
for JSX (v4 lowers to make/props either way); the nameable `props` type is what enables a thin
**wrapper component** that spreads all props through and overrides one (`type props = Lib.Item.props`
… `{...props, onClick: mine}` — the motivating pattern, verified to compile). Requiredness and the
`⚪`/`⚠️`/`🛑` flags carry over unchanged (`propLine` renders both forms); reserved-word props keep
their `@as("type") type_` mapping; a generic prop parameterizes the record (`type props<'a>`). A
props-less component is already skipped as `no-props` upstream, so no empty record can emit.
`--record-props` is still accepted as a no-op for scripts that adopted it during the preview.
Fixture: [`record-props`](../test/golden/cases/record-props). (#155)

**Shared-base props records (#82).** A PURE package-local NAMED intersection part — an
alias/interface none of whose fields is vendor-declared (blend's `StyledBlockProps`, the
~95-field Block CSS surface; `BaseSkeletonProps`) — becomes ONE shared record in `*Types.res`,
spread by every consumer instead of being inlined per component:

```rescript
type props = {
  ...HtmlAttrs.htmlAttributesOmitChildrenColor,
  ...BlendTypes.baseSkeletonProps,
  ...BlendTypes.styledBlockProps,
  size?: skeletonSize,   // only genuinely own props stay inline
}
```

TypeScript dissolves nested intersections, so an intermediate alias (`StyledBlockProps`)
is recovered from the alias declaration's SYNTAX. A base spreads only when provably
collision-free (ReScript record spreads hard-error on duplicate labels): every base field's
flattened prop must resolve to the base's own property declarations — an `Omit<>` wrapper's
mapped symbols keep the original declarations, while a component-level redeclaration breaks
the containment and that base falls back to today's inline flattening (a shadowed base is
never a compile error). React/vendor wrapper types (`RefAttributes`, styled-components'
`ExecutionProps`, …) never spread — on real packages they're vendor-declared; the name-set
keeps self-contained fixtures behaving identically. A component whose props are ONE named
alias (no intersection) keeps the legacy inline form — a spread-only `props` would add
indirection with no dedup win.

`HtmlAttrs.res` is written once per run (manifest-tracked) and models React's hierarchy
with record type spread, generated from the **exact-pinned `@types/react` dependency**
(see `src/html-attrs-data.mjs` header for the pin):

```
ariaAttributes (53)   domAttributes (~190 events incl. capture)
        └────────┬─────────┘
          htmlAttributes (+55 globals)
                 │
  per-element leaves: buttonHTMLAttributes, inputHTMLAttributes, …
```

JSX call sites are unchanged (JSX v4 lowers to the `make`/`props` pair):
`<Button text="hi" disabled=true ariaLabel="x" />` and `<Button {...base} text="y" />`
both type-check. Non-JSX direct `Module.make(...)` calls change shape — that is the
consumer-visible difference.

**Regeneration contract:** new web-platform attributes arrive by bumping the
`@types/react` pin → `npm run gen:attrs` → reviewing the `src/html-attrs-data.mjs` and
golden diffs. `--no-html-attrs` restores the legacy inlined output wholesale.

---

## Discriminated-union props (`Base & (A | B | C)`)
Fixture: [`discriminated-union-props`](../test/golden/cases/discriminated-union-props)

A component whose props are a base intersected with a union of variant shapes —
`{ maxWidth?, … } & (DefaultCardProps | AlignedCardProps | CustomCardProps)` — distributes to
`(Base&A) | (Base&B) | (Base&C)`. TS's `getPropertiesOfType` on that union returns only the props
common to **every** arm (the base + any shared discriminant), so variant-specific props were
silently dropped — `Card` kept only `maxWidth`/`variant` and could render nothing.

The binding gathers the arm-specific props too: the union's common props keep their correctly-merged
types (e.g. the `variant` discriminant becomes one enum over all arms), and each prop that isn't in
**every** arm is added as **optional** (it applies only to its variant; ReScript can't express the
discriminated dependency in one labelled-arg signature, so flatten-optional is the faithful,
compilable default — `~alignment` and `~children`, required within their arm, surface as optional). (#63 C2)

### A nested discriminated union is a `@tag` variant (#167)

For a discriminated-union **type** (not a component's props) the binding is the **lossless** one — a
`@tag(<field>)` variant with one inline-record branch per arm, so every branch keeps its **own required
fields**. `Bezier` cannot be constructed without its curve, which is exactly what the flattened record
below has to give up:

```rescript
@tag("transitionType")
type rowAnimationConfig =
  | @as("bezier") Bezier({enterDuration: float, enterOffset: float, duration: float, bezier: (float, float, float, float)})
  | @as("spring") Spring({enterDuration: float, enterOffset: float, stiffness: float, damping: float, mass: float})
```

Build with `Bezier({…})`; `@tag` auto-fills the discriminant with the **real literal** (`@as("bezier")`,
never the constructor name). The runtime value is a **flat object carrying the tag** —
`{transitionType: "bezier", enterDuration: 300, …}` — so it is exactly what the library expects, at zero
cost, and reads compile to `c.transitionType === "bezier"`. Verified against the compiler; the variant
also works as a record **field** and inside a `type rec … and …` group.

Requirements, all of which fall back to the flattened record below (complete, just without per-arm
requiredness) rather than emitting something wrong:

| Requirement | Why |
|---|---|
| a **clean string discriminant** — a prop in every arm, one *distinct* string literal each, read **syntactically** from the declaration | resolving it through the checker reorders unrelated output (bisected: it shifted record fields, enum members and polyvar tags across blend's 3300 shared types). A discriminant behind an alias (`type Kind = "bezier"`) is therefore not matched |
| arms whose **member sets differ** (name + optionality) | identical-member-set arms — `BaseUIChangeEventDetails<R>` over a 10-literal `R`, base-ui's whole change-event family (#30) — already collapse **losslessly** into one record with an enum discriminant; 10 branches with identical payloads would be pure duplication and would force a pattern match to read an always-present field |
| **≤ `TAG_VARIANT_MAX_ARMS` (12)** arms | Highcharts' `SeriesOptionsType` has **118**; that variant would be unreadable, and the speculative build alone reordered members across 5 blend files |
| every branch field **concretely typed** — no free type var, no `⚪`/`⚠️`/`🛑` imperfection | an inline record can't declare a type parameter ("Unbound type parameter"), and a flag can't be rendered in inline-record position — dropping it would break *flag, don't fake* |
| no arm carrying **inherited DOM attrs** | the flattened record spreads `...JsxDOM.domProps` for those; an inline record admits no spread |

The branch build is **sandboxed** (the #39/#33 snapshot/rollback): `classify` mints records, enums and
opaque modules as it resolves, so a bail after that would strand them — measured as +50 orphan types in
blend before the rollback was added. The sandbox covers **both** modes — shared registry and the
single-file (`--file`) local registries.

**Self-referential unions emit the recursive variant (#170).** The ordinary tree/menu/AST shape —
`MenuEntry = Item | Submenu({entries: MenuEntry[]})` — registers its entry **before** building
branches (the same in-progress guard records carry), so the self-reference resolves to the entry and
the output is the faithful `type rec`:

```rescript
@tag("type")
type rec menuEntry =
  | @as("item") Item({label: string})
  | @as("submenu") Submenu({label: string, entries: array<menuEntry>})
```

In `1.4.0-beta.0` this shape instead recursed unboundedly (build-before-register had no guard):
stack overflow, and the component was **silently dropped** from the output — strictly worse than
1.3.0's flagged placeholder. A bail after early registration un-registers the entry via the same
rollback, and the union falls to the record collapse, whose own early registration handles the cycle.
A depth seatbelt (`depth > MAX_DEPTH` → record collapse) guarantees no path through the variant
builder can ever be unbounded again. Fixture: `TreeNode` in
[`union-arm-record-fields`](../test/golden/cases/union-arm-record-fields); the single-file path is
locked in `test/smoke.mjs`.

**Also in ARRAY-ELEMENT position (#169).** A multi-object element union (`FlatRow[]`) goes straight to the
opaque-views module without passing through the union classifier, so it gets its own hook. The variant is
strictly stronger there: the views module preserves per-arm requiredness, but **reading** one is an
unchecked `%identity` cast — the consumer must already know which arm they hold, and calling the wrong
`as*` is undefined behaviour with no runtime check. A `@tag` variant is exhaustively matchable and
compiler-verified. On blend, `MenuV2FlatRow` went from 6 `%identity` externals to:

```rescript
@tag("type")
type menuV2FlatRow =
  | @as("label") Label({id: string, label: string})
  | @as("separator") Separator({id: string})
  | @as("item") Item({id: string, item: menuV2ItemType, groupId: float, itemIndex: float})
```

— which also retired three `⚪ loose` fields: each per-arm record had carried
`@as("type") type_: string  // ⚪ loose — was "label"`, and as the tag it needs no field at all.

**Still opt-in for a component's own props.** `CardProps` (14 arm-specific fields over 3 variants) and
`SelectItemV2Props` keep the flattened form unless `--variant-props` is passed, because a props variant
changes how the component is *rendered* (`React.createElement(make, Aligned({…}))` instead of JSX) — a
much larger consumer change than constructing a value. Nested types and array elements have no such
call-site implication, so they take the variant by default.

**The flattened record is the fallback.** Fixture:
[`union-arm-record-fields`](../test/golden/cases/union-arm-record-fields). `Base & (A | B)` at a
record-field / prop *type* position (blend's `DataTable.RowAnimationConfig`) reaches the record builder
as the distributed **union**, because the arms all share the base's symbol and the same-generic-record
collapse (#30/#68) fires. `getProperties()` on a union yields only the common props, so until #167 the
builder kept `enterDuration`/`enterOffset`/`transitionType` and **silently dropped**
`duration`/`bezier`/`stiffness`/`damping`/`mass` — with no report bucket and no flag, letting a consumer
construct `{transitionType: "bezier"}` with no curve and crash inside the library
(juspay/blend-rescript#134). The record now carries every arm's fields, arm-specific ones **optional**:

```rescript
type rowAnimationConfig = {
  enterDuration: float,
  enterOffset: float,
  transitionType: dataTableRowAnimationConfigTransitionType,  // common: merged into one enum
  duration?: float, bezier?: (float, float, float, float),    // "bezier" arm only
  stiffness?: float, damping?: float, mass?: float,           // "spring" arm only
}
```

A field present in *some* arms but not all (a 3-arm union's shared-by-two field) is arm-specific too, so
it is optional as well — and when those arms declare it at **different types** it is typed as the
**union of its arm types**, never the first arm's alone. Taking arm 1 would emit a confident,
plainly-wrong type for the others: react-day-picker's `selected` is `Date` in the single arm, `Date[]` in
the multi arm and `DateRange` in the range arm, so first-wins would claim `Date.t` for all three. Unioning
hands it to the normal union machinery, which resolves it exactly (`@unboxed stringOrStringArray`, or the
existing `CjsDayPickerContextSelect` views module) or flags it — never a plausible-but-wrong type.

**Function arms are the exception — they are flagged, not unioned.** TS resolves a call on a union of
signatures by *intersecting* their parameters, so unioning react-day-picker's per-mode `onSelect`
(`(d: Date) => void` / `(d: Date[]) => void` / `(r: DateRange) => void`) synthesises a first parameter of
`Date & Date[] & DateRange`, which classified into a confident-looking `{from?, to?}` callback that **no
arm accepts**. Fabricating a signature is what *flag, don't fake* forbids, so a multi-arm field whose arms
carry call signatures becomes a bucketed `review` placeholder (`onSelect?: string, // ⚠️ REVIEW`) with the
per-arm signatures in its note. Arms with **identical key sets** — `BaseUIChangeEventDetails<R>` instantiations (#30), the anonymous-literal collapse (#83) — have
no arm-specific props, so their output is unchanged by construction. This is *record-field / prop*
position only: the same union as an **array element** takes the opaque-views path (`from*`/`as*` per arm),
which keeps each arm's own requiredness.

**`--variant-props` (opt-in, #65):** when the union has a **clean string discriminant** — a prop present
in every arm whose type is a single *distinct string literal* per arm (`mode: "single" | "multi"`) —
the component instead binds a `@tag(<field>)` ReScript variant that **restores per-branch
requiredness**:
```rescript
@tag("mode")
type props =
  | @as("single") Single({selected: string, /* + shared fields */})   // Single FORCES `selected`
  | @as("multi")  Multi({selectedValues: array<string>, /* … */})     // Multi FORCES `selectedValues`
@module("pkg") external make: props => React.element = "SelectItem"
```
Render with `React.createElement(make, Single({selected: "…"}))` — sound (goes through `createElement`)
and the compiler now **rejects** a branch missing its required fields. Each constructor is
`@as(<the real literal>)` — never the constructor name, which would emit the wrong runtime tag
(`{mode:"Single"}` vs the required `{mode:"single"}`) — so `@tag` auto-fills the correct discriminant.
A **presence-based** discriminant (Badge's `children?: undefined` vs `children: ReactElement`) has no
literal to tag, so it keeps the flattened form above. The variant also fires **only when every branch
field is cleanly, concretely typed** — a branch with a **generic** field (`data: any` → a free type
var an inline-record type can't declare) or an **imperfect/lossy** field (which would drop its
`⚪`/`⚠️`/`🛑` flag in inline-record position) falls back to the flattened form, which handles both.
Note: variant branches **drop DOM-inherited props** (`@types/react`/`lib.dom`) that the flattened form
keeps via the `HtmlAttrs` spread — so a discriminated-union component that also extends `HTMLAttributes`
loses that DOM surface under `--variant-props`. Off by default → default output unchanged.
Fixture: [`discriminated-union-variant-props`](../test/golden/cases/discriminated-union-variant-props). (#65)

---

## One union, one binding — whatever the position (#181)
Fixture: [`union-position-symmetry`](../test/golden/cases/union-position-symmetry)

A union of **anonymous** object arms used to bind three different ways depending on where it appeared:

```rescript
type holder = {
  one:  string,          // ⚪ loose — was `Anon`      ← the bug
  many: array<Anon.t>,   // ✅ proper module
}
```

The module it refused was **already built, in the same file**. The array branch has its own arm check
— added in #65 explicitly to route *around* `unionNode`'s `isStructured` gate — while that gate
excluded arms whose symbol is `__type`, i.e. exactly the inline `{…}` shapes a library writes for
"pass either of these" props (`{label, days} | {from, to}`). Named arms, identical key sets (#30) and
a clean string discriminant (#167) were already covered; anonymous differing-key-set arms fell through
the gap.

Now the module attempt runs for object arms **named or not**, so every position agrees:

| Position | Before | Now |
|---|---|---|
| `Anon[]` (array element) | `array<Anon.t>` | unchanged |
| `Anon` (prop) | `string` ⚪ | `Anon.t` |
| `{one: Anon}` (record field) | `string` ⚪ | `Anon.t` |
| `() => Anon` (return) | `Anon.t` | unchanged |
| `(v: Anon) => void` (callback param) | `'a` | `Anon.t` **when the module is readable** |

**Array-element unions whose arms differ ONLY in a discriminant literal collapse to one record (#177).**
The array-element branch has its own arm check (#65/#169) and bypasses the union classifier, so it had no
record-collapse fallback. It never needed one while both arms' single-literal discriminants classified to
the same flagged `string` — the arms deduped to one record and the branch never saw two. Once a lone
literal became a polyvar the arms stayed distinct, exposing the gap as the very asymmetry #181 exists to
prevent: the same union collapsed correctly as a record FIELD while degrading to opaque `%identity` views
as an ARRAY ELEMENT.

| TypeScript | ReScript |
|---|---|
| `({tag:'a';v:string} \| {tag:'b';v:string})[]` | `array<…Config>` where `type …Config = {tag: …Tag, v: string}` and `type …Tag = \| @as("a") A \| @as("b") B` — ONE directly-constructible record with a real `@as` discriminant, identical to what the same union gives in a record field |
| `(NamedA \| NamedB)[]` (named arms) | unchanged — the views module, in both positions. A collapse would fuse two library names, and following the library's own names is the rule (#62) |
| `({on:(x:string)=>void} \| {on:(x:number)=>void})[]` | unchanged — the views module. Identical key sets do NOT imply a lossless collapse: TS intersects the two `on` params to `never`, which would widen to `on: string => unit` and silently lose the second arm ("a function union is not unionable") |

The gate compares each property's **declaration text**, not its resolved type id — two arms sharing an
identical `go(): void` or inline `{n: number}` have distinct ids for identical shapes, so an id-based test
declined the collapse and reintroduced the asymmetry; its verdict effectively tracked TS's id caching.
Where the texts differ, the only losslessly mergeable case is a set of string literals (→ the `@as`
variant above). Fixture:
[`generic-instantiation-distinct`](../test/golden/cases/generic-instantiation-distinct) (`InlineArm`,
`NamedArm`, `Symmetry`, `FnArms`). (#177)

**The widening is deliberately narrow.** That gate feeds *two* decisions — build a module (≥2
structured arms), else flag for **review** — and the review criterion is calibrated for *named* arms
("those need a real decision"). Widening it wholesale sent single-object unions like base-ui's
`Padding` (`number | Prettify<Partial<SideObject>>` — one object arm, no module possible) from ⚪ loose
to 🔍 review: the same emitted `string`, a worse bucket, and 8 components off the usable list. Only the
module attempt widens.

**Polarity still decides receive positions.** A views module whose arms are all records carries `as*`
readers (#122), so a callback parameter may use it — the consumer can open the value. One string-literal
arm makes the module construct-only, and a receive position then keeps the honest `'a` salvage rather
than handing back a box that cannot be opened.

---

## Constructor-name collisions within a module (#171)
Fixture: [`ctor-name-collisions`](../test/golden/cases/ctor-name-collisions)

ReScript scopes variant constructors to the **module**, not to their type, so two enums in one
`*Types.res` can both define `Value`. Where the expected type is known from context, type-directed
disambiguation resolves it. Where it **isn't**, ReScript silently binds the **last** definition in the
file — verified against the compiler:

```rescript
type operator = | @as("!=") Value | @as(">") Gt
type gapUnit  = | @as("value") Value | @as("percent") Percent

let annotated: operator = Value   // "!="     ✅
let unannotated         = Value   // "value"  ❌  no error, no warning
```

blend's `HighchartsSharedTypes.res` has **462 constructor definitions over 334 names**; 64 collide.
Split by consequence:

Constructors are compared by **runtime representation**, not by "the `@as` value" — three shapes exist
and they are not interchangeable:

| Representation | Emitted as | Declared by |
|---|---|---|
| constant | the bare value (`"alt"`, `6`) | an enum member, or an `@unboxed` `@as` arm |
| identity | the payload, unchanged | an `@unboxed` payload arm (`Foo(foo)`) |
| tagged | `{<tag>: <literal>, …fields}` | a `@tag` branch — it **injects** the discriminant |

A constant-only model missed two hazards, both compiled and confirmed: an `@unboxed` payload arm and a
`@tag` branch of the same name and arity differ silently (`{x: 1}` vs `{kind: "tagged", x: 1}`), and the
numeric flag differs by kind (`num` on enum members, `_num` on `@unboxed`), which made an `@as(0)` pair
look like `0` vs `"0"`.

| Class | Condition | Treatment |
|---|---|---|
| **A** | one name, **different** representations | **renamed** — an unannotated use would emit the wrong runtime value |
| **B** | one name, same representation everywhere | **left alone, reported** — it resolves correctly whichever definition wins; renaming would churn every consumer for no correctness gain |

Class A renaming suffixes each colliding definition with the **tail** of its owning type's name —
the shortest camel-word suffix that separates the colliders (`AltKeyCode`, `LeftDropdownPosition`,
`NoneSnippetSuggestions`). The whole stem would be unusable
(`NoneCodeEditorV2IEditorOptionsSnippetSuggestions`). Every collider is suffixed, including the
first: leaving one bare would make "who keeps the short name" depend on emission order, the churn
#90 exists to prevent — and it means a name that *was* ambiguous can't silently keep working with
one of its meanings.

Resolution runs before **every** complete module is rendered — the shared `*Types.res` modules and the
single-file path alike (`emit`/`emitFunction`/`emitClass`), including `--variant-props`' own `@tag`
props variant, which only exists there. A post-condition re-derives the namespace from the mutated
entries and **throws** if any name still carries two representations, rather than reporting it and
writing the module anyway.

Both classes are surfaced in `_REPORT.md` and as a CLI `⚠` line, so a module with 64 colliding
constructors can no longer report clean.

---

## The register-early invariant (cycle guards) — #170, #173
Fixtures: [`recursive-opaque-views`](../test/golden/cases/recursive-opaque-views),
[`union-arm-record-fields`](../test/golden/cases/union-arm-record-fields)

**Every builder that registers a shared entry keyed by `type.id` must register BEFORE recursing into
its members.** That entry *is* the cycle guard: a self-referential type re-enters the builder from
inside its own build, and the early entry is what the re-entry resolves to. **Four** builders share the
keyspace, and all four now follow the rule: `recordNode` (always did), `tagVariantNode` (#170),
`opaqueUnion` (#173) and `overloadModule` (#179 — it already registered before classifying carried
*properties*, but its *signature* loop ran first, so a self-returning overload re-entered with no
entry to find; instrumented at four re-entries of one type at depths 2/4/6).

Every builder that can bail or throw pairs registration with `registryTrial(ctx)`, which now also
covers `recordNode` (#182): it has no bail path, but a **throw** inside `buildRecordFields` left an
entry with `fields: []`, emitting a dead `type x = {}`.

**A speculative registration must NOT be rolled back at bail time (#178).** `unionNode`'s `@unboxed`
candidate registers records through `memberOf`, and rejecting the candidate does leave orphans — but
un-registering them is worse than keeping them. `boundedPastDepth` treats an already-registered type
as safe to link past `MAX_DEPTH` ("registered → link"), so the speculative registration doubles as a
**cache that later, legitimate deep references depend on**. Rolling it back measurably degraded
blend's `point.options` (the `pointOptionsObject` field disappeared) and `optionsToObject` (fell to a
`string` placeholder) — with top-level bucket counts unmoved, so the loss was invisible to the
metrics. Orphan removal belongs in a reachability sweep **after** traversal, not a rollback during it.

**That sweep now exists (`sweepUnreachableEntries`, #191).** After every IR tree is final but BEFORE
`stabilizeNames`, it walks the emitted roots (component props + `baseSpreads`, function/const/context
signatures, and **every class member that emits a binding** — the `@new` ctor, `@send` methods, `@get`
getters, `@set` write-only setters, and `@scope` statics) and drops any registered entry unreachable
from them. It is **key-based**
(every module-mode ref is keyed via `refTo`), so a type reached only through a keyed ref whose home is
late-bound (#128) is never dropped; a deep walk (`collectAllRefKeys`) covers refs inside inline-record
fields and spreads that the shallow `collectRefKeys` skips. Running it before naming also lets a live
sibling reclaim a base name an orphan squatted (`jsonBoxed<T>(): BoxOf<T>` flags its return and strands
`boxOf<'a>`; the sweep drops it and `readBox(): BoxOf<string>` reclaims the clean `boxOf`). Removing an
orphan can also dissolve a spurious SCC merge it was wedged into (ReScript's cross-file module graph
must be **acyclic** — a dependency cycle between two `*Types.res` homes is a compile error, so it is
forced into one file, #35), giving cleaner module homes. This is the general mechanism #178 called for;
the per-site method-path rollback stays as a cheap early exit.

The class-member root set must stay **complete**: a type reached *only* through a write-only `@set`
setter or a `@scope` static (`@get`+`@set` normally pair up, so a getter usually hides it) has no other
path to a root, so dropping it emits an external referencing a `*Types.res` type that was never written
— a dangling reference ReScript rejects at compile time. So all class members that bind a type are
roots, not just ctor/methods/getters; the `class-setter-static-reachable` fixture guards that invariant.
The same completeness rule covers `--variant-props`: a component's `props` list MERGES branch fields by
name (first branch wins for a shared name), but emit renders each branch's OWN field types, so a type
used only by a later branch's same-named field is invisible to the `props` roots — every
`variantProps.branches[*].fields[*].type` must be rooted too, or the `@tag` variant dangles
(`variant-props-shadowed-branch-field` fixture). Fixtures:
[`return-only-generic-orphan`](../test/golden/cases/return-only-generic-orphan),
[`class-setter-static-reachable`](../test/golden/cases/class-setter-static-reachable),
[`variant-props-shadowed-branch-field`](../test/golden/cases/variant-props-shadowed-branch-field). (#191, #178)

`shared.usesJsFn` is recomputed from the survivors AFTER the sweep (#178). `JsFn.t` (from a bare
`Function`) is a hand-authored raw node, not a keyed registry entry, so the sweep can't see it — and a
bare `Function` sets `usesJsFn` while building a type that may later be discarded (`makeBox<T>(): Box<T>`
flags its return, dropping the `Box` record and its `cb: Function` field). Left alone, `usesJsFn` would
stay set and emit an unreferenced `JsFn.res`; scanning the surviving roots + entries for a `JsFn.t` node
and clearing the flag when none remain keeps the emitted file set orphan-free. Fixture:
[`speculative-jsfn-orphan`](../test/golden/cases/speculative-jsfn-orphan). (#178)

`opaqueUnion` also gained the **structural dedup** the other builders always had (#180): it registered
unconditionally, so two `type.id`s widening to the same module each got their own — blend emitted
`ColumnDefinition` and `ColumnDefinition2` with byte-identical bodies. Each `module` declares its own
abstract `type t`, so a value built through one could not be passed where the other was expected.

Registering last has produced both possible failure modes, in production:

| Builder | Symptom when it registered last |
|---|---|
| `tagVariantNode` (#170) | the re-entry restarted the branch build → **unbounded recursion**, stack overflow, the whole component silently dropped from the output |
| `opaqueUnion` (#173) | the re-entry built a **duplicate entry** for the same `type.id` → a second `uniqueName`, `byKey` pointing at the last writer, and the earlier writer's refs dangling: `children: array<Poisoned.t>` beside `module Poisoned2` → *"The module or file Poisoned can't be found"*, i.e. **generated output that does not compile** |

Because these builders may still **bail** after their members resolve (a lossy field, an ident
collision, too few arms) — or **throw** — registering early means both exits must un-register. The
transaction therefore opens immediately after the snapshot and spans naming, registration, the member
build *and* finalization: a bail returns `trial.rollback()`, a throw rolls back and rethrows so the
caller sees what it always saw. Opening it only around the build leaves the registration itself
unguarded, which ships an uninhabitable `module X = { type t }` (or a variant with empty branches that
crashes the emitter). (#174 review) Both use one helper,
`registryTrial(ctx)` — snapshot the registry, and `rollback()` restores it exactly: every entry the
attempt's recursion minted (else a bail strands orphans — measured at +50 types in blend, #168), every
**name** it reserved (else a failed trial makes a later legitimate `Rect` become `Rect2`, #39), and
every **type variable** it minted. It covers module mode and the single-file local registries alike.
Its one documented limit: it restores registry *membership*, not mutations to entries that already
existed before the attempt.

Refining an entry after the self-reference was minted is safe because emit **late-binds `home`** for
keyed refs (#128) — a ref reads the entry's current home from the registry, not the mint-time copy.

---

## `void` / `undefined` values and unions (#175)
Fixture: [`void-undefined-unit`](../test/golden/cases/void-undefined-unit)

An exact `void` or `undefined` maps to **`unit`**: its runtime value is literally `undefined`, the same
identity the views-module `none` constant relies on. A checker-visible value union `T | void` maps to
**`option<T>`**, because TypeScript accepts both the ordinary value and `undefined`; erasing the void
arm to a required `T` rejects a valid input. A directly written `T | undefined` on a callback boundary
is recovered syntactically to the same mapping (the checker runs without strict null checks and may
otherwise erase that arm). `None` has the required JS `undefined` identity.

At a record/component property boundary, a directly declared `field: T | void` follows the existing
`field: T | undefined` convention and emits an optional field (`field?: T` / `~field: T=?`). Inside
callbacks and containers the union is a value, so the explicit `option` remains. An aliased union on
a required property also stays `option<T>` because the declaration does not make the property itself
optional. If that aliased property (or a callback parameter) is already marked optional, it emits
only one option layer, never `option<option<T>>`.

The exact leaf mapping was previously applied in **return** position and for a zero-arg signature,
but nowhere else — so the same type elsewhere fell to the salvage/opaque path:

| TypeScript | before | now |
|---|---|---|
| `(e: void) => number` (parameter) | `'a => float` + ⓘ "could not be modelled" — **and** a spurious `<'a>` on `type props` | `unit => float` |
| `custom: undefined` (record field) | `string` + ⚪ loose | `unit` |
| `(e: number) => void` (return) | `float => unit` | unchanged |
| `() => number` (zero-arg) | `unit => float` | unchanged |
| `label: string \| void` (direct property) | required `string` | optional `label?: string` |
| `(label: string \| void) => string \| void` | `string => string` | `option<string> => option<string>` |
| `Array<string \| void>` / `Promise<string \| void>` | `array<string>` / `promise<string>` | `array<option<string>>` / `promise<option<string>>` |
| `string \| number \| void` (value position) | `stringOrNumber` | `option<stringOrNumber>` |

The parameter case is monaco's event family, re-exported through blend's editor surface
(`IEvent<void>` — a callable interface whose listener parameter is `void`); the field case is blend's
token idiom, `[CardVariant.CUSTOM]: undefined` marking "this variant has no tokens". A `string` there
is not merely loose but **misleading** — it invites a consumer to pass a string where the library
requires the *absence* of a value.

Handled **above the depth/object paths**, alongside `brandedPrimitiveNode` and for the same stated
reason: a dependency-free runtime leaf can never expand the registry, so the depth bound is irrelevant
to it and must not degrade it. That placement is what makes it reach the deep cases — 323 of blend's
330 occurrences sit inside the Highcharts graph, past `MAX_DEPTH`, where the past-bound branch would
otherwise answer first with `string`.

`null` is deliberately **not** included: ReScript distinguishes it from `undefined`, and it is
recovered separately as `Nullable.t` from the syntactic node.

On blend 0.0.37 this removes **335** flags (⚪ loose 725 → 390, every `was undefined` gone) with the
buckets unchanged at 219 usable / 7 review / 0 broken.

---

## Records, recursion & utility unwrapping
Fixture: [`records`](../test/golden/cases/records)

| TypeScript | ReScript |
|---|---|
| anonymous `{ x: number; y: number }` at prop `point` in component `Avatar` | `type avatarPointConfig = { x: float, y: float }` — named by a **stable anchor**, never a registration-order counter. Prop/field names (`sm`, `value`, `completed`, `inputContainer`) recur across unrelated components AND at many distinct shapes inside one nested tree; a bare base collided into a global numbered series (`…Config2`/`…Config3`) numbered by **registration order**, so adding/removing an *unrelated* sibling renumbered a byte-identical type — source-breaking churn. Three anchors, applied in this order, decide the name (all known at registration → no post-build rename, so self/mutual refs stay intact): <br>① **property path** — the field chain that reaches the shape (`stepperStepCircleCompletedConfig` vs `stepperStepIconCompletedConfig`); a standalone function's anonymous return anchors to the function name. <br>② **owning named type** — a named type seeds its descendants with its OWN name, so blend's inline `inputContainer: {…}` declared in ~8 separate `*TokensType` records become `inputsTextInputTokensInputContainerConfig` etc. instead of one `inputsInputContainerConfig` + counter. <br>③ **discriminant tag** — each arm of a discriminated union (blend's `ColumnDefinition<T>`, 10 arms all at prop `columns`, tagged `type: ColumnType.TEXT…`) is named by its tag: `dataTableColumnsTextConfig`, `…NumberConfig`, …, not `…Config2`/`…Config10`. SCREAMING_SNAKE tags are lower-cased so `pascal` Title-cases them. <br>Together these take blend to **zero** numbered names (was 109). Fixture: [`stable-structural-names`](../test/golden/cases/stable-structural-names). (#90, #63 naming) <br>**Generalized to EVERY naming site (#96):** the same path-anchoring applies to anonymous literal-union **enums** (`color?: 'error' \| …` on sibling props → `dataTableTagColumnPropsColor` / `…ProgressColumnPropsColor`, never `color2`/`color3` — the blend-rescript#106 churn), the literal-open `…OrString` variants, function-bearing `@unboxed` variants, and **opaque-module** names — all via one shared `stableAnonBase` helper (home stem + property path), so future naming sites inherit the guarantee by construction. When a numeric suffix DOES fire (same base at the same anchor), the CLI prints a `⚠ counter-suffixed type name(s)` warning listing the surviving names — churn risk is visible at generation time, not at downstream upgrade time. Fixture: [`stable-enum-names`](../test/golden/cases/stable-enum-names). <br>**Residual eliminated by a finalization pass (#90 residual):** the remaining counters were genuinely *distinct* shapes sharing a base — either the same declared name in several files (blend's `SizeToken`/`StateToken`/`VariantToken` across components) or a generic alias instantiated with different args. A post-extraction `stabilizeNames` pass now retires the order-dependent counter: after the whole colliding set is known, each distinct shape gets a **per-shape intrinsic** suffix — the **home stem** when it distinguishes them (`variantTokenSingleSelectV2` / `variantTokenMenuV2` / `triggerStateTokenSingleSelectV2`), else a **content hash** of the shape. That hash is derived by `structuralSig` from STRUCTURE ONLY (field names/optionality + recursively the referenced types' shapes, cycle-guarded) — **not** from `type.id`: the id-based `entrySig`/`recordSig` embed the checker's `type.id` through ref keys, and `type.id` is assigned in encounter order, so before this an unrelated upstream edit OR a compiler-version bump renumbered it and the "stable" hash churned (`sizeTokenConfig3` ⇄ `sizeTokenConfig`) — the original #90 defect. The structural hash is a pure function of the shape, so an identical shape gets an identical hash across versions/edits (verified: blend generates byte-identical type names on TypeScript 5.9 and 6.0.3; smoke-guarded by a renumber-invariance check). `structuralSig` also carries a referenced entry's stable anchor **base** and a broken/opaque field's original **TS type text**, so two records distinguishable ONLY through broken-typed fields (base-ui's `rootMenuStore…` vs `triggerMenuStore…`, both `→string`) hash apart instead of colliding. **Precisely:** *identical shape ⇒ identical hash*; if two genuinely-DISTINCT shapes still land on the same hash (a ~1-in-60M FNV collision), the colliders are **sorted by their structuralSig** before the counter is assigned, so even that tiebreak is order-independent — an unrelated upstream edit can't permute it. The one residual: two entries with a *byte-identical* structuralSig (identical base + fields + referenced shapes + broken-field text) sort equal and the counter between them is order-dependent — a vanishingly narrow case for deep internal types, not the general guarantee. A base used by ONE shape keeps its bare name, so non-colliding names (base-ui's `baseUIEvent`) are untouched; shapes that converged to identical after healing are merged. The rename is applied at emit's single `resolveRef` chokepoint (translating each ref's cached name to the entry's final name), so keyless refs and every IR shape are covered without mutating the IR. This takes blend from **22 → 1** counter (the last is an opaque-union module, `ColumnDefinition`, whose `Module.t` refs need the translation extended — a small follow-up). The home-stem doubling check is **per-entry (#115)**: an entry whose base already carries ITS OWN home stem stays bare, but a *collider's* coincidental stem prefix no longer forces a hash — `SelectMenuGroup` in `Select` vs `SingleSelect` was hashed just because the base starts with `select`; now `SelectTypes.selectMenuGroup` (bare) + `SingleSelectTypes.selectMenuGroupSingleSelect` (semantic). Fixtures: [`stable-name-collision`](../test/golden/cases/stable-name-collision) (same-home → hash), [`cross-home-name-collision`](../test/golden/cases/cross-home-name-collision) (semantic). (#90 residual, #115) |
| named `interface MenuItemType { … }` | `type menuItemType = { … }` — a NAMED library type keeps its own name (no home prefix), per the "follow the library" rule. (#62) |
| self-referential `{ subItems?: MenuItemType[] }` | `type rec menuItemType = { subItems?: array<menuItemType> }` (`rec` **only** when genuinely recursive) — a DIRECT self-reference resolves even when the record is first reached past `MAX_DEPTH` (the depth bound truncates unbounded NEW expansion, but a self-ref is a zero-expansion cycle to the record itself; truncating it to a silent `string` degraded e.g. `SingleSelectV2ItemType.subMenu` while the shallower `MultiSelectV2ItemType` stayed recursive). (#63 validation) |
| `interface EmptyState {}` (empty object) | `JSON.t` — a real object arrives at runtime but has no modellable fields (the `unknown` precedent). Fixture: [`empty-state-and-salvage`](../test/golden/cases/empty-state-and-salvage) |
| the bare **`object` keyword** (TS `NonPrimitive` — "any non-primitive", no shape) | `JSON.t` — the same honest opaque-value mapping as `unknown`/`{}` (was a flagged `string`). In a **union**, its treatment depends on whether the other arms are runtime-**disjoint**: <br>• `object \| Config` — **both** arms are `typeof "object"`, so `@unboxed` can't discriminate → an **opaque module** `module …OnPoint = { type t; external fromJSON: JSON.t => t = "%identity"; external fromPlotXrangeOnPointOptions: … = "%identity"; + as* readers }` (Highcharts `onPoint`). <br>• `string \| object` (or `number \|`/`boolean \| object`) — the arms ARE runtime-disjoint (`typeof "string"` vs `"object"`), so → **`@unboxed Str(string) \| Obj(Dict.t<JSON.t>)`**. The object arm is typed `Dict.t<JSON.t>` (a *recognized* untagged-variant object shape), NOT `JSON.t` — the compiler rejects an ambiguous `JSON.t` co-payload alongside `string`. Fixture: [`object-config-union`](../test/golden/cases/object-config-union). (#120 Part B / #149) |
| `interface ArgumentArray extends Array<T> {}` (pure — no own members; classnames' shape) | `array<T>` — it IS an array. Was silently a bogus `{ ...JsxDOM.domProps }` record (Array prototype methods), losing the array shape. A HYBRID (`extends Array<T>` **plus** own fields, e.g. Highcharts' `TimeTicksInfoObject`) can't be both in ReScript, so it keeps the record of its OWN fields **only** — with **no** `...JsxDOM.domProps` spread (the Array prototype methods are lib-inherited and would misfire the spread heuristic — same guard `Map`/`Set` get, #144). `extends ReadonlyArray<T>` behaves identically (pure → `array<T>`, hybrid → own-fields record); `isArrayType` is false for it, so it's matched by symbol name. Fixture: [`coverage-papercuts`](../test/golden/cases/coverage-papercuts). (#109.2, #144) |
| `{ [n: number]: V }` (numeric index signature) | `Dict.t<V>` — JS object keys are strings at runtime, so a numeric index is the same as a string index (was an opaque `JSON.t`). Fixture: [`coverage-papercuts`](../test/golden/cases/coverage-papercuts). (#109.6) |
| `Partial<BaseProps>` | record with all fields optional (utility unwrapped: `Partial`/`Required`/`Readonly`/`Pick`/`Omit`/`NonNullable`) |
| `interface X extends HTMLAttributes<…>` | `type … = { ...JsxDOM.domProps, <own fields> }` |
| nested record `interface ItemData extends <HTML attrs> { id: string \| number; size?: … }` | first-party fields whose names collide with DOM attrs (`id`, `size`, …) are KEPT with their real types — `{ id: CommonTypes.stringOrNumber, size?: …, … }`. `...JsxDOM.domProps` is all-or-nothing (can't omit a field like the component path's HtmlAttrs variants), and ReScript rejects a field overlapping a spread, so on collision the named fields win and the spread is dropped (rather than silently dropping the fields). Fixture: [`record-html-collision`](../test/golden/cases/record-html-collision). (#63 C3) |
| nested data record `{ key: string; color: string }[]` | `type … = { key: string, color: string }` — `key`/`ref` are React-reserved **only** on a component's top-level props (stripped there); inside a nested DATA record they are real payload and are KEPT. Fixture: [`data-record-key`](../test/golden/cases/data-record-key). (#63 C1) |
| `data: Row[] \| null` (required) | `data: Nullable.t<array<row>>` — `T \| null` recovers to `Nullable.t<T>` for **any** single `T` (array/record/primitive), not just primitives; dropping `\| null` to a required non-nullable type flips required-ness. Applies to record fields **and** component props. Fixture: [`nullable-fields`](../test/golden/cases/nullable-fields). (#63 C5) |
| `span: string \| number \| null` (MULTI-type union + null) | `Nullable.t<[#String(string) \| #Number(float)]>` — a multi-arm union with `\| null` is wrapped too (props and callback params/returns — Drawer snap-points), not just a single `T \| null`. Skipped for opaque-module / views refs (`Anchor.t`): their null arm is the module's own `none`/`from*` concern. Fixture: [`nullable-fields`](../test/golden/cases/nullable-fields). (#65 B2) |
| `note: string \| undefined` (required decl) / `caption: Props['x']` (indexed access into an optional **first-party** prop) | optional field/prop (`note?`, `~caption: …=?`) — a `\| undefined` (or an indexed access into an optional source prop) means the value can be omitted. strictNullChecks is off, so recovered from the syntactic node / the source prop's optional flag. **Only a first-party source counts**: `fontSize: CSSObject['fontSize']` stays REQUIRED — csstype/styled-components mark every CSS property optional by convention, so that optionality isn't meaningful (it would wrongly drop ResponsiveText's required `fontSize`/`color`). For a MERGED property (own + an external base signature), the optionality/type come from the single **first-party property signature** — so `value: number \| undefined` (UnitInput, merged with `@types/react`'s `value?: string\|…`) becomes optional via its own `\| undefined`, while `title: string` (merged with `@types/react`'s `title?`) stays required. Fixture: [`nullable-fields`](../test/golden/cases/nullable-fields), [`merged-required-prop`](../test/golden/cases/merged-required-prop). (#63 C5 / #64 / #65 B1) |

In module mode these live in per-domain `*Types.res` modules, deduplicated by type identity and
referenced qualified (`MenuTypes.menuItemType`); cyclic groups merge via SCC into one module
named after the SCC's **largest member** + `SharedTypes` (e.g. `PositionerSharedTypes`) — NOT every
member concatenated. This keeps merged-module names short and, crucially, **stable**: adding or
removing a small domain from the cycle doesn't rename the module, so consumers' qualified references
(`PositionerSharedTypes.foo`) survive a regeneration. (#35)

**Structural dedup is scoped per home module.** Distinct TS types that widen to the same record
shape collapse to one (e.g. Hono's 1728 `honoNNN`) — but **only within the same home module**. An
anonymous `{…}` has no declaration file, so it's homed to whichever component builds it first;
merging identical inline shapes *across* components (Avatar's `sizeConfig` ≡ DataTable's) pinned the
canonical to that arbitrary home and drew a processing-order cross-edge. With dense cross-references
that fused **58 of 77** component modules into ONE artificial SCC (`HighchartsSharedTypes` held
2409/2578 types for `@juspay/blend`). Keying the dedup by `home|sig` keeps the within-module collapse
(Hono shares one home; component files stay compact) while a shared shape gets its own copy per
component — types stay in the module the library declares them in, and only **genuine** mutual
recursion merges. A named library type is never structurally merged with a *differently-named* one.
Fixture: [`cross-component-dedup`](../test/golden/cases/cross-component-dedup). (#61)

**Sink modules stay dependency-free and are never SCC-merged (#115 pkg).** `CommonTypes`,
`InstanceTypes`, `WebTypes` are dependency-free sinks (shared primitives, class instance types, web
types) — every other module may reference *into* them, but they must have zero out-edges so each is
always its own module. A synthetic type (opaque union / overload / `@unboxed`) with no TS source is
homed by its first dependency; it now prefers the first **non-sink** dep, so a union like
`(string \| number) \| (string \| number)[] \| PointOptionsObject` (deps `[stringOrNumber (Common),
pointOptionsObject (Highcharts)]`) homes in `HighchartsTypes`, not `CommonTypes`. Without this, that
one mis-homed variant drew a `CommonTypes → HighchartsTypes` out-edge that closed a spurious cycle
and made Tarjan fuse `CommonTypes`/`ButtonTypes`/`ChartsTypes` into `HighchartsSharedTypes`
(89/286 importers) — deleting those modules and breaking every downstream `CommonTypes.stringOrNumber`
ref. `planSharedModules` also structurally skips sink out-edges and flags (never silently merges) any
sink pulled into a cycle. Fixture: [`sink-no-merge`](../test/golden/cases/sink-no-merge). (#115)

**Callable-module placement sees prop-derived deps; ref homes are late-bound (#128).** A
callable-with-properties module whose call signatures are dep-free but whose carried props reference
another module (axios-style `defaults: Config` where the `(url) => Promise<string>` call side touches
nothing) **co-locates with its prop deps**: the #115 non-sink home pick re-runs after carried-prop
classification with the complete dep set (excluding the SELF dep a `create(): Client` method adds, so
it can't out-vote the real ones). Re-homing after the entry has registered is safe because a keyed
ref's home is resolved **through the registry at render time** (`makeResolveRef` looks the entry up by
`ref.key`) rather than trusting the mint-time copy — refs minted *during* prop classification (the
recursion cache for self-returning methods, records referencing the module) can never strand on a
stale home. Placement-only: the dep/SCC graph was already complete either way. BOTH callable home
picks (the sig-derived one and the post-prop re-pick) re-home only to a genuine **non-sink** dep: a
callable whose deps are ALL sink-homed — whether from a prop (`size: string | number`) or from the
SIGNATURE itself (`(x: string | number) => …`), both resolving to `stringOrNumber` in CommonTypes —
keeps its OWN module rather than sinking a `module <Name> = {…}` into a primitive sink. CommonTypes
stays the leaf for primitive unions. (Overloads without carried props keep the legacy pick.)
Fixtures: [`callable-home-prop-deps`](../test/golden/cases/callable-home-prop-deps),
[`callable-sink-only-home`](../test/golden/cases/callable-sink-only-home). (#128)

**No generated type shadows a builtin.** An upstream interface named `Array`/`Option`/… lowercases
to `array`/`option`; emitted bare it would shadow the ReScript pervasive within its module, so
`array<string>` fails to compile ("the type array is not generic"). `uniqueName` suffixes a base that
collides with a pervasive (`array` → `array2`, `option` → `option2`) exactly as it does a name clash.
Fixture: [`cross-component-dedup`](../test/golden/cases/cross-component-dedup). (#61)

**Deep-record healing.** A record first reached at the `MAX_DEPTH` boundary registers, but its
fields (one level deeper) overflow the budget and all come back opaque — an all-`string` "ghost"
(`setOpenConfig2` with `cancel: string`). A post-extraction pass re-resolves any mostly-fallback
record at depth 0 and keeps the result when it is **safe** — either it introduces **zero new registry
entries** (its field types were already registered by a shallow-resolved twin, e.g. `cancel: unit =>
unit`), **or** the record is **provably bounded** (`boundedPastDepth`), so any new entries it registers
form a finite, self-contained subtree with no dangling module ref. The bounded relaxation recovers
blend's token configs: reached deep through `DeepPartial<ComponentTokenType>`, their leaves (`FontSize`,
`Color`, …) re-resolve to fresh entries, so the strict zero-new-entries rule alone left ~350 of them as
`string` ghosts (#205). An unbounded library graph (Highcharts options) is cyclic → `boundedPastDepth`
is `false` at any budget → still rolled back and safely truncated. Locked by base-ui's `setOpenConfig2`
in the benchmark baseline (the depth boundary is too fragile to pin in a synthetic golden).

**`~ref` synthesis for forwardRef surfaces (#98).** A component typed
`ForwardRefExoticComponent<P & RefAttributes<R>>` gets a synthesized `~ref` prop — the `ref` symbol
is React-reserved and filtered from the props, but the JSX v4 ppx accepts and forwards a `~ref`
labeled arg on an external (verified: `ref` lands in the JS props object, which is exactly what a JS
forwardRef component needs). The payload decides the type: a DOM element → the generic constructable
`React.ref<Nullable.t<Dom.element>>`; a cleanly-modelled imperative handle →
`React.ref<Nullable.t<handle>>` (highcharts-react's `HighchartsReactRefObject`; the consumer creates
it with `React.useRef(Nullable.null)` and reads the typed handle back). Gated syntactically on the
React ref family (`Ref`/`RefObject`/…) and skipped when the payload can't be modelled cleanly
(flag-don't-fake). Fixture: [`forwardref-ref-prop`](../test/golden/cases/forwardref-ref-prop). (#98)

**`this`-typed callbacks → `@this` (#98).** `(this: Point, tooltip: Tooltip) => string` (Highcharts'
formatter family) binds as `@this ((point, tooltip) => string)` — the first param binds the JS `this`
the library invokes the function with. The `this` parameter was previously dropped silently, so the
emitted callback type-checked but couldn't reach the value it's about. The `this` type is classified
like a param (library-produced); if it can't be modelled the whole prop stays flagged. Fixture:
[`this-typed-callback`](../test/golden/cases/this-typed-callback). (#98)

**Leaf types resolve past `MAX_DEPTH`; degraded record fields are flagged (#98).** The depth bound
exists to truncate *unbounded new expansion* — but a primitive cannot expand anything, so a leaf
first reached past the bound resolves exactly: `string`/`number`/`boolean`/`bigint`/`unknown → JSON.t`/
`keyof → string`/csstype values, with literals folding to their base primitive (past the bound the
alternative was an opaque `string` anyway). Before this, a record first reached past `MAX_DEPTH`
(Highcharts' `TooltipOptions`) froze **every** field as `string` — `enabled?: boolean` included. The
fields that DO still degrade (deep objects, callbacks like `formatter?: TooltipFormatterCallbackFunction`)
now carry the same flag comments props get (`⚪ loose — was …` / `⚠️ REVIEW` / `🛑 BROKEN — contains any`)
instead of being silent — record fields render structurally (a field's shape is often partly right), so
only the trailing comment is added. Two zero-expansion escapes extend this: a reference to an
already-**registered** record entry links (`refTo`) even past the bound — the self-ref exception
generalized; the entry exists (names register before fields build), so no new registry growth is
possible — and a **function** type classifies through its signature (its params/return each link,
resolve as leaves, or truncate flagged; self-recursive function types are visiting-guarded). The
linked entry may be **generic** and may be an **in-progress ancestor** reached from a record FIELD
(#115): Highcharts' `chart<'b>.options` is `options<'b>` (an already-registered generic record still
being built via the `options → series → chart → options` cycle) — it now links and the cycle lands
in one `type rec chart<'b> = {…, options?: options<'b>} and options<'b>` group (the emitter already
emits generic `type rec` groups like `zAxisOptions<'b>`; `syncRefTparams` threads the `<'b>`). This
recovers `chart.options` / `chart.addSeries` from a loose `string` — the earlier non-generic /
function-signature-only restrictions predated `syncRefTparams` and the record↔module cycle break.
Still record-only: an opaque-module/views entry can't be linked past-depth (its `Module.t` would
reference a file that never emits). Net effect: `TooltipOptions.formatter` emits a real
`@this ((point<'b>, tooltip<'b>, option<point<'b>>) => string)` instead of an opaque `string`.
When such linking creates a genuine record ↔ views-module cycle, the emitter breaks it with a
**forward-declared abstract type**: `type moduleName_t` hoisted above the `type rec` group, fields
reference it, and the module aliases it (`type t = moduleName_t`) — zero-cost, consumers still use
`Module.t`/`Module.from*`. Fixtures: [`deep-record-leaves`](../test/golden/cases/deep-record-leaves),
[`this-typed-callback`](../test/golden/cases/this-typed-callback) (`Widget` cycle),
[`deep-generic-selfref`](../test/golden/cases/deep-generic-selfref) (`chart.options` in-progress link). (#98, #110, #115)

**csstype values map to `string` even through a mapped type (#205/#206).** A csstype `Property.*` value
(`Color`, `FontSize<…>`, the CSS-wide `Globals` keywords) is `string` in ReScript — a precise mapping,
not a loose fallback. Detection is normally by the declaration's **source-file path** (`/csstype/`), but
that path is **lost** when the value is reached through a homomorphic mapped type: blend's
`ComponentTokenOverrides = DeepPartial<ComponentTokenType>` re-projects each property, so the checker
hands back an **alias-less synthesized union** with no csstype declaration. Left unrecognised, that union
was enumerated into a giant `@unboxed` variant (CSS-keyword constructors leaking into shared modules,
#206) and, one level up, deepened the graph enough to ghost the wrapping token record to `string` (#205).
A **structural fallback** recovers it: a union whose string literals include the entire csstype `Globals`
set (`-moz-initial | inherit | initial | unset` — `-moz-initial` is a csstype-unique fingerprint no
first-party union enumerates) IS a CSS value union → `string`, however it was reached. An **over-match
guard** (`isForeignArm`) protects a union that ALSO carries a genuine arm — a record, a dict
(`{ [k]: V }`), an array, or a callable (blend's chart `ColorString | GradientColorObject | PatternObject`,
or a responsive `T | { [breakpoint]: T }`): that arm blocks the collapse so it survives (opaque module or
a flagged `⚪ loose`) instead of being dropped to a bare `string`. The `(string & {})` / `(number & {})`
autocomplete open arms are recognised (prototype fingerprint) and do NOT block, since they reduce to the
primitive. This collapse fixes #206 and also removes the pre-existing SILENT drop of those chart record
arms. Fixture: [`csstype-deeppartial-widening`](../test/golden/cases/csstype-deeppartial-widening)
(csstype leaf, DeepPartial leaf, and the record/dict/array over-match cases). (#205, #206)

**Bounded records/unions materialize past the bound (#115 item 1).** A type FIRST reached past
`MAX_DEPTH` (never registered) used to truncate to `string`. Now, when it is **provably bounded** —
`boundedPastDepth`: every field a leaf / already-registered link / container / function / bounded
sub-record within a small nesting budget, cycle-guarded — it materializes instead of truncating:
(a) a **bounded record** becomes a real record (Highcharts' `xAxisOptions.labels` →
`xAxisLabelsOptions<'b>`; `yAxis` already resolved shallowly). This now covers **anonymous** `{…}`
records too, not just named ones: blend's `DeepPartial<ComponentTokenType>` re-projects each token
config into an anonymous mapped-type object (the original name is stripped), so a name-only gate left
~185 of them as `string` ghosts (#205). Anonymous is safe because names are path-scoped
(`<home><Path>Config`, #90/#63), not an order-churny global `…Config2/3` counter — the same shape gets
one stable name. Lifting the name gate applies to **every** package, not just blend: any anonymous
record that is provably bounded now materializes rather than truncating — Highcharts' shared-types
graph grows accordingly (bounded option records that were flagged `string` become real records; the
`boundedPastDepth` cycle guard still truncates the genuinely cyclic ones), which is a fidelity gain
(fewer flags, verified 0 dangling refs), not new unbounded expansion; (b) a **past-bound UNION** whose arms are all
bounded is split through `unionNode` instead of truncated wholesale — `tooltipOptions.shadow`
(`boolean | ShadowOptionsObject`) → `@unboxed Bool | ShadowOptionsObject`, `seriesXrangeOptions.dataLabels`
(`A | A[]`) → `@unboxed One(a) | Many(array<a>)`, `tooltipOptions.style` (`CSSObject | TooltipStyleOptions`)
→ an opaque-module views union; (c) `memberOf` expands a **bounded NAMED object union arm** (the
anti-graph-pull exclusion is lifted only when bounded). A budget cap + cycle guard keep the unbounded
Highcharts graph bounded. This depended on stable naming (#90) — before it, materializing deep records
renumbered 100+ unrelated names; now every benchmark package compiles with equal-or-better metrics.
Fixture: [`deep-union-arms`](../test/golden/cases/deep-union-arms). (#115 item 1)

**Registration-order re-link past the bound (#120).** A NAMED record reached past `MAX_DEPTH` and *not
bounded* (or past the materialize budget) still truncates to `string` — but the SAME type is often
registered by a **shallower** site elsewhere (Highcharts' `SeriesEventsOptionsObject`: ~119 series
reach `events` shallowly and materialize `seriesEventsOptionsObject`, but ~118 reach it past-depth
*before* that and got `string`). The truncation now stamps the TS `type.id` (`relinkId`) on the
opaque node; a post-extraction `relinkRegistered` pass (runs before `propagateTypeParams`, walks every
IR tree) re-resolves each such field to the now-registered record — a **zero-expansion** link (the
entry already exists), so it's order-independent and never enlarges the graph. The new edge is added
to the owning entry's `deps` so `planSharedModules` homes/orders the target correctly. A `relinkId`
that never registers is dropped → the honest `string` fallback stays. Effect on blend: `events`,
`dataGrouping`, `dragDrop`, … go from `string` to their real records; all other packages
byte-identical. Fixture: [`relink-registered`](../test/golden/cases/relink-registered). (#120)

**Twin healing — REMOVED in #177.** A second pass used to repair a depth-truncated all-`string` ghost by
copying field types from a structurally-richer **twin**, identified as: same home + same name-family +
same field names + non-fallback types. Its case was real (blend's `MenuV2VariantToken<StateToken<…>>`,
where csstype gives `CSSObject['color']` and `['backgroundColor']` different type ids so the shapes never
dedup, leaving `text.color` → `{default: string, action: string}` beside a fully-resolved
`backgroundColor`), and bumping `MAX_DEPTH` instead is not an option — verified, it re-expands the
Highcharts graph and breaks the chart compile.

But that identity test is **unsound for generics**: two distinct instantiations of one generic have the
same name-family and the same field names *by construction*. So it transplanted hono's
`TypedResponse<undefined, U, 'redirect'>` field types onto `TypedResponse<T, U, 'body'>`, giving
`body`/`text`/`json` an unflagged `_data: unit` ("there is no data"). It fired **0 times** across all
golden fixtures and 9 of 10 benchmark packages, and its single remaining firing was that bug. Its own
case is also gone — blend's `menuV2VariantToken` now resolves fully and shares one entry, so the
"locked by the benchmark baseline" claim this section used to make had quietly stopped being true.

Removed rather than guarded: narrowing the gate would keep an unsound rule alive for a situation that no
longer occurs, and the fallback without it is a *flagged* all-`string` record — honest, and recoverable,
where this pass's failure mode was a confident wrong type with no diagnostic. Fixture:
[`generic-instantiation-distinct`](../test/golden/cases/generic-instantiation-distinct). (#63 review, #177)

**`@unboxed` inside a record cycle.** A field like `labelGrid?: string | ((…, Options) => string)`
becomes an object-bearing `@unboxed`, and if its function arm references back into the record cycle
(`Labels → Options → Locale → Labels`) the `@unboxed` is genuinely part of the recursion. It can't be
a separate declaration (forward reference either way), so it's **folded into the `type rec … and …`
group** as `@unboxed and labelGrid = Str(string) | Fn(…)`. Fixture:
[`unboxed-in-record-cycle`](../test/golden/cases/unboxed-in-record-cycle).

**Type-parameter propagation across a cycle.** A genuine generic (`'a` — e.g. an input
`{ value: any }[]` element, #50) that enters a recursive group must reach **every** member that
transitively references it, even members with no type variable of their own. Records are built
bottom-up, so a cycle (`annotationControlPoint<'a> → events → annotation → options →
annotationControlPoint`) can reference a member **before** it has acquired its parameter — the
bottom-up pass then leaves an intermediary (`annotationEvents`) non-generic while it references the
now-generic `annotation<'a>`, emitting a bare `option<annotation>` that **won't compile** ("the type
constructor `annotation` expects 1 argument(s), but is here applied to 0"). A post-extraction
**fixpoint** closes the assignment: any entry that transitively reaches a parameterized member becomes
parameterized too (`annotationEvents<'a>`), and every reference is re-synced to its target's final
params (`option<annotation<'a>>`). No emitted type-constructor reference is ever left under-applied.
Fixture: [`recursive-type-param-cycle`](../test/golden/cases/recursive-type-param-cycle). (#61)

**Warning 30 (duplicate labels/constructors).** When a mutually-recursive `type rec A = {…} and B = {…}`
group holds two members that share a **name** — a record field label (Highcharts
`tooltip`/`legend`/`point`/`series` all have `chart`/`options`/`update`), or a variant constructor of a
folded `@unboxed` (several label unions all using `Str`/`Fn`) — ReScript emits *warning 30*. The
generator prepends **`@@warning("-30")`** to exactly those files: the duplication is intentional and
every value is explicitly typed, so the ambiguity warning is pure noise. Independent `type`
declarations sharing a name do **not** warn, so they get no pragma. Fixtures:
[`dup-labels`](../test/golden/cases/dup-labels), [`unboxed-in-record-cycle`](../test/golden/cases/unboxed-in-record-cycle);
the compile runner asserts generated output is warning-free.

**Prototype-safe name lookups.** Props/params named after `Object.prototype` members (`toString`,
`valueOf`, `hasOwnProperty`, …) are looked up in the event/aria maps with own-property guards, so they
never pick up an inherited native function. Fixture: [`proto-named-method`](../test/golden/cases/proto-named-method).

---

## Generics & erased generics
Fixture: [`generics`](../test/golden/cases/generics)

A **genuine** generic component maps its type parameter to a ReScript type variable:

| TypeScript | ReScript |
|---|---|
| `VirtualList<T>(props: { items: T[]; renderItem: (item: T, i: number) => ReactNode })` | `~items: array<'a>`, `~renderItem: ('a, int) => React.element` |
| **prop-position `any`** — `type AccordionValue = (any \| null)[]`; `value?: AccordionValue`, `onValueChange?: (v: AccordionValue) => void` | an **implicit** component generic: `~value: array<'a>=?`, `~onValueChange: array<'a> => unit=?` — vars are **keyed by the carrying alias** so props over one alias unify; a bare `any` gets a fresh var per occurrence. Exactly as sound as the upstream `any`, strictly better than a broken `string` placeholder. Inside SHARED record fields `any` stays a flagged defect (a shared type can't be component-generic). Fixture: [`any-to-typevar`](../test/golden/cases/any-to-typevar) |
| **ERROR-`any`** — the checker's error type from an UNRESOLVABLE reference (blend's `import { ThemeType } from './tokens'` where the module doesn't export it) | **never** the implicit generic (that would silently fake the theming entry point as `~foundationTokens: 'a=?` with `defects=0`): a 🛑-flagged `string` placeholder whose comment names the broken-import cause, in props, function params/returns, record fields, and class members alike. The report's declaration column shows the failing reference (`ThemeType`) — the type usually EXISTS in the package, so hand-matching is a seconds-long fix. Author-written `any` is untouched. Detected via the checker's `error`/`unresolved` intrinsics, so a REAL `any` in the source never false-positives. Fixture: [`error-any-unresolved`](../test/golden/cases/error-any-unresolved). (#107) |

### Signature type parameters — the four-way rule (#192)

A signature type parameter (on a standalone `function`, a class **method**, a **static**, or a
**constructor**) is decided by **one** rule, so the same TypeScript never gets four different answers.
Every type param is registered as a ReScript type variable, then a shared demotion pass
(`demoteNonRoundTrip`, generalising the earlier return-only pass) resolves the ones that shouldn't
stay `'a`. The decision is four-way — it needs both **where** the param appears and **whether it has a
bound**:

| `T` … | position | mapping | why |
|---|---|---|---|
| unconstrained | round-trips (a param **and** the return) | `'a` | genuine generic — `gen<T>(x: T): Pair<T>` → `type pair<'a> = {a:'a, b:'a}` + `(~x: 'a) => pair<'a>` |
| unconstrained | param-only | `'a` | a generic input; there's no bound to resolve to (`identity<T>(x: T): void` → `('a) => unit`) |
| unconstrained | return-only | 🛑 flagged | **rule #4** — `'a` there lets the caller claim a type the library controls (`json<T>(): Promise<T>` ↛ `promise<'a>`) |
| **constrained** | **round-trips** | **`'a`** | keep the input→output link — `'a` hands the caller's exact type back; the bound would flatten a precise `Size` to `string`. Mildly looser input than TS (a fidelity gap), never a soundness bug |
| **constrained** | **param-only** *or* **return-only** | **the bound** | honor the promise — `greet<T extends string>(name: T): void` → `(string) => unit`; hono's `c.text`/`valid`/`parseBody` status become usable |

The two "param-only" rows differ only by the constraint, so "param-only" alone can't decide — the rule
branches on the bound too. Type vars are scoped **per signature** and released afterwards (one member's
`'a` can never capture the next member's unrelated `T`). A constrained bound resolves to whatever it
is: `T extends string` → `string`, `T extends "a"|"b"|"c"` → the polyvar union, hono's `U extends
ContentfulStatusCode` → the **readable** `CommonTypes.contentfulStatusCode` (the ~60-member union name
that once made this "faithful but unusable" is fixed by #190, which unblocked resolving bounds at all).
Constructors return the abstract `t`, so a ctor type param can't round-trip → it's always param-only →
resolves to its bound. A resolved bound in a *return* position is an honest ⚪ *loose* widening.

A constrained param-only var resolves cleanly when it is **direct** (`greet<T extends string>(name: T)`
→ `string`) or **reachable** (`fArr<T extends string>(xs: T[])` → `array<string>`). When it is buried
inside a generic **record wrapper**'s type args (`f<T extends string>(x: Box<T>)`), the substitution
can't reach the `'a` inside `box<'a>`, and keeping it would be unsound (`f({v: 42})`). ReScript 12 has
no bounded generic, so **#211** resolves the bound **in place**: the param is re-classified with the
stuck var UNREGISTERED, producing a shaped concrete record — `Box<T extends string>` → `{v: string}`
(`boxString`), base-ui's `Parameters<State extends Record<string,unknown>, RenderedElementType extends
Element, …>` → `{state: Dict.t<JSON.t>, ref: React.ref<Dom.element>, props: Dict.t<JSON.t>, …}`. It is
registered under a boolean `resolveBound` reading key so the concrete `boxString` COEXISTS with the
generic `box<'a>` that round-trip siblings (`boxRoundTrip`) still need; `bySig` merges identical concrete
shapes. Recurses through nested/self-referential wrappers (`type rec`); an ENUM field reuses the generic
enum (no `flag`/`flag2`); a **union/overload** (`t:`-keyspace) wrapper stays the flagged `string` (v1
scope). Return-only buried bounds stay flagged (rule #4 — never concretize a library-controlled value).
Fixtures: [`generic-instantiation-distinct`](../test/golden/cases/generic-instantiation-distinct) (the
round-trip cases), [`constrained-type-param-bound`](../test/golden/cases/constrained-type-param-bound)
(the param-only-resolve + buried-wrapper cases across all four kinds). (#177, #192, #211)

An **erased** generic — a `forwardRef`/`memo` export that pins the parameter to a placeholder
(`Record<string, unknown>`) — is *re-genericized*: the placeholder is recovered as `'a`, `unknown`
becomes `JSON.t`, `keyof T` becomes `string`, and nested records carry the type variable:

```rescript
// export: ForwardRefExoticComponent<TableProps<Record<string, unknown>> & RefAttributes<…>>
~data: array<'a>,
~idField: string,                         // ⚪ loose — was `keyof T`
~onRowClick: ('a, int) => unit,
~onSave: (JSON.t, 'a) => unit,            // rowId opaque, row typed
~filterComponent: React.component<rowFilterProps>,
```

> **`'a` vs `JSON.t`:** the row `T` round-trips (you supply it via `data`, the library hands it
> back in callbacks) → sound as a type variable `'a`. A standalone `unknown` (a `rowId`, a filter
> value) doesn't round-trip → `JSON.t`. A free type variable in callback position would let the
> caller pick a type the library doesn't actually produce — unsound.
>
> **Limitation:** recovery keys on the props being a generic **type alias** (`type Props<T> = …`,
> how real libraries ship it). A generic **`interface`** instantiation is not currently
> re-genericized (no `aliasSymbol`) — it would surface as `Record<string,unknown>` → `Dict.t<JSON.t>`.

**Index-signature prop recovery (#92).** Props carrying a string index signature (`[key: string]: any`,
common in third-party libs — e.g. highcharts-react's `HighchartsReactProps`, so blend's `BlendChart` /
`ChartV2`) lose every NAMED property when wrapped in `Omit<…>`: TypeScript collapses
`Omit<{ [k:string]: any; options?: … }, "ref">` down to just `{ [k:string]: any }`. The component then
extracted only `ref`/`key` (both filtered) → **zero props → silently dropped as `no-props`**. Fix:
when the props type has a string index signature, recover the named props from the pre-`Omit` type
(`X` in `Omit<X, K>`, minus the omitted keys `K`), so the component binds with its real surface
(`options` / `immutable` / `callback` / …, some `⚪ loose` where the vendor type is unmodellable)
instead of vanishing. Scoped to index-signature props, so ordinary components are untouched. Fixture:
[`forwardref-indexed-props`](../test/golden/cases/forwardref-indexed-props). (#92)

**Multi-signature components prefer the concrete signature (#84).** A styled-components export
(`IStyledComponentBase<…> & string`) exposes TWO call signatures: first the polymorphic
`as`-rebinding form (`<AsTarget, ForwardedAsTarget>(props)`), whose visible props are only the
styling plumbing — `theme`/`as`/`forwardedAs`/`style` — as giant unresolved conditional types; then
the concrete zero-typeparam forwardRef form carrying the component's real props. Reading `sigs[0]`
bound the plumbing and dropped every functional prop (`children` included) — blend's 8 `Styled*`
exports emitted 4 loose strings each and nothing else. When several signatures exist, the one with
parameters and **no type parameters** is preferred; a single-signature generic component
(`VirtualList<T>`) is untouched. Fixture:
[`styled-concrete-signature`](../test/golden/cases/styled-concrete-signature). (#84, #98)

The recovery is **recursive** (#98): the collapse compounds through every `Omit` layer, so
`Omit<Omit<Poisoned, 'className' | 'style'> & Extra, 'ref'>` (blend's `ChartV2` — an inner `Omit`
inside an intersection, wrapped by the standard forwardRef `Omit<…, "ref">`) is descended layer by
layer — each `Omit` unwrapped with its keys accumulated, still-poisoned intersections split into
arms — and the named props are read only off leaf types, where no mapped type has been applied. All
accumulated omit keys are subtracted, so `className`/`style` stay excluded while the seven real
members survive. Fixture: [`forwardref-nested-omit`](../test/golden/cases/forwardref-nested-omit). (#98)

---

## Opaque-module unions
Fixtures: [`opaque-modules`](../test/golden/cases/opaque-modules), [`webapi`](../test/golden/cases/webapi), [`overload-intersection`](../test/golden/cases/overload-intersection), [`vendor-views`](../test/golden/cases/vendor-views), [`literal-run-collapse`](../test/golden/cases/literal-run-collapse)

When a union can't be an `@unboxed` variant — **multiple object shapes**, or **object | array<object>**
(abstract members that `typeof`/`Array.isArray` can't split into a recognized variant shape) — it
becomes an opaque-type module: an abstract `t` plus zero-cost `%identity` `from*` constructors.

**Every arm also gets its inverse `as*` READER (#122).** A module that only had `from*`
writers was write-only — you could put a `seriesLineOptions` into `options.series` but never read one
back (`chartsOptionsSeries_t` is abstract), blocking consumers that inspect/transform existing options
(the portal's `mapOutages` reads `.name`/`.data` off each series). So each arm emits a symmetric
`external as<X>: t => armType = "%identity"` alongside its `from<X>`. It's the
zero-cost reverse view (value passes through unchanged), an **allowed `as*` form**; the caller
discriminates on the union's runtime tag for arm-SPECIFIC fields, while fields common to every arm are
always safe. Literal/tag/`unit` arms get no reader (the value IS its own runtime tag). Symmetric with
the overloaded-function module, which was already reader-based.

The reader gate **mirrors the constructor's naming fallback** rather than re-deriving the arm's
identity — one arm, both doors. It previously required a structured *kind* (record/callback/tuple/named)
or an explicit name hint, while the `from*` name falls back to the arm's kind, so an arm with no
derivable hint got a one-way door: `fromArray: array<string> => t` with **no `asArray`**. That tracked
naming, not soundness, and the tell was `string[]` having no reader while `string[][]` had one (TS names
the inner element `Array`, so a hint existed) — as did `boolean`, only because the collapsed bool arm
hard-codes its name. `asString: t => string` is exactly as unchecked as the `asRecord` beside it; both
require the caller to establish the arm first, which is the module's contract either way. The
consumer-visible cost was Highcharts `ColorType = ColorString | GradientColorObject | PatternObject`,
**returned** by `color(…).get()` and almost always holding the plain string: the only reader that
compiled was `asGradientColorObject`, silently reading a string as a record. 53 of 1624 views modules
across the benchmark baselines had a reader-less arm; 42 were the `string | number | record` shape.
A **type-variable** arm is the one deliberate exclusion — `as<X>: t => 'a` unifies with any type at the
call site, making it a universal unsafe cast rather than a view of one arm.
Fixture: [`views-module-readers`](../test/golden/cases/views-module-readers). (#186)

Three member forms beyond plain `from*` constructors (#39):

| Union member | Module arm |
|---|---|
| a string LITERAL (`'clipping-ancestors' \| Element \| Rect`) | a ready-made constant via a single-value polyvar cast — `external fromClippingAncestors: [#"clipping-ancestors"] => t` + `let clippingAncestors: t = …`. The polyvar admits exactly that one value (it IS the string at runtime), so no open string cast leaks in |
| a LARGE run of string literals (≥ 4 — React's `ElementType`/`keyof JSX.IntrinsicElements` expands to ~170 tag names) | ONE polyvar constructor `external fromTag: [#"a" \| #"div" \| …] => t` instead of ~2N constant lines. Same exactness (admits exactly that set, leak-free), ~85% smaller. A small set (< 4) keeps individual named constants. (#53) |
| `null` / `void` in a **callback return** | `let none: t = fromUnit()` — `unit`'s runtime value IS `undefined` |
| any member carrying an inner imperfection | the WHOLE module is rejected (deep `irHasImperfection` check) — no unflagged `=> string` fake can hide inside a view |
| two arms that produce the **same constructor ident** (`'trap-focus'` vs `'trapFocus'`, or two anon functions) | the WHOLE module is rejected → prop stays flagged (all-cases-or-flag: never silently drop a variant) |
| an anonymous (`__type`) function / array element | named `Fn` / derived from the element's record name — the TS-internal `__type` symbol never leaks into a `from*` constructor |

**Direction matters (construct-only views are produce-position-only).** A views module exposes `from*` constructors but no `as*` accessors, so it is only sound where the value is CONSUMER-produced (a prop, or the return of a consumer-provided callback). For a value the library PRODUCES — a callback PARAM — a construct-only module would be an uninspectable black box, so those positions keep the honest `'a` type-variable salvage / review flag instead. Polarity flips at each function boundary and is tracked through nested callbacks. Locked by [`views-polarity`](../test/golden/cases/views-polarity).

**Return-position views (`<Prop>Target`).** A callback **return** union that can't be discriminated
(`(closeType) => boolean \| HTMLElement \| null \| void`) becomes a construct-only views module —
`FinalFocusTarget.fromBool / fromHTMLElement / none`. Returns are CONSUMER-produced, so construct-only
is complete coverage in that direction (an explicit `\| null` is recovered from the syntactic return
node, since strictNullChecks-off absorbs it). This unlocks the enclosing `@unboxed Bool \| Ref \| Fn`
with an exact `Fn(interactionType => FinalFocusTarget.t)` arm.

**Vendor-record trial.** A dependency-declared object type the library gate refuses (`@floating-ui`'s
`Rect`/`VirtualElement` — small, stable, consumer-CONSTRUCTED shapes an opaque sink could not serve)
gets one sandboxed extraction attempt with a fresh depth budget: accepted **only** if every field of
every pulled entry is imperfection-free and the entry count stays bounded (≤8); anything less rolls
back fully and keeps the honest flag (`Tainted` in the fixture proves the rejection path). Platform
surfaces (lib.*, `@types`, `csstype`) never qualify.

```rescript
module Preset = {
  type t
  external fromDateRangePreset: dateRangePreset => t = "%identity"
  external fromCustomConfig: customConfig => t = "%identity"
  external fromCustomDefinition: customDefinition => t = "%identity"
}
module Boundary = {           // Element | Element[]
  type t
  external fromElement: Dom.element => t = "%identity"
  external fromElements: array<Dom.element> => t = "%identity"
}
```

The prop is typed `…Preset.t` with an `// ⓘ` note listing the constructors. The value passes
straight through (zero runtime cost).

### Reverse `as*` accessors — overloaded functions
An **overloaded function** (≥2 call signatures — a TS intersection of call sigs `A & B`, or a
multi-call-signature interface) has no native ReScript type. It becomes an opaque module with one
zero-cost `%identity` **accessor** per signature (the reverse direction: opaque→concrete), so every
overload stays callable. The consumer picks the view they need.

```rescript
// `((reason?: boolean | string) => void) & ((e: MouseEvent) => void)`
module CloseToastFunc = {
  type t
  external asReason: t => (option<boolOrString> => unit) = "%identity"  // close, optional reason
  external asMouse:  t => (ReactEvent.Mouse.t => unit)   = "%identity"  // use directly as onClick
}
```
Usage: `CloseToastFunc.asReason(closeToast)(None)`; `onClick={CloseToastFunc.asMouse(closeToast)}`.
Accessor names: `as` + the first param's name (`reason` → `asReason`), else the React-event type
(`e: MouseEvent` → `asMouse`), else `asThunk` for a no-arg signature. Bucketed ✅ usable (nothing
dropped); falls back to 🔍 review only if a signature has an untypeable param.

`from*` constructors and `as*` accessors are the **only** sanctioned uses of `%identity` — both are
zero-cost (value-through).

| TypeScript | ReScript |
|---|---|
| `A \| B \| C` (≥2 object shapes) | `module … { fromA / fromB / fromC }` |
| `Element \| Element[]` | `module … { fromElement / fromElements }` |
| `File \| File[]` (with `--webapi`) | `module … { fromFile / fromFiles }` |
| `((a?: T) => void) & ((e: MouseEvent) => void)` (overloaded fn) | `module … { asA: t => (option<T> => unit) / asMouse: t => (ReactEvent.Mouse.t => unit) }` |

---

## Standalone function exports (non-React)
Fixture: [`fn-exports`](../test/golden/cases/fn-exports)

An **ambient-module-only** `.d.ts` (`declare module "pkg" { … }` with no top-level exports — common
in older `@types/*`) has no source module symbol and previously **crashed** "No module symbol",
producing nothing. It now falls back to the ambient module declared in the file (matched to the
`--from` package name) and binds its exports normally. Fixture:
[`ambient-module-only`](../test/golden/cases/ambient-module-only). (#109.1)

A function with **multiple overload signatures** (`parse(input)` / `parse(input, radix)`) bound only
the first, silently dropping the rest. Every overload now binds — the first keeps the bare name, each
other gets a deterministic param-derived suffix (`parseWithRadix`; a same-arity type-only overload →
`wrapForCount`), and **all share the one JS name** (`= "parse"`), the hand-written N-externals idiom.
Overloads that collapse to an identical ReScript signature (e.g. generic params flattened to `string`,
base-ui's `mergeProps`) are deduped so only the distinct arities emit. Fixture:
[`top-level-overloads`](../test/golden/cases/top-level-overloads). (#109.8)

Beyond React components, a package's plain **function exports** (and `const`s whose type has a call
signature) are bound too — this is what lets the generator target non-React TS libraries (Hono,
date-fns, …). Each becomes a `@module external` in one bundled `<Pkg>Bindings.res` file. **Required
params bind positionally; optional params bind as labeled `~name=?`** (a positional external can't
express a trailing optional — `nanoid(size?)` would otherwise force the arg), with a `unit` sentinel
so the optional can be omitted. A homogeneous final rest parameter (`...args: T[]`) is different:
it stays an `array<T>` on the ReScript side and the external gets `@variadic`, so the compiler spreads
the array into separate positional JavaScript arguments. It is never emitted as one optional labeled
array. A heterogeneous rest tuple is explicitly skipped because `@variadic` requires one homogeneous
element type. For a standalone function that skips the export; for a class it skips and reports only
the unsupported constructor/method while retaining the abstract type and every usable sibling. The JS
export name stays in the `= "…"` string, so a reserved or capitalized name still binds. Params and the
return reuse the same `classify` pipeline as component props, so named types land in the shared
`*Types.res` (referenced qualified). Fixture:
[`rest-parameters`](../test/golden/cases/rest-parameters). (#105)

| TypeScript export | ReScript |
|---|---|
| `function add(a: number, b: number): number` | `@module("pkg") external add: (float, float) => float = "add"` |
| `function now(): number` (zero args) | `@module("pkg") external now: unit => float = "now"` — an external can't take no args |
| `function forEach(items: number[], fn: (v: number, i: number) => void): void` | `external forEach: (array<float>, (float, float) => unit) => unit = "forEach"` |
| `function greet(name: string, greeting?: string): string` | `external greet: (string, ~greeting: string=?, unit) => string = "greet"` (optional → labeled `=?`) |
| `function collect(...items: string[]): string` | `@variadic external collect: array<string> => string = "collect"` — `collect(["a", "b"])` compiles to `collect("a", "b")`, not `collect(["a", "b"])` |
| `function format(prefix: string, ...values: number[]): string` | `@variadic external format: (string, array<float>) => string = "format"` — fixed prefix preserved, final array spread |
| `const translate: (p: Point, dx: number, dy: number) => Point` | `external translate: (PkgTypes.point, float, float) => PkgTypes.point = "translate"` (named `Point` → shared record) |
| `const renderThing: (a: Point, b: Point) => JSX.Element` | a **function**, not a `@react.component` — a React FC takes 0 or 1 (props) arg, so a **multi-arg** callable (even one returning JSX) binds as a function and keeps **every** arg. (#63 C4) |
| `const getSlots: (item: Item) => [ReactNode?]` | a **function** — a React element must **be** the return, not merely appear inside a **tuple/array** (`[ReactNode?]`, `ReactNode[]`); such a data-returning util is not a component. (#63 C4) |
| `const ThemeContext: React.Context<ThemeValue>` | `external themeContext: React.Context.t<themeValue> = "ThemeContext"` — a context VALUE, not a faked `@react.component`. React 19 makes a context renderable (element-returning call sig), but the export is a Context object (`<Ctx.Provider value=…>` / `useContext`). Fixture: [`react-context`](../test/golden/cases/react-context). (#63 C6) |
| `declare const FOUNDATION_THEME: FoundationTokenType` (a plain exported const VALUE, no call signature) | `external foundationTheme: TokensTypes.foundationTokenType = "FOUNDATION_THEME"` — a typed value binding through the same shared type registry (the constant's type is the SAME canonical record other bindings consume). Previously such exports fell into the silent "skipped non-component" bucket. Literal const types fold to their base runtime type (`DEFAULT_AVATAR_ALT = "Avatar"` → `string`, `MAX_INITIALS_LENGTH = 2` → `float`, readonly literal tuples → `array<…>`) — the folding is scoped to the const-value path, so a plain literal in a prop/record still keeps its `⚪ loose — was "x"` flag. An **enum MEMBER** (`Size.Sm`, `Mode.A`) is flagged `StringLiteral`/`NumberLiteral` by TS AND `EnumLike`; it is NEVER folded (guarded by `!EnumLike`), so it keeps its generated enum type instead of collapsing to `string`/`float`. Fixture: [`enum-member-literal`](../test/golden/cases/enum-member-literal). **Only a cleanly-modelled type binds** (flag-don't-fake): a constant whose type is opaque/`any`/unresolvable stays skipped (`value-not-modellable`) — and its `any` never generalizes to an output-only `'a` (a const is library-produced/consumer-received; rule #4). A **SCREAMING_SNAKE** name camelCases for the ReScript id (`DEFAULT_POSITION` → `defaultPosition`; the JS name stays in `= "…"`). Gated on `SymbolFlags.Value`, not `valueDeclaration` — a cross-file re-exported **default** const de-aliases to a symbol with no `valueDeclaration`. Fixture: [`const-value-export`](../test/golden/cases/const-value-export). (#105, #108) |

Same buckets apply: a param/return that can't be typed exactly falls back to the flagged placeholder
with a leading `// ⚪ loose` / `// ⚠️ REVIEW` / `// 🛑 BROKEN` comment above the binding (flag-don't-fake).
Bare type-alias/interface exports with no value reference are **not** bound yet — they're still
reported as `skipped` (planned as a later milestone).

**Default exports** ([`default-export`](../test/golden/cases/default-export)) bind the JS name
`= "default"` (the ReScript id keeps the declaration's own name, e.g. `greet`), and carry a flag:
a package that does `module.exports = fn` (plain CJS) exposes the value as the module itself, so
`require("pkg").default` is undefined — the consumer must verify that case at runtime.

**CommonJS `export = value` assignments** are resolved through TypeScript's external-module symbol,
not only `getExportsOfModule`. The latter exposes a callable's merged namespace members (or a
class's `prototype`) but omits the assigned root value — previously `export = cx` emitted only
`cx.bind`, while `export = Counter` emitted nothing and the CLI exited 1. A distinct
`checker.resolveExternalModuleSymbol(moduleSymbol)` result is now processed as a synthetic
`export=`/default entry **after** the ordinary members: callables reuse the standalone-function path,
classes reuse the `type t` + `@new`/`@send`/`@get` path, and merged namespace members still emit once.
The ordering is load-bearing: when a merged namespace member shares the root's name (the real clsx
shape — `module.exports = e; module.exports.clsx = e`), the member's real JS name (`= "clsx"`) works
under both CommonJS and ESM targets, while the root's `= "default"` is `undefined` under a CommonJS
target (`require("clsx").default`). The named member therefore wins the dedup, and the
interop-dependent root binding is emitted only when no same-named member exists. The default/CJS
runtime caveat remains visible above a root binding. Fixtures:
[`export-equals-callable`](../test/golden/cases/export-equals-callable),
[`export-equals-class`](../test/golden/cases/export-equals-class),
[`export-equals-merged-callable`](../test/golden/cases/export-equals-merged-callable). (#102)

**Return-only generics** ([`fn-optional-generic`](../test/golden/cases/fn-optional-generic)) are
demoted to their constraint, never `'a`. A type parameter used *only* in the return doesn't
round-trip, so `'a` would be unsound (rule #4): `nanoid<T extends string>(size?): T` becomes
`(~size: int=?, unit) => string`, not `=> 'a`. A param like `pluck<T>(items: T[]): T` keeps `'a`,
because `T` *does* round-trip (it appears in a parameter).

---

## Class exports (non-React)
Fixtures: [`class-exports`](../test/golden/cases/class-exports), [`react-class-component`](../test/golden/cases/react-class-component)

A `class` export binds to its **own `<ClassName>.res` file** (a file *is* a ReScript module) holding
the canonical abstract-`type t` pattern: constructor → `@new`, instance methods → `@send` (the
instance is the first arg), data properties / getters → `@get`. Member param/return types reuse the
same `classify` pipeline, so records/enums/unions land in the shared `*Types.res`.

**Static members and setters (#109.4).** `static create()` / `static readonly VERSION` live on the
constructor/static type and were silently dropped; they now bind THROUGH the class object with
`@scope("ClassName")` — a static method as `@module @scope external create`, a static value as a
plain `@module @scope external`. A `set value(v)` accessor (previously absent) emits `@set external
valueSet: (t, V) => unit` — the `Set` suffix keeps the id off the `@get`. A get-only accessor / readonly
field stays `@get`-only; a **write-only** accessor (`set token(v)` with no getter) emits *only* the
`@set` — no `@get`, since there is nothing to read at runtime. When a static and an instance member
share a name (`static create()` alongside instance `create()`), the static's ReScript id is
disambiguated with a `Static` suffix (`createStatic`) so the two `external`s can't shadow each other
— the JS name and `@scope` are unchanged, so the runtime call is identical.
Fixture: [`class-statics-setters`](../test/golden/cases/class-statics-setters).

**React CLASS components are the exception (#101).** A `class Slider extends React.Component<Props>`
has *construct* signatures, not *call* signatures, so `isReactComponent` (call-sig based) missed it
and it bound as an unusable `@new external make: unit => t` + `@send render` — wrong ctor arity, not
usable in JSX. React renders a class component identically to an FC, so a class whose heritage matches
`^(Pure)?Component$` now binds `@module @react.component external make` from its `Props` — `P` in
`Component<P>`, or the constructor's `props` param when it extends `Component` un-parameterized — the
same emit path an FC uses. The Component **heritage is required**: a `render()` method alone is NOT
enough, because canvas/chart/D3 renderers and custom-element wrappers ship `render(): HTMLElement` + a
constructor yet are not React components — firing on `render()` alone would reintroduce the exact
silently-wrong output this fixes. A plain (non-React) class is unaffected and keeps the
`@new`/`@send`/`@get` pattern above (and doesn't get an orphan `InstanceTypes` nominal). Heritage is
name-matched syntactically (like the HtmlAttrs detection), so it works for real `@types/react` and
self-contained stubs alike. Still ships in react-slick / react-datepicker / draft-js / recharts v1.

| TypeScript | ReScript |
|---|---|
| `class Slider extends React.Component<{ value: number; onChange?: … }>` | `@module("pkg") @react.component external make: (~value: float, ~onChange: …=?) => React.element = "Slider"` (was `@new external make: unit => t`) |
| `class Store { constructor(n: number); get(): number }` (plain class) | `@new external make: (~n: float) => t` / `@send external get: (t) => float` — unchanged |

Method/constructor params bind as **labeled args** (unlike [function exports](#standalone-function-exports-non-react),
which are positional) — class APIs lean on optional params, and ReScript only allows optionals when
labeled. A trailing optional gets a `unit` sentinel, the standard ReScript pattern. A homogeneous
final rest array becomes a positional final parameter with `@new @variadic` or `@send @variadic`,
using the same JS calling-convention rule as standalone functions. If one class member instead has an
unsupported tuple rest (common in typed event emitters such as `emit<K>(event, ...args: Events[K])`),
only that member is omitted and added to the skipped list; the constructor/type/sibling methods still
emit. An unsupported constructor similarly omits `make` but retains the class type and methods.

**The `InstanceTypes` sink.** Every class's abstract instance type lives in a single dependency-free
module, `InstanceTypes` (`type counter`, `type tracker`, …). Each class file aliases its own
(`type t = InstanceTypes.counter`), and *every* reference to a class — from another class, or from a
shared record — points at the sink, **not** at the class file. This is deliberate: it makes the
instance type a dependency *sink* (it imports nothing), so a `*Types.res` record that mentions a
class can never form a cross-file cycle back through the class file (see
[`class-type-cycle`](../test/golden/cases/class-type-cycle)). It also means a reference to a class
we don't fully emit (e.g. a generic one) still resolves to its abstract type — never a dangling
`X.t`. A self-reference inside the class's own file still renders as the tidy bare `t`.

| TypeScript | ReScript (in `Counter.res`, with `type t = InstanceTypes.counter`) |
|---|---|
| `class Counter { constructor(start: number, step?: number) }` | `@new @module("pkg") external make: (~start: float, ~step: int=?, unit) => t = "Counter"` |
| `increment(by: number): Counter` (returns self) | `@send external increment: (t, ~by: float) => t = "increment"` |
| `append(separator: string, ...values: string[]): string` | `@send @variadic external append: (t, ~separator: string, array<string>) => string = "append"` |
| `get(...): HonoBase<…>` (returns a NON-exported first-party base — hono's chaining shape) | `@send external get: (t, …) => t = "get"` — base-class symbols of exported classes register transitively (ambiguity-guarded; **library** bases like `Date`/`EventTarget` are never claimed). Fixture: [`class-self-return`](../test/golden/cases/class-self-return) |
| `get value(): number` | `@get external value: t => float = "value"` |
| `reset(): void` | `@send external reset: (t) => unit = "reset"` |
| `watch(counter: Counter): void` (other class, in `Tracker.res`) | `@send external watch: (t, ~counter: InstanceTypes.counter) => unit = "watch"` |

Same flag-don't-fake buckets apply per member. **First-slice scope:** non-generic classes,
constructor + instance methods + getters. **Static members and generic class type parameters
(`class Hono<E, S>`) are not bound yet** — generic classes bind their non-generic surface and flag
the rest.

### Structural record dedup
Fixture: [`generic-record-dedup`](../test/golden/cases/generic-record-dedup)

Shared records are deduped by **structure**, not just by TypeScript type id. A generic library
(Hono, Effect, anything with phantom-typed builders) produces hundreds of *distinct* instantiations
of the same shape — `Router<S & {a}>`, `Router<S & {a} & {b}>`, … — that become **byte-for-byte
identical once the phantom generics widen** to `string`/opaque. Keying only on type id would emit one
record per instantiation (Hono: **1728** near-identical `honoNNN` records, a 1.3 MB file). So after a
record's fields are built, its structural signature is hashed; an identical existing record is reused
and the duplicate dropped (recursive records carry a self-key, so they never falsely merge). For Hono
this collapses **2040 → ~180** shared types and lets the whole binding compile. `opaque`/`review`/
`unknown`/`any` all hash the same (they render to the same placeholder), so widened duplicates merge.

---

## Web platform types (gated on `--webapi`)
Fixture: [`webapi`](../test/golden/cases/webapi)

| TypeScript | ReScript (`--webapi`) | ReScript (default) |
|---|---|---|
| `File` | `Webapi.File.t` | `WebTypes.file` (module mode — abstract, passable) or ⚪ flagged `string` (single-file) |
| `FileList` | `Webapi.FileList.t` | `WebTypes.fileList` / ⚪ `string` |
| `FormData` | `Webapi.FormData.t` | `WebTypes.formData` / ⚪ `string` |

`--webapi` is auto-enabled when the target project depends on `rescript-webapi`; otherwise the CLI
asks (or flags the props). `(d: FormData) => void | Promise<void>` → `Webapi.FormData.t => 'a`.

### The `WebTypes` sink (always on, module mode)
Fixture: [`web-platform-types`](../test/golden/cases/web-platform-types)

Web-platform **classes** map to abstract types in a dependency-free generated `WebTypes.res`
(the [`InstanceTypes`](#class-exports-non-react) pattern) — zero-cost, honest (no fake
structure), and chainable, instead of flagged `string` placeholders. Only types actually
referenced are emitted. Guarded on the symbol being **declared in lib.dom/lib.webworker**, so a
package's own class named `Response` is never hijacked.

| TypeScript | ReScript |
|---|---|
| `Request`, `Response`, `Headers`, `URL`, `URLSearchParams`, `AbortSignal`, `AbortController`, `Blob`, `ReadableStream`, `WritableStream`, `WebSocket` | `WebTypes.request`, `WebTypes.response`, … (abstract `type` per name) |
| `fetch(req: Request): Response \| Promise<Response>` (sync-or-async value) | `(t, ~req: WebTypes.request) => promise<WebTypes.response>` — `await` handles a bare value at runtime; an `@unboxed` can't discriminate two object types |
| `Promise<T>` (bare) | `promise<t>`; `Promise<void>` → `promise<unit>` |

Deliberately excluded from the sink: collision-prone ambient names (`Event`, `Body`, `Text`).
Future work (not gated yet): upgrading a verified subset to `Webapi.Fetch.*` under `--webapi`.
Single-file (`--file`/`--stdout`) mode keeps the flagged fallback (no second output file).

---

## Namespace exports (`export * as NS`)
Fixture: [`namespace-exports`](../test/golden/cases/namespace-exports)

A component whose VALUE is reachable as a namespace member binds **through the namespace
object** — the flat re-export may be `export type *` (type-only), in which case a flat
binding (`= "AccordionRoot"`) is `undefined` at runtime (base-ui's actual shape; this was
a runtime-correctness bug, not just ergonomics):

| TypeScript | ReScript |
|---|---|
| `export * as Accordion from './parts'` + member `Root` | `AccordionRoot.res`: `@module("pkg") @scope("Accordion") external make: … = "Root"` |
| (per namespace with ≥1 extracted component) | `Accordion.res`: `module Root = AccordionRoot` … — zero-cost aliases enabling the documented `<Accordion.Root>` JSX idiom |

Scope binding is correct whether or not a flat VALUE export also exists. A namespace whose
name collides with an emitted module is skipped (`ns-name-collision`). Namespaced classes /
functions are a follow-up — only components bind through namespaces today.

---

## Compound-component statics (`Menu.Item`, `Select.Option`)
Fixture: [`compound-component-statics`](../test/golden/cases/compound-component-statics)

A component VALUE that carries other components as properties — `const Menu: FC<MenuProps> &
{ Item: FC<ItemProps> }`, the dominant pre-Radix idiom (antd, react-bootstrap, headlessui). Each
component-typed own value-property becomes a **sibling module bound through the parent object**
(the same `@scope` mechanism as namespace exports — runtime-correct because the static lives ON
the parent value), and the parent file ends with zero-cost aliases enabling the documented JSX
idiom. Own-property enumeration reuses the callable-with-properties filter (#103): vendor-declared
members (`FC.displayName`, `propTypes`) and phantom brands never count.

| TypeScript | ReScript |
|---|---|
| `const Menu: FC<{open?}> & { Item: FC<{label}> }` | `MenuItem.res`: `@module("pkg") @scope("Menu") external make: (~label: string) => React.element = "Item"`; `Menu.res` ends with `module Item = MenuItem` → `<Menu.Item label="…" />` works |
| `Menu.VERSION: string` (non-component static) | **reported** in the skipped list (`Menu.VERSION`, `compound-static-not-a-component`) — previously every static vanished silently |
| `const Select: FC<…> & { Option: typeof SelectOption }` where `SelectOption` is ALSO exported flat | no duplicate sibling — the static dedupes by type identity and `Select.res` aliases the existing flat module (`module Option = SelectOption`, bound `= "SelectOption"` which is runtime-real) |
| `const Table: FC<…> & { Summary: FC<…> & { Row: FC<…> } }` (nested, antd's `Table.Summary.Row`) | the inner static binds with a scope PATH — `TableSummaryRow.res`: `@scope(("Table", "Summary")) … = "Row"` — and each level aliases its children, so `<Table.Summary.Row />` compiles to `pkg.Table.Summary.Row` (depth-capped defensively) |

(#100)

---

## Worked examples (from real `@juspay/blend-design-system` work)

| Real prop | Shape | Resolution | Pattern |
|---|---|---|---|
| `Menu.collisonBoundaryRef` | `Element \| Element[]` | `module CollisonBoundaryRef { fromElement / fromElements }` | [opaque module](#opaque-module-unions) |
| `DateRangePicker.customPresets` | `(A \| B \| C)[]` | `module PresetsConfig { from… }` | opaque module |
| `Upload.value` / `onChange` | `File \| File[]` | `module UploadFormValue { fromFile / fromFiles }` | opaque module + `--webapi` |
| `DrawerPortal.container` | `Element \| DocumentFragment` | `Dom.element` + note | [DOM union](#react-valued--dom-valued-props) |
| `DataTable.*` | `DataTableProps<Record<string,unknown>>` | re-genericized `'a`, `keyof T`→`string`, `unknown`→`JSON.t` | [erased generic](#generics--erased-generics) |
| `DataTable.advancedFilterComponent` | `ComponentType<AdvancedFilterProps>` | `React.component<advancedFilterProps>` | [component prop](#react-valued--dom-valued-props) |
| `*.formAction` | `(fd: FormData) => void \| Promise<void>` | `Webapi.FormData.t => 'a` | [callback](#events--callbacks) |
| `Menu.virtualItemHeight` | `number \| ((…) => number)` | `@unboxed … = Num(float) \| Fn(…)` | [@unboxed](#unboxed-unions) |
| `TextInput.type` | `HTMLInputTypeAttribute` | enum (open-union escape dropped) | [enum](#string-literal-unions--enums) |

---

## Known issues

_None currently in the type-mapping layer._ (The `*EventHandler` alias `unit => unit` bug — where
`EVENT_HANDLERS` emitted `{arg}` while `renderType` read `params` — is **fixed** and covered by the
[events-callbacks](../test/golden/cases/events-callbacks) golden.)

Broader generator gaps tracked outside this file (export/file targeting, not type mapping): binding
component **token** shapes instead of `*Props`, orphaned `*V2Types.res` with no `make`, binding
non-existent package exports, deep `dist/...` imports. See the blend `BINDINGS_REVIEW.md`.

---

## Maintenance

This file is a **living contract**, not just docs. When you add or change a mapping:

1. **Update the relevant table here** (and [Worked examples](#worked-examples-from-real-juspayblend-design-system-work) / [Known issues](#known-issues) if applicable).
2. **Add or extend a fixture** under [`test/golden/cases/<name>/`](../test/golden/cases) — a
   self-contained `index.d.ts` (inline stubs + `lib.dom`, no installs) plus `args.json`.
3. **Regenerate the golden:** `npm run test:golden:update`, then eyeball the diff for correctness.
4. **Verify:** `npm test` (smoke + golden snapshot) and `npm run test:compile` (goldens compile on
   ReScript) both pass.

CI runs the snapshot diff **and** the compile check on every PR (both blocking), so output can't
drift from this reference without a failing build.
