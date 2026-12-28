// ============================================================================
// extract.mjs — STAGE 2 of the pipeline (the "brain"): a .d.ts -> normalized IR.
//
// It boots the real TypeScript compiler and uses the type-CHECKER (not the raw
// syntax tree) to read types. The checker is what resolves `Omit`, intersections,
// `RefAttributes`, indexed-access, imports, and generics into a flat, fully-
// computed property list — things a regex/text approach can never see.
//
// Output is the IR: a neutral data object describing the component's props and
// the types they need (enums, @unboxed variants, records). emit.mjs turns the IR
// into ReScript. The two never share concerns: this file knows TS, not ReScript.
//
// Mental model for classify(): get a Type -> ask which category it is (.flags)
// -> if it's a container (array/union/object/function), recurse into the inner
// type(s). See test/DEMOS.md for a hands-on walkthrough of these compiler calls.
// ============================================================================

import ts from 'typescript'
import { dirname, join, relative, sep } from 'path'
import { createRequire } from 'module'
import { DOM_ELEMENT_BY_LOWER, DOM_PROPS_FIELDS, RESCRIPT_RESERVED } from './stdlib-types.mjs'
import { TS_NAME_TO_GROUP, chainFields } from './html-attrs.mjs'
import { label } from './emit.mjs'
import { splitCounter, parseResBody, canonLive, extendsRecord, reclaimable, rekeyRefs } from './name-reclaim.mjs'

/** Map a TS DOM element name to the exact built-in Dom type, e.g.
 *  `HTMLDivElement` -> `Dom.htmlDivElement`; falls back to `Dom.element`. */
function domElementType(name) {
    const specific = DOM_ELEMENT_BY_LOWER.get(String(name).toLowerCase())
    return specific ? `Dom.${specific}` : 'Dom.element'
}

/** Is this type declared in a known library (not first-party)? Used to avoid
 *  generating records for React/DOM/csstype/styled-components library objects. */
function isLibraryType(type) {
    const sym = type.aliasSymbol || (type.getSymbol && type.getSymbol()) || type.symbol
    const decl = sym && sym.getDeclarations && sym.getDeclarations()[0]
    const file = (decl && decl.getSourceFile().fileName) || ''
    return /node_modules\/(@types|typescript|csstype|styled-components|@floating-ui)\//.test(file) ||
        /\/lib\.(dom|es|scripthost)/.test(file)
}

/** Builtin generic containers whose instantiations all share ONE global `lib.es` symbol
 *  (`Array<A>` and `Array<B>` are the same `Array` symbol; likewise `Map`/`Set`/`Promise`/…).
 *  That shared symbol fools the same-generic-record union collapse into treating `Map<A> | Map<B>`
 *  as one record and building it from the container's prototype methods. Detected by name + a
 *  `isLibraryType` guard so a first-party type coincidentally named `Map` is NOT excluded. (#68) */
const BUILTIN_CONTAINERS = new Set([
    'Array', 'ReadonlyArray', 'Map', 'ReadonlyMap', 'WeakMap', 'Set', 'ReadonlySet', 'WeakSet', 'Promise',
])
function isBuiltinContainer(type, checker) {
    if (checker.isArrayType?.(type)) return true
    const s = (type.getSymbol && type.getSymbol()) || type.symbol
    return !!(s && BUILTIN_CONTAINERS.has(s.getName()) && isLibraryType(type))
}

/** A VENDOR library type: declared in a dependency package the library gate blocks, but
 *  NOT a platform surface (lib.*, @types/react, typescript, csstype — those have dedicated
 *  handling). Since isLibraryType's denylist is what blocks, this is EFFECTIVELY an
 *  allowlist of @floating-ui and styled-components today (every other node_modules
 *  package already passes the first record gate). Vendor records that extract perfectly
 *  may pass via `trialVendorRecord` (#39: @floating-ui's `Rect`, `VirtualElement` —
 *  small, stable, CONSUMER-CONSTRUCTED shapes that an opaque sink could not serve). */
function isVendorLibType(type) {
    const sym = type.aliasSymbol || (type.getSymbol && type.getSymbol()) || type.symbol
    const decl = sym && sym.getDeclarations && sym.getDeclarations()[0]
    const file = (decl && decl.getSourceFile().fileName) || ''
    return /node_modules\//.test(file) &&
        !/node_modules\/(@types|typescript|csstype)\//.test(file) &&
        !/\/lib\.(dom|es|scripthost)/.test(file)
}

// TS utility-type aliases that WRAP another type: the alias itself lives in lib.es5,
// but the CONTENT is the inner type arg. We "see through" them so `Partial<MenuProps>`
// (and nested `Partial<Omit<…>>`) still resolves to its first-party object instead of
// being rejected as a "library" type. `Record` is handled earlier (as a dict) and
// `Exclude`/`Extract` resolve to unions, so neither belongs here.
const UTILITY_ALIASES = new Set(['Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'NonNullable'])

/** Recursively descend `Partial<Omit<X, …>>` → `X` by following the first alias type
 *  argument while the alias is a known utility wrapper. Returns the innermost type
 *  (or the input unchanged if it isn't a utility wrap). */
function unwrapUtility(type) {
    let t = type
    for (let i = 0; i < 8; i++) {
        const a = t.aliasSymbol && t.aliasSymbol.getName()
        if (!a || !UTILITY_ALIASES.has(a)) break
        const inner = t.aliasTypeArguments && t.aliasTypeArguments[0]
        if (!inner) break
        t = inner
    }
    return t
}

// ── Shared-type registry (module mode) ──────────────────────────────────────
// When generating a whole package, every named/anonymous type is registered ONCE
// in a module-level `shared` registry (keyed by `type.id`), assigned a HOME module
// derived from its source `.d.ts`, and referenced from there — so `tooltipSide`
// isn't redeclared in 8 files. emit.mjs groups these by home, merges cyclic groups
// (SCC), and emits one `*Types.res` per module. Single-file mode doesn't use this.

/** The declaring `.d.ts` file of a type (via its alias/symbol), or null. */
function declFileOf(type) {
    const sym = (type.aliasSymbol) || (type.getSymbol && type.getSymbol()) || type.symbol
    const decl = sym && sym.getDeclarations && sym.getDeclarations()[0]
    return decl ? decl.getSourceFile().fileName : null
}

/** Derive a ReScript type-module name from a source path:
 *  `.../components/Tooltip/types.d.ts` -> `TooltipTypes`; non-component or
 *  unknown sources fall back to the parent dir, else `CommonTypes`. */
function homeModuleOf(file) {
    if (!file) return 'CommonTypes'
    const cm = file.match(/\/components\/([^/]+)\//)
    let base
    if (cm) base = cm[1]
    else {
        const parts = file.replace(/\.d\.ts$/, '').split('/')
        base = parts[parts.length - 2] || parts[parts.length - 1] || 'Common'
    }
    base = base.replace(/[^a-zA-Z0-9]+/g, ' ').trim().split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
    if (!/^[A-Z]/.test(base)) base = 'M' + base
    return base + 'Types'
}

/** Home module for a generated type — by its (unwrapped) declaration file,
 *  falling back to the current component's source file for anonymous types. */
function homeOf(type, ctx) {
    return homeModuleOf(declFileOf(unwrapUtility(type)) || ctx.sourceFile)
}

/** A machine-stable declaration path for the public-name registry. Absolute install/workspace paths
 *  must never become identity: `node_modules/hono/...` is stable across machines, while local inputs
 *  are made relative to the extraction root. */
function stableDeclPath(file, shared) {
    if (!file) return '<synthetic>'
    const normalized = String(file).replace(/\\/g, '/')
    const marker = '/node_modules/'
    const ix = normalized.lastIndexOf(marker)
    if (ix >= 0) return normalized.slice(ix + marker.length)
    if (shared?.sourceRoot) {
        const rel = relative(shared.sourceRoot, file).replace(/\\/g, '/')
        if (rel && !rel.startsWith('/')) return rel
    }
    return normalized.split('/').slice(-4).join('/')
}

/** Source-qualified symbol name with TypeScript's machine-specific quoted module prefix removed. */
function sourceQualifiedTypeName(type, ctx) {
    if (!type) return ''
    const named = typeName(type)
    if (!named || named === '__type') return ''
    const symbol = type.aliasSymbol || type.getSymbol?.() || type.symbol
    let qualified = named
    try { qualified = ctx.checker.getFullyQualifiedName(symbol) || named } catch { /* use source name */ }
    return qualified.replace(/^"[^"]+"\./, '')
}

/** A shallow source-level type-argument identity. Named arguments stay stable when their fields
 *  evolve; primitive/literal arguments identify genuinely distinct generic instantiations. An
 *  anonymous argument uses its source declaration slot, never its fields/rendered shape. */
function typeArgAnchor(type, ctx, depth = 0) {
    if (!type || depth > 2) return '?'
    const flags = type.flags || 0
    if (flags & ts.TypeFlags.String) return 'string'
    if (flags & ts.TypeFlags.Number) return 'number'
    if (flags & ts.TypeFlags.Boolean) return 'boolean'
    if (flags & ts.TypeFlags.BigInt) return 'bigint'
    if (flags & ts.TypeFlags.Undefined) return 'undefined'
    if (flags & ts.TypeFlags.Void) return 'void'
    if (flags & ts.TypeFlags.Null) return 'null'
    if (flags & ts.TypeFlags.StringLiteral) return JSON.stringify(type.value)
    if (flags & ts.TypeFlags.NumberLiteral) return String(type.value)
    if (flags & ts.TypeFlags.BooleanLiteral) return String(type.intrinsicName)
    if (flags & ts.TypeFlags.TypeParameter) return 'param:' + (type.symbol?.getName?.() || '?')
    const named = sourceQualifiedTypeName(type, ctx)
    if (named) {
        const args = type.aliasTypeArguments ||
            ((type.objectFlags & ts.ObjectFlags.Reference) ? (ctx.checker.getTypeArguments?.(type) || []) : [])
        return 'named:' + named + (args.length ? `<${args.map((a) => typeArgAnchor(a, ctx, depth + 1)).join(',')}>` : '')
    }
    const elem = ctx.checker?.isArrayType?.(type) && ctx.checker.getTypeArguments(type)[0]
    if (elem) return 'array<' + typeArgAnchor(elem, ctx, depth + 1) + '>'
    const declaration = anonymousDeclAnchor(type)
    if (declaration) return 'decl:' + declaration
    return 'anonymous'
}

/** Source-syntax location for an anonymous declaration, expressed only through named ancestors and
 *  child roles—not byte offsets or member contents. Thus editing fields inside `{...}` keeps the
 *  identity, while two arms of `A | B`, two generic arguments, or two differently named methods are
 *  distinct. This is the anonymous counterpart of a symbol's qualified name. */
function anonymousDeclAnchor(type) {
    const symbol = type?.aliasSymbol || type?.getSymbol?.() || type?.symbol
    const decl = symbol?.getDeclarations?.()?.[0]
    if (!decl) return ''
    const parts = []
    let node = decl
    const arrayRoles = ['types', 'typeArguments', 'parameters', 'typeParameters', 'members', 'elements']
    const scalarRoles = [
        'type', 'elementType', 'returnType', 'trueType', 'falseType', 'checkType', 'extendsType',
        'constraint', 'default', 'objectType', 'indexType', 'nameType', 'templateType',
    ]
    while (node?.parent && !ts.isSourceFile(node.parent)) {
        const parent = node.parent
        let role = ''
        for (const key of arrayRoles) {
            const values = parent[key]
            if (values && typeof values.indexOf === 'function') {
                const index = values.indexOf(node)
                if (index >= 0) { role = `${key}[${index}]`; break }
            }
        }
        if (!role) for (const key of scalarRoles) {
            if (parent[key] === node) { role = key; break }
        }
        if (role) parts.unshift(`${ts.SyntaxKind[parent.kind]}.${role}`)
        const name = parent.name?.getText?.()
        if (name) parts.unshift(`${ts.SyntaxKind[parent.kind]}:${name}`)
        node = parent
    }
    return parts.join('/')
}

/** Permanent source identity for a generated public declaration. Display-name and representation
 *  algorithms are deliberately absent: changing record-vs-variant handling, home-module heuristics,
 *  or a naming threshold must not manufacture a new identity. A named type uses declaration file +
 *  source-qualified name + named type arguments. An anonymous type uses its exported owner/property
 *  path, the same intrinsic location that already drives #90's stable naming. */
function publicAnchor(type, ctx, _kind, fallbackBase, _originHome) {
    const named = type && typeName(type)
    const file = stableDeclPath((type && declFileOf(type)) || ctx.sourceFile, ctx.shared)
    let subject
    if (named && named !== '__type') {
        // The declaration file is already an explicit part of the identity. The helper strips the
        // absolute quoted path TypeScript prefixes to a fully-qualified module export.
        const qualified = sourceQualifiedTypeName(type, ctx)
        const args = type.aliasTypeArguments ||
            ((type.objectFlags & ts.ObjectFlags.Reference) ? (ctx.checker.getTypeArguments?.(type) || []) : [])
        subject = `named:${qualified}` + (args.length ? `<${args.map((a) => typeArgAnchor(a, ctx)).join(',')}>` : '')
    } else {
        const path = [ctx.identityRoot, ...(ctx.path && ctx.path.length ? ctx.path : [fallbackBase])]
            .filter(Boolean).map((p) => String(p)).join('.')
        // `ctx.path` can intentionally be shared by several anonymous projections of one property
        // (Hono's Context return helpers). A source-syntax location separates inline union arms and
        // generic arguments without incorporating their fields; a named union/intersection
        // composition distinguishes checker-created projections that have no declaration of their
        // own. The frozen slot is only the last fallback for a truly synthetic anonymous type.
        const declaration = anonymousDeclAnchor(type)
        const composition = type && (type.isIntersection?.() || type.isUnion?.())
            ? `|composition:${(type.types || []).map((t) => typeArgAnchor(t, ctx)).join('&')}`
            : ''
        const sourceSlot = declaration ? `decl:${declaration}` : `slot:${String(fallbackBase)}`
        subject = `path:${path}|${sourceSlot}${composition}`
    }
    return `${file}|${subject}${ctx.noPolyTag ? '|reading:no-poly-tag' : ''}${ctx.resolveBound ? '|reading:resolve-bound' : ''}`
}

/** Stable use-site projection, used only when one named upstream identity legitimately materializes
 *  as several distinct generated declarations (conditional/generic readings). It is source/owner
 *  path based; representation kind and output shape remain excluded. */
function publicProjection(ctx, fallbackBase) {
    return [ctx.identityRoot, ...(ctx.path && ctx.path.length ? ctx.path : [fallbackBase])]
        .filter(Boolean).map((p) => String(p)).join('.')
}

function seedPublicAnchor(entry, type, ctx, kind, fallbackBase, originHome = entry.home) {
    const anchor = publicAnchor(type, ctx, kind, fallbackBase, originHome)
    entry._publicAnchors = new Set([anchor])
    const sourceBase = (type && typeName(type) && typeName(type) !== '__type') ? typeName(type) : fallbackBase
    entry._publicProjections = new Map([[anchor, new Set([publicProjection(ctx, sourceBase)])]])
    entry._originHome = originHome
    entry._identityBase = sourceBase
    return entry
}

function seedSyntheticAnchor(entry, anchor) {
    entry._publicAnchors = new Set([anchor])
    entry._publicProjections = new Map([[anchor, new Set([anchor])]])
    entry._originHome = entry.home
    entry._identityBase = entry.base || entry.name
    return entry
}

function mergePublicAnchors(canon, other) {
    if (other?._publicAnchors?.size) {
        if (!canon._publicAnchors) canon._publicAnchors = new Set()
        for (const anchor of other._publicAnchors) canon._publicAnchors.add(anchor)
    }
    if (other?._publicProjections?.size) {
        if (!canon._publicProjections) canon._publicProjections = new Map()
        for (const [anchor, projections] of other._publicProjections) {
            if (!canon._publicProjections.has(anchor)) canon._publicProjections.set(anchor, new Set())
            for (const projection of projections) canon._publicProjections.get(anchor).add(projection)
        }
    }
    if (other.compatNames?.length) {
        canon.compatNames = [...new Set([...(canon.compatNames || []), ...other.compatNames])]
    }
}

/** A generic type argument that's really a "fill-in-anything" placeholder — the export
 *  erased a `<T>` by instantiating it to `unknown` / `any` / `{}` / `Record<string, unknown>`.
 *  Such args are recovered as ReScript type variables, not bound concretely.
 *  A real shape (named props) or a typed record (`Record<string, string>`) returns false. */
function isPlaceholderArg(t, checker) {
    if (t.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) return true
    if (t.flags & ts.TypeFlags.Object) {
        if (t.getProperties().length) return false // a concrete shape, not a placeholder
        const idx = checker.getIndexInfoOfType(t, ts.IndexKind.String)
        if (!idx) return true // bare `{}`
        return !!(idx.type.flags & (ts.TypeFlags.Unknown | ts.TypeFlags.Any)) // Record<string, unknown>
    }
    return false
}

/** ReScript pervasive type constructors a generated type must never shadow. An upstream
 *  interface named `Array`/`Option`/… would lower to `array`/`option` and, emitted bare,
 *  shadow the builtin within its module — so `array<string>` then fails to compile ("the
 *  type array is not generic"). `uniqueName` suffixes these exactly like a name collision. */
const RESERVED_TYPE_NAMES = new Set([
    'array', 'option', 'list', 'string', 'int', 'float', 'bool', 'char', 'bytes',
    'unit', 'result', 'dict', 'promise', 'lazy_t', 'exn', 'ref',
])

/** A globally-unique ReScript type name (suffix on collision) so two domains that
 *  merge into one module via SCC never clash — and never a pervasive builtin name.
 *  With every anonymous base path-anchored (#90/#96), the numeric suffix is a LAST RESORT
 *  (same-name distinct library types, or distinct shapes at one path); each hit is recorded
 *  on `shared.counterHits` so the CLI can surface it — a counter firing means a name that
 *  can renumber across versions, a stability smell worth seeing, not business as usual. */
function uniqueName(base, shared) {
    let n = base, i = 2
    while (shared.names.has(n) || shared.compatNames?.has(n) || RESERVED_TYPE_NAMES.has(n)) n = base + i++
    if (n !== base && !RESERVED_TYPE_NAMES.has(base)) (shared.counterHits || (shared.counterHits = [])).push(n)
    shared.names.add(n)
    return n
}

/** A short, deterministic, version-stable content token (base36) — the LAST-resort disambiguator
 *  for two distinct shapes sharing a base AND a home. Unlike an encounter-order counter it is a
 *  pure function of the shape, so adding/removing a sibling never renumbers it. (#90 residual) */
export function shapeHash(sig) {
    let h = 2166136261 >>> 0 // FNV-1a
    for (let i = 0; i < sig.length; i++) { h ^= sig.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0 }
    return h.toString(36).slice(0, 5)
}

/** Kinds whose names are stabilized (a shared base = a shape/name that must not renumber). */
const STABILIZE_KINDS = new Set(['record', 'enum', 'unboxed', 'opaque', 'tagVariant'])

/** Canonical per-shape signature used both to detect a genuine collision and to seed the hash
 *  fallback — reuses `recordSig` for records (identical to the dedup key, so post-dedup distinct
 *  entries always differ) and the member set for enum/unboxed/opaque. */
/** A `@tag` variant's shape: the discriminant + every branch's literal, ctor and fields. (#167) */
function tagVariantSig(e, enc) {
    return 'tagv:' + JSON.stringify([e.tag, (e.branches || []).map((b) =>
        [b.literal, b.ctor, b.fields.map((f) => [f.name, !!f.optional, enc(f.type)])])])
}

/**
 * Values that come from the SOURCE — string literals, `@as` payloads, polyvar tag sets — can contain
 * the very characters a hand-rolled `join`/`+` encoding uses as separators, which makes the encoding
 * AMBIGUOUS: `['a|b','c','d','e'].join('|')` and `['a','b|c','d','e'].join('|')` are both
 * `"a|b|c|d|e"`. Since these signatures are DEDUP KEYS, an ambiguity means two genuinely different
 * shapes can collapse onto one entry — the second redirected to constructors accepting the wrong
 * literals. `JSON.stringify` over structured arrays is unambiguous by construction (it escapes the
 * separators), so no source value can ever forge a boundary. (#183 review)
 */
function entrySig(e) {
    if (e.kind === 'record') return recordSig(e)
    if (e.kind === 'tagVariant') return tagVariantSig(e, typeSig)
    // tparams MUST be part of the signature: a generic `portalStyle<'a>` and a non-generic
    // `portalStyle` @unboxed are NOT the same shape — merging them applies `<'a>` to a
    // non-generic type (compile break).
    const tp = e.tparams || []
    if (e.members) return e.kind + ':' + JSON.stringify([tp, e.members.map((m) =>
        [m.ctor || m.name || '', m.as, m.tagSet || null, !!m.none, m.type ? typeSig(m.type) : null])])
    return e.kind + ':' + JSON.stringify([tp, e.name || ''])
}

/**
 * A PURELY STRUCTURAL signature of a shared entry, for #90's stable-name hash — like `entrySig`,
 * but a `typeRef` to another entry recurses into THAT entry's SHAPE instead of encoding its
 * `type.id`-based key. `entrySig`/`recordSig` fold `type.id` into the sig (via ref keys), and
 * `type.id` is assigned in checker encounter order, so an unrelated upstream edit OR a compiler
 * version bump renumbers it and the "stable" hash churns (`fooConfig3` → `fooConfig`). This
 * bottoms out on structure only, so identical shapes hash identically across versions/edits.
 * Cycle- and diamond-safe via an add-only `seen` set: a re-encountered entry emits `Rcyc`, so each
 * entry is expanded at most once per call (linear, no exponential blow-up on deep DAGs). Used
 * ONLY for the hash suffix — dedup and the merge keep the id-based `entrySig` (correct within a run).
 */
function structuralTypeSig(t, shared, seen) {
    if (!t || typeof t !== 'object') return JSON.stringify(t)
    if (t.kind === 'typeRef') {
        const tp = t.tparams ? '<' + t.tparams.join(',') + '>' : ''
        const re = t.key && shared.byKey.get(t.key)
        if (!re) return 'R(' + (t.to || '?') + ')' // unresolved (rare): fall back to the name
        // Include the referenced entry's anchor BASE (stable — path/named-type/discriminant derived,
        // NOT counter-suffixed, NOT id-based). Two records that differ ONLY in a ref to a distinct
        // but STRUCTURALLY-IDENTICAL entry (base-ui's `rootMenuStore…` vs `triggerMenuStore…`, both
        // broken→opaque) would otherwise hash alike and collide onto an order-dependent counter —
        // a narrower slice of the very churn #90 kills. The base distinguishes them stably. (#90 rev)
        const b = re.base || re.name || ''
        if (seen.has(re.key)) return 'Rcyc:' + b + tp
        return 'R:' + b + '{' + structuralSig(re, shared, seen) + '}' + tp
    }
    switch (t.kind) {
        case 'array': return 'A[' + structuralTypeSig(t.of, shared, seen) + ']'
        case 'tuple': return 'T[' + (t.params || []).map((x) => structuralTypeSig(x, shared, seen)).join(',') + ']'
        case 'nullable': return 'N[' + structuralTypeSig(t.of, shared, seen) + ']'
        case 'option': return 'O[' + structuralTypeSig(t.of, shared, seen) + ']'
        case 'dict': return 'D[' + structuralTypeSig(t.of, shared, seen) + ']'
        case 'map': return 'M[' + structuralTypeSig(t.mapKey, shared, seen) + ',' + structuralTypeSig(t.mapVal, shared, seen) + ']'
        case 'set': return 'S[' + structuralTypeSig(t.of, shared, seen) + ']'
        case 'promise': return 'P[' + structuralTypeSig(t.of, shared, seen) + ']'
        // Param OPTIONALITY and `thisArg` change what renderType emits, so they belong here for the
        // same reason `typeSig` needed them (#183 review) — but for a different consequence: this is
        // the #90 STABLE-NAME hash, so two shapes that hash alike don't merge, they collide onto an
        // order-dependent numeric suffix, which is exactly the churn #90 exists to prevent.
        case 'callback': return 'F(' + (t.thisArg ? '@this' + structuralTypeSig(t.thisArg, shared, seen) + ';' : '') +
            (t.params || []).map((x) => (x && x.optional ? '?' : '') + structuralTypeSig(x, shared, seen)).join(',') +
            ')=>' + structuralTypeSig(t.ret || { kind: 'unit' }, shared, seen)
        // Same reason as `typeSig`: distinct tag sets are distinct TYPES, so they must not collide
        // onto an order-dependent counter here either. (#177)
        case 'polyTag': return 'PT' + JSON.stringify(t.tags)
        // Broken/opaque fields all EMIT `string`, but two records distinguishable ONLY through them
        // must still hash apart (else collision → order-dependent counter). The original TS type
        // text is stable (source-declared, not id/order-based), so a bounded slice discriminates
        // them without instability. (typeSig collapses these to 'opaque' — correct for DEDUP, not
        // for the stable-name hash.) (#90 rev)
        case 'opaque':
        case 'review':
        case 'unknown':
        case 'any': return t.kind + '(' + String(t.text || '').replace(/\s+/g, '').slice(0, 48) + ')'
        default: return typeSig(t) // scalars / event / raw / typeVar / classRef(home.name) — already id-free
    }
}
export function structuralSig(e, shared, seen = new Set()) {
    seen.add(e.key)
    const enc = (t) => structuralTypeSig(t, shared, seen)
    if (e.kind === 'record') {
        return 'rec:sp' + (e.spread || '') + '|tp' + ((e.tparams || []).join(',')) + '|' +
            e.fields.map((f) => f.name + (f.optional ? '?' : '') + ':' + enc(f.type)).join(';')
    }
    if (e.kind === 'tagVariant') return tagVariantSig(e, enc)
    if (e.members) return e.kind + ':tp' + ((e.tparams || []).join(',')) + '|' + e.members.map((m) => (m.ctor || '') + (m.as !== undefined ? '=' + m.as : '') + (m.type ? ':' + enc(m.type) : '')).join(',')
    return e.kind + ':' + (e.base || '')
}

/** FINALIZATION pass (#90 residual): reassign names so a base shared by ≥2 DISTINCT shapes gets a
 *  per-shape INTRINSIC suffix instead of an encounter-order counter. A base used by ONE shape keeps
 *  its bare name — so non-colliding names (base-ui's `baseUIEvent`, already deduped to one entry)
 *  are untouched. Suffix priority: the HOME stem when it uniquely distinguishes every collider and
 *  the base isn't already home-prefixed (readable + stable: `variantTokenSingleSelectV2` /
 *  `…MenuV2`); otherwise a content hash of the shape (stable, order-independent). Runs after all
 *  entries + dedup, so the colliding set is known and the assignment is order-independent. Returns
 *  the count renamed (drives the ref-name resync). */
function stabilizeNames(shared) {
    const groups = new Map()
    for (const e of shared.entries) {
        if (!e.base || !STABILIZE_KINDS.has(e.kind)) continue
        if (!groups.has(e.base)) groups.set(e.base, [])
        groups.get(e.base).push(e)
    }
    // record (home|oldName -> surviving entry) so the FINAL name is read after all renaming, then
    // resolved to a `home|oldName -> newName` map applied at emit's single resolveRef chokepoint —
    // robust against keyless refs and every ref-bearing IR shape, no IR mutation. (#90 residual)
    const rec = []
    for (const [base, group] of groups) {
        // Merge entries that became structurally IDENTICAL after post-extraction healing/tparam
        // propagation (so escaped the early per-home dedup) — else two same-home identical shapes
        // hash alike and reintroduce a counter. Redirect the merged key to the survivor; refs to the
        // merged name resolve to the survivor's final name. Keyed by home+sig (per-home, like dedup).
        const bySig = new Map(), entries = []
        for (const e of group) {
            const s = e.home + '|' + entrySig(e)
            const canon = bySig.get(s)
            if (canon) {
                mergePublicAnchors(canon, e)
                shared.byKey.set(e.key, canon)
                const i = shared.entries.indexOf(e); if (i >= 0) shared.entries.splice(i, 1)
                shared.names.delete(e.name)
                rec.push({ home: e.home, oldName: e.name, entry: canon })
            } else { bySig.set(s, e); entries.push(e) }
        }
        if (entries.length < 2) continue // single distinct shape → bare base stays (zero churn)
        // Deterministic order (#90 rev): sort colliders by their STRUCTURAL signature so the counter
        // tiebreak below (when two distinct shapes land on the same target) is order-INDEPENDENT —
        // not assigned by registration order, which an unrelated upstream edit can permute. Memoized
        // (the sig is reused for the hash). Two entries with an identical structuralSig sort equal —
        // a vanishingly narrow residual (identical base + fields + referenced shapes + broken-field
        // text) noted in TYPE_MAPPING; everything genuinely distinct now orders stably.
        const sigOf = new Map(entries.map((e) => [e, structuralSig(e, shared)]))
        entries.sort((a, b) => (sigOf.get(a) < sigOf.get(b) ? -1 : sigOf.get(a) > sigOf.get(b) ? 1 : 0))
        const homeStem = (e) => lower((e.home || '').replace(/Types$/, ''))
        const stems = entries.map(homeStem)
        // home stem disambiguates when every collider has a DISTINCT home. The doubling check is
        // PER-ENTRY (#115 pkg): an entry whose base already carries ITS OWN stem stays bare (avoids
        // `menuV2MenuV2…`), but a COLLIDER's coincidental stem prefix must NOT suppress the others'
        // suffixes — the old global guard hashed `selectMenuGroupType` (Select vs SingleSelect) just
        // because the base starts with `select`. Now Select→`selectMenuGroupType`,
        // SingleSelect→`selectMenuGroupTypeSingleSelect` (semantic, hash-free, stable).
        const homeUnique = new Set(stems.filter(Boolean)).size === entries.length
        for (const e of entries) {
            const stem = homeStem(e)
            const ownPrefixed = homeUnique && stem && base.startsWith(stem)
            const target = ownPrefixed ? base : base + (homeUnique ? pascal(stem) : pascal(shapeHash(sigOf.get(e)))) // #90: id-FREE structural hash so identical shapes get identical names across compiler versions / unrelated edits
            let cand = target, i = 2
            while ((shared.names.has(cand) && cand !== e.name) || shared.compatNames?.has(cand)) cand = target + (i++)
            if (cand !== e.name) {
                const old = e.name
                shared.names.delete(old)
                shared.names.add(cand)
                e.name = cand
                rec.push({ home: e.home, oldName: old, entry: e })
            }
        }
    }
    const renames = new Map()
    for (const { home, oldName, entry } of rec) renames.set(home + '|' + oldName, entry.name)
    shared.renames = renames
    return renames.size
}

/** Apply #190's readable name only after the full registry is known. A library alias that is already
 *  a generated public name belongs to that existing declaration; the large union must not steal it
 *  and force an unrelated type to move (Monaco has both `PositionAffinity` declarations). */
function finalizeReadableUnboxedNames(shared) {
    const renames = shared.renames || new Map()
    for (const entry of shared.entries.filter((e) => e._readableUnionName)) {
        const desired = entry._readableUnionName
        const conflict = shared.entries.some((other) => other !== entry && other.name === desired) ||
            shared.compatNames?.has(desired) || RESERVED_TYPE_NAMES.has(desired)
        if (conflict || entry.name === desired) continue
        const old = entry.name
        shared.names.delete(old)
        shared.names.add(desired)
        shared.compatNames.add(old)
        entry.name = desired
        entry.compatNames = [...new Set([...(entry.compatNames || []), old])]
        renames.set(entry.home + '|' + old, desired)
    }
    shared.renames = renames
}

/** Final public source identities. A named source anchor normally identifies one declaration. When a
 *  generic/conditional source type materializes as several declarations, add its stable use-site
 *  projection. If two GENUINELY-DISTINCT types still collide on one anchor+projection (the anchor
 *  couldn't separate them — blend's `DeepPartial<ComponentTokenType>` collapses SEARCH_INPUT's and
 *  MODAL's `rangeDay` configs onto one `ThemeProvider.rangeDay`), the identity DEGRADES to a stable
 *  shape-disambiguated id and warns, instead of throwing. A binding generator must never abort on valid
 *  input; the tradeoff is that the manifest id for such a type is shape-tied (may churn if its shape
 *  changes) rather than name-stable — an honest, flagged fallback, not a crash. */
function finalizePublicIds(shared, prior = {}) {
    const scope = `scope:${shared.publicScope || '<module>'}|`
    const byAnchor = new Map()
    for (const e of shared.entries) {
        const anchors = e._publicAnchors?.size
            ? [...e._publicAnchors]
            : [`${e.kind}|${e._originHome || e.home}|<legacy>|${e._identityBase || e.base || e.name}`]
        for (const anchor of anchors) {
            if (!byAnchor.has(anchor)) byAnchor.set(anchor, [])
            byAnchor.get(anchor).push(e)
        }
        e.publicIds = []
    }
    for (const [anchor, raw] of byAnchor) {
        const entries = [...new Set(raw)]
        if (entries.length === 1) {
            entries[0].publicIds.push(scope + anchor)
            continue
        }
        const byProjection = new Map() // projection -> [entries]
        for (const entry of entries) {
            const projections = entry._publicProjections?.get(anchor) || new Set([entry._identityBase || entry.base || entry.name])
            for (const projection of projections) {
                if (!byProjection.has(projection)) byProjection.set(projection, [])
                byProjection.get(projection).push(entry)
            }
        }
        for (const [projection, raw2] of byProjection) {
            const group = [...new Set(raw2)]
            if (group.length === 1) { group[0].publicIds.push(`${scope}${anchor}|projection:${projection}`); continue }
            // Two GENUINELY-DISTINCT types collided on one source anchor+projection: the anchor couldn't
            // separate them (blend's `DeepPartial<ComponentTokenType>` collapses SEARCH_INPUT's and
            // MODAL's `rangeDay` configs to one `ThemeProvider.rangeDay` projection). Degrade to a stable
            // SHAPE-disambiguated identity and WARN — a binding generator must never abort on valid input.
            // The emitted NAMES are already distinct; only the permanent manifest id is shape-tied here,
            // so it can churn if that shape later changes (the documented cost of an unseparable anchor).
            const sorted = group.map((e) => ({ e, h: shapeHash(structuralSig(e, shared)) }))
                .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : (a.e.key < b.e.key ? -1 : 1)))
            const used = new Set()
            for (const { e, h } of sorted) {
                let key = `${projection}#${h}`, n = 2
                while (used.has(key)) key = `${projection}#${h}.${n++}` // pathological identical-shape tiebreak
                used.add(key)
                e.publicIds.push(`${scope}${anchor}|projection:${key}`)
            }
            ;(shared.identityCollisions || (shared.identityCollisions = [])).push({ anchor, projection, names: sorted.map(({ e }) => e.name) })
        }
    }
    for (const e of shared.entries) {
        e.publicIds.sort()
        // Diagnostic/migration fingerprint only. It NEVER participates in identity. It is needed
        // only for a declaration shared by several source identities—or a later split carrying such
        // a prior fingerprint—so ordinary entries avoid an expensive recursive structural walk.
        const needsSignature = e.publicIds.length > 1 || e.publicIds.some((id) => prior[id]?.signature)
        e.publicSignature = needsSignature ? shapeHash(structuralSig(e, shared)) : undefined
    }
}

/**
 * Find the inactive tombstone that reserves `base` in this scope — the reservation that minted the suffix.
 *
 * LOCALITY IS SCOPE-WIDE, NOT PER-MODULE. On a real package the tombstone and the live counterpart are
 * frequently DISTINCT identities (different source anchors) that merely minted the same leaf name, one now
 * retired — so there is no recorded module relationship (`formerModules` is null; nothing moved). Blend: all
 * 8 pairs are distinct identities, so both a same-module gate (0/8) and a home-lineage gate (0/8) refuse
 * every one. Name reservation is itself scope-wide by leaf name (see `reserved`), so the tombstone that
 * caused the suffix is any inactive scope row with this name; the STRUCTURAL PROOF (name-reclaim.mjs) carries
 * the soundness. This is safe because a tombstone is never emitted — reclaiming only heals a DANGLING name
 * to a structurally-identical live type; it can never re-point a working annotation.
 *
 * CRUCIAL GUARD: if ANY LIVE scope row holds `base`, return null — that name is legitimately owned
 * by a live identity and must never be stolen (the suffix is correct). Only a name held *exclusively* by
 * tombstone(s) is reclaimable.
 *
 * "LIVE" MEANS LIVE IN THIS RUN (#232). The prior `active` flag describes the PREVIOUS run: when a declaration
 * moves (re-homed to another file, or a sibling inserted before an anonymous `members[N]`), the old identity
 * is still `active:true` in the prior manifest but nothing in this run claims its id — it dies in the same run
 * the new identity is born. Trusting the stale flag suffixed the newcomer (`step` → `step2`) and, worse, the
 * next run had no on-disk body left to prove against, so it could never heal. A row is live iff an entry of
 * this run carries its id (`liveIds`); everything else is a tombstone whose reclaim the structural proof gates.
 */
function findTombstone(base, scopePrefix, priorRows, liveIds) {
    let tomb = null
    for (const [id, row] of Object.entries(priorRows)) {
        if (!row || typeof row !== 'object' || !id.startsWith(scopePrefix) || row.name !== base) continue
        if (liveIds.has(id)) return null // base is a LIVE identity's name — never reclaim it
        if (!tomb) tomb = { id, row }
    }
    return tomb
}
/** Prove (or refuse) that live entry `e` is the same type as the `base` tombstone `{ id, row }`, and
 *  record the outcome. `from` is the name `e` would otherwise carry (`<base>N` for a locked counter, or
 *  `base` itself for a new identity). */
function provesSameType(e, base, row, shared) {
    const live = canonLive(e, shared)
    const body = shared.priorBodies && shared.priorBodies.get(base)
    const old = body ? parseResBody(body) : null
    // Fast-accept when both carry a recorded structural signature and they're equal (exact-shape identity);
    // else the disk-body structural match (handles the signatureless majority + the narrow improvement dir).
    const sigMatch = row.signature && e.publicSignature && row.signature === e.publicSignature
    // #232: retry with live refs spelled by their target's LOCKED name — the spelling last run's disk body used
    // for that same identity (a target can now extract under a new name kept as an additive alias).
    const proved = (lv) => old && lv && reclaimable(old, lv)
    const locked = rekeyRefs(live, shared._lockedRefName)
    return { ok: !!(sigMatch || proved(live) || proved(locked)), extended: extendsRecord(old, live) || extendsRecord(old, locked), old, body }
}
function proveReclaim(e, base, from, tomb, shared) {
    const { ok, old, body } = provesSameType(e, base, tomb.row, shared)
    if (ok) return { base, from, tombstoneId: tomb.id }
    e._reclaimRefused = {
        name: from, base, tombstoneId: tomb.id,
        reason: !old ? 'no prior on-disk body to prove the shapes match' : 'shapes differ — a genuinely different type reused the name (upstream deletion)',
        oldShape: body ? String(body).replace(/\s+/g, ' ').slice(0, 160) : null,
    }
    return null
}
/** Locked path: `e` is frozen to a counter name `<base>N` whose clean `<base>` is held (only) by a tombstone
 *  in the same scope. */
function tryReclaimBase(e, chosen, scopePrefix, priorRows, liveIds, shared) {
    const sc = splitCounter(chosen)
    if (!sc) return null
    const tomb = findTombstone(sc.base, scopePrefix, priorRows, liveIds)
    return tomb ? proveReclaim(e, sc.base, chosen, tomb, shared) : null
}

/** Reuse permanent name assignments from a previous `.bindgen-manifest.json`. A lock applies even
 *  when marked inactive (a removed type that later reappears recovers its old name). New identities
 *  may never steal a locked canonical name or alias; they receive a suffix instead. */
function applyPublicNameRegistry(shared, prior = {}) {
    finalizePublicIds(shared, prior)
    const entries = [...shared.entries].sort((a, b) => (a.publicIds[0] || '').localeCompare(b.publicIds[0] || ''))
    const priorRows = prior && typeof prior === 'object' ? prior : {}
    // Name reservation is PER-SCOPE. Rows from other `@module` scopes (scope-prefixed IDs) share the
    // manifest but never share this run's output — same-named files in one out-dir overwrite, so a
    // cross-scope name can't physically collide. Reserving them would only force THIS scope's clean
    // names to churn to `…2` on a scope drift (the exact churn #190 exists to prevent). Locking is
    // unaffected: it matches exact `publicIds`, never cross-scope. (#190)
    const scopePrefix = `scope:${shared.publicScope || '<module>'}|`
    const reserved = new Map() // public leaf name -> prior identity ids that own it (current scope only)
    for (const [id, row] of Object.entries(priorRows)) {
        if (!row || typeof row !== 'object' || !id.startsWith(scopePrefix)) continue
        for (const name of [row.name, ...(row.aliases || [])].filter(Boolean)) {
            if (!reserved.has(name)) reserved.set(name, new Set())
            reserved.get(name).add(id)
        }
    }

    const liveIds = new Set(entries.flatMap((e) => e.publicIds)) // #232: liveness is THIS run's, not the prior flag
    // #232 LINEAGE. An identity embeds its declaring FILE and, for an anonymous member, its positional
    // `members[N]`, so a purely internal upstream refactor (a file move behind a re-export, a sibling inserted
    // before a member) re-mints the identity: the old name sits on a now-dead row and vanished from the output
    // (or the newcomer took `…2`). A live entry with NO lock of its own adopts the dead row whose id equals one
    // of its own modulo file + member indices, exactly as an ordinary lock would:
    //   - SAME file, only `members[N]` differs → the same declaration (same `path:` + property chain): adopt
    //     outright (name kept even if the shape changed — identity is the declaration, #190);
    //   - DIFFERENT file → two unrelated same-path types could exist, so adopt ONLY on the #222 structural
    //     proof. Resolved to a fixpoint so nested members adopt first and their parents' proofs then see the
    //     locked spelling (`step.size: pkgStepSizeConfig`).
    // Never adopted: a dead row two live entries could claim (ambiguous), or a name a LIVE row holds.
    const splitId = (id) => { const rest = id.slice(scopePrefix.length), i = rest.indexOf('|'); return i < 0 ? null : { file: rest.slice(0, i), tail: rest.slice(i + 1).replace(/members\[\d+\]/g, 'members[*]') } }
    const liveHeld = (name) => [...(reserved.get(name) || [])].some((id) => liveIds.has(id))
    const deadByTail = new Map()
    for (const [id, row] of Object.entries(priorRows)) {
        if (!row || typeof row !== 'object' || !row.name || !id.startsWith(scopePrefix) || liveIds.has(id) || liveHeld(row.name)) continue
        const sp = splitId(id)
        if (!sp) continue
        if (!deadByTail.has(sp.tail)) deadByTail.set(sp.tail, [])
        deadByTail.get(sp.tail).push({ id, file: sp.file })
    }
    const adopters = new Map() // dead id -> Map(live entry -> sameFile)
    for (const e of entries) {
        if (e.publicIds.some((id) => priorRows[id]?.name)) continue // already locked: its own rows win
        for (const id of e.publicIds) {
            const sp = id.startsWith(scopePrefix) && splitId(id)
            if (!sp) continue
            for (const dead of deadByTail.get(sp.tail) || []) {
                if (!adopters.has(dead.id)) adopters.set(dead.id, new Map())
                const m = adopters.get(dead.id)
                m.set(e, m.get(e) || dead.file === sp.file)
            }
        }
    }
    const adopted = new Map() // live entry -> adopted dead ids
    // `e._adoptedIds` / `e._adoptedSameFileIds` expose the adopted dead rows to the CLI. A SAME-FILE adopted
    // row is the same declaration, so its module/formerModules are prior homes of `e` exactly like its own
    // locked rows' (blend 0.0.39-beta.5 — a `members[N]` shift adopted the name+home but dropped the
    // `DirectoryTypes.<name>` re-exports). Same-file-ness is RECORDED here, never inferred later from
    // `_reclaim`: that holds one tombstone and is overwritten (a second cross-file adoption, a #222 counter
    // reclaim, a casing flip), so inferring it would let a cross-file row skip the #238 shape gate.
    const adopt = (e, dead, sameFile) => {
        if (!adopted.has(e)) adopted.set(e, [])
        adopted.get(e).push(dead)
        e._adoptedIds = adopted.get(e)
        if (sameFile) (e._adoptedSameFileIds || (e._adoptedSameFileIds = [])).push(dead)
    }
    // #232: extraction-time name -> the name that identity is LOCKED to (proof-side ref spelling); live as adoption grows.
    const byExtracted = new Map()
    for (const e of entries) byExtracted.set(e.name, byExtracted.has(e.name) ? null : e) // ambiguous -> null
    shared._lockedRefName = (n) => {
        const e = byExtracted.get(n)
        const lock = e && [...e.publicIds, ...(adopted.get(e) || [])].map((id) => priorRows[id]).filter((r) => r?.name)
            .sort((a, b) => Number(b.active !== false) - Number(a.active !== false))[0]
        return lock ? lock.name : n
    }
    const pending = []
    for (const [dead, m] of adopters) {
        if (m.size !== 1) continue
        const [[e, sameFile]] = m
        if (sameFile) adopt(e, dead, true); else pending.push({ e, dead })
    }
    for (let progress = true; progress && pending.length;) {
        progress = false
        for (let i = 0; i < pending.length; i++) {
            const { e, dead } = pending[i], row = priorRows[dead]
            const { ok, extended } = provesSameType(e, row.name, row, shared)
            // The same public path (`path:ThemeProvider.componentTokens`), live LAST run, that moved file and only
            // gained optional fields: an additive change, exactly as if the file had not moved. A row already dead
            // before this run, a named type, or any other change still needs the full proof.
            const additive = extended && row.active !== false && splitId(dead).tail.startsWith('path:')
            if (!ok && !additive) continue
            adopt(e, dead, false)
            if (!ok) (e._adoptedAdditiveIds || (e._adoptedAdditiveIds = [])).push(dead) // the CLI's #238 gate applies the same rule
            e._reclaim = { base: row.name, from: e.name, tombstoneId: dead } // proof-gated: surfaced like a #222 reclaim
            pending.splice(i--, 1); progress = true
        }
    }
    const desired = new Map()
    const compat = new Map()
    const priorOwned = new Map()
    const lockedEntries = new Set()
    for (const e of entries) {
        const locks = [...e.publicIds, ...(adopted.get(e) || [])].map((id) => ({ id, row: priorRows[id] })).filter((x) => x.row?.name)
        const aliases = new Set(e.compatNames || [])
        const oldNames = new Set()
        e._generatedHome = e.home
        if (locks.length) {
            locks.sort((a, b) => (Number(b.row.active !== false) - Number(a.row.active !== false)) || a.id.localeCompare(b.id))
            let chosen = locks[0].row.name
            // #222: a locked counter-suffixed name (`stringOrNumber2`) whose clean base (`stringOrNumber`)
            // is squatted by a STRUCTURALLY-IDENTICAL inactive tombstone reclaims the base — the
            // reservation protected nothing (same runtime shape) and only broke the clean path for every
            // consumer. The old counter name becomes a transparent alias below (row.name !== chosen).
            const reclaim = tryReclaimBase(e, chosen, scopePrefix, priorRows, liveIds, shared)
            if (reclaim) { chosen = reclaim.base; e._reclaim = reclaim }
            // A frozen leaf name carries fixed casing, but ReScript ties casing to REPRESENTATION: an
            // opaque entry is a `module Name` (upper-case), every other kind is a lowercase `type name`.
            // When representation flips across bindgen versions (record ⇄ opaque), reusing the frozen
            // name verbatim would emit uncompilable `module boundary` / `type Boundary`. (#190)
            const needsUpper = e.kind === 'opaque'
            const casingOk = /^[A-Z]/.test(chosen) === needsUpper
            if (casingOk) {
                lockedEntries.add(e)
                if (chosen !== e.name) {
                    const owners = reserved.get(e.name)
                    if (!owners || e.publicIds.some((id) => owners.has(id))) aliases.add(e.name) // additive improved name when unclaimed
                }
                desired.set(e, chosen)
                if (locks[0].row.module) e.home = locks[0].row.module // qualified module path is public too
                for (const { row } of locks) {
                    oldNames.add(row.name)
                    for (const alias of row.aliases || []) oldNames.add(alias)
                    if (row.name !== chosen) aliases.add(row.name)
                    for (const alias of row.aliases || []) if (alias !== chosen) aliases.add(alias)
                }
            } else {
                // Representation changed. The frozen name's casing is now illegal, so it can NOT be the
                // canonical name: keep the correctly-cased GENERATED name (`e.name`) as canonical and
                // demote every frozen name/alias to a case-aware compatibility SHIM (emitted as
                // `type old = New.t` or `module Old = { type t = new }`), so existing annotations keep
                // compiling. Not hard-locked — its casing is fresh for this representation. But the
                // qualified module IS still public: keep the locked home so the shim lands in the same
                // `<Home>.res`, preserving `Home.old` annotations. Old opaque constructors/accessors may
                // not be reproducible, so flag it for the CLI to warn.
                desired.set(e, e.name)
                if (locks[0].row.module) e.home = locks[0].row.module // qualified module path is public too
                for (const { row } of locks) {
                    oldNames.add(row.name)
                    aliases.add(row.name)
                    for (const alias of row.aliases || []) { oldNames.add(alias); aliases.add(alias) }
                }
                ;(shared.representationChanges || (shared.representationChanges = [])).push(
                    { name: e.name, frozen: chosen, from: locks[0].row.kind || '?', to: e.kind })
            }
        } else desired.set(e, e.name)
        aliases.delete(desired.get(e))
        compat.set(e, aliases)
        priorOwned.set(e, oldNames)
    }

    // A structural dedup can split only after the upstream declarations diverge. Its several source
    // identities previously (correctly) shared one public name, so their locks now collide. Preserve
    // the name on the unchanged shape when the manifest has a fingerprint; otherwise choose the
    // lexicographically first identity. The changed/new side is allocated a fresh suffix below. This
    // is the one allowed rename case: the upstream types themselves stopped being interchangeable.
    const lockedByName = new Map()
    for (const e of lockedEntries) {
        const name = desired.get(e)
        if (!lockedByName.has(name)) lockedByName.set(name, [])
        lockedByName.get(name).push(e)
    }
    for (const [name, group] of lockedByName) {
        if (group.length < 2) continue
        const unchangedScore = (e) => e.publicIds.reduce((n, id) => n + Number(priorRows[id]?.signature === e.publicSignature), 0)
        group.sort((a, b) => unchangedScore(b) - unchangedScore(a) || (a.publicIds[0] || '').localeCompare(b.publicIds[0] || ''))
        for (const e of group.slice(1)) {
            lockedEntries.delete(e)
            desired.set(e, e.name)
            e.home = e._generatedHome
            for (const oldName of priorOwned.get(e) || []) compat.get(e).delete(oldName)
        }
    }

    // Locked names win. A conflict between two still-live locked identities is a manifest/API invariant
    // violation — but it is reachable only from a corrupt/hand-edited/merged manifest (a normal run never
    // writes one name under two identities), so it must NOT crash generation with zero output the way
    // #198 did. `claim` now REPORTS the conflict and returns false; the caller degrades (suffix the
    // canonical, drop the alias) + warns, instead of throwing. (#198 class — never abort on valid input.)
    const claimed = new Map()
    const conflicts = []
    const claim = (name, e, what) => {
        const owner = claimed.get(name)
        if (owner && owner !== e) { conflicts.push({ name, what }); return false }
        claimed.set(name, e)
        return true
    }
    const ownsReserved = (e, name) => { const owners = reserved.get(name); return owners && e.publicIds.some((id) => owners.has(id)) }
    const allocFree = (e, base) => {
        let cand = base, n = 2
        while ((reserved.has(cand) && !ownsReserved(e, cand)) || (claimed.has(cand) && claimed.get(cand) !== e)) cand = base + n++
        return cand
    }
    for (const e of entries.filter((x) => lockedEntries.has(x))) {
        if (claim(desired.get(e), e, 'canonical name')) continue
        const cand = allocFree(e, desired.get(e)) // degrade: another live identity already holds this locked name
        desired.set(e, cand); claim(cand, e, 'canonical name (degraded)')
    }
    for (const e of entries) for (const alias of [...compat.get(e)]) if (!claim(alias, e, 'compatibility alias')) compat.get(e).delete(alias) // drop the conflicting (optional) alias

    // Allocate only NEW identities around every permanent/tombstoned name. Existing identities are
    // never moved to make room; the newcomer takes the suffix.
    for (const e of entries.filter((x) => !lockedEntries.has(x))) {
        const base = desired.get(e)
        // #222: a NEW identity whose clean name is squatted ONLY by a structurally-identical inactive
        // tombstone (nothing live claims it) reclaims it instead of taking a suffix — same proof as the
        // locked path, but there's no shipped `<base>N` to keep as an alias. Guarded so it can only take a
        // name held by a DEAD identity: `findTombstone` requires no entry of THIS run to carry the holder's
        // id (#232 — a same-run move kills the old id while the prior flag still says active), and
        // `!claimed.has(base)` means no live entry wants it.
        if (reserved.has(base) && !ownsReserved(e, base) && !claimed.has(base)) {
            const tomb = findTombstone(base, scopePrefix, priorRows, liveIds)
            const rec = tomb && proveReclaim(e, base, base, tomb, shared)
            if (rec) { e._reclaim = rec; claim(base, e, 'reclaimed name'); continue }
        }
        const candidate = allocFree(e, desired.get(e))
        if (e._reclaimRefused) e._reclaimRefused.name = candidate // the new identity actually gets this suffix
        desired.set(e, candidate)
        claim(candidate, e, 'new canonical name')
    }
    if (conflicts.length) (shared.registryConflicts || (shared.registryConflicts = [])).push(...conflicts)

    const renames = shared.renames || new Map()
    for (const e of entries) {
        const old = e.name
        const next = desired.get(e)
        e.name = next
        e.compatNames = [...compat.get(e)].filter((name) => name !== next).sort()
        if (old !== next) {
            for (const [key, value] of [...renames]) if (value === old && key.startsWith(e.home + '|')) renames.set(key, next)
            renames.set(e.home + '|' + old, next)
        }
    }
    shared.renames = renames
    shared.names = new Set(entries.flatMap((e) => [e.name, ...(e.compatNames || [])]))
    shared.compatNames = new Set(entries.flatMap((e) => e.compatNames || []))
}

/** Run `fn` with `seg` pushed onto the property-path stack, so an anonymous record
 *  reached underneath is named after WHERE it lives (home + field chain) rather than a
 *  bare field name disambiguated by a global encounter-order counter. That counter made a
 *  byte-identical shape's name (`fooConfig` vs `fooConfig2`/`fooConfig3`) depend on which
 *  unrelated sibling shapes happened to register first, so an unrelated upstream edit
 *  renumbered it and broke downstream consumers. The path is intrinsic to the shape's
 *  location, so the name is stable across versions. (#90) */
function withPath(ctx, seg, fn) {
    if (!ctx.path) ctx.path = []
    ctx.path.push(seg)
    try { return fn() } finally { ctx.path.pop() }
}

/** Stable base name for an ANONYMOUS generated type — the home module's stem + the property
 *  path that reaches it (`dataTableColumnsAvatarColor`), generalizing #90's record recipe to
 *  EVERY naming site (#96). A bare prop-derived base (`color`) collided across siblings into a
 *  registration-order counter (`color2`/`color3`) that renumbered unchanged types whenever
 *  anything upstream — or the generator itself — changed what registers first (blend-rescript#106).
 *  The path is intrinsic to where the type lives, so the name survives unrelated changes.
 *  Library-NAMED types never come here (follow-the-library, #62). `type` may be null (skips the
 *  home lookup — e.g. the CommonTypes literal-open variants). `pascal()` the result for MODULE names. */
function stableAnonBase(ctx, type, propName) {
    const segs = (ctx.path && ctx.path.length ? ctx.path : [propName]).map(pascal).join('')
    const home = (type && ctx.shared) ? homeOf(type, ctx).replace(/Types$/, '') : ''
    return lower(home + segs)
}

/** Conventional discriminant property names, tried first when anchoring a discriminated
 *  union's arm to its own tag (#90). */
const DISCRIMINANT_NAMES = ['type', 'kind', 'variant', 'tag', 'mode', 'status', 'discriminator']

/** The discriminant VALUE of a union arm — the literal tag that tells it apart from its
 *  siblings (`type: ColumnType.TEXT` -> `"TEXT"`). Used as a path segment so each arm of a
 *  discriminated union (e.g. blend's `ColumnDefinition<T>`, 10 arms all at prop `columns`) is
 *  named after ITS tag — `dataTableColumnsTextConfig`, `…NumberConfig`, … — instead of a
 *  registration-order counter (`…Config2`/`…Config10`) that renumbers when an arm is added or
 *  removed. The tag is intrinsic to the arm, so the name is stable. Returns null when no single
 *  literal-typed property identifies the arm (then the arm keeps its path-only name). */
function discriminantSeg(type, ctx) {
    if (!type || !type.getProperties) return null
    const { checker } = ctx
    const litVal = (p) => {
        const d = p.valueDeclaration || (p.declarations && p.declarations[0]) || ctx.decl
        let pt; try { pt = checker.getTypeOfSymbolAtLocation(p, d) } catch { return null }
        if (!pt) return null
        if (pt.flags & ts.TypeFlags.EnumLiteral) return pt.symbol && pt.symbol.getName() // ColumnType.TEXT -> "TEXT"
        if (pt.isStringLiteral && pt.isStringLiteral()) return String(pt.value)
        return null
    }
    // SCREAMING_SNAKE enum members (`TEXT`, `DATE_RANGE`) -> lowercase so `pascal` Title-cases
    // them (`Text`, `DateRange`); mixed-case string literals are left as-is.
    const norm = (v) => (/^[A-Z0-9_]+$/.test(v) ? v.toLowerCase() : v)
    const props = type.getProperties()
    for (const name of DISCRIMINANT_NAMES) {        // a conventional discriminant first
        const p = props.find((x) => x.getName() === name)
        if (p) { const v = litVal(p); if (v) return norm(v) }
    }
    for (const p of props) { const v = litVal(p); if (v) return norm(v) } // else any literal-tagged prop
    return null
}

/** Build an IR typeRef from a registry entry, carrying its key + home so emit can
 *  qualify it by the entry's final (post-SCC) module. */
function refTo(entry) {
    const r = { kind: 'typeRef', to: entry.name, key: entry.key, home: entry.home }
    if (entry.tparams && entry.tparams.length) r.tparams = entry.tparams // generic record -> name<'a>
    if (entry.kind === 'enum') r._enum = true
    if (entry.kind === 'unboxed') r._unboxed = true
    return r
}

/** Collect the registry keys an IR type tree references (for the module graph). */
function collectRefKeys(t, out) {
    if (!t || typeof t !== 'object') return
    if (t.kind === 'typeRef' && t.key) out.add(t.key)
    if (t.of) collectRefKeys(t.of, out)
    if (t.ret) collectRefKeys(t.ret, out)
    if (t.thisArg) collectRefKeys(t.thisArg, out)
    if (t.arg) collectRefKeys(t.arg, out)
    if (t.mapKey) collectRefKeys(t.mapKey, out)
    if (t.mapVal) collectRefKeys(t.mapVal, out)
    if (Array.isArray(t.params)) t.params.forEach((p) => collectRefKeys(p, out))
}

/** Deep-collect EVERY registry key referenced anywhere in an IR object tree — not just the type-node
 *  child slots `collectRefKeys` knows (it skips record `fields`, `baseSpreads`, etc.). Used by the
 *  reachability sweep, where under-collecting would drop a live type. Cycle-safe. (#191) */
function collectAllRefKeys(node, out, seen) {
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    if (node.kind === 'typeRef' && node.key) out.add(node.key)
    for (const k in node) {
        const v = node[k]
        if (v && typeof v === 'object') collectAllRefKeys(v, out, seen)
    }
}

/** Does an IR tree reach a `JsFn.t` node? `JsFn.t` is a hand-authored raw node (`{kind:'raw',
 *  res:'JsFn.t'}`, from a bare `Function`), NOT a keyed registry ref — so the reachability sweep can't
 *  see it. Used to recompute `usesJsFn` from the SURVIVORS after the sweep, so a `JsFn.t` stranded in a
 *  dropped orphan doesn't leave an unreferenced `JsFn.res`. Cycle-safe. (#178) */
function irUsesJsFn(node, seen) {
    if (!node || typeof node !== 'object' || seen.has(node)) return false
    seen.add(node)
    if (node.kind === 'raw' && typeof node.res === 'string' && node.res.includes('JsFn')) return true
    for (const k in node) { const v = node[k]; if (v && typeof v === 'object' && irUsesJsFn(v, seen)) return true }
    return false
}

/** Post-traversal reachability sweep (#191, #178). After all IR trees are final but BEFORE naming is
 *  stabilized, drop any registered entry UNREACHABLE from the emitted roots (component props, function
 *  signatures, class members). A speculative build that bailed — a return-only generic whose return was
 *  flagged (`jsonBoxed<T>(): BoxOf<T>`), or a rejected `@unboxed` classification (#178) — strands the
 *  record it registered; nothing references it, so it must never reach a `*Types.res`. Reachability is
 *  KEY-based (every module-mode ref is keyed via `refTo`), so an entry reached only through a keyed ref
 *  whose home is late-bound (#128) is never wrongly dropped. Running before `stabilizeNames` also lets a
 *  live sibling reclaim the clean base name the orphan squatted (`readBox(): BoxOf<string>` -> `boxOf`,
 *  not `boxOfV1hnll`). `nominal` entries (class instance types) are roots: a class export emits its
 *  `type <name>` even when nothing else references it. */
function sweepUnreachableEntries(shared, rootKeys) {
    const reachable = new Set()
    const stack = [...rootKeys]
    // A class's instance type is emitted for the class itself — anchor every nominal as a root.
    for (const e of shared.entries) if (e.kind === 'nominal') stack.push(e.key)
    while (stack.length) {
        const k = stack.pop()
        if (reachable.has(k)) continue
        reachable.add(k)
        const e = shared.byKey.get(k)
        if (!e) continue
        const childKeys = new Set()
        const seen = new Set()
        for (const t of entryChildTypes(e)) collectAllRefKeys(t, childKeys, seen)
        for (const d of e.deps || []) childKeys.add(d) // relinked cross-refs the tree walk can't see
        for (const ck of childKeys) if (!reachable.has(ck)) stack.push(ck)
    }
    // `reachable` may hold keys that aren't entries (a `deps` key to an external/sink not in byKey), so
    // this counts `>=`, not `===`. Worst case it over-counts and SKIPS the sweep — safe-direction: it can
    // leave an orphan, never drop a live type.
    if (reachable.size >= shared.entries.length) return []
    const dropped = []
    shared.entries = shared.entries.filter((e) => {
        if (reachable.has(e.key)) return true
        dropped.push(e)
        return false
    })
    for (const e of dropped) {
        shared.byKey.delete(e.key)
        shared.names.delete(e.name) // free the squatted base name so a live sibling can reclaim it
        for (const [sig, canon] of shared.bySig) if (canon === e) shared.bySig.delete(sig)
    }
    // Reclaim: a survivor that `uniqueName` counter-bumped off a base the orphan squatted takes the
    // now-free clean base (`boxOf2` -> `boxOf`), else a churny counter lingers where nothing collides.
    // stabilizeNames won't (a single-shape group keeps its current name); keyed refs (module mode) then
    // resolve to the entry's current name at emit. Deterministic: lowest current name per freed base.
    const freed = [...new Set(dropped.map((e) => e.base).filter(Boolean))].sort()
    for (const base of freed) {
        if (shared.names.has(base) || shared.compatNames?.has(base) || RESERVED_TYPE_NAMES.has(base)) continue
        const re = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\d+$`)
        const cand = shared.entries.filter((e) => e.base === base && re.test(e.name)).sort((a, b) => a.name.localeCompare(b.name))[0]
        if (!cand) continue
        shared.names.delete(cand.name)
        shared.names.add(base)
        cand.name = base
    }
    return dropped
}

/** Collect the ReScript type-variable names ('a, 'b) an IR type tree uses, so a record
 *  containing them can be emitted parameterized (`type foo<'a> = {…}`). */
function collectTypeVars(t, out) {
    if (!t || typeof t !== 'object') return
    if (t.kind === 'typeVar' && t.name) out.add(t.name)
    if (t.kind === 'typeRef' && Array.isArray(t.tparams)) t.tparams.forEach((x) => out.add(x))
    if (t.of) collectTypeVars(t.of, out)
    if (t.ret) collectTypeVars(t.ret, out)
    if (t.thisArg) collectTypeVars(t.thisArg, out)
    if (t.arg) collectTypeVars(t.arg, out)
    if (t.mapKey) collectTypeVars(t.mapKey, out)
    if (t.mapVal) collectTypeVars(t.mapVal, out)
    if (Array.isArray(t.params)) t.params.forEach((p) => collectTypeVars(p, out))
    if (Array.isArray(t.fields)) t.fields.forEach((f) => collectTypeVars(f.type, out))
}

/** Like `collectTypeVars`, but ALSO follows every keyed ref into its registry entry (record fields,
 *  unboxed / opaque-`%identity`-module members) and collects the vars there. A constrained param stuck
 *  inside an opaque-module UNION (`Box<T> | Other` -> a module whose accessor is `fromBox: box<'a> => t`)
 *  carries its `'a` in the module's MEMBERS, not the param node's `tparams`, so a shallow collect misses
 *  it and the param would leak an unsound `'a`. Concrete instantiations get their own substituted entry
 *  (#177), so following the ref never over-collects an unrelated generic's internal var. Cycle-safe via
 *  `seenKeys`. (#192 review) */
function collectStuckVars(node, ctx, out, seenKeys = new Set()) {
    if (!node || typeof node !== 'object') return
    if (node.kind === 'typeVar' && node.name) out.add(node.name)
    if (node.kind === 'typeRef' && Array.isArray(node.tparams)) node.tparams.forEach((x) => out.add(x))
    // STOP at a callback boundary: the caller PROVIDES the function, so a var buried in its params/return
    // (hono's `~handler: (c, next) => HandlerTarget.t`, whose `HandlerTarget` module hides a constrained
    // `'c`) is a callback-position concern, NOT a direct-wrapper leak — flagging the whole param there
    // would turn a usable handler into an unusable `string`. Still collect its SHALLOW vars (a `wrap<'a>`
    // ref carries `'a` in its tparams) for the round-trip signal, but don't deep-follow its refs. (#211)
    if (node.kind === 'callback') { collectTypeVars(node, out); return }
    const shared = ctx.shared
    if (node.key && shared && shared.byKey.has(node.key) && !seenKeys.has(node.key)) {
        seenKeys.add(node.key)
        for (const child of entryChildTypes(shared.byKey.get(node.key))) collectStuckVars(child, ctx, out, seenKeys)
    }
    for (const k of ['of', 'ret', 'arg', 'thisArg', 'mapKey', 'mapVal']) if (node[k]) collectStuckVars(node[k], ctx, out, seenKeys)
    if (Array.isArray(node.params)) node.params.forEach((p) => collectStuckVars(p, ctx, out, seenKeys))
    if (Array.isArray(node.fields)) node.fields.forEach((f) => collectStuckVars(f.type, ctx, out, seenKeys))
}

/**
 * React/DOM event types -> their ReScript equivalents. Matched by the type's
 * name so a callback param like `MouseEvent` becomes `ReactEvent.Mouse.t`.
 */
const REACT_EVENTS = {
    MouseEvent: 'ReactEvent.Mouse.t',
    ChangeEvent: 'ReactEvent.Form.t',
    FocusEvent: 'ReactEvent.Focus.t',
    KeyboardEvent: 'ReactEvent.Keyboard.t',
    FormEvent: 'ReactEvent.Form.t',
    ClipboardEvent: 'ReactEvent.Clipboard.t',
    DragEvent: 'ReactEvent.Mouse.t',
    TouchEvent: 'ReactEvent.Touch.t',
    WheelEvent: 'ReactEvent.Wheel.t',
    UIEvent: 'ReactEvent.UI.t',
    AnimationEvent: 'ReactEvent.Animation.t',
}

// HTML aria-* / role attributes -> the EXACT ReScript types the official
// @rescript/react JsxDOM module uses (node_modules/@rescript/runtime/.../JsxDOM.res).
// Mapped by name (aria names are standardised) so they get precise types instead of
// being widened to `string`. Poly variants here are structurally shared in ReScript.
const ARIA_TYPES = {
    // tri-state / enum -> polymorphic variants (verbatim from JsxDOM.res)
    'aria-checked': '[#"true" | #"false" | #mixed]',
    'aria-pressed': '[#"true" | #"false" | #mixed]',
    'aria-current': '[#page | #step | #location | #date | #time | #"true" | #"false"]',
    'aria-haspopup': '[#menu | #listbox | #tree | #grid | #dialog | #"true" | #"false"]',
    'aria-invalid': '[#grammar | #"false" | #spelling | #"true"]',
    'aria-autocomplete': '[#inline | #list | #both | #none]',
    'aria-orientation': '[#horizontal | #vertical | #undefined]',
    'aria-live': '[#off | #polite | #assertive | #rude]',
    'aria-dropeffect': '[#copy | #move | #link | #execute | #popup | #none]',
    // boolean aria
    'aria-disabled': 'bool', 'aria-hidden': 'bool', 'aria-expanded': 'bool',
    'aria-modal': 'bool', 'aria-multiline': 'bool', 'aria-multiselectable': 'bool',
    'aria-readonly': 'bool', 'aria-required': 'bool', 'aria-selected': 'bool',
    'aria-atomic': 'bool', 'aria-busy': 'bool', 'aria-grabbed': 'bool',
    // numeric aria
    'aria-level': 'int', 'aria-colcount': 'int', 'aria-colindex': 'int',
    'aria-colspan': 'int', 'aria-posinset': 'int', 'aria-rowcount': 'int',
    'aria-rowindex': 'int', 'aria-rowspan': 'int', 'aria-setsize': 'int',
    'aria-valuemax': 'float', 'aria-valuemin': 'float', 'aria-valuenow': 'float',
    // string aria / role
    'role': 'string', 'aria-label': 'string', 'aria-describedby': 'string',
    'aria-labelledby': 'string', 'aria-controls': 'string', 'aria-details': 'string',
    'aria-keyshortcuts': 'string', 'aria-roledescription': 'string',
    'aria-placeholder': 'string', 'aria-sort': 'string', 'aria-valuetext': 'string',
    'aria-relevant': 'string', 'aria-activedescendant': 'string',
    'aria-errormessage': 'string', 'aria-flowto': 'string', 'aria-owns': 'string',
}

// React `*EventHandler<T>` alias types -> their ReScript event. These often don't
// expose a call signature (the "bivariance hack" in @types/react), so we map them
// by NAME to a proper callback instead of letting them fall back to `string`.
const EVENT_HANDLERS = {
    MouseEventHandler: 'ReactEvent.Mouse.t',
    ChangeEventHandler: 'ReactEvent.Form.t',
    FormEventHandler: 'ReactEvent.Form.t',
    InputEventHandler: 'ReactEvent.Form.t',
    SubmitEventHandler: 'ReactEvent.Form.t',
    FocusEventHandler: 'ReactEvent.Focus.t',
    KeyboardEventHandler: 'ReactEvent.Keyboard.t',
    ClipboardEventHandler: 'ReactEvent.Clipboard.t',
    DragEventHandler: 'ReactEvent.Mouse.t',
    TouchEventHandler: 'ReactEvent.Touch.t',
    WheelEventHandler: 'ReactEvent.Wheel.t',
    UIEventHandler: 'ReactEvent.UI.t',
    AnimationEventHandler: 'ReactEvent.Animation.t',
    PointerEventHandler: 'ReactEvent.Mouse.t',
    ReactEventHandler: 'ReactEvent.Synthetic.t',
}

// Common HTML/ARIA attributes worth keeping on inherited (DOM-spread) props.
// Everything else from HTMLAttributes is dropped to match the canonical style.
const DEFAULT_HTML_ALLOWLIST = [
    'children', 'id', 'className', 'style', 'title', 'role', 'tabIndex', 'name', 'value',
    'type', 'autoFocus', 'disabled', 'hidden', 'form', 'formAction', 'formEncType',
    'formMethod', 'formNoValidate', 'formTarget', 'placeholder', 'readOnly',
    'required', 'maxLength', 'minLength', 'max', 'min', 'step', 'checked',
    'defaultValue', 'defaultChecked', 'multiple', 'pattern', 'accept', 'href',
    'target', 'rel', 'src', 'alt', 'width', 'height',
    'onClick', 'onDoubleClick', 'onBlur', 'onFocus', 'onChange', 'onInput',
    'onSubmit', 'onMouseDown', 'onMouseUp', 'onMouseEnter', 'onMouseLeave',
    'onMouseOver', 'onMouseOut', 'onMouseMove', 'onKeyDown', 'onKeyUp',
    'onKeyPress', 'onScroll', 'onWheel', 'onContextMenu', 'onPaste', 'onCopy',
    'onCut', 'onDrag', 'onDrop',
    'aria-label', 'aria-labelledby', 'aria-describedby', 'aria-hidden',
    'aria-expanded', 'aria-pressed', 'aria-haspopup', 'aria-controls',
    'aria-current', 'aria-disabled', 'aria-selected', 'aria-checked',
    'aria-live', 'aria-required', 'aria-invalid',
]

/**
 * Boot a TypeScript Program over one entry `.d.ts`. The compiler automatically
 * loads every file it imports (its types, `react`, etc.), so the checker can
 * resolve cross-file references. `skipLibCheck`/`strict:false` keep it fast since
 * we only READ types, never type-check the program.
 * @param {string} entryFile  absolute path to the `.d.ts`
 * @returns {ts.Program}
 */
function makeProgram(entryFiles, augment = []) {
    // Accept a single path or an array of entry roots (subpath binding roots them all in ONE program
    // so their shared types dedup by `type.id` across subpaths, #147).
    const files = Array.isArray(entryFiles) ? entryFiles : [entryFiles]
    const entryFile = files[0]
    const options = {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.ReactJSX,
        skipLibCheck: true,
        strict: false,
        baseUrl: dirname(entryFile),
        noEmit: true,
        allowJs: true,
    }
    // `--augment <module>`: add each augmenting module's `.d.ts` as a program root so TypeScript's
    // declaration MERGING surfaces its `declare module "…" { interface X {…} }` additions on the base
    // interface. These files (e.g. `highcharts/modules/xrange` adding `Point.x2`) are opt-in
    // side-effect imports the entry `.d.ts` deliberately omits, so they're never in the import graph;
    // rooting them explicitly is the faithful equivalent of the app's `import "highcharts/modules/xrange"`.
    const roots = [...files]
    if (augment.length) {
        const host = ts.createCompilerHost(options)
        for (const spec of augment) {
            const r = ts.resolveModuleName(spec, entryFile, options, host)
            const f = r.resolvedModule && r.resolvedModule.resolvedFileName
            if (f) roots.push(f)
            else console.error(`[bindgen] --augment: could not resolve "${spec}" from ${entryFile}`)
        }
    }
    const program = ts.createProgram(roots, options)
    // React types fallback. Component packages type their props through `React.*`; when `react` has no
    // types in the consumer's tree, every one of those widens to `any` and a forwardRef component yields
    // ZERO props — so the run silently emits no components and `--clean` deletes every binding. The
    // scratch install co-installs @types/react (resolve.mjs REACT_TYPE_DEPS); `--node-modules
    // --no-install` relied on the consumer's tree happening to carry it transitively. blend 0.0.39-beta.5
    // dropped `@types/styled-components` (its only route to @types/react), so a plain version bump bound
    // 0/0 components. Fall back to bindgen's own pinned @types/react, ONLY when the package imports
    // `react` AND it doesn't resolve to declarations — a tree that has React types is never touched.
    const fallback = reactTypesFallback(program, entryFile, options)
    if (!fallback) return program
    console.error(`[bindgen] note: "react" has no type declarations reachable from the package — using bindgen's bundled @types/react@${fallback.version}. Add @types/react to the project to pin your own.`)
    return ts.createProgram(roots, { ...options, paths: { react: [fallback.index], 'react/*': [join(fallback.dir, '*')] } })
}

/** Does `program`'s package import `react` without it resolving to declarations? If so, return
 *  bindgen's own @types/react (a runtime dependency) to map it to; else null. */
export function reactTypesFallback(program, entryFile, options) {
    const host = ts.createCompilerHost(options)
    const r = ts.resolveModuleName('react', entryFile, options, host).resolvedModule
    if (r && /\.d\.[mc]?ts$/.test(r.resolvedFileName)) return null // the consumer's own React types win
    const importsReact = program.getSourceFiles().some((sf) => !sf.fileName.includes('/typescript/lib/') &&
        /(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]react(?:\/[^'"]*)?['"]/.test(sf.text))
    if (!importsReact) return null
    let pkgJson
    try { pkgJson = createRequire(import.meta.url).resolve('@types/react/package.json') } catch {
        console.error('[bindgen] ⚠ "react" has no type declarations and bindgen\'s bundled @types/react is missing — React-typed props will be lost. Install @types/react in the project.')
        return null
    }
    const dir = dirname(pkgJson)
    let version = '?'
    try { version = JSON.parse(ts.sys.readFile(pkgJson)).version } catch { /* keep '?' */ }
    return { dir, index: join(dir, 'index.d.ts'), version }
}

/**
 * The csstype CSS-wide keyword set (`Globals`), a member of EVERY csstype
 * `Property.*` value union. `-moz-initial` is a csstype-unique fingerprint — no
 * first-party union enumerates it — so a union carrying the whole set is a
 * csstype value however it was reached. Used by the structural fallback below.
 */
const CSS_GLOBALS = ['-moz-initial', 'inherit', 'initial', 'unset']

/** Is `t` a GENUINE foreign arm inside a would-be CSS union — a real record, dict, array, or callable
 *  that would be SILENTLY DROPPED if the union collapsed to `string`? A csstype `Property.*` value is
 *  built only from globals/keyword literals, `number`/`TLength`, and the `(string & {})` open arm; the
 *  open arm's object forms (`string & {}`, or its mapped `{ readonly [x:number]: string; charAt?; … }`
 *  apparent object) reduce to the primitive and carry NO data, so they are NOT foreign. ANYTHING else
 *  object-shaped — a record (`{ custom }`), a dict (`{ [k]: V }`, no named props), an array (`V[]`), a
 *  callable — IS foreign: its presence blocks the collapse so both arms survive, flagged. Erring toward
 *  "foreign" is the safe direction (flag-don't-fake): a rare mislabelled csstype value stays flagged
 *  rather than a real arm being dropped to an unflagged `string`. */
function isForeignArm(t) {
    if (!t) return false
    if (t.isUnion && t.isUnion()) return t.types.some(isForeignArm)
    if (!(t.flags & ts.TypeFlags.Object)) return false // primitives, literals, the `(string & {})` intersection
    if (t.getCallSignatures && t.getCallSignatures().length) return true // a function arm
    // The `(string & {})` / `(number & {})` open arm, MAPPED form: `DeepPartial<>` rewrites it into the
    // primitive's apparent object — `string`'s (`{ [x:number]: string; charAt?; charCodeAt?; … }`) or
    // `number`'s (`{ toFixed?; toExponential?; valueOf?; … }`). It reduces to the primitive and carries
    // NO data, so it is NOT foreign. Recognise it by a prototype fingerprint (`charCodeAt` unique to
    // String, `toFixed` unique to Number). This MUST precede the record/dict/array checks below, since
    // the apparent object also has properties and a numeric index.
    const names = new Set(((t.getProperties && t.getProperties()) || []).map((p) => p.getName && p.getName()))
    if (names.has('charCodeAt') || names.has('toFixed')) return false
    // Everything else object-shaped is a real arm to preserve: a record (named props), an ARRAY / tuple
    // (array methods → props), or a DICT (`{ [k]: V }` — no named props but a string/number index type).
    if (names.size) return true
    const idx = (t.getNumberIndexType && t.getNumberIndexType()) || (t.getStringIndexType && t.getStringIndexType())
    return !!idx
}

/** The string-literal values in a union (flattening nested union members — a csstype union often
 *  keeps its `Globals` arm as an un-inlined alias: `Globals | "aliceblue" | …`). Returns null when
 *  the union carries a genuine foreign arm, so `isCssType` never collapses a union that would drop a
 *  real record/callable. */
function unionStringLiterals(type) {
    if (!(type.isUnion && type.isUnion())) return null
    if (type.types.some(isForeignArm)) return null
    const out = new Set()
    const add = (t) => {
        if (t.isStringLiteral && t.isStringLiteral()) out.add(t.value)
        else if (t.isUnion && t.isUnion()) t.types.forEach(add)
    }
    type.types.forEach(add)
    return out
}

/**
 * Does this type come from the `csstype` package? Those are CSS property values
 * (e.g. `Width<number | (string & {})>`, `JustifyContent`) which are correctly
 * `string` in ReScript — a precise mapping, not a loose fallback.
 *
 * Primary signal: the declaration's source-file path. That path is LOST when the
 * value is reached through a homomorphic mapped type — blend's
 * `ComponentTokenOverrides = DeepPartial<ComponentTokenType>` re-projects each
 * property, so the checker hands back an alias-less synthesized union with no
 * csstype declaration (#205 record→string ghosts, #206 enumerated `@unboxed`
 * bodies + CSS-keyword constructor leakage). The structural fallback recovers it:
 * a union whose string literals include the entire csstype `Globals` set IS a CSS
 * value union. Tight enough that no first-party union matches (all four globals,
 * incl. the `-moz-initial` fingerprint, must be present).
 * @param {ts.Type} type
 * @returns {boolean}
 */
function isCssType(type) {
    const sym = type.aliasSymbol || (type.getSymbol && type.getSymbol()) || type.symbol
    // getDeclarations() can return undefined (not []) for synthesized/transient symbols.
    const decls = sym && sym.getDeclarations && sym.getDeclarations()
    const decl = decls && decls[0]
    const file = decl && decl.getSourceFile().fileName
    if (file && /[\\/]csstype[\\/]/.test(file)) return true
    // Structural fallback for csstype reached through a mapped type (alias/path stripped).
    const lits = unionStringLiterals(type)
    return !!lits && CSS_GLOBALS.every((g) => lits.has(g))
}

/**
 * Best-effort readable name for a resolved type. Prefers the alias name
 * (`ReactNode`, `CSSProperties`) then the symbol name (`Date`, `ButtonType`,
 * `HTMLButtonElement`). Used to special-case well-known types.
 * @param {ts.Type} type
 * @returns {string | undefined}
 */
function typeName(type) {
    if (type.aliasSymbol) return type.aliasSymbol.getName()
    const s = type.getSymbol() || type.symbol
    if (s) return s.getName()
    return undefined
}

/**
 * A TypeScript branded primitive is an intersection such as
 * `string & {readonly __brand: "user"}`. The object arm is compile-time-only:
 * the runtime value is still the primitive, so treating the checker's flattened
 * properties as a record invents an object that does not exist.
 *
 * Return the primitive payload IR only when every non-primitive arm is a
 * non-callable marker object and at least one marker property exists. The
 * property requirement deliberately excludes the `(string & {})` autocomplete
 * escape used in open literal unions; that form is not a nominal brand.
 */
function brandedPrimitivePayload(type) {
    if (!(type.flags & ts.TypeFlags.Intersection)) return null
    let primitive = null
    let markerFields = 0
    for (const part of type.types || []) {
        let kind = null
        if (part.flags & ts.TypeFlags.String) kind = 'string'
        else if (part.flags & ts.TypeFlags.Number) kind = 'number'
        else if (part.flags & ts.TypeFlags.BigInt) kind = 'bigint'
        else if (part.flags & ts.TypeFlags.Boolean) kind = 'boolean'
        if (kind) {
            if (primitive && primitive !== kind) return null
            primitive = kind
            continue
        }
        if (!(part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) ||
            (part.getCallSignatures && part.getCallSignatures().length)) return null
        markerFields += part.getProperties ? part.getProperties().length : 0
    }
    if (!primitive || markerFields === 0) return null
    // A TS `number` has one runtime representation; force the existing @unboxed
    // payload convention (`float`) instead of applying a field-name int heuristic.
    return primitive === 'number' ? { kind: 'number', _float: true } : { kind: primitive }
}

// The complete own-prototype member sets of `String` and `Number` (lib.es5 + es2015/2017/2020/2022
// additions). Used to CORROBORATE the apparent-object form of the open-literal idiom (#210): the genuine
// `string`/`number` apparent object contains ONLY these; a real record owning a `toFixed`/`charCodeAt`
// method also carries members OUTSIDE the set, so it is excluded. A conservative (incomplete) set is
// safe — an unlisted member just makes `openPrimitiveIdiom` return null (falls back to the faithful
// record/union), never a fake. `length`/`valueOf`/`toString`/`[Symbol.iterator]` included.
const STRING_PROTOTYPE_MEMBERS = new Set([
    'toString', 'charAt', 'charCodeAt', 'codePointAt', 'concat', 'indexOf', 'lastIndexOf', 'localeCompare',
    'match', 'matchAll', 'normalize', 'padEnd', 'padStart', 'repeat', 'replace', 'replaceAll', 'search',
    'slice', 'split', 'startsWith', 'endsWith', 'includes', 'substring', 'substr', 'toLowerCase',
    'toLocaleLowerCase', 'toUpperCase', 'toLocaleUpperCase', 'trim', 'trimStart', 'trimEnd', 'trimLeft',
    'trimRight', 'at', 'length', 'valueOf', 'anchor', 'big', 'blink', 'bold', 'fixed', 'fontcolor',
    'fontsize', 'italics', 'link', 'small', 'strike', 'sub', 'sup',
])
const NUMBER_PROTOTYPE_MEMBERS = new Set([
    'toString', 'toFixed', 'toExponential', 'toPrecision', 'toLocaleString', 'valueOf',
])

/**
 * The `(string & {})` / `(number & {})` OPEN-LITERAL idiom — "any string/number, but keep the named
 * literal suggestions in autocomplete". It is semantically JUST the primitive (the `& {}` is a
 * compile-time-only widening guard) and carries NO data. Returns `'string' | 'float' | null`. (#210)
 *
 * Distinct from a BRANDED primitive (`string & { __brand }`), which DOES carry a marker prop and stays
 * its nominal `@unboxed` variant — `brandedPrimitivePayload` handles that and runs FIRST; here we
 * require the object parts to contribute ZERO own props, so the two are mutually exclusive.
 *
 * TS presents the idiom two ways:
 *   (a) the RAW intersection `string & {}` — a `String`/`Number` part + object parts with no own props;
 *   (b) its APPARENT object after a homomorphic mapped projection (`DeepPartial<>`): the primitive's
 *       prototype — `{ readonly [x:number]: string; charAt?; charCodeAt?; … }` (String) or
 *       `{ toFixed?; toExponential?; … }` (Number). Recognised by the same `charCodeAt`/`toFixed`
 *       fingerprint `isForeignArm` (:1128) already trusts (`charCodeAt` unique to String, `toFixed`
 *       to Number).
 *
 * Without this, the non-csstype union arm (blend's `gap: string | number | (string & {})`) is routed
 * to `recordNode`, where `hasHtml` misfires on String's lib.es prototype and mints a bogus spread-only
 * `{ ...JsxDOM.domProps }` record — a confident-but-wrong DOM bag. (csstype unions already collapse via
 * `isCssType`; this covers the open idiom EVERYWHERE else, depth-invariantly.)
 */
function openPrimitiveIdiom(type) {
    // (b) apparent-object form — the primitive's prototype. A single method-name match (`charCodeAt` /
    // `toFixed`) is NOT enough: a real record that merely OWNS such a member — a money/decimal type
    // (`{ toFixed(); plus(); currency; … }`, decimal.js / bignumber.js) or `{ charCodeAt(); label }` —
    // would be collapsed to a bare primitive, silently dropping its data (a flag-don't-fake violation,
    // #210 review). Corroborate: the genuine `string`/`number` apparent object consists of NOTHING BUT
    // that primitive's prototype members, so require the distinctive method AND that EVERY own property
    // is in the known prototype set. Declaration-independent (survives a `DeepPartial<>` mapped
    // projection, whose props are synthesized) and errs SAFE — an unrecognised member (a newer lib.es
    // addition, or a real field) yields `null` → the type keeps its faithful record/union, never a fake.
    if (type.flags & ts.TypeFlags.Object) {
        // Ignore SYMBOL-keyed members (`__@iterator@14`, `__@toPrimitive`) — always built-in well-known
        // symbols carried by the primitive's apparent object, never first-party data; a real record is
        // still caught by its string-NAMED own fields (`currency`, `label`). The TS-internal name also
        // carries an unstable `@<id>` suffix, so it could never match a fixed allow-set anyway.
        const names = ((type.getProperties && type.getProperties()) || [])
            .map((p) => (p.getName && p.getName()) || '')
            .filter((n) => !n.startsWith('__@'))
        if (!names.length) return null
        if (names.includes('charCodeAt') && names.every((n) => STRING_PROTOTYPE_MEMBERS.has(n))) return 'string'
        if (names.includes('toFixed') && names.every((n) => NUMBER_PROTOTYPE_MEMBERS.has(n))) return 'float'
        return null
    }
    // (a) raw intersection — exactly one primitive part + object parts that add ZERO own props.
    if (!(type.flags & ts.TypeFlags.Intersection)) return null
    let primitive = null
    let ownProps = 0
    for (const part of type.types || []) {
        if (part.flags & ts.TypeFlags.String) { if (primitive && primitive !== 'string') return null; primitive = 'string'; continue }
        if (part.flags & ts.TypeFlags.Number) { if (primitive && primitive !== 'float') return null; primitive = 'float'; continue }
        // Any non-primitive part must be a plain, non-callable object contributing no own props; a
        // marker prop (brand) or a call signature disqualifies the idiom.
        if (!(part.flags & ts.TypeFlags.Object) || (part.getCallSignatures && part.getCallSignatures().length)) return null
        ownProps += (part.getProperties && part.getProperties().length) || 0
    }
    return (primitive && ownProps === 0) ? primitive : null
}

/** Register a branded primitive as a nominal, single-constructor `@unboxed`
 * variant. ReScript keeps the aliases distinct statically while erasing the
 * constructor at runtime, so JS still receives the original primitive. */
function brandedPrimitiveNode(type, ctx, propName) {
    const payload = brandedPrimitivePayload(type)
    if (!payload || isCssType(type)) return null
    const alias = type.aliasSymbol && type.aliasSymbol.getName()
    const base = alias && alias !== '__type'
        ? lower(alias)
        : stableAnonBase(ctx, type, propName)
    const members = [{ ctor: pascal(alias || base), type: payload }]
    if (ctx.shared) return registerNamed(ctx, type, 'unboxed', base, { members, _brand: true })
    if (!ctx.seenUnboxed.has(base)) {
        ctx.seenUnboxed.set(base, true)
        ctx.unboxed.push({ name: base, members, _brand: true })
    }
    return { kind: 'typeRef', to: base, _unboxed: true }
}

/**
 * Make a valid ReScript variant CONSTRUCTOR name from a raw value.
 * `"primary"` -> `Primary`, `"icon-only"` -> `IconOnly`, `"2xl"` -> `V2xl`
 * (constructors must start with an uppercase letter, so digit-leading get a `V`).
 * @param {string|number} raw
 * @returns {string}
 */
function pascal(raw) {
    const cleaned = String(raw).replace(/[^a-zA-Z0-9]+/g, ' ').trim()
    if (!cleaned) return 'Value'
    let out = cleaned
        .split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join('')
    // ReScript variant constructors must start with an uppercase LETTER.
    // Values like "2xl" / "12h" would start with a digit -> prefix.
    if (!/^[A-Z]/.test(out)) out = 'V' + out
    return out
}

/**
 * Ensure variant constructor names are UNIQUE within one enum/variant. Two literals can
 * pascal-case to the same constructor — most often a case-only pair like `'a'`/`'A'`
 * (both -> `A`), or `'x-y'`/`'x_y'`. ReScript rejects duplicate constructors in a type
 * ("Two constructors are named A"). The `@as` arm preserves the real runtime value, so a
 * numeric suffix on later collisions is purely cosmetic and always safe. (#33 — surfaced
 * by the heal recovering Highcharts' `'a'|…|'A'|…` svgPathCommand.)
 * @param {Array<{ctor:string}>} members  mutated in place; returned for chaining
 */
function dedupeCtors(members) {
    const seen = new Set()
    for (const m of members) {
        if (!m.ctor) continue
        let c = m.ctor, i = 2
        while (seen.has(c)) c = m.ctor + i++
        m.ctor = c
        seen.add(c)
    }
    return members
}

/**
 * Heuristic: does this type look like a React component? True for `FC`,
 * `ForwardRefExoticComponent`, `ComponentType`, or any callable whose return
 * type looks element-ish (`ReactNode`/`JSX.Element`). Used by `extractModule`
 * to pick which exports of a package to bind.
 * @param {ts.Type} type
 * @param {ts.TypeChecker} checker
 * @returns {boolean}
 */
function isReactComponent(type, checker) {
    const n = typeName(type) || ''
    if (/ExoticComponent|FunctionComponent|^FC$|ComponentType|ComponentClass/.test(n)) return true
    const sigs = type.getCallSignatures()
    for (const sig of sigs) {
        // A React FC takes 0 or 1 (props) arg. A multi-arg callable is a plain function —
        // binding it as a component silently drops every arg past the first (#63 C4:
        // `renderVariantFallbackValue(tokens, variant)` lost `variant`).
        const params = sig.getParameters()
        if (params.length > 1) continue
        // The single arg must be a props bag, not a PRIMITIVE (`(s: string) => …` is a fn). Only
        // reject clearly-primitive params — object / intersection (`A & B`) / union / generic
        // props are all valid component shapes, so a blanket `!Object` check would over-reject.
        if (params.length === 1) {
            const d = params[0].valueDeclaration || (params[0].declarations && params[0].declarations[0])
            const pt = d && checker.getTypeOfSymbolAtLocation(params[0], d)
            const PRIM = ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike |
                ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null |
                ts.TypeFlags.Undefined | ts.TypeFlags.Void
            if (pt && (pt.flags & PRIM)) continue
        }
        const ret = sig.getReturnType()
        const rs = checker.typeToString(ret)
        // The return must BE a React element, not merely CONTAIN one: a tuple `[ReactNode?]` or
        // array `ReactNode[]` is a data-returning util, not a component (#63 C4: `getItemSlots`).
        if (/^(readonly )?\[/.test(rs) || /\[\]$/.test(rs) || /^(Readonly)?Array</.test(rs)) continue
        const rn = typeName(ret) || rs
        if (/Element|ReactNode|ReactElement|JSX/.test(rn)) return true
    }
    return false
}

/**
 * A React CLASS component (#101): `class Slider extends React.Component<Props>`. Its export type
 * has CONSTRUCT signatures, not call signatures, so `isReactComponent` (call-sig based) misses it
 * and it binds as an unusable `@new`/`@send` module (`make: unit => t`, `@send render`). React
 * renders a class component identically to an FC in JSX, so it should bind `@react.component
 * external make` from its Props. Returns the props type node (`P` in `Component<P>`, or the
 * constructor's first param when a `render(): ReactElement` is present) + the class's type params,
 * or null for a non-React class (which keeps the `@new`/`@send` path). Syntactic heritage match
 * (like `detectAttrsBase`), so self-contained golden stubs behave like real `@types/react`.
 * @returns {{propsNode: ts.TypeNode, typeParams: ts.NodeArray|[]} | null}
 */
const _reactClassPropsCache = new WeakMap() // #101: computed once per class symbol (pre-pass + main loop both ask)
function reactClassComponentProps(sym, checker) {
    if (_reactClassPropsCache.has(sym)) return _reactClassPropsCache.get(sym)
    const result = computeReactClassComponentProps(sym, checker)
    _reactClassPropsCache.set(sym, result)
    return result
}
function computeReactClassComponentProps(sym, checker) {
    const decl = (sym.declarations || []).find((d) => ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d))
    if (!decl) return null
    const typeParams = decl.typeParameters || []
    // A real React class component ALWAYS extends (Pure)Component. Require that heritage — a
    // `render()` method alone is NOT sufficient: canvas/chart/D3 renderers and custom-element
    // wrappers have `render(): HTMLElement/SVGElement` + a constructor but are NOT React components.
    // Firing on render() alone would reintroduce the exact silently-wrong output #101 eliminates. (rev)
    let extendsComponent = false
    for (const h of decl.heritageClauses || []) {
        if (h.token !== ts.SyntaxKind.ExtendsKeyword) continue
        for (const t of h.types) {
            const base = t.expression.getText().replace(/^React\./, '')
            if (/^(Pure)?Component$/.test(base)) {
                extendsComponent = true
                if (t.typeArguments && t.typeArguments[0]) return { propsNode: t.typeArguments[0], typeParams } // Component<P> — props are P
            }
        }
    }
    if (!extendsComponent) return null
    // `extends Component` with no (or `{}`) type arg → it IS a React component; props come from the
    // constructor's first param when present (else it's a no-props component and is skipped upstream).
    const ctor = (decl.members || []).find((m) => ts.isConstructorDeclaration(m))
    const p0 = ctor && ctor.parameters && ctor.parameters[0]
    if (p0 && p0.type) return { propsNode: p0.type, typeParams }
    return null
}

/**
 * Build the IR for one component symbol — the core of the brain.
 *
 * Steps: resolve the symbol's type -> take the first call-signature parameter
 * (the props object) -> `getPropertiesOfType` to flatten it (Omit/intersection/
 * imports resolved) -> drop `ref`/`key`, keep own props + an allowlist of common
 * inherited HTML/ARIA props -> `classify` each prop's type into IR.
 *
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} sym         the component export symbol
 * @param {ts.SourceFile} source  the entry file (used as a fallback location)
 * @param {string} importName     the `make = "..."` JS name to bind
 * @param {string} from           the `@module(...)` package name
 * @param {{htmlAllowlist?: string[]}} opts
 * @returns {import('../types').ComponentIR}
 */
// `AllHTMLAttributes` is the everything-bag and `SVGAttributes` is out of scope —
// a component touching either keeps the legacy labeled-args output entirely.
const BLOCKED_ATTRS = new Set(['AllHTMLAttributes', 'SVGAttributes'])

// React / third-party WRAPPER type names that must never become a shared-base spread (#82):
// on a real package these are vendor-declared (path-excluded), but self-contained fixtures
// stub them locally — the name keeps fixture behavior identical to real-package behavior.
const VENDOR_WRAPPER_NAMES = new Set(['RefAttributes', 'ClassAttributes', 'Attributes', 'PropsWithChildren', 'PropsWithRef', 'PropsWithoutRef', 'ExecutionProps', 'ThemeProps'])

/**
 * Detect a component-props HTML-attributes base (issue #16): an intersection part or
 * heritage `extends` whose interface NAME is one of the vendored attribute groups
 * (`ButtonHTMLAttributes`, …), optionally wrapped in `Omit` (keys recorded) or
 * `Partial` (a no-op — every attribute field is optional anyway). Name-based, so
 * self-contained golden stubs work exactly like the real @types/react.
 *
 * The walk is TRANSITIVE (#130): blend's `Omit<BlockProps, 'children'>` where
 * `BlockProps = StyledBlockProps & Omit<React.HTMLAttributes<HTMLElement>, 'as'|'color'> & {…}`
 * reaches the attrs surface only through a package-local ALIAS-of-intersection and nested
 * `Omit` wrappers — the recursion accumulates every layer's omit keys and still finds the leaf.
 * Heritage names strip a `React.` qualifier, and non-vendored heritage interfaces recurse too.
 *
 * Along the way it collects `bases` (#82): PURE package-local NAMED parts (an alias/interface
 * whose flattened properties carry no vendor declarations — blend's `StyledBlockProps` ~95 CSS
 * fields, `BaseSkeletonProps`). buildComponentIR turns each into a shared-record SPREAD instead
 * of inlining its fields, when it can prove that's collision-free.
 *
 * @returns {{leaf: string|null, omitKeys: string[], bases: ts.Type[]} | null}
 *          null -> a BLOCKED surface or unanalyzable Omit; caller uses legacy labeled args
 */
function detectAttrsBase(propsType, checker) {
    const leaves = []
    const omitKeys = []
    const bases = []
    const seenBase = new Set()
    let blocked = false
    const isPureLocal = (t) => {
        // a named part is a shared-base candidate only when NONE of its flattened props is
        // vendor-declared — then spreading it can never overlap the HtmlAttrs chain's decls.
        // "Vendor" is BOTH path-based (real @types/react, styled-components, …: isVendorDecl)
        // and NAME-based (TS_NAME_TO_GROUP + the wrapper set below — self-contained golden
        // stubs declare these locally, and fixtures must behave exactly like real packages),
        // the same duality coveredBySpread relies on. An impure part (blend's BlockProps)
        // descends instead, so its attrs portion still becomes the HtmlAttrs leaf.
        const props = checker.getPropertiesOfType(t) || []
        if (!props.length) return false
        return props.every((p) => (p.declarations || []).length > 0 && (p.declarations || []).every((d) => {
            if (isVendorDecl(d)) return false
            const parent = d.parent
            return !(parent && ts.isInterfaceDeclaration(parent) && TS_NAME_TO_GROUP.has(parent.name.text))
        }))
    }
    const visit = (part, depth, inIntersection) => {
        if (blocked || depth > 6) return
        const aliasName = part.aliasSymbol && part.aliasSymbol.getName()
        let core = part
        if (aliasName === 'Omit' || aliasName === 'Partial') {
            const args = part.aliasTypeArguments || []
            core = args[0] || part
            if (aliasName === 'Omit') {
                const keys = args[1]
                for (const k of keys ? (keys.isUnion() ? keys.types : [keys]) : []) {
                    if (k.isStringLiteral()) omitKeys.push(k.value)
                    else { blocked = true; return } // computed/non-literal Omit keys -> legacy
                }
            }
        }
        const coreSym = core.aliasSymbol || core.getSymbol?.()
        const coreName = coreSym && coreSym.getName()
        if (coreName && BLOCKED_ATTRS.has(coreName)) { blocked = true; return }
        if (coreName && TS_NAME_TO_GROUP.has(coreName)) { leaves.push(TS_NAME_TO_GROUP.get(coreName)); return }
        // A pure package-local NAMED part is a shared-base candidate — spread whole, no descent.
        // Only as a member of some intersection: a component whose props are ONE named alias
        // keeps today's inline record (a spread-only `props` adds indirection for no dedup win).
        // Known REACT/vendor WRAPPER names never qualify (fixtures stub them locally, but on a
        // real package they're vendor-declared and must behave identically): `RefAttributes`
        // carries the reserved `ref` the #98 synthesis owns; `ExecutionProps` is styled-components'.
        if (inIntersection && coreName && coreName !== '__type' && !(coreSym.flags & ts.SymbolFlags.TypeParameter)
            && !VENDOR_WRAPPER_NAMES.has(coreName) && isPureLocal(core)) {
            if (core.id != null && !seenBase.has(core.id)) { seenBase.add(core.id); bases.push(core) }
            return
        }
        // Impure named part over an intersection (blend's BlockProps): descend into its parts.
        // TypeScript NORMALIZES nested intersections into one flat `.types` list, dissolving
        // intermediate aliases (`StyledBlockProps = StateStyles & {…}` disappears into its
        // members) — so prefer the SYNTACTIC members of the alias declaration, where each type
        // reference resolves with its aliasSymbol intact and can become a base candidate.
        if (core.flags & ts.TypeFlags.Intersection) {
            const aliasDecl = core.aliasSymbol && (core.aliasSymbol.declarations || []).find((d) => ts.isTypeAliasDeclaration(d) && d.type && ts.isIntersectionTypeNode(d.type))
            if (aliasDecl) {
                for (const m of aliasDecl.type.types) {
                    try { visit(checker.getTypeFromTypeNode(m), depth + 1, true) } catch { /* unresolvable member: its fields inline via the normal flatten */ }
                }
                return
            }
            for (const t of core.types) visit(t, depth + 1, true)
            return
        }
        // own interface `extends …` (heritage instead of `&`): vendored base -> leaf; a
        // package-local base recurses (its own heritage may reach the vendored surface).
        const ifaceDecl = coreSym && (coreSym.declarations || []).find((d) => ts.isInterfaceDeclaration(d))
        if (ifaceDecl) for (const h of ifaceDecl.heritageClauses || []) for (const t of h.types) {
            const base = t.expression.getText().replace(/^React\./, '')
            if (BLOCKED_ATTRS.has(base)) { blocked = true; return }
            if (TS_NAME_TO_GROUP.has(base)) { leaves.push(TS_NAME_TO_GROUP.get(base)); continue }
            try {
                const hs = checker.getSymbolAtLocation(t.expression)
                const hr = hs && ((hs.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(hs) : hs)
                if (hr && hr.declarations && hr.declarations.some((d) => ts.isInterfaceDeclaration(d))) visit(checker.getDeclaredTypeOfSymbol(hr), depth + 1, inIntersection)
            } catch { /* unresolvable heritage: skip */ }
        }
    }
    visit(propsType, 0, false)
    if (blocked) return null
    if (!leaves.length) return (bases.length ? { leaf: null, omitKeys, bases } : null)
    // Deepest chain wins (field-count is the depth proxy); a second base must be fully
    // contained in the winner's chain (Button extends HTML — fine), else -> legacy.
    leaves.sort((a, b) => chainFields(b).size - chainFields(a).size)
    const leaf = leaves[0]
    for (const other of leaves.slice(1)) {
        for (const f of chainFields(other)) if (!chainFields(leaf).has(f)) return null
    }
    return { leaf, omitKeys, bases }
}

/** `Omit<X, K>` → `{ base: X, omit: Set<string> }` (K's string-literal members), else null.
 *  Recovers named props that TypeScript collapses when `Omit` is applied over a type carrying a
 *  string index signature (`[key: string]: any`): the index sig swallows every named property, so
 *  `Omit<{ [k:string]: any; options?: … }, "ref">` degrades to just `{ [k:string]: any }` and the
 *  real props vanish. A forwardRef component built on such props (e.g. highcharts-react's
 *  `HighchartsReactProps`, blend's `BlendChart`/`ChartV2`) then extracted ZERO props and was
 *  silently dropped as a non-component. (#92) */
function unwrapOmit(t, checker) {
    if (!(t.aliasSymbol && t.aliasSymbol.getName() === 'Omit') || !t.aliasTypeArguments || t.aliasTypeArguments.length < 2) return null
    const [base, keys] = t.aliasTypeArguments
    const omit = new Set()
    const collect = (k) => {
        if (k.isStringLiteral && k.isStringLiteral()) omit.add(String(k.value))
        else if (k.isUnion && k.isUnion()) (k.types || []).forEach(collect)
    }
    collect(keys)
    return { base, omit }
}

/**
 * Detect a DISCRIMINATED-UNION props type with a CLEAN STRING DISCRIMINANT: a prop present in every
 * union arm whose type is a single, DISTINCT string literal per arm (`mode: "single" | "multi"`,
 * `variant: "aligned" | "custom"`). For such a union we can restore the per-branch requiredness the
 * flattened all-optional form loses (#65) — as a `@tag(<field>)` ReScript variant, one constructor
 * per arm (`@as(<literal>)`, inline-record payload of that arm's own fields with their REAL
 * requiredness). Returns `{ tag, branches:[{literal, ctor, fields:[{name,optional,type}]}] }`, or null
 * when there is no clean literal discriminant (a presence-based union like Badge's `children?:
 * undefined` vs `children: ReactElement`, or a non-string discriminant) → caller keeps the flattened
 * output. Correctness rests on `@as(<literal>)` carrying the REAL discriminant value, never the ctor
 * name — verified against the ReScript compiler. (#65)
 */
function discriminatedProps(propsType, ctx, decl) {
    const { checker } = ctx
    if (!(propsType.isUnion && propsType.isUnion())) return null
    const arms = propsType.types
    if (arms.length < 2) return null
    const litOf = (arm, name) => {
        const p = arm.getProperties().find((s) => s.getName() === name)
        if (!p) return null
        let t; try { t = checker.getTypeOfSymbolAtLocation(p, decl) } catch { return null }
        return (t.isStringLiteral && t.isStringLiteral()) ? String(t.value) : null
    }
    const isInherited = (p) => {
        const d = p.declarations && p.declarations[0]
        const f = (d && d.getSourceFile().fileName) || ''
        return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost)/.test(f)
    }
    // The discriminant must be a single distinct string literal in EVERY arm. Scan the first arm's
    // props as candidates (a discriminant is by definition present in all arms).
    for (const cand of arms[0].getProperties().map((p) => p.getName())) {
        const lits = arms.map((a) => litOf(a, cand))
        if (lits.some((l) => l == null)) continue         // not a string literal in some arm
        if (new Set(lits).size !== lits.length) continue  // literals not distinct across arms
        const usedCtors = new Set()
        const branches = arms.map((arm, i) => {
            let ctor = pascal(lits[i]) || `Case${i}`
            while (usedCtors.has(ctor)) ctor += '_'
            usedCtors.add(ctor)
            const fields = arm.getProperties()
                .filter((p) => p.getName() !== cand && !['ref', 'key'].includes(p.getName()))
                .filter((p) => !/^__@/.test(p.getName()) && !isInherited(p)) // drop symbol-keyed + DOM-inherited
                .map((p) => {
                    const optional = (p.getFlags() & ts.SymbolFlags.Optional) !== 0
                    let ty; try { ty = checker.getTypeOfSymbolAtLocation(p, decl) } catch { return null }
                    const type = withPath(ctx, p.getName(), () => classify(ty, ctx, p.getName()))
                    return { name: p.getName(), optional, type }
                })
                .filter(Boolean)
            return { literal: lits[i], ctor, fields }
        })
        // ROBUSTNESS GATE (#65 review): an inline-record variant payload can't carry a FREE TYPE
        // VARIABLE (a labelled-arg function auto-generalizes `any -> 'a`, but `type props` is not
        // parameterized -> "Unbound type parameter" compile break), and a LOSSY field would drop its
        // ⚪/⚠️/🛑 imperfection flag in inline-record position (the flag-don't-fake contract). So if ANY
        // branch field is generic or imperfect, bail to null -> the caller keeps the flattened form,
        // which handles both (type vars via the auto-generalizing signature, flags via `propLine`).
        // The variant fires only when EVERY branch field is cleanly, concretely typed.
        const tv = new Set()
        for (const b of branches) for (const f of b.fields) collectTypeVars(f.type, tv)
        if (tv.size) return null
        if (branches.some((b) => b.fields.some((f) => irHasImperfection(f.type)))) return null
        return { tag: cand, branches }
    }
    return null
}

function buildComponentIR(checker, sym, source, importName, from, opts) {
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0]) || source
    const compType = checker.getTypeOfSymbolAtLocation(sym, decl)

    const sigs = compType.getCallSignatures()
    // A styled-components export (`IStyledComponentBase<…> & string`) exposes TWO call signatures:
    // first the polymorphic `as`-rebinding form (`<AsTarget, ForwardedAsTarget>(…)`), whose visible
    // props are only the styling plumbing — theme/as/forwardedAs/style — as giant unresolved
    // conditionals; then the CONCRETE zero-typeparam forwardRef form carrying the component's real
    // props (the tab/checkbox props a hand-writer binds). Reading sigs[0] bound the plumbing and
    // dropped every functional prop (`children` included). Prefer the concrete signature when
    // several exist; a single-signature generic component (VirtualList<T>) is untouched. (#84)
    const sig = (sigs.length > 1 && sigs.find((s) => s.parameters.length && !(s.typeParameters || []).length)) || sigs[0]
    let propsType
    if (opts.propsType) {
        // React CLASS component (#101): props come from `Component<P>` (or the ctor param), NOT a
        // call signature — the caller resolved and passes `P` directly.
        propsType = opts.propsType
    } else if (sigs.length && sig.parameters.length) {
        propsType = checker.getTypeOfSymbolAtLocation(sig.parameters[0], decl)
    } else {
        const args = checker.getTypeArguments?.(compType) || []
        propsType = args[0] || compType
    }

    // Generic component (e.g. `VirtualList<T extends VirtualListItem>`): map each of the
    // signature's type parameters to a ReScript type variable ('a, 'b, …). classify turns
    // a `T` prop into `{kind:'typeVar'}`, so `items: T[]` becomes `array<'a>` and the
    // `external make` is polymorphic (the `extends` constraint is dropped, as in juspay's
    // hand-written DataTable binding).
    const typeVars = new Map()
    const TV = ['a', 'b', 'c', 'd', 'e', 'f']
    // A class component's type params come off the class declaration, not a call signature. (#101)
    const tparams = opts.propsType
        ? (opts.classTypeParams || []).map((tp) => checker.getTypeAtLocation(tp).symbol).filter(Boolean).map((symbol) => ({ symbol }))
        : (sigs.length && sig.typeParameters) || []
    tparams.forEach((tp, i) => { if (tp.symbol) typeVars.set(tp.symbol, "'" + (TV[i] || `t${i}`)) })

    // Erased generic: a `forwardRef`/`memo` export pins a generic props alias to a
    // placeholder type argument (e.g. `DataTableProps<Record<string, unknown>>`), so the
    // call signature above is monomorphic and every `T` would surface as the placeholder.
    // Recover the generic: find the aliased props member, map each placeholder type-param
    // back to a ReScript type variable, and re-bind against the *generic declared* props so
    // `T` reappears as a TypeParameter — classify then yields `'a` and records parameterize
    // themselves (the same machinery the VirtualList<T> path uses).
    if (typeVars.size === 0) {
        const inter = (propsType.flags & ts.TypeFlags.Intersection) ? propsType.types : [propsType]
        for (const m of inter) {
            const aliasSym = m.aliasSymbol
            const args = m.aliasTypeArguments || []
            const tpNodes = (aliasSym && aliasSym.declarations && aliasSym.declarations[0] && aliasSym.declarations[0].typeParameters) || []
            if (!aliasSym || !args.length || !tpNodes.length) continue
            let n = 0, hit = false
            args.forEach((arg, i) => {
                if (isPlaceholderArg(arg, checker) && tpNodes[i] && tpNodes[i].symbol) {
                    typeVars.set(tpNodes[i].symbol, "'" + (TV[n++] || `t${i}`))
                    hit = true
                }
            })
            if (hit) { propsType = checker.getDeclaredTypeOfSymbol(aliasSym); break }
        }
    }

    const enums = []
    const records = []
    const unboxed = []
    // `shared` (module mode) routes all generated types into ONE module-level registry
    // deduped by type.id; absent (single-file mode) -> the local enums/records/unboxed
    // arrays are used and the file stays self-contained. `sourceFile` is the home
    // fallback for anonymous types with no declaration symbol.
    const ctx = {
        checker, decl, enums, records, unboxed, webapi: !!opts.webapi,
        seenEnums: new Map(), seenRecords: new Map(), seenUnboxed: new Map(),
        shared: opts.shared || null,
        typeVars,
        sourceFile: (decl && decl.getSourceFile && decl.getSourceFile().fileName) || (source && source.fileName) || null,
        identityRoot: importName,
    }
    const allow = new Set(opts.htmlAllowlist || DEFAULT_HTML_ALLOWLIST)

    // #65: a discriminated-union props type with a clean string discriminant emits a `@tag` variant
    // that RESTORES per-branch requiredness (see `discriminatedProps`). Computed EARLY and returned
    // BEFORE the flattened props build, so (a) the discriminant isn't also classified into an orphan
    // enum, and (b) `report` reads the SAME fields the variant emits — no report⇔code divergence (#65
    // review). Off by default / null for non-discriminated (or imperfect-field) props -> the normal
    // flattened build below runs unchanged.
    const variantProps = opts.variantProps ? discriminatedProps(propsType, ctx, decl) : null
    if (variantProps) {
        const byName = new Map()
        for (const b of variantProps.branches) for (const f of b.fields) {
            const prev = byName.get(f.name)
            byName.set(f.name, prev ? { ...prev, optional: prev.optional || f.optional }
                : { name: f.name, optional: f.optional, type: f.type, inherited: false, tsType: '', declText: '' })
        }
        return { module: importName, import: { from, name: importName }, kind: 'react-component', enums, records, unboxed, props: [...byName.values()], variantProps }
    }

    const isInherited = (p) => {
        const d = p.declarations && p.declarations[0]
        const f = (d && d.getSourceFile().fileName) || ''
        return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost)/.test(f)
    }

    // Components extending HTML attributes (issue #16): emit the attribute surface as
    // ONE shared spread (`...HtmlAttrs.<leaf>`) instead of inlining 70+ labeled args.
    // Module mode only (HtmlAttrs.res is a second output file) and never for generic
    // components (no `type props<'a>` spread interactions). `--no-html-attrs` opts out.
    const attrsBase = (opts.htmlAttrs !== false && opts.shared && typeVars.size === 0)
        ? detectAttrsBase(propsType, checker)
        : null

    // A flattened prop is "covered by the spread" when every declaration of it lives in
    // a vendored attribute interface inside the leaf's chain. Anything redeclared in the
    // component's OWN types keeps its own (more specific) mapping and joins `removed`.
    const coveredBySpread = (p) => {
        if (!attrsBase || !attrsBase.leaf) return false
        const decls = p.declarations || []
        return decls.length > 0 && decls.every((d) => {
            const parent = d.parent
            return parent && ts.isInterfaceDeclaration(parent) && TS_NAME_TO_GROUP.has(parent.name.text)
        }) && chainFields(attrsBase.leaf).has(p.getName())
    }

    // Discriminated-union props — `Base & (A | B | C)` distributes to `(Base&A)|(Base&B)|(Base&C)`,
    // and `getPropertiesOfType` returns only the props common to ALL arms (Base + the shared
    // discriminant), silently DROPPING every variant-specific prop (blend's `Card` lost
    // `headerTitle`/`content`/`alignment`/`children` — unusable). Gather the arm-specific props
    // too: take the union's common props (their types are correctly merged, e.g. the `variant`
    // discriminant), then add each arm-only prop as OPTIONAL (it only applies to its variant, and
    // ReScript can't express the discriminated dependency — flatten-optional is the faithful,
    // compilable model). (#63 C2)
    let commonSyms = checker.getPropertiesOfType(propsType)
    // A string index signature (`[key: string]: any`) in the props collapses every NAMED prop
    // through `Omit<…>` (a TS quirk), so a forwardRef component reads only `ref`/`key` and gets
    // dropped as `no-props`. Recover the named props from the pre-`Omit` type (`X` in `Omit<X, K>`,
    // minus the omitted keys), so the component binds with its real surface instead of vanishing.
    // Only fires when an index signature is actually present, so normal components are untouched. (#92)
    if (checker.getIndexInfoOfType?.(propsType, ts.IndexKind.String)) {
        const byName = new Map(commonSyms.map((s) => [s.getName(), s]))
        const before = byName.size
        // The collapse compounds through EVERY `Omit` layer: `Omit<Omit<Poisoned, K2> & Extra, K1>`
        // loses the whole `Poisoned` side, because the unwrapped base is itself still
        // index-signature-poisoned (blend's `ChartV2` lost all 8 `HighchartsReactProps` members
        // this way, #98). Descend recursively: unwrap each `Omit` (accumulating its keys), split
        // intersections that still carry the index signature, and read properties only off leaves —
        // where no mapped type has been applied, so the named members are intact.
        const visit = (t, omitAcc, depth) => {
            if (depth > 8) return
            const u = unwrapOmit(t, checker)
            if (u) return visit(u.base, new Set([...omitAcc, ...u.omit]), depth + 1)
            if ((t.flags & ts.TypeFlags.Intersection) && checker.getIndexInfoOfType?.(t, ts.IndexKind.String)) {
                for (const arm of t.types) visit(arm, omitAcc, depth + 1)
                return
            }
            for (const p of checker.getPropertiesOfType(t))
                if (!omitAcc.has(p.getName()) && !byName.has(p.getName())) byName.set(p.getName(), p)
        }
        const arms = (propsType.flags & ts.TypeFlags.Intersection) ? propsType.types : [propsType]
        for (const arm of arms) if (unwrapOmit(arm, checker)) visit(arm, new Set(), 0)
        if (byName.size > before) commonSyms = [...byName.values()]
    }
    const unionOptional = new Set()
    let propSyms = commonSyms
    if (propsType.isUnion && propsType.isUnion()) {
        const commonNames = new Set(commonSyms.map((p) => p.getName()))
        const extra = []
        const seen = new Set()
        for (const arm of propsType.types) {
            for (const p of checker.getPropertiesOfType(arm)) {
                const nm = p.getName()
                if (commonNames.has(nm) || seen.has(nm)) continue
                seen.add(nm); extra.push(p); unionOptional.add(nm)
            }
        }
        propSyms = [...commonSyms, ...extra]
    }

    // Shared-base spreads (#82): a pure package-local NAMED part (blend's StyledBlockProps —
    // the ~95-field Block CSS surface — or BaseSkeletonProps) becomes ONE shared record spread
    // (`...BlendTypes.styledBlockProps`) instead of inlining its fields into every component.
    // A base spreads ONLY when provably collision-free (ReScript record spreads hard-error on
    // duplicate labels):
    //   (a) UNSHADOWED — every base field's flattened prop resolves to the base's OWN property
    //       DECLARATIONS. Symbol identity is NOT enough: an `Omit<>` wrapper (blend's
    //       `Omit<BlockProps, 'children'>`) synthesizes fresh mapped symbols, but they keep the
    //       original declaration nodes — while a component-level redeclaration adds a declaration
    //       OUTSIDE the base, breaking containment exactly when it must. This also proves no
    //       `Omit` key stripped a base field: a stripped field never reaches the flattened props
    //       (and a same-named survivor from ANOTHER part fails the containment);
    //   (b) no ReScript-id collision with the component's remaining own props or another base.
    // Anything failing a gate silently falls back to today's inline flattening.
    const baseCandidates = (attrsBase && attrsBase.bases) || []
    const spreadBases = []
    if (baseCandidates.length) {
        const flatByName = new Map(propSyms.map((p) => [p.getName(), p]))
        for (const bt of baseCandidates) {
            const fields = checker.getPropertiesOfType(bt) || []
            const declsOf = (s) => s.declarations || []
            const baseDecls = new Set(fields.flatMap(declsOf))
            const coveredFlat = (f) => {
                const pf = flatByName.get(f.getName())
                return !!pf && declsOf(pf).length > 0 && declsOf(pf).every((d) => baseDecls.has(d))
            }
            const usable = fields.length > 0 && fields.every(coveredFlat) // (a) containment: unshadowed
            // `flat` keeps the FLATTENED symbols (the Omit-mapped ones) — ownership filtering on
            // propSyms must use these, not the base's originals, or the fields inline AND spread.
            if (usable) spreadBases.push({ type: bt, fields, flat: fields.map((f) => flatByName.get(f.getName())), ids: new Set(fields.map((f) => label(f.getName()).id)) })
        }
        // (c) id-level fixpoint: a base colliding with the inline surface (or a dropped base's
        // returned fields, or a prior base) drops back to inline. Drops only grow the inline
        // id set, so iterate to stability.
        const baseOwnedSyms = () => new Set(spreadBases.flatMap((b) => b.flat))
        let stable = false
        while (!stable) {
            stable = true
            const owned = baseOwnedSyms()
            const inlineIds = new Set(propSyms
                .filter((p) => !['ref', 'key'].includes(p.getName()) && !coveredBySpread(p) && !owned.has(p))
                .filter((p) => !isInherited(p) || allow.has(p.getName()))
                .map((p) => label(p.getName()).id))
            for (let i = 0; i < spreadBases.length; i++) {
                const b = spreadBases[i]
                const priorIds = new Set(spreadBases.slice(0, i).flatMap((o) => [...o.ids]))
                if ([...b.ids].some((id) => inlineIds.has(id) || priorIds.has(id))) {
                    spreadBases.splice(i, 1); stable = false; break
                }
            }
        }
    }
    const baseOwned = new Set(spreadBases.flatMap((b) => b.flat))

    // Symbol-keyed props (`[kSecret]?: string`, #109.3) surface as TS's mangled internal name
    // (`__@kSecret@69`) — a JSX attribute that can't exist at runtime. Skip them; record the source
    // names so the emitter can leave an ⓘ note instead of emitting a broken `@as("__@…")` binding.
    const symbolProps = propSyms.filter((p) => /^__@/.test(p.getName())).map((p) => p.getName().replace(/^__@/, '').replace(/@\d+$/, ''))
    const props = propSyms
        .filter((p) => !['ref', 'key'].includes(p.getName()))
        .filter((p) => !/^__@/.test(p.getName()))
        .filter((p) => !coveredBySpread(p))
        .filter((p) => !baseOwned.has(p))
        .filter((p) => !isInherited(p) || allow.has(p.getName()))
        .map((p) => {
            const name = p.getName()
            const optional = (p.getFlags() & ts.SymbolFlags.Optional) !== 0 || unionOptional.has(name)
            const t = checker.getTypeOfSymbolAtLocation(p, decl)
            const d = p.declarations && p.declarations[0]
            ctx.lastAnyAlias = null // each prop keys its implicit-any vars fresh (#31)
            // aria-* / role -> the exact JsxDOM type (verbatim), bypassing classify.
            // hasOwnProperty guard: a prop literally named `toString`/`valueOf`/`constructor`/…
            // would otherwise pick up an inherited Object.prototype member (a native function).
            const aria = Object.prototype.hasOwnProperty.call(ARIA_TYPES, name) ? ARIA_TYPES[name] : undefined
            // `LiteralUnion | string` (e.g. `ToastPosition | string`) collapses to bare `string` in
            // the resolved type, so recover the known literals from the SYNTACTIC node -> an @unboxed
            // variant with a `Custom(string)` catch-all (typo-safe known values + open escape hatch).
            const litOpen = !aria && d && literalUnionOpen(d.type, checker)
            // `value?: number | null` -> `Nullable.t<float>` (#34, I-5). strictNullChecks
            // is off, so `null` already collapsed in the resolved type — recover it from
            // the SYNTACTIC node, and only for a value-position primitive (passing `null`
            // = controlled-clear, distinct from omitting the prop).
            // Trust the syntactic `T | null` / `| undefined` recovery via the single FIRST-PARTY
            // property signature. A MERGED intersection property (`HTMLAttributes & { title: string }`)
            // has signatures from BOTH the own object AND an external base (`@types/react`,
            // `@radix-ui`, …) with conflicting optionality; `p.declarations[0]` may pick the inherited
            // one, which wrongly flipped required own props (`title`/`children`) to optional. The own
            // signature carries the library's intent: `title: string` (required) wins over inherited
            // `title?`, and `value: number | undefined` (UnitInput) wins over `@types/react`'s
            // `value?: string|…` so its `| undefined` -> optional. Falls back to a lone signature,
            // else defers to the symbol flag. (#63 review / #65 B1)
            const propSigs = (p.declarations || []).filter((dd) => ts.isPropertySignature(dd) && dd.type)
            const ownSigs = propSigs.filter((dd) => !isVendorDecl(dd))
            const ownDecl = ownSigs.length === 1 ? ownSigs[0] : (propSigs.length === 1 ? propSigs[0] : null)
            const nb = !aria && !litOpen && ownDecl && syntacticNullability(ownDecl.type)
            // push the prop name so a nested anonymous `{…}` under it is path-anchored (#90)
            const baseType = withPath(ctx, name, () => salvageCallbackParams(
                aria ? { kind: 'raw', res: aria }
                    : litOpen ? literalUnionOpenNode(litOpen, unionRefName(d.type), ctx, name)
                    : classifyOptionalField(t, ctx, name, 0, nb, optional),
                ctx))
            return {
                name,
                // a syntactic `| undefined` on a REQUIRED prop means it can be omitted -> optional
                // (`=?`), distinct from `| null` (an explicit value -> Nullable.t). (#63 C5)
                optional: optional || !!(nb && (nb.hasUndef || nb.hasVoid)) || indexedAccessOptional(ownDecl && ownDecl.type, checker),
                inherited: isInherited(p),
                type: applyNullable(baseType, nb),
                // raw TS info, used by the report to describe unmapped props
                tsType: checker.typeToString(t).replace(/\s+/g, ' ').slice(0, 200),
                declText: (d ? d.getText() : '').replace(/\s+/g, ' ').trim().slice(0, 200),
            }
        })

    // Synthesize `~ref` for a forwardRef surface (#98 follow-up): the `ref` symbol is filtered
    // from the props (React-reserved), but the JSX v4 ppx DOES accept and forward a `~ref`
    // labeled arg on an external — without it, a `RefAttributes<R>` handle (highcharts-react's
    // `HighchartsReactRefObject`) is unreachable from ReScript. The ref's payload type decides:
    // a DOM element → the generic constructable domRef; a cleanly-modelled handle →
    // `React.ref<Nullable.t<handle>>` (created with `React.useRef(Nullable.null)`). An
    // unmodellable payload is SKIPPED (flag-don't-fake) — same as today, just no longer silent.
    const refSym = propSyms.find((p) => p.getName() === 'ref')
    if (refSym && !props.some((p) => p.name === 'ref')) {
        const rt = checker.getTypeOfSymbolAtLocation(refSym, decl)
        // Syntactic gate BEFORE classifying: only a React ref family type (`Ref<R>` /
        // `RefObject<R>` — possibly behind a union with the callback form) qualifies. Classifying
        // an arbitrary `ref`-named prop here would register junk record types into the shared
        // registry even when the synthesis then declines.
        const rParts = rt.isUnion && rt.isUnion() ? rt.types : [rt]
        const refArm = rParts.find((t) => { const n = typeName(t); return n && REF_NAMES.test(n) })
        if (refArm) {
            ctx.lastAnyAlias = null
            const rNode = classify(refArm, ctx, 'ref', 0)
            if (rNode.kind === 'domRef' || (rNode.kind === 'reactRef' && !irHasImperfection(rNode))) {
                props.push({
                    name: 'ref', optional: true, inherited: false, type: rNode,
                    tsType: checker.typeToString(rt).replace(/\s+/g, ' ').slice(0, 200), declText: '',
                })
            }
        }
    }

    // `removed` = Omit keys + own props that collide with a chain field at the ReScript
    // id level (raw `children` = chain `children`, but also own `ariaLabel` vs chain
    // `aria-label` — both render to the id `ariaLabel`). The own prop always wins; the
    // base is narrowed so the spread can never produce a duplicate-field compile error.
    // A shared-base spread's fields narrow the chain the same way (blend's
    // `StyledBlockProps.color` vs the chain's `color`): the package-specific field wins.
    let attrsBaseInfo = null
    if (attrsBase && attrsBase.leaf) {
        const chain = chainFields(attrsBase.leaf)
        const idToRaw = new Map()
        for (const n of chain) idToRaw.set(label(n).id, n)
        const removed = new Set(attrsBase.omitKeys.filter((k) => chain.has(k)))
        for (const p of props) {
            const hit = idToRaw.get(label(p.name).id)
            if (hit) removed.add(hit)
        }
        for (const b of spreadBases) for (const f of b.fields) {
            const hit = idToRaw.get(label(f.getName()).id)
            if (hit) removed.add(hit)
        }
        attrsBaseInfo = { leaf: attrsBase.leaf, removed: [...removed].sort() }
    }

    // Register each surviving base in the shared registry (dedup by type.id makes every
    // consumer spread the SAME record) and keep its typeRef for emit. classify is deferred
    // to here — past every gate — so a rejected candidate never registers an orphan record.
    // Only a plain (non-generic) record ref can be spread; anything else falls back inline.
    const baseSpreads = []
    for (const b of spreadBases) {
        ctx.lastAnyAlias = null
        const ref = withPath(ctx, importName, () => classify(b.type, ctx, typeName(b.type) || importName))
        if (ref && ref.kind === 'typeRef' && !(ref.tparams && ref.tparams.length) && !irHasImperfection(ref)) {
            baseSpreads.push({ ref })
        } else {
            // fall back: re-inline this base's fields (rebuild the prop nodes it owned)
            for (const f of b.fields) {
                const name = f.getName()
                if (props.some((p) => p.name === name)) continue
                const t = checker.getTypeOfSymbolAtLocation(f, decl)
                ctx.lastAnyAlias = null
                const node = withPath(ctx, name, () => salvageCallbackParams(classify(t, ctx, name), ctx))
                props.push({
                    name, optional: (f.getFlags() & ts.SymbolFlags.Optional) !== 0, inherited: false,
                    type: node, tsType: checker.typeToString(t).replace(/\s+/g, ' ').slice(0, 200), declText: '',
                })
            }
        }
    }

    return { module: importName, import: { from, name: importName }, kind: 'react-component', enums, records, unboxed, props, attrsBase: attrsBaseInfo, baseSpreads, ...(symbolProps.length ? { symbolProps } : {}) }
}

/**
 * Build the IR for a standalone exported FUNCTION (or a const whose type has a call
 * signature) — e.g. `export function add(a: number, b: number): number` or
 * `export const handler: (c: Context) => Response`. This is the non-React analogue of
 * buildComponentIR: same `ctx`/type-variable setup, but it classifies the call
 * signature itself (params + return) via `functionNode` instead of a props object.
 * Nested enums/records/@unboxed register into the SAME shared registry the component
 * path uses, so generic-TS types land in the same `*Types.res` modules.
 *
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} sym       the exported symbol (caller alias-resolves first)
 * @param {ts.SourceFile} source
 * @param {string} importName   the JS export name (also the ReScript binding name)
 * @param {string} from         the `@module(...)` name
 * @param {object} opts         { shared?, webapi?, … } — same shape buildComponentIR takes
 * @returns {import('../types').FunctionIR}
 */
/** A deterministic, readable ReScript-name suffix distinguishing a function overload from the first
 *  (#109.8). Params BEYOND the base overload's arity → `WithRadixAndBase`; a same-/lower-arity
 *  overload (differs by type) → `ForInput`; empty names → `Alt`. Stable — derived from param names,
 *  never encounter order. Collisions are counter-suffixed by the caller. */
function overloadSuffix(sig, baseSig) {
    const params = sig.getParameters()
    const extra = params.slice(baseSig.getParameters().length).map((p) => pascal(p.getName())).filter(Boolean)
    if (extra.length) return 'With' + extra.join('And')
    const names = params.map((p) => pascal(p.getName())).filter(Boolean)
    return names.length ? 'For' + names.join('') : 'Alt'
}

function buildFunctionIR(checker, sym, source, importName, from, opts) {
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0]) || source
    const fnType = checker.getTypeOfSymbolAtLocation(sym, decl)
    const sig = opts.sig || fnType.getCallSignatures()[0] // #109.8: caller may pass a specific overload
    if (!sig) throw new Error('no call signature')

    // Generic function (`function map<T, U>(…)`): map each signature type parameter to a
    // ReScript type variable ('a, 'b, …), exactly as buildComponentIR does — so a `T` param
    // surfaces as `'a` and the external is polymorphic (the `extends` constraint is dropped).
    const typeVars = new Map()
    const TV = ['a', 'b', 'c', 'd', 'e', 'f']
    const tparams = sig.typeParameters || []
    tparams.forEach((tp, i) => { if (tp.symbol) typeVars.set(tp.symbol, "'" + (TV[i] || `t${i}`)) })

    const enums = []
    const records = []
    const unboxed = []
    const ctx = {
        checker, decl, enums, records, unboxed, webapi: !!opts.webapi,
        seenEnums: new Map(), seenRecords: new Map(), seenUnboxed: new Map(),
        shared: opts.shared || null,
        typeVars,
        sourceFile: (decl && decl.getSourceFile && decl.getSourceFile().fileName) || (source && source.fileName) || null,
        // anchor anonymous param/return `{…}` to the function name, so a standalone function's
        // return record is `<fn>ResultConfig` (stable) not a bare encounter-numbered name. (#90)
        path: [importName],
    }

    // sigToMembers keeps each param's NAME + optionality (so the emitter can bind optional
    // args as labeled `~name=?` — a positional external can't express a trailing optional).
    // Overloads bind as SEPARATE externals here, so no signature is collapsed — but a literal param that
    // `polyTagSafe` cannot represent still widens to `string`, and that admits calls belonging to a
    // sibling overload whose return differs: `fdigit(name:'2'):'set-two' / (name:string):'set-other'`
    // emitted `(string) => [#"set-two"]`. The ambiguity map over the whole overload set covers it. (#189 r3)
    const allSigs = (() => {
        try { return checker.getTypeOfSymbolAtLocation(sym, decl).getCallSignatures() } catch { return [sig] }
    })()
    // NB the return-only demotion can dead-end here too (`jsonBoxed<T>(): BoxOf<T>`), stranding whatever
    // `classify` registered for the discarded return as an unreferenced type. A snapshot/rollback +
    // rebuild was implemented and REVERTED: the rebuild itself works (it yields a non-generic `boxOf`
    // ref, confirmed by instrumentation), but the orphan entry still reaches emit through late name/key
    // resolution, so the fix did not actually remove it. That is entry-lifecycle work — the same class as
    // #178, which is open and explicitly wants a post-traversal reachability sweep rather than more
    // per-site rollbacks. Left as-is deliberately, with the finding recorded, instead of shipping a
    // rebuild that costs a second pass and fixes nothing. The METHOD path's rollback DOES work and is
    // kept. (#189 r3, tracked separately)
    const { params, ret: rawRet } = sigToMembers(sig, ctx, 0, collapseAmbiguity(allSigs))
    // #192: demote every NON-round-tripping type parameter to its bound — a constrained param-only
    // var (`greet<T extends string>(x: T): void` -> `(string) => unit`) or any return-only var
    // (`nanoid<T extends string>(): T` -> string). A round-tripping var and an unconstrained
    // param-only var keep `'a`. Rewrites BOTH the params and the return.
    const dem = demoteNonRoundTrip(rawRet, params.map((p) => p.type), sig, ctx, typeVars)
    params.forEach((p, i) => { p.type = dem.params[i] })
    const ret = dem.ret

    return {
        module: importName,
        import: { from, name: importName },
        kind: 'function',
        enums, records, unboxed,
        sig: { params, ret },
    }
}

/**
 * Build the IR for a plain exported const VALUE with no call signature — e.g. blend's
 * `declare const FOUNDATION_THEME: FoundationTokenType`. Binds as a typed
 * `@module external <name>: <type> = "<jsName>"`, reusing the shared type registry so the
 * value's type (the same `foundationTokenType` record consumed by `getButtonTokens`) is one
 * canonical type. Used only when the type models cleanly; the caller keeps an unmodellable
 * value in the skipped bucket rather than emit a bogus binding. (#105)
 * @returns {import('../types').ValueIR}
 */
function buildValueIR(checker, sym, source, importName, from, opts) {
    const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0]) || source
    const type = checker.getTypeOfSymbolAtLocation(sym, decl)
    const enums = [], records = [], unboxed = []
    const ctx = {
        checker, decl, enums, records, unboxed, webapi: !!opts.webapi,
        seenEnums: new Map(), seenRecords: new Map(), seenUnboxed: new Map(),
        // typeVars: null — a const value has NO signature to thread a generic through, and it is
        // library-PRODUCED / consumer-RECEIVED (class-getter polarity): an `any` inside must stay a
        // flagged defect, never generalize to an output-only `'a` that unifies with anything
        // (rule #4). With no var map, `any` classifies as `{kind:'any'}` → irHasImperfection →
        // the value stays skipped. (#105)
        shared: opts.shared || null, typeVars: null,
        sourceFile: (decl && decl.getSourceFile && decl.getSourceFile().fileName) || (source && source.fileName) || null,
        path: [importName],
        produced: false,
        constValue: true,
    }
    const valueType = classify(type, ctx, importName, 0)
    return { module: importName, import: { from, name: importName }, kind: 'value', enums, records, unboxed, value: { type: valueType } }
}

/** A `React.Context<T>` value export (`import('react').Context<…>` or `React.Context<…>`).
 *  Its alias/symbol name is `Context` and it carries one type argument (the context value). */
function isReactContextType(type) {
    if (typeName(type) !== 'Context') return false
    const args = type.aliasTypeArguments || type.typeArguments || []
    return args.length === 1
}

/**
 * Build the IR for a `React.Context<T>` value export. Classifies the context value `T`
 * through the shared pipeline (so a named value record lands in its `*Types.res`), and
 * emits a VALUE binding `external <name>: React.Context.t<T> = "<jsName>"` — the honest
 * shape of a context object, not a faked `@react.component`. (#63 C6)
 */
function buildContextIR(checker, sym, source, importName, from, opts) {
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0]) || source
    const type = checker.getTypeOfSymbolAtLocation(sym, decl)
    const inner = (type.aliasTypeArguments || type.typeArguments || [])[0]
    const enums = []
    const records = []
    const unboxed = []
    const ctx = {
        checker, decl, enums, records, unboxed, webapi: !!opts.webapi,
        seenEnums: new Map(), seenRecords: new Map(), seenUnboxed: new Map(),
        shared: opts.shared || null,
        typeVars: new Map(),
        sourceFile: (decl && decl.getSourceFile && decl.getSourceFile().fileName) || (source && source.fileName) || null,
        identityRoot: importName,
    }
    const ofType = inner ? classify(inner, ctx, importName) : { kind: 'unknown' }
    return {
        module: importName,
        import: { from, name: importName },
        kind: 'function',
        enums, records, unboxed,
        context: { ofType },
    }
}

/**
 * Classify a call signature's RETURN type, mirroring functionNode's return handling
 * (`void`/`undefined` -> `unit`; `void | Promise<void>` -> polymorphic `'a`). Factored
 * out so class methods/constructors reuse the exact same return logic as functions.
 * @param {ts.Signature} sig
 * @param {object} ctx
 * @param {number} [depth]
 * @returns {object} an IR type node
 */
function returnNode(sig, ctx, depth = 0) {
    const retType = sig.getReturnType()
    if (retType.isUnion && retType.isUnion()) {
        const hasVoid = retType.types.some((t) => t.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))
        const hasPromise = retType.types.some((t) => typeName(t) === 'Promise')
        if (hasVoid && hasPromise) return { kind: 'typeVar', name: "'a" }
    }
    const retVoid = !!(retType.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))
    if (retVoid) return { kind: 'unit' }
    // #194 review (blocker): strictNullChecks is OFF (extract.mjs:1159), so a resolved `T | null` return
    // collapses to bare `T` — a class/global METHOD would then emit a plausible-but-WRONG non-null type
    // (violates "flag, don't fake"). Recover the null/undefined from the SYNTACTIC return node, exactly like
    // the nested-callback return path. Only fires on an explicit `| null`/`| undefined`, so module-mode
    // methods without one are byte-identical.
    // #194 review: unwrap a parenthesized RETURN `(T | null)` so its nullability is recovered. Scoped to the
    // return site (NOT inside syntacticNullability, which record-field classification also uses — unwrapping
    // there restructures unrelated field types).
    let retNode = sig.declaration && sig.declaration.type
    while (retNode && ts.isParenthesizedTypeNode(retNode)) retNode = retNode.type
    const nb = syntacticNullability(retNode)
    let ret = classify(retType, ctx, '', depth + 1)
    ret = applyNullable(applyOptionalValue(ret, nb), nb)
    return recoverPromiseArgNullable(ret, retNode)
}

/** `Promise<T | null>` / `Promise<T | undefined>`: the RESOLVED type-arg already dropped the null/undefined
 *  (strictNullChecks off), so recover it from the SYNTACTIC `Promise<…>` type-arg node and wrap the promise
 *  payload — `promise<Nullable.t<T>>` / `promise<option<T>>`. Shared by `returnNode` (method/function/global
 *  returns) AND `functionNode` (a callback-typed prop `() => Promise<T | null>`), so neither drops null. */
function recoverPromiseArgNullable(ret, retNode) {
    if (ret && ret.kind === 'promise' && retNode && ts.isTypeReferenceNode(retNode) && retNode.typeArguments && retNode.typeArguments.length) {
        const argNb = syntacticNullability(retNode.typeArguments[0])
        if (argNb && (argNb.hasNull || argNb.hasUndef || argNb.hasVoid)) ret.of = applyNullable(applyOptionalValue(ret.of, argNb), argNb)
    }
    return ret
}

/**
 * Whether a function/constructor PARAMETER is optional. Parameter symbols don't carry
 * `SymbolFlags.Optional` reliably (that flag is for object properties), so read it off the
 * declaration: a `?` token or default initializer makes the arg omittable. A REST param is
 * deliberately NOT optional: `...args: T[]` means zero-or-more positional JS arguments, not one
 * optional array argument. It is tracked separately by `isRestParam` and emitted via `@variadic`.
 * @param {ts.Symbol} paramSym
 * @returns {boolean}
 */
function isOptionalParam(paramSym) {
    if (paramSym.getFlags() & ts.SymbolFlags.Optional) return true
    const d = paramSym.valueDeclaration || (paramSym.declarations && paramSym.declarations[0])
    return !!(d && ts.isParameter(d) && (d.questionToken || d.initializer))
}

/** Whether a signature parameter is declared with `...` (a variadic JS call boundary). */
function isRestParam(paramSym) {
    const d = paramSym.valueDeclaration || (paramSym.declarations && paramSym.declarations[0])
    return !!(d && ts.isParameter(d) && d.dotDotDotToken)
}

const UNSUPPORTED_REST = 'unsupported-rest-parameter: only a final homogeneous `...args: T[]` can use @variadic'

function unsupportedRestError() {
    const error = new Error(UNSUPPORTED_REST)
    error.code = 'UNSUPPORTED_REST_PARAMETER'
    return error
}

function isUnsupportedRestError(error) {
    return error && error.code === 'UNSUPPORTED_REST_PARAMETER'
}

/**
 * Classify a call signature into LABELED-ARG members: each param keeps its name +
 * optionality (class methods/constructors bind as labeled args, unlike M1's positional
 * functions, because methods lean on optional params and ReScript only allows optionals
 * when labeled). React-event params are recognised the same way functionNode does.
 * @returns {{params: Array<{name:string, optional:boolean, rest:boolean, type:object}>, ret:object}}
 */
function sigToMembers(sig, ctx, depth = 0, amb = null) {
    const { checker } = ctx
    // POLARITY for a method/function the consumer CALLS (#50 review): its PARAMS are
    // consumer-supplied (input -> produced) and its RETURN is consumer-received
    // (output -> NOT produced). This is what stops an output-only `any` from being
    // generalized to an unsound `'a` — e.g. hono's `routes(): RouterRoute[]` getter,
    // whose `handler` field return would otherwise become a free `'a` that unifies with
    // anything. (functionNode flips this again for any nested callback values.)
    const prev = ctx.produced
    ctx.produced = true
    try {
        const params = sig.getParameters().map((pp, pi) => {
            const pt = checker.getTypeOfSymbolAtLocation(pp, ctx.decl)
            const rest = isRestParam(pp)
            // AMBIGUOUS SLOT -> no literal anywhere under it narrows (see `collapseAmbiguity`). Suppressed
            // at the SOURCE rather than re-flagged afterwards, which is what makes it cover a literal
            // NESTED inside the slot (a param's record field, an array element) and not just the top
            // level. Three successive review rounds each found a post-hoc re-flag that missed a position;
            // a source-level suppression cannot, because every literal in the subtree passes this flag.
            const prevNP = ctx.noPolyTag
            if (amb && amb.params.has(pi)) ctx.noPolyTag = true
            try {
            // `asArray` accepts Array/ReadonlyArray aliases but rejects heterogeneous tuple rests.
            // The finally below restores signature polarity when a class catches this error and
            // continues extracting sibling members.
            if (rest && !asArray(pt, checker)) throw unsupportedRestError()
            const optional = !rest && isOptionalParam(pp)
            const n = typeName(pt)
            const type = (n && Object.prototype.hasOwnProperty.call(REACT_EVENTS, n))
                ? { kind: 'event', res: REACT_EVENTS[n] }
                : withPath(ctx, pp.getName(), () => classify(pt, ctx, pp.getName(), depth + 1)) // path-anchor param `{…}` (#90)
            return { name: pp.getName(), optional, rest, type }
            // RESTORED IN A `finally`, matching `ctx.produced` below. A plain assignment leaked: the
            // unsupported-tuple-rest `throw` a few lines up fires BEFORE it, and that throw is caught by
            // the class builder so extraction CONTINUES with sibling members — so the flag stayed true and
            // silently over-flagged every later member of the class (`after(): 'still-exact'` came out
            // `=> string`). Safe direction, but contagious. (#189 r5)
            } finally { ctx.noPolyTag = prevNP }
        })
        ctx.produced = false
        const prevNPR = ctx.noPolyTag
        if (amb && amb.ret) ctx.noPolyTag = true
        try {
            return { params, ret: returnNode(sig, ctx, depth) }
        } finally { ctx.noPolyTag = prevNPR }
    } finally {
        ctx.produced = prev
    }
}

/**
 * Which slots of an OVERLOAD SET are ambiguous, i.e. made imprecise purely by our keeping one signature?
 * We bind `getCallSignatures()[0]` and drop the rest, so a literal that differs between overloads is an
 * artifact of that choice rather than the API's contract — narrowing it to a polyvar then either rejects
 * calls the library accepts (a param) or claims a value the library will not produce (a return).
 *
 * Both directions were observed. `Headers.set(name:'Content-Type') / (name:string)` made
 * `set("X-Message", …)` — hono's own doc example — inexpressible. `put(name:'Content-Type'):Tagged<'set-ct'>
 * / (name:string):Tagged<'set-other'>` type-checked `put(~name="X-Foo")` and claimed `_format` is
 * `[#"set-ct"]` while the runtime value is `"set-other"`, so a `switch` compiled away to an arm that can
 * never match.
 *
 * PER SLOT, not per signature, and that distinction is load-bearing: hono's `c.body` has two overloads
 * that differ only in ARITY (`(data:T)` / `(data:T, init?)`) and return the identical
 * `TypedResponse<T,U,'body'>`. Suppressing narrowing for the whole signature would flag `_format` again
 * and re-fuse `body`/`text`/`json` — undoing #177, the very fix this PR exists for. A slot is ambiguous
 * only when the overloads actually DISAGREE about it.
 * @returns {{params: Set<number>, ret: boolean}}
 */
function collapseAmbiguity(callSigs) {
    const out = { params: new Set(), ret: false }
    if (!callSigs || callSigs.length < 2) return out
    // READ THE DECLARATION NODES, never the resolved types. Two reasons, both learned the hard way here:
    //
    //  1. Resolving types in a GATE is the documented churn trap (SKILL: "Calling
    //     `checker.getTypeOfSymbolAtLocation` while deciding WHETHER a mapping applies forces resolution
    //     earlier than the rest of the pipeline expects"). A gate must not perturb what it is judging.
    //  2. Reference equality on resolved types is WRONG for generic overloads. Each overload owns its own
    //     type parameters, so hono's two `TextRespond` signatures return `TypedResponse<T,U,'text'>`
    //     objects that are not identical even though they say the same thing. The first cut compared them
    //     by identity, called `text`/`json` ambiguous, flagged their `_format`, and let them re-fuse with
    //     `body` onto one record labelled `[#"body"]` — regressing #177 on the very package that motivated
    //     this PR. Caught by regenerating hono and reading it, not by any test.
    //
    // Comparing the source TEXT of each slot's type node sidesteps both: `T`/`U` print identically across
    // overloads that agree, while `Tagged<'set-ct'>` vs `Tagged<'set-other'>` and `'Content-Type'` vs
    // `string` differ exactly where the collapse actually loses information.
    const decls = callSigs.map((sg) => sg.declaration).filter((d) => d && d.parameters)
    // DEGENERATE CASE — a bound or synthesized signature with no declaration to read. Be conservative:
    // treat every slot as ambiguous. The bound is the real MAX ARITY across the set, not a hardcoded 8,
    // which left slots 9+ narrowable in exactly the case this branch exists to be careful about. (#189 r5)
    if (decls.length !== callSigs.length) {
        out.ret = true
        const wide = Math.max(0, ...callSigs.map((sg) => (sg.getParameters() || []).length))
        for (let i = 0; i < wide; i++) out.params.add(i)
        return out
    }
    const txt = (n) => { try { return n ? n.getText() : '\u0000none' } catch { return '\u0000err' } }
    out.ret = !decls.every((d) => txt(d.type) === txt(decls[0].type))
    const arity = Math.max(...decls.map((d) => d.parameters.length))
    for (let i = 0; i < arity; i++) {
        const seen = decls.filter((d) => d.parameters[i]).map((d) => txt(d.parameters[i].type))
        if (!seen.length || !seen.every((t) => t === seen[0])) out.params.add(i)
    }
    return out
}

/** Deep-replace `typeVar` nodes named in `subst` with their substitute IR. */
function substTypeVars(node, subst) {
    if (!node || typeof node !== 'object') return node
    if (node.kind === 'typeVar' && subst[node.name]) return subst[node.name]
    const out = { ...node }
    for (const k of ['of', 'ret', 'arg', 'mapKey', 'mapVal', 'thisArg']) if (out[k]) out[k] = substTypeVars(out[k], subst)
    if (Array.isArray(out.params)) out.params = out.params.map((p) => substTypeVars(p, subst))
    return out
}

/**
 * How ONE signature type parameter should be bound, from where it appears and whether it has a
 * bound (#192, see docs/plans/192-constrained-type-params.md). The decision is genuinely four-way:
 *   - round-trips (in a param AND the return)      -> 'var'     (keep `'a`; preserves the in=out link)
 *   - return-only                                  -> 'resolve' (rule #4: bound, or unknown -> flagged)
 *   - param-only, constrained                      -> 'resolve' (the core #192 win — honor the bound)
 *   - param-only, unconstrained                    -> 'var'     (a genuine generic input; no bound anyway)
 *   - appears in neither                           -> 'var'     (phantom; nothing to demote)
 * `'var'` = keep the type variable; `'resolve'` = demote to its constraint. A single `roundTrips`
 * boolean is NOT enough — param-only splits on the constraint — so it takes the full position pair.
 */
function typeParamMode({ usedInParam, usedInReturn, hasConstraint }) {
    if (usedInParam && usedInReturn) return 'var'
    if (usedInReturn) return 'resolve'
    if (usedInParam) return hasConstraint ? 'resolve' : 'var'
    return 'var'
}

/**
 * Demote every NON-round-tripping type variable to its constraint (#192). A constrained param-only
 * var, and ANY return-only var, is resolved to its bound (`extends string` -> `string`), or to
 * `unknown` (-> flagged) when unbounded; a round-tripping var and an unconstrained param-only var
 * stay `'a`. Substitutes BOTH the parameter and return nodes and returns `{ params, ret }`. A
 * constrained param-only var buried inside a generic wrapper's `tparams` (`box<'a>`) that
 * `substTypeVars` can't reach is degraded to a sound flagged placeholder rather than kept as an
 * unsound `'a` (shaped in-place resolution tracked in #211). (Generalises the earlier
 * return-only-only pass; `'a` stays exactly where CLAUDE.md wants it — a genuine generic that
 * round-trips.)
 * @returns {{params: object[], ret: object}}
 */
function demoteNonRoundTrip(retNode, paramNodes, sig, ctx, typeVars) {
    // DEEP collects (follow refs into opaque-module / record entries): a `T` buried in an opaque-`%identity`
    // union module is invisible to a shallow walk, so it would look used-nowhere and wrongly stay `'a`.
    const used = new Set()
    for (const p of paramNodes) collectStuckVars(p, ctx, used)
    const retVars = new Set()
    collectStuckVars(retNode, ctx, retVars)
    const subst = {}
    const returnOnly = new Set() // vars resolved BECAUSE they are return-only (rule #4 guard target)
    const nameToSym = new Map() // resolved var name -> its TS type-param symbol (#211 rebuild deletes it)
    for (const tp of (sig.typeParameters || [])) {
        const name = tp.symbol && typeVars.get(tp.symbol)
        if (!name) continue
        const usedInParam = used.has(name), usedInReturn = retVars.has(name)
        const c = tp.getConstraint && tp.getConstraint()
        if (typeParamMode({ usedInParam, usedInReturn, hasConstraint: !!c }) !== 'resolve') continue
        subst[name] = c ? classify(c, ctx, '', 0) : { kind: 'unknown' }
        nameToSym.set(name, tp.symbol)
        if (usedInReturn && !usedInParam) returnOnly.add(name)
    }
    if (!Object.keys(subst).length) return { params: paramNodes, ret: retNode, stuck: null }
    const ret = substTypeVars(retNode, subst)
    // `substTypeVars` rewrites `typeVar` NODES only — it cannot reach a var carried in a `typeRef`'s
    // `tparams` (an array of NAME STRINGS, not nodes). `collectTypeVars` DOES see them, so a resolved
    // var stuck behind a registered generic (`box<'a>`) is detected here and must NOT be emitted as
    // `'a` — in EITHER position:
    //  - RETURN (rule #4): a return-only `'a` lets the caller pick the type of a value the library
    //    controls (`json<T>(): Box<T>` -> `=> box<'a>`; `asInt(r).v + 1` would do integer arithmetic
    //    on arbitrary JSON). The whole return is flagged (`_demoteFailed`).
    //  - PARAM: a param-only-resolved `'a` is ALSO unsound — the caller CONSTRUCTS the wrapper and the
    //    library reads the field at the bound type, so `f<T extends string>(x: Box<T>) -> (box<'a>)`
    //    accepts `f({v: 42})` though `T extends string` forbids it (compiler-verified). We report the
    //    stuck param(s) so the caller re-classifies them with the var UNREGISTERED — classify then
    //    resolves the bound in place and the concrete-instantiation path builds a shaped, sound record
    //    (`box<'a>` -> `{v: string}`, `parameters<'a,'c>` -> `{state: Dict.t<JSON.t>, …}`), which is
    //    far better than a coarse flagged `string`. (#192; docs/plans/192-*.md)
    const paramOnlyResolved = Object.keys(subst).filter((n) => !returnOnly.has(n))
    const params = paramNodes.map((node, i) => {
        const sub = substTypeVars(node, subst)
        if (!paramOnlyResolved.length) return sub
        const survivors = new Set()
        collectStuckVars(sub, ctx, survivors) // follows opaque-module / record refs, not just tparams
        const stuck = paramOnlyResolved.filter((n) => survivors.has(n))
        if (!stuck.length) return sub
        // A constrained param-only var STUCK inside a wrapper — a generic record's `tparams` (`box<'a>`)
        // OR an opaque-`%identity` union module's accessors — would keep an unsound `'a`: the caller
        // constructs the wrapper and the library reads its field at the bound type (`f<T extends
        // string>(x: Box<T>)` accepting `f({v: 42})`, compiler-verified). ReScript 12 has no bounded type
        // variable, so resolve the bound IN PLACE (#211): re-classify the param's TS type with the stuck
        // var(s) UNREGISTERED — classify's TypeParameter branch then resolves each to its bound — under
        // the `resolveBound` reading KEY so the shaped concrete record (`box<'a>` -> `{v: string}`,
        // `parameters<'a,'c>` -> `{state: Dict.t<JSON.t>, …}`) COEXISTS with the generic `box<'a>` that
        // round-trip siblings still need. GATED to record/tagVariant wrappers; a union/overload (`t:`)
        // wrapper, an unresolvable rebuild, or a var that survives the rebuild falls back to the sound
        // flagged `{kind:'unknown'}` (unchanged from #192). Direct (`x: T`), reachable (`x: T[]`), and
        // round-trip params are never reached here. (#211; docs/plans/211-*.md)
        return rebuildStuckParam(sig, i, stuck, subst, nameToSym, ctx) || { kind: 'unknown' }
    })
    const leftInRet = new Set()
    collectTypeVars(ret, leftInRet)
    if (returnOnly.size && [...returnOnly].some((n) => leftInRet.has(n))) return { params, ret: { kind: 'unknown', _demoteFailed: true } }
    return { params, ret }
}

/** A stable, readable name token for a resolved bound IR node — the suffix that turns `box` into
 *  `boxString` under the #211 concrete rebuild. Cosmetic (a collision only draws a counter); correctness
 *  of coexistence is the `|rb` key. Multi-var wrappers concatenate positionally. */
function boundNameToken(ir) {
    if (!ir) return 'Bound'
    switch (ir.kind) {
        case 'string': return 'String'
        case 'number': return ir._float ? 'Float' : 'Number'
        case 'boolean': return 'Bool'
        case 'dict': return 'Dict'
        case 'reactElement': return 'ReactElement'
        case 'typeRef': return pascal(String(ir.to || '').replace(/\.t$/, '')) || 'Bound'
        case 'raw': return pascal(String(ir.res || '').replace(/<.*$/, '')) || 'Bound' // `Dom.element` -> `DomElement`
        default: return 'Bound'
    }
}

/** Is `node` a ref to a RECORD entry? The #211 concrete rebuild accepts only a top-level RECORD wrapper
 *  (v1 scope). A union/overload (`t:`) wrapper AND a heterogeneous-discriminated-union `tagVariant`
 *  wrapper are BOTH excluded: their deep case bottoms out in a GENERIC-accessor opaque module
 *  (`from*<'a>`) — the same `'a`-escape hatch — so accepting them risks an unsound leak; they keep the
 *  flagged fallback. (A homogeneous discriminated union collapses to a record and IS concretized; a
 *  tagVariant reached as a FIELD inside a record wrapper is still built — the closure-walk gate + the
 *  tagVariant `_heal` handle keep that sound.) (#211 review — jagguji) */
function isRecordishRef(node, ctx) {
    if (!node || node.kind !== 'typeRef' || !node.key || !ctx.shared) return false
    const e = ctx.shared.byKey.get(node.key)
    return !!(e && e.kind === 'record')
}

/**
 * #211: re-classify parameter `paramIndex` of `sig` with the stuck constrained var(s) resolved to their
 * bound IN PLACE, minting a shaped concrete record (`{v: string}`) under the `resolveBound` reading key
 * so it coexists with the generic `wrap<'a>`. Returns the concrete IR node, or `null` to fall back to
 * the flagged `{kind:'unknown'}` (unresolvable, a `t:` union/overload wrapper, or a var that survives).
 */
function rebuildStuckParam(sig, paramIndex, stuckNames, subst, nameToSym, ctx) {
    const pp = (sig.getParameters() || [])[paramIndex]
    if (!pp) return null
    let pt; try { pt = ctx.checker.getTypeOfSymbolAtLocation(pp, ctx.decl) } catch { return null }
    if (!pt) return null
    // A stable name suffix from the resolved bounds, in signature order (positional for multi-var).
    const order = [...nameToSym.keys()].filter((n) => stuckNames.includes(n))
    const suffix = order.map((n) => boundNameToken(subst[n])).join('') || 'Bound'
    const trial = registryTrial(ctx)
    // Delete ONLY the stuck vars (siblings — round-trip / other params — stay registered as `'a`).
    const savedTv = new Map()
    for (const n of stuckNames) {
        const sym = nameToSym.get(n)
        if (sym && ctx.typeVars && ctx.typeVars.has(sym)) { savedTv.set(sym, ctx.typeVars.get(sym)); ctx.typeVars.delete(sym) }
    }
    const prevRb = ctx.resolveBound, prevRbName = ctx.resolveBoundName, prevRbVars = ctx.resolveBoundVars
    ctx.resolveBound = true; ctx.resolveBoundName = suffix
    // Record which var symbols were unregistered, so a `|rb` record captured as a ghost mid-rebuild can
    // re-delete them at HEAL time — else the heal re-resolves a boundary-truncated `v: T` field via the
    // still-mapped typeVar to a bare `'a`, an unsound leaf in a concrete record (#211 review 2). (#211)
    ctx.resolveBoundVars = new Set([...savedTv.keys()])
    let node = null
    try { node = classify(pt, ctx, '', 0) } catch { node = null }
    ctx.resolveBound = prevRb; ctx.resolveBoundName = prevRbName; ctx.resolveBoundVars = prevRbVars
    for (const [sym, name] of savedTv) ctx.typeVars.set(sym, name)
    // Accept only a clean record/tagVariant, else roll back and keep the flagged fallback.
    if (!isRecordishRef(node, ctx)) { trial.rollback(); return null }
    // SOUNDNESS gate — reject a concrete build that reaches the GENERIC twin (`box<'a>`) of a wrapper.
    // Past MAX_DEPTH, when a round-trip sibling pre-registered the wrapper generically, the deep-boundary
    // link resolves the entryKey with a stale `resolveBound=false` and dedups into `id:N` (generic)
    // instead of `id:N|rb`. That twin is usually still a GHOST here — its `'a` is stamped later by the
    // heal + `syncRefTparams` post-pass — so the per-var `collectStuckVars` check below can't see it yet.
    // Walk the rebuild's record-ref closure and reject on a reached record that is (a) NOT a `|rb` entry
    // AND (b) GENERIC AT THE SOURCE (its instantiation carries a type-parameter arg — the `Box<T>` twin),
    // falling back to the sound flagged `string` (exactly the #192 / no-sibling behaviour). A legitimate
    // NON-generic shared record (base-ui `useRender`'s helper records) is keyed without `|rb` too but is
    // NOT source-generic, so it is kept — checking the SOURCE type, not the not-yet-stamped `tparams`, is
    // what keeps the shallow win while closing the deep leak. Enums hold no var (kind-gated). (#211 review)
    const checker = ctx.checker
    const srcGeneric = (e) => {
        if (e.tparams && e.tparams.length) return true
        const t = e._heal && e._heal.type
        if (!t) return false
        const args = (checker.getTypeArguments && (t.objectFlags & ts.ObjectFlags.Reference) ? checker.getTypeArguments(t) : null) || t.aliasTypeArguments || []
        return args.some((a) => a && (a.flags & ts.TypeFlags.TypeParameter))
    }
    const reach = new Set()
    collectAllRefKeys(node, reach, new Set())
    const walked = new Set(); const frontier = [...reach]
    while (frontier.length) {
        const k = frontier.pop()
        if (walked.has(k)) continue
        walked.add(k)
        const e = ctx.shared && ctx.shared.byKey.get(k)
        if (!e) continue
        if ((e.kind === 'record' || e.kind === 'tagVariant') && !/\|rb\b/.test(String(e.key)) && srcGeneric(e)) { trial.rollback(); return null }
        const kids = new Set()
        for (const ct of entryChildTypes(e)) collectAllRefKeys(ct, kids, new Set())
        for (const ck of kids) if (!walked.has(ck)) frontier.push(ck)
    }
    const leftover = new Set()
    collectStuckVars(node, ctx, leftover)
    if (stuckNames.some((n) => leftover.has(n))) { trial.rollback(); return null }
    return node
}

/**
 * Build one CLASS-MEMBER signature's `{params, ret}` with #192 type-parameter handling, shared by
 * instance methods, statics and constructors so all four signature kinds decide identically. Register
 * every type param of `sig` as a fresh `'a` in `ctx.typeVars` (under a registry trial so a dead end
 * un-registers cleanly), run the `demoteNonRoundTrip` pass, and — if a return-only var dead-ends
 * (`_demoteFailed`) — roll the registry back and rebuild with NO vars registered (return flagged, no
 * orphan entry, sibling names preserved). Type vars are SCOPED PER SIGNATURE and deleted after, so one
 * member's `T` never captures the next member's unrelated `T`; letters continue from the map's current
 * size so a class-level / already-allocated var is never shadowed.
 */
function buildMemberSig(sig, ctx, overloadSigs) {
    const trial = registryTrial(ctx)
    const TVN = ['a', 'b', 'c', 'd', 'e', 'f']
    const added = []
    for (const tp of (sig.typeParameters || [])) {
        const s = tp.symbol
        if (!s || ctx.typeVars.has(s)) continue
        ctx.typeVars.set(s, "'" + (TVN[ctx.typeVars.size] || `t${ctx.typeVars.size}`))
        added.push(s)
    }
    let built
    try {
        const raw = sigToMembers(sig, ctx, 0, collapseAmbiguity(overloadSigs))
        // Must run INSIDE this scope: it resolves each type param via `typeVars.get(tp.symbol)`, so
        // running it after `finally` clears the member's entries would be a silent no-op.
        const dem = demoteNonRoundTrip(raw.ret, raw.params.map((p) => p.type), sig, ctx, ctx.typeVars)
        raw.params.forEach((p, i) => { p.type = dem.params[i] })
        raw.ret = dem.ret
        built = raw
    } finally { for (const s of added) ctx.typeVars.delete(s) }
    if (built.ret && built.ret._demoteFailed) {
        trial.rollback()
        built = sigToMembers(sig, ctx, 0, collapseAmbiguity(overloadSigs))
    }
    return built
}

/**
 * Build the IR for an exported CLASS (M2) — bound as a ReScript module with an abstract
 * `type t` (the canonical cookbook pattern): the constructor -> `@new`, instance methods
 * -> `@send` (instance as first arg), data properties / getters -> `@get`. Param and
 * return types reuse `classify`, so records/enums/unions land in the shared `*Types.res`,
 * and a reference to ANOTHER exported class resolves to `OtherClass.t` (via ctx.classTypes).
 * First-slice scope: non-generic classes; statics and generic type params are not bound yet.
 *
 * @param {ts.TypeChecker} checker
 * @param {ts.Symbol} sym       the exported class symbol (caller alias-resolves first)
 * @param {ts.SourceFile} source
 * @param {string} importName   the JS class name (also the ReScript module / `= "…"` name)
 * @param {string} from         the `@module(...)` name
 * @param {object} opts         { shared?, webapi?, classTypes? }
 * @returns {import('../types').ClassIR}
 */
function buildClassIR(checker, sym, source, importName, from, opts) {
    if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
    const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0]) || source
    const instanceType = checker.getDeclaredTypeOfSymbol(sym)        // instance side (members)
    const staticType = checker.getTypeOfSymbolAtLocation(sym, decl)  // constructor / static side

    const enums = []
    const records = []
    const unboxed = []
    const ctx = {
        checker, decl, enums, records, unboxed, webapi: !!opts.webapi,
        seenEnums: new Map(), seenRecords: new Map(), seenUnboxed: new Map(),
        shared: opts.shared || null,
        typeVars: new Map(),
        classTypes: opts.classTypes || null,
        classSink: opts.classSink || null,
        currentClass: importName, // a self-reference renders as bare `t`, not the sink
        sourceFile: (decl && decl.getSourceFile && decl.getSourceFile().fileName) || (source && source.fileName) || null,
        identityRoot: importName,
    }

    // #194 GLOBAL mode: a global-only `.d.ts` (no runtime module). Member/signature selection switches
    // from module mode's lib-blocklist to an OWN-PACKAGE allowlist, because TS's own lib.dom already
    // ships the whole API (e.g. WebGPU): every GPU* interface is a MERGED lib+package symbol, so we must
    // keep only declarations whose source file is inside the package dir — `.some(inPkg)`, since
    // `declarations[0]` is frequently the lib.dom one. And overloaded augmentation members (canvas
    // `getContext` has 5 lib sigs + 1 in-package `"webgpu"`) must pick the in-package signature, not `[0]`.
    const globalMode = !!opts.globalMode
    const pkgDir = opts.pkgDir || null
    // Path-boundary check so `.../@webgpu/types` doesn't also match a sibling `.../@webgpu/types-extra`.
    const declInPkg = (d) => { const f = d && d.getSourceFile && d.getSourceFile().fileName; return !!(f && pkgDir && (f === pkgDir || f.startsWith(pkgDir + sep))) }
    const symInPkg = (p) => (p.declarations || []).some(declInPkg)
    const pickSig = (sigs) => (globalMode ? (sigs.find((s) => s.declaration && declInPkg(s.declaration)) || sigs[0]) : sigs[0])

    // Constructor: first construct signature (overloads collapse to the first). An unsupported
    // tuple rest removes only `make`; the abstract class type + usable methods still emit.
    const skippedMembers = []
    const ctors = staticType.getConstructSignatures()
    const pickedCtor = ctors.length ? pickSig(ctors) : null
    let ctor = null
    if (ctors.length) {
        try {
            // Overloaded CONSTRUCTORS collapse the same way instance methods do — `new Ctor("dynamic")`
            // was a hard compile error with no diagnostic when overload 1 pinned `kind: 'fast'`. (#189 r3)
            // #192: through `buildMemberSig` too. A ctor returns the abstract `t`, so its type params
            // can't round-trip into the return — they are always param-only, so a constrained ctor param
            // resolves to its bound (the ret from the helper is ignored; a ctor has only params).
            ctor = { params: buildMemberSig(pickedCtor, ctx, ctors).params }
        } catch (error) {
            if (!isUnsupportedRestError(error)) throw error
            skippedMembers.push({ name: 'constructor', reason: error.message })
        }
    }
    // #194: an instanceof-ONLY global constructor is written `new (): never` in the package — that `never`
    // RETURN is the precise signal (unlike param count, which would wrongly drop a genuine 0-arg global
    // ctor). `pickSig` selected the IN-PACKAGE construct sig, so read its return; `never` → don't invent a
    // `make`. A genuinely-constructible global (`new GPUValidationError(msg)`) returns the object and keeps
    // its `@new`. (#194 review) Fallback to param-count only if the merge left no readable in-package `never`.
    if (globalMode && ctor && pickedCtor) {
        let neverRet = false
        try { neverRet = !!(pickedCtor.getReturnType().flags & ts.TypeFlags.Never) } catch { /* unreadable */ }
        if (neverRet) { ctor = null; skippedMembers.push({ name: 'constructor', reason: 'instanceof-only global (`new (): never`)' }) }
        else if (!ctor.params.length && !(pickedCtor.declaration && declInPkg(pickedCtor.declaration))) { ctor = null; skippedMembers.push({ name: 'constructor', reason: 'instanceof-only global (no in-package construct signature)' }) }
    }

    // Instance members. A property whose type has a call signature is a method (-> @send);
    // anything else is a data property / getter (-> @get). Inherited lib/@types members and
    // private/protected/#private members are dropped.
    const isInherited = (p) => {
        const d = p.declarations && p.declarations[0]
        const f = (d && d.getSourceFile().fileName) || ''
        return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost)/.test(f)
    }
    const isHidden = (p) => {
        if (/^[#_]/.test(p.getName())) return true
        const d = p.declarations && p.declarations[0]
        return !!(d && (ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)))
    }
    const methods = []
    const getters = []
    const setters = [] // #109.4: `set value(v)` accessors -> `@set external`
    // #194: a const-NAMESPACE global (`interface GPUBufferUsage {readonly MAP_READ:number}` + `declare var
    // GPUBufferUsage: GPUBufferUsage`) has no instances — its members bind as `@val @scope` statics below,
    // NOT as instance getters on a phantom `t`. Skip the instance side for it.
    for (const p of (globalMode && opts.globalKind === 'namespace') ? [] : instanceType.getProperties()) {
        const pname = p.getName()
        if (pname === 'constructor' || pname === 'prototype') continue
        if ((globalMode ? !symInPkg(p) : isInherited(p)) || isHidden(p)) continue
        const pt = checker.getTypeOfSymbolAtLocation(p, decl)
        if (pt.getCallSignatures().length) {
            try {
                const sig0 = pickSig(pt.getCallSignatures())
                // A METHOD's own type parameters become ReScript type variables, exactly as
                // `buildFunctionIR` already does for a standalone `function map<T, U>(…)` and
                // `buildComponentIR` for generic props. Without this a method generic had no entry in
                // `ctx.typeVars`, so `classify` took its unmapped-TypeParameter branch and returned
                // `{kind:'unknown'}` — a flagged `string` placeholder. hono's `c.json<T>(data: T)` and
                // its `TypedResponse<T,…>` return were both stranded that way: the payload you pass in
                // and the payload you read back could not be connected, which is precisely the
                // round-trip a type variable is FOR ("`'a` is only for a genuine generic that
                // round-trips", CLAUDE.md).
                //
                // SCOPED PER METHOD, and restored after. Each method's `T` is its own — leaving them in
                // the shared map would let one method's `'a` capture the next method's unrelated `T`,
                // silently unifying two independent generics. Letters continue from the map's current
                // size so a class-level or already-allocated var is never shadowed. (#177)
                // #192: ALL of a method's type parameters register as type variables (previously only
                // UNCONSTRAINED ones did, leaving a constrained param flagged `string`). The shared
                // `buildMemberSig` then decides per var — a round-tripping or unconstrained-param-only
                // var keeps `'a` (hono's `c.json<T>(data: T): TypedResponse<T>` connects payload-in to
                // payload-out), while a constrained param-only var (`c.text<T extends string>`) resolves
                // to its bound instead of the old flagged `string`. Function/method/static/ctor all run
                // through this one helper (registry trial + demote + rollback-on-dead-end), so the same
                // TS shape can no longer get four different answers.
                const { params, ret } = buildMemberSig(sig0, ctx, pt.getCallSignatures())
                // RETURN-ONLY vars are demoted, exactly as `buildFunctionIR` does at its own
                // `sigToMembers` call. A type parameter appearing only in the return does NOT
                // round-trip, so `'a` there is unsound (contract rule #4, `docs/TYPE_MAPPING.md`
                // "Return-only generics"): `json<T>(): Promise<T>` as `=> promise<'a>` lets the caller
                // pick any `T` while the runtime value is whatever the body actually holds. Omitting
                // this call gave `function json<T>(): Promise<T>` and
                // `class HonoRequest { json<T>(): Promise<T> }` OPPOSITE answers for the same TS shape,
                // with the unsound direction winning for methods. (#189 review)
                // OVERLOAD COLLAPSE must not narrow a parameter. We keep only the FIRST call signature,
                // so a lone literal in a direct param can be an artifact of that choice rather than the
                // API's real contract. hono's `SetHeaders` (context.d.ts:178-181) declares
                // `(name: 'Content-Type', …)`, `(name: ResponseHeader, …)` and `(name: string, …)`;
                // binding `~name: [#"Content-Type"]` makes `c.header("X-Message", "Hello!")` — hono's own
                // first doc example — inexpressible, and with no flag to say so. That is the mirror of
                // the defect this PR fixes: #177 accepted code the library rejects, this REJECTS code the
                // library accepts, and both are silent. Re-flag the literal so the ⚪ comment carries it.
                //
                // Scoped to DIRECT params of a collapsed signature. A literal reached inside a param's
                // record/union is not the collapsed thing and keeps its exact polyvar, as do return and
                // record-field positions everywhere.
                methods.push({ jsName: pname, params, ret })
            } catch (error) {
                if (!isUnsupportedRestError(error)) throw error
                skippedMembers.push({ name: pname, reason: error.message })
            }
        } else {
            // A getter / data property is consumer-RECEIVED (output): mark `produced=false`
            // so an output-only `any` inside it (hono's `routes: RouterRoute[]` whose
            // `handler` returns `any`) stays a flagged placeholder rather than an unsound
            // free `'a`. (#50 review)
            const prev = ctx.produced
            ctx.produced = false
            const ty = classify(pt, ctx, pname, 0)
            const decls = p.declarations || []
            // #109.4: a `set value(v)` accessor (or a writable data property with a matching setter)
            // was silently absent — emit `@set external value: (t, V) => unit`. Detected off the
            // declarations so a get-only accessor / readonly field stays @get-only.
            const hasSetter = decls.some((d) => ts.isSetAccessor(d))
            // A WRITE-ONLY accessor (a `set token(v)` with no getter) has NO reader at runtime, so it
            // must NOT emit a `@get` (reading returns `undefined`). Skip the getter only when every
            // declaration is a set-accessor; a data property or a get/set pair still reads.
            const writeOnly = hasSetter && decls.length > 0 && decls.every((d) => ts.isSetAccessor(d))
            if (!writeOnly) getters.push({ jsName: pname, type: ty })
            if (hasSetter) setters.push({ jsName: pname, type: ty })
            ctx.produced = prev
        }
    }

    // Static members (#109.4): `static create()` / `static readonly VERSION` live on the
    // constructor/static type and were silently dropped. Bind them THROUGH the class object with
    // `@scope("ClassName")` (the namespace-export mechanism): a static method -> `@module @scope
    // external create`, a static value -> `@module @scope @get`/`external`. Filter to OWN `static`
    // members — Function.prototype members (`call`/`apply`/`bind`/`length`/`name`) are lib-inherited.
    const staticMethods = []
    const staticValues = []
    // #194: in global mode, statics come from a constructor object's / namespace var's OWN in-package
    // members (`GPUBufferUsage.MAP_READ`) — these are NOT `ModifierFlags.Static` (that's for class
    // `static`), so the module-mode gate would drop them. Use the own-package allowlist instead. A pure
    // instance type ('instance', no `declare var`) has no statics to bind.
    for (const p of (globalMode && opts.globalKind === 'instance') ? [] : staticType.getProperties()) {
        const pname = p.getName()
        if (pname === 'prototype') continue
        const d = p.declarations && p.declarations[0]
        const keep = globalMode ? symInPkg(p) : (d && (ts.getCombinedModifierFlags(d) & ts.ModifierFlags.Static))
        if (!keep || isHidden(p)) continue
        const pt = checker.getTypeOfSymbolAtLocation(p, decl)
        if (pt.getCallSignatures().length) {
            try {
                // STATICS collapse overloads exactly as instance methods do, and were missed entirely by
                // the earlier per-site re-flag — `static digit(name:'2'):'set-two' / (name:string):'set-other'`
                // emitted `(~name: string) => [#"set-two"]`. (#189 r3)
                // #192: statics go through the SAME `buildMemberSig` as instance methods — they register
                // no type params on their own, so relying on `classify` alone would resolve a bound in
                // BOTH positions and drop the round-trip carve-out for `staticEcho<T extends string>(x:T):T`.
                const { params, ret } = buildMemberSig(pickSig(pt.getCallSignatures()), ctx, pt.getCallSignatures())
                staticMethods.push({ jsName: pname, params, ret })
            } catch (error) {
                if (!isUnsupportedRestError(error)) throw error
                skippedMembers.push({ name: pname, reason: error.message })
            }
        } else {
            const prev = ctx.produced
            ctx.produced = false
            staticValues.push({ jsName: pname, type: classify(pt, ctx, pname, 0) })
            ctx.produced = prev
        }
    }

    return {
        module: importName,
        import: { from, name: importName },
        kind: 'class',
        enums, records, unboxed,
        // The class's own abstract type in the sink — emit aliases `type t = InstanceTypes.<sinkName>`.
        sinkName: (opts.classSink && opts.classSink.get(importName)) || lower(importName),
        ctor, methods, getters, setters, staticMethods, staticValues, skippedMembers,
        global: globalMode, // #194: emitClass drops @module on ctor/statics for a global binding
        // #194: a const-namespace global (`GPUBufferUsage`) has only `@val @scope` consts and no instances,
        // so it needs no abstract `type t` (and no `InstanceTypes` sink) — skip both.
        namespaceOnly: globalMode && opts.globalKind === 'namespace',
    }
}

/**
 * Extract ONE component from a per-component `.d.ts` (one that default-exports,
 * or first-capitalized-exports, the component). Use this for a single file.
 *
 * @param {string} entryFile  path to the `.d.ts`
 * @param {{from?: string, importName?: string, htmlAllowlist?: string[]}} [opts]
 *   from — `@module(...)` name (defaults to the component name);
 *   importName — override the export/JS name.
 * @returns {import('../types').ComponentIR}
 * @throws if no exported component is found
 */
/**
 * The module symbol for the entry source. A `.d.ts` with top-level exports resolves via
 * `getSymbolAtLocation`. An AMBIENT-MODULE-ONLY file (`declare module "pkg" { … }`, no top-level
 * exports — common in older `@types/*`) has NO source symbol, so it crashed "No module symbol";
 * fall back to the ambient module declared in this file (preferring one whose name matches the
 * package). (#109.1)
 * @returns {ts.Symbol | null}
 */
function entryModuleSymbol(checker, source, from) {
    const direct = checker.getSymbolAtLocation(source)
    if (direct) return direct
    const ambient = (checker.getAmbientModules && checker.getAmbientModules()) || []
    const inFile = ambient.filter((m) => (m.declarations || []).some((d) => d.getSourceFile && d.getSourceFile() === source))
    if (!inFile.length) return null
    const bare = (m) => m.getName().replace(/^["']|["']$/g, '') // symbol name is quoted: `"pkg"`
    return inFile.find((m) => from && bare(m) === from) || inFile[0]
}

export function extractComponent(entryFile, opts = {}) {
    const program = makeProgram(entryFile, opts.augment || [])
    const checker = program.getTypeChecker()
    const source = program.getSourceFile(entryFile)
    if (!source) throw new Error(`Could not load source file: ${entryFile}`)

    const moduleSymbol = entryModuleSymbol(checker, source, opts.from)
    if (!moduleSymbol) throw new Error(`No module symbol for ${entryFile}`)
    const exports = checker.getExportsOfModule(moduleSymbol)

    let exp =
        exports.find((e) => e.getName() === 'default') ||
        exports.find((e) => /^[A-Z]/.test(e.getName()))
    if (!exp) throw new Error(`No exported component found in ${entryFile}`)

    const importName = opts.importName || (exp.getName() === 'default' ? guessName(entryFile) : exp.getName())
    const from = opts.from || importName
    return buildComponentIR(checker, exp, source, importName, from, opts)
}

// #194: known DOM singleton globals. An in-package augmentation that adds a member to one of these
// (`Navigator.gpu`) binds the added member as a top-level `@val @scope("navigator")` ENTRY POINT — you
// don't hold a `Navigator` value, you reach it through the lowercase runtime global.
const GLOBAL_SINGLETONS = { Navigator: 'navigator', WorkerNavigator: 'navigator', Window: 'window', Document: 'document' }

/**
 * #194 — extract a GLOBAL-only declaration file (no module symbol: a global-augmentation script such as
 * `@webgpu/types`). Roots are the package's OWN top-level `interface` / `declare var` declarations; every
 * binding uses `@val`/`@new`/`@send`/`@get`/`@set`/`@val @scope`, NEVER `@module`. Reuses `buildClassIR` in
 * global mode (own-package provenance on members + signatures) and pushes results onto the same `classes`
 * accumulator (`ir.global` flips emit to the import-free rooting); singleton augmentations become scoped
 * entry points in `globalEntries`. Referenced types self-register in `shared` exactly as in module mode.
 */
function extractGlobals(checker, source, from, opts, shared, acc) {
    const { classes, classTypes, classSink, skipped, globalEntries } = acc
    const pkgDir = dirname(source.fileName)
    const declInPkg = (d) => { const f = d && d.getSourceFile && d.getSourceFile().fileName; return !!(f && (f === pkgDir || f.startsWith(pkgDir + sep))) }
    // Map each in-package `declare var X: T` → does T have construct signatures? (class vs const-namespace)
    const vars = new Map()
    for (const st of source.statements) {
        if (!ts.isVariableStatement(st)) continue
        for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name)) continue
            const s = checker.getSymbolAtLocation(d.name)
            if (!s) continue
            try { vars.set(d.name.text, { construct: checker.getTypeOfSymbolAtLocation(s, d).getConstructSignatures().length > 0 }) } catch { vars.set(d.name.text, { construct: false }) }
        }
    }
    const common = { ...opts, shared, classTypes, classSink, globalMode: true, pkgDir }
    const symInPkg = (p) => (p.declarations || []).some(declInPkg)
    // A genuine RUNTIME OBJECT (worth a `<Name>.res` handle module): it has a `declare var` (a constructor
    // object or a flag namespace) OR an in-package METHOD. A pure-DATA interface (a descriptor/dict — only
    // data properties, no var, no methods, e.g. `GPUBufferDescriptor`) is NOT rooted: it classifies as a
    // record when a method references it (via the shared registry, exactly like module mode), so rooting it
    // would wrongly emit an abstract `type t` with `@get`ters for a value you CONSTRUCT.
    const isRuntimeObject = (name, sym) => {
        if (vars.has(name)) return true
        const t = checker.getDeclaredTypeOfSymbol(sym)
        return t.getProperties().some((p) => {
            if (!symInPkg(p)) return false
            try { return checker.getTypeOfSymbolAtLocation(p, p.declarations[0]).getCallSignatures().length > 0 } catch { return false }
        })
    }
    // Pre-pass: register every in-package global RUNTIME-OBJECT interface's instance-type symbol → its
    // module name, so a member typed as another global (`GPU.requestAdapter(): Promise<GPUAdapter|null>`)
    // resolves to `GPUAdapter.t`. A pure-data interface is deliberately NOT registered — it must resolve to
    // an inline record, not a phantom `.t`. Singletons are reached via scoped entries, so excluded.
    for (const st of source.statements) {
        if (!ts.isInterfaceDeclaration(st) || GLOBAL_SINGLETONS[st.name.text]) continue
        const nm = st.name.text
        const s = checker.getSymbolAtLocation(st.name)
        if (!s || !isRuntimeObject(nm, s)) continue
        // A const-namespace (has a var, no construct sig) has no instance handle — don't seed a sink/`.t`.
        const vv = vars.get(nm)
        if (vv && !vv.construct) continue
        classTypes.set(s, nm)
        const inst = checker.getDeclaredTypeOfSymbol(s)?.symbol
        if (inst) classTypes.set(inst, nm)
    }
    // Seed the dependency-free `InstanceTypes` sink for each global runtime object, so `<Name>.res`'s
    // `type t = InstanceTypes.<sink>` resolves and the sink module is actually emitted. Identical to module
    // mode's class sink pass — MUST run before the build loop so `classSink.get(name)` is populated.
    for (const cn of new Set(classTypes.values())) {
        const key = 'class:' + cn
        let entry = shared.byKey.get(key)
        if (!entry) {
            const base = lower(cn)
            entry = seedSyntheticAnchor({ key, kind: 'nominal', name: uniqueName(base, shared), base, home: INSTANCE_MODULE, deps: new Set() }, `nominal|${INSTANCE_MODULE}|class:${cn}`)
            shared.byKey.set(key, entry)
            shared.entries.push(entry)
        }
        classSink.set(cn, entry.name)
    }
    const built = new Set()
    for (const st of source.statements) {
        if (!ts.isInterfaceDeclaration(st)) continue
        const name = st.name.text
        if (built.has(name)) continue // an interface merged across several statements: build once
        built.add(name)
        const sym = checker.getSymbolAtLocation(st.name)
        if (!sym) continue
        // Singleton augmentation → scoped entry points (navigator.gpu). Read the in-package-added members
        // via an 'instance' build, then re-root them as `@val @scope("<global>")`.
        if (GLOBAL_SINGLETONS[name]) {
            try {
                const ir = buildClassIR(checker, sym, source, name, from, { ...common, globalKind: 'instance' })
                const scope = GLOBAL_SINGLETONS[name]
                const seenEntry = new Set(globalEntries.map((e) => `${e.scope}.${e.jsName}`)) // dedup: Navigator + WorkerNavigator both add `.gpu`
                for (const g of ir.getters) if (!seenEntry.has(`${scope}.${g.jsName}`)) globalEntries.push({ scope, jsName: g.jsName, kind: 'value', type: g.type })
                for (const m of ir.methods) if (!seenEntry.has(`${scope}.${m.jsName}`)) globalEntries.push({ scope, jsName: m.jsName, kind: 'method', params: m.params, ret: m.ret })
                // #194 review: a MUTABLE prop added to a singleton global (e.g. `navigator.foo = …`) — a
                // scoped-global `@set` has no clean external form without binding the object handle, so flag
                // it rather than silently emit a read-only binding. (Rare: WebGPU's `navigator.gpu` is readonly.)
                for (const s of ir.setters || []) skipped.push({ name: `${scope}.${s.jsName}`, reason: 'settable singleton-global prop not bound (scoped `@set` unsupported) — read via the getter; report if needed' })
            } catch (e) { skipped.push({ name, reason: 'global-singleton-extract-error: ' + e.message.split('\n')[0].slice(0, 60) }) }
            continue
        }
        // Only root a genuine runtime object; a pure-data descriptor/dict is left to classify as a record
        // when a method references it (never a phantom `<Name>.t` handle module).
        if (!isRuntimeObject(name, sym)) { continue }
        const v = vars.get(name)
        const globalKind = !v ? 'instance' : (v.construct ? 'class' : 'namespace')
        try {
            const ir = buildClassIR(checker, sym, source, name, from, { ...common, globalKind })
            const has = ir.ctor || ir.methods.length || ir.getters.length || (ir.setters || []).length || (ir.staticMethods || []).length || (ir.staticValues || []).length
            if (!has) { skipped.push({ name, reason: 'global interface with no in-package members' }); continue }
            classes.push({ name, ir })
            for (const mm of ir.skippedMembers || []) skipped.push({ name: `${name}.${mm.name}`, reason: mm.reason })
        } catch (e) { skipped.push({ name, reason: 'global-extract-error: ' + e.message.split('\n')[0].slice(0, 60) }) }
    }
}

/**
 * Extract EVERY exported React component from a package's entry `.d.ts` (e.g.
 * its `index.d.ts`), plus standalone function/const-with-call-signature exports
 * (generic-TS support). Remaining exports (classes, bare types, hooks) are skipped
 * with a reason. Use this for a whole package (`--pkg`).
 *
 * @param {string} entryFile  path to the package's entry `.d.ts`
 * @param {{from?: string, htmlAllowlist?: string[]}} [opts]
 * @returns {{ components: Array<{name:string, ir:import('../types').ComponentIR}>,
 *            functions: Array<{name:string, ir:import('../types').FunctionIR}>,
 *            classes: Array<{name:string, ir:import('../types').ClassIR}>,
 *            skipped: Array<{name:string, reason:string}> }}
 */
export function extractModule(entryFile, opts = {}) {
    // Multi-entry (subpath binding, #147): `opts.entries = [{from, entry}]` roots every subpath in ONE
    // program + ONE shared registry, each binding stamped with its own `@module` (`from`). The default
    // is the single `entryFile` with `opts.from` — so every existing single-package caller is unchanged
    // (the loop runs exactly once, byte-identical output).
    const entries = (opts.entries && opts.entries.length) ? opts.entries : [{ from: opts.from, entry: entryFile }]
    const program = makeProgram(entries.map((e) => e.entry), opts.augment || [])
    const checker = program.getTypeChecker()

    // Module-level registry: SHARED across all entries so a type referenced from several subpaths is
    // emitted ONCE — deduped by `type.id` (same program → same ids) and homed by its DECLARING file,
    // not by which subpath referenced it. emit.mjs groups these by home, SCC-merges cycles, writes one
    // `*Types.res` each.
    const shared = {
        byKey: new Map(), entries: [], names: new Set(), compatNames: new Set(), bySig: new Map(),
        // Stable root for public declaration identities. The first/main entry is canonical; subpath
        // declarations remain stable `../x` relatives when they live beside it. Never persisted as an
        // absolute path. (#190 public-name permanence)
        sourceRoot: dirname(entries[0].entry),
        publicScope: opts.from || entries[0].from || '<module>',
        priorPublicTypes: opts.publicTypes || {},
        priorBodies: opts.priorBodies || new Map(), // #222: prior `.res` declaration bodies (tombstone reclaim proof)
    }

    // Accumulators shared across entries. `seen`/`componentBySym` dedup a symbol re-exported from
    // multiple subpaths — FIRST wins, and the main `.` entry is processed first, so a re-exported
    // symbol keeps `@module("pkg")` and only subpath-ONLY symbols get `@module("pkg/sub")`.
    // `classTypes`/`classSink` accumulate so a class referenced across subpaths still resolves to `t`.
    const classTypes = new Map()
    const classSink = new Map() // className -> sink type name (within `InstanceTypes`)
    // resolved namespace-member symbol -> Map<entry `from`, { ns, member }> — per ENTRY, because
    // `@scope(ns)` is only valid against a module that exports that namespace object (#248); the
    // first-registered ref (insertion order) is the one namespace alias files use, as before.
    const scopeOf = new Map()
    const nsNames = []
    const components = []
    const functions = []
    const classes = []
    const skipped = []
    const globalEntries = [] // #194: scoped global entry points (e.g. `navigator.gpu`) from global-only .d.ts
    const seen = new Set()
    const firstSym = new Map() // export name -> the first resolved symbol bound under it (#147 shadow check)
    const qualified = [] // #248: shadowed subpath exports re-bound under a subpath-qualified name
    const qualifiedSyms = new Set() // #248: resolved symbols already bound under a qualified name
    // #248: names that did not exist before qualification and may be taken back — every qualified
    // binding, plus every compound-static module built UNDER one (`DeprecatedMenu` -> `DeprecatedMenuItem`).
    const evictableNames = new Set()
    // #248: undo a qualified binding whose name a compound static needs — the static is the package's
    // own documented `Parent.Member` path, so it wins; the shadowed export is reported as before.
    // Whatever kind it bound as goes (a function stays in `seen` too and would push the static to a
    // `…2` suffix), and so does every static module already built UNDER an evicted component, whose
    // names derive from the qualified name; statics still queued for it are dropped by the compound
    // pass (`evictedIrs`).
    const staticParent = new Map() // static module's IR -> its parent's IR (compound pass, #100)
    const evictedIrs = new Set()
    function dropBinding(n) {
        const ci = components.findIndex((c) => c.name === n)
        if (ci >= 0) evictedIrs.add(components.splice(ci, 1)[0].ir)
        // A surviving parent's `module X = n` alias would now point at whatever takes `n` next.
        for (const c of components) if (c.ir.statics) c.ir.statics = c.ir.statics.filter((a) => a.target !== n)
        for (let fi; (fi = functions.findIndex((f) => f.name === n)) >= 0;) functions.splice(fi, 1)
        for (const [k, v] of componentBySym) if (v === n) componentBySym.delete(k)
        seen.delete(n); firstSym.delete(n); evictableNames.delete(n)
    }
    function evictQualified(n) {
        dropBinding(n)
        for (let grew = true; grew;) {
            grew = false
            for (const c of [...components]) {
                if (!evictedIrs.has(staticParent.get(c.ir))) continue
                dropBinding(c.name); grew = true
            }
        }
        const qi = qualified.findIndex((q) => q.name === n)
        const q = qi >= 0 ? qualified.splice(qi, 1)[0] : null
        evictableNames.delete(n)
        skipped.push(q
            ? { name: q.original, reason: `subpath-name-shadowed (a different '${q.original}' from another entry keeps the first/main binding; qualified name '${n}' is a compound-static module)` }
            : { name: n, reason: `subpath-qualified-static-evicted (a static under a qualified binding; '${n}' is a compound-static module of another binding)` })
    }
    const componentBySym = new Map() // resolved symbol -> emitted module name (for NS alias files)
    const compounds = [] // component exports queued for the compound-statics pass below (#100)

    // #248: every bare export name of EVERY entry (main + all subpaths, namespaces included), reserved
    // up front so a subpath-qualified name can never take a name some entry exports itself — subpaths
    // run in `exports`-map key order, so a check against what is bound SO FAR would let a qualified
    // `DeprecatedButton` grab a later subpath's own `DeprecatedButton` (or the main entry's
    // `export * as NS`), silently re-pointing an existing module. Case-folded: module names are file
    // names, and macOS/Windows file systems are case-insensitive. SYMBOL-only on purpose: resolving
    // export TYPES here would change the checker's resolution order and with it shared-type naming
    // and union arm order (a #190 public-name break) — compound-static names, which need types, are
    // handled where the compound pass creates them instead (see `evictQualified`).
    const reservedNames = new Set()
    if (entries.length > 1) for (const e of entries) {
        let ms = null
        try {
            const src = program.getSourceFile(e.entry)
            ms = src && entryModuleSymbol(checker, src, e.from)
        } catch { /* an unloadable entry is skipped (and reported) by the main loop below */ }
        if (!ms) continue
        let exps = []
        try { exps = checker.getExportsOfModule(ms) } catch { /* reported by the main loop */ }
        for (const x of exps) {
            reservedNames.add(x.getName().toLowerCase())
            // A default export binds under its DECLARATION's name (`export default DeprecatedButton`
            // -> `deprecatedButton`), so reserve that too — same derivation as the main loop, and
            // still symbol-only (alias resolution + declaration name text, no type checking). Per
            // export, so one unresolvable alias can't drop the rest of the entry's reservations.
            if (x.getName() === 'default') {
                try {
                    let ds = x
                    if (ds.flags & ts.SymbolFlags.Alias) ds = checker.getAliasedSymbol(ds)
                    reservedNames.add(defaultBindingName(ds, e.entry).toLowerCase())
                } catch { /* unresolvable: the main loop reports it */ }
            }
        }
        // `export = value` binds under the value's declaration name the same way (#102).
        try {
            const r = checker.resolveExternalModuleSymbol(ms)
            if (r && r !== ms) reservedNames.add(defaultBindingName(r, e.entry).toLowerCase())
        } catch { /* malformed external module: nothing extra to reserve */ }
    }

    for (const __entry of entries) {
    const entryFile = __entry.entry
    const from = __entry.from
    const source = program.getSourceFile(entryFile)
    // SKIP an unloadable or module-less entry instead of aborting the WHOLE run: a global/script-only
    // `.d.ts` (`declare global { … }` with no top-level export or ambient module — e.g. @webgpu/types,
    // #194) has no module symbol, and one bad subpath must never kill the good entries. Degrade to a
    // recorded skip + a clean "0 bindings from this entry", never a zero-output crash. (#198 class)
    if (!source) { skipped.push({ name: entryFile, reason: 'entry-source-not-loadable' }); continue }

    const moduleSymbol = entryModuleSymbol(checker, source, from)
    if (!moduleSymbol) {
        // #194: a global-only/script `.d.ts` (no runtime module). Extract its OWN global declarations as
        // import-free `@val`/`@new`/`@send`/… bindings instead of skipping. Purely additive — module and
        // ambient entries never reach here, so their output is byte-identical.
        extractGlobals(checker, source, from, opts, shared, { classes, classTypes, classSink, skipped, globalEntries })
        continue
    }
    const exports = checker.getExportsOfModule(moduleSymbol)
    // `export = value` describes `module.exports = value`: getExportsOfModule exposes the
    // assigned value's namespace/static members (`bind`, `prototype`, …) but NOT the root
    // callable/class itself. resolveExternalModuleSymbol follows the assignment; for ordinary
    // ESM modules it returns moduleSymbol unchanged. Treat a distinct result as a synthetic
    // `export=` entry AFTER the normal members: when a merged namespace member shares the root's
    // name (clsx's `namespace clsx { function clsx }`), the member's real JS name works under BOTH
    // module systems, while the root's `= "default"` is undefined under a CommonJS target
    // (`require("clsx").default`) — so the named member must win the `seen` dedup. (#102)
    let exportEqualsSymbol = null
    try {
        const resolved = checker.resolveExternalModuleSymbol(moduleSymbol)
        if (resolved && resolved !== moduleSymbol) exportEqualsSymbol = resolved
    } catch { /* malformed external module: ordinary export traversal still reports what it can */ }
    const exportEntries = [
        ...exports.map((exp) => ({ exp, exportName: exp.getName() })),
        ...(exportEqualsSymbol ? [{ exp: exportEqualsSymbol, exportName: 'export=' }] : []),
    ]

    // Pre-pass: map every exported CLASS's instance-type symbol -> its ReScript module
    // name, so a method/param/return typed as another exported class resolves to `Name.t`
    // (not a misclassified record). Built up front so cross-class refs work in any order.
    for (const { exp, exportName } of exportEntries) {
        let s = exp
        if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s)
        if (!(s.flags & ts.SymbolFlags.Class)) continue
        // A React CLASS component (#101) binds as a component, not an `InstanceTypes` nominal — skip
        // it here so the classSink pre-pass below doesn't emit an orphan `type slider` no ref uses.
        if (reactClassComponentProps(s, checker)) continue
        let nm = exportName
        if (nm === 'default' || nm === 'export=') nm = s.getName()
        if (!nm || !/^[A-Z]/.test(nm)) continue
        classTypes.set(s, nm)
        const instSym = checker.getDeclaredTypeOfSymbol(s)?.symbol
        if (instSym) classTypes.set(instSym, nm)
    }

    // Also register each exported class's BASE-class symbols (transitively) → the exported
    // name, so a method returning the (non-exported) base maps to the class's own `t` instead
    // of minting a numbered opaque record per call site — e.g. hono's `get/post/…` return
    // `HonoBase<…>` instantiations, which now render as chainable `t`. Ambiguity guard: a
    // base claimed by TWO different exported classes is dropped (can't pick a side). (#24)
    {
        const claims = new Map() // baseSym -> exported name | null (ambiguous)
        // NEVER claim a LIBRARY base (lib.es Date, lib.dom EventTarget, …): `TZDate extends
        // Date` must not remap every `Date` in the package to `InstanceTypes.tzDate`. Only
        // first-party non-exported bases (hono's `HonoBase`) qualify. (Caught by the
        // benchmark gate on react-day-picker.)
        const isLibBase = (bsym) => {
            const d = bsym.declarations && bsym.declarations[0]
            const f = (d && d.getSourceFile().fileName) || ''
            return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost|webworker)/.test(f)
        }
        for (const [s, nm] of [...classTypes]) {
            let t = checker.getDeclaredTypeOfSymbol(s)
            for (let i = 0; i < 6 && t; i++) {
                const bases = (checker.getBaseTypes && t.isClassOrInterface?.()) ? checker.getBaseTypes(t) : (t.symbol && checker.getBaseTypes?.(checker.getDeclaredTypeOfSymbol(t.symbol)) || [])
                const base = bases && bases[0]
                if (!base || !base.symbol || classTypes.has(base.symbol) || isLibBase(base.symbol)) break
                claims.set(base.symbol, claims.has(base.symbol) && claims.get(base.symbol) !== nm ? null : nm)
                t = base
            }
        }
        for (const [bs, nm] of claims) if (nm) classTypes.set(bs, nm)
    }

    // For each class, register an abstract instance type in a dependency-FREE sink module
    // (`InstanceTypes`). Everything (shared records, other class files) references the sink
    // instead of the class file, so a `*Types.res` that mentions a class can't form a cycle
    // back through the class file — and a reference to a class we never fully emit (e.g. a
    // generic one) still resolves to its abstract `type`, never a dangling `X.t`.
    for (const cn of new Set(classTypes.values())) {
        const key = 'class:' + cn
        let entry = shared.byKey.get(key)
        if (!entry) {
            const base = lower(cn)
            entry = seedSyntheticAnchor(
                { key, kind: 'nominal', name: uniqueName(base, shared), base, home: INSTANCE_MODULE, deps: new Set() },
                `nominal|${INSTANCE_MODULE}|class:${cn}`,
            )
            shared.byKey.set(key, entry)
            shared.entries.push(entry)
        }
        classSink.set(cn, entry.name)
    }

    // Namespace exports (`export * as Accordion from './index.parts.js'`): map each
    // member's RESOLVED value symbol -> { ns, member }. base-ui's runtime exports ONLY
    // these namespaces — the flat names (`AccordionRoot`) are `export type *` (type-only),
    // so a binding `= "AccordionRoot"` is undefined at runtime. A component reachable as a
    // namespace member binds `@scope("Accordion") … = "Root"` instead (correct whether or
    // not a flat VALUE export also exists). (#25)
    for (const exp of exports) {
        let s = exp
        try { if (s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s) } catch { continue }
        if (!(s.flags & (ts.SymbolFlags.ValueModule | ts.SymbolFlags.NamespaceModule))) continue
        const ns = exp.getName()
        if (!/^[A-Z]/.test(ns)) continue
        nsNames.push(ns)
        for (const m of checker.getExportsOfModule(s)) {
            let ms = m
            try { if (ms.flags & ts.SymbolFlags.Alias) ms = checker.getAliasedSymbol(ms) } catch { continue }
            if (!scopeOf.has(ms)) scopeOf.set(ms, new Map())
            const byFrom = scopeOf.get(ms)
            if (!byFrom.has(from)) byFrom.set(from, { ns, member: m.getName() })
        }
    }

    for (const { exp, exportName } of exportEntries) {
        let sym = exp
        if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
        // Resolve a usable binding name + the actual JS export name. For a default export the
        // JS name is `"default"` (NOT the resolved identifier) — binding `= "mitt"`/`= "index"`
        // would call `require("pkg").mitt`, which doesn't exist. The ReScript id prefers the
        // declaration's own name (e.g. `mitt`), even lowercase, falling back to the file name.
        const isDefault = exportName === 'default' || exportName === 'export='
        // The aliased symbol of a default export is named `default`; the declaration keeps the real
        // identifier (`function mitt` -> `mitt`), so prefer that for a tidy id (`defaultBindingName`).
        let name = isDefault ? defaultBindingName(sym, entryFile) : exportName
        const jsName = isDefault ? 'default' : exportName
        if (seen.has(name)) {
            // Name already bound. If it's the SAME resolved symbol, this is a benign re-export across
            // subpaths (base-ui's `.` re-exporting `./accordion`'s `Accordion`) — keep the first/main
            // binding silently. (#147)
            if (!firstSym.has(name) || firstSym.get(name) === sym) continue
            // The same shadowed symbol re-exported by a SECOND subpath is already bound under its
            // first qualified name — one binding per symbol, like the bare-name case above.
            if (qualifiedSyms.has(sym)) continue
            // A DIFFERENT symbol under a taken name: a genuinely distinct export is shadowed (clsx's
            // `./lite` `clsx`; blend's `./deprecated/button` V1 `Button` vs the root's V2 `Button`).
            // The first/main binding keeps the bare name — no existing public path moves (#190) — and
            // this one binds under a subpath-qualified name (`DeprecatedButton`, `liteClsx`) with its
            // own `@module("pkg/sub")` and the ORIGINAL JS name, so it stays reachable. (#248)
            // Fall back to the reported skip when there is no subpath to qualify by, the qualified
            // name is itself taken (bound so far, exported by ANY entry, or a generated module's name),
            // or it is a plain (non-React) class: the class pre-pass above keyed its instance type by
            // the bare export name, so renaming the module would split the two.
            const q = __entry !== entries[0] && !(sym.flags & ts.SymbolFlags.Class && !reactClassComponentProps(sym, checker))
                ? subpathQualifiedName(subpathSuffix(from, entries[0].from), name)
                : null
            if (!q || seen.has(q) || isReservedQualifiedName(q, reservedNames)) {
                skipped.push({ name, reason: `subpath-name-shadowed (a different '${name}' from another entry keeps the first/main binding${q ? `; qualified name '${q}' is also taken` : ''})` })
                continue
            }
            qualified.push({ name: q, original: name, from })
            qualifiedSyms.add(sym)
            evictableNames.add(q)
            name = q
        }
        firstSym.set(name, sym)
        const decl = sym.valueDeclaration || (sym.declarations && sym.declarations[0])
        if (!decl) {
            // Distinguish a BROKEN RE-EXPORT from a plain declarationless symbol: the export
            // specifier exists but de-aliasing resolved to nothing — the package's own types are
            // inconsistent (e.g. blend 0.0.37's `export { FOUNDATION_THEME } from './tokens'`
            // where a new `tokens.d.ts` shadows the `tokens/` directory, so the target module
            // doesn't export the name). Every TS consumer sees `any` for such an export; surface
            // it loudly instead of burying it in the generic skip pile. (#105)
            const brokenReexport = exp !== sym && (exp.flags & ts.SymbolFlags.Alias)
            skipped.push({ name, reason: brokenReexport ? 'unresolvable-reexport (upstream .d.ts bug? the re-export target does not export this name)' : 'no-declaration' })
            continue
        }
        let type
        try { type = checker.getTypeOfSymbolAtLocation(sym, decl) } catch { skipped.push({ name, reason: 'type-error' }); continue }
        // A `React.Context<T>` value (React 19 makes it renderable, so it has element-returning
        // call signatures and would otherwise fake a `@react.component` taking value+children).
        // Bind it faithfully as the context VALUE — `React.Context.t<T>` (#63 C6).
        if (isReactContextType(type)) {
            try {
                const ir = buildContextIR(checker, sym, source, name, from, { ...opts, shared })
                ir.import.jsName = jsName
                ir.import.isDefault = isDefault
                seen.add(name)
                functions.push({ name, ir })
            } catch (e) {
                skipped.push({ name, reason: 'context-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
            }
            continue
        }
        // React CLASS component (#101): `class X extends React.Component<P>`. Its type has construct
        // (not call) signatures, so isReactComponent misses it and it would bind as an unusable
        // `@new`/`@send` module. Bind it `@react.component` from `P` — React renders it like an FC.
        const classProps = (sym.flags & ts.SymbolFlags.Class) ? reactClassComponentProps(sym, checker) : null
        if (classProps) {
            try {
                const propsType = checker.getTypeFromTypeNode(classProps.propsNode)
                const ir = buildComponentIR(checker, sym, source, name, from, { ...opts, shared, propsType, classTypeParams: classProps.typeParams })
                ir.import.jsName = jsName
                ir.import.isDefault = isDefault
                componentBySym.set(sym, name)
                seen.add(name)
                if (ir.props.length || ir.attrsBase || (ir.baseSpreads && ir.baseSpreads.length)) components.push({ name, ir })
                else skipped.push({ name, reason: 'no-props' })
            } catch (e) {
                skipped.push({ name, reason: 'class-component-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
            }
            continue
        }
        if (!isReactComponent(type, checker)) {
            // Not a React component. Bind a CLASS (M2) as a `@new`/`@send`/`@get` module, or
            // a standalone FUNCTION / const-with-call-signature (M1) as a `@module external`.
            // Bare type aliases (M3) are still bucketed `not-a-component` for now.
            if (sym.flags & ts.SymbolFlags.Class) {
                try {
                    const ir = buildClassIR(checker, sym, source, name, from, { ...opts, shared, classTypes, classSink })
                    ir.import.jsName = jsName
                    ir.import.isDefault = isDefault
                    seen.add(name)
                    classes.push({ name, ir })
                    for (const member of ir.skippedMembers || []) {
                        skipped.push({ name: `${name}.${member.name}`, reason: member.reason })
                    }
                } catch (e) {
                    skipped.push({ name, reason: 'class-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
                }
            } else if (sym.valueDeclaration && type.getCallSignatures().length &&
                ((sym.flags & ts.SymbolFlags.Module) || !callableOwnProps(type, checker, decl).length)) {
                // A callable that also CARRIES own properties (i18next's `t`, axios instances)
                // falls through to the value branch below so classify can model it as an opaque
                // callable module (#103) — EXCEPT a function+namespace merge (clsx's `export=`
                // shape, #102), whose "properties" are the namespace's own members: those emit
                // separately, and the root must stay a plain positional function binding.
                try {
                    // #109.8: a function with MULTIPLE call signatures (top-level overloads) bound
                    // only signature[0], silently dropping the rest. Bind EACH overload: the first
                    // keeps the bare name, the others get a deterministic suffix from their params;
                    // all share the one JS name (`= "parse"`), the hand-written N-externals idiom.
                    const sigs = type.getCallSignatures()
                    let bound = false
                    const emittedSigs = new Set() // dedup overloads that COLLAPSE to the same ReScript
                    for (let i = 0; i < sigs.length; i++) {                    // signature (e.g. generic params flattened to `string`)
                        let oname = i === 0 ? name : name + overloadSuffix(sigs[i], sigs[0])
                        for (let n = 2; seen.has(oname); n++) oname = name + overloadSuffix(sigs[i], sigs[0]) + n
                        const ir = buildFunctionIR(checker, sym, source, oname, from, { ...opts, shared, sig: sigs[i] })
                        // `optional`/`rest` change the EMITTED signature (`~a: string=?`, `@variadic`),
                        // so two overloads differing only there are NOT the same binding and must not
                        // dedup onto one. (#183 review follow-up)
                        const sigKey = JSON.stringify([(ir.sig.params || []).map((p) =>
                            [typeSig(p.type), !!p.optional, !!p.rest]), typeSig(ir.sig.ret)])
                        if (emittedSigs.has(sigKey)) continue // identical binding — the base overload already covers it
                        emittedSigs.add(sigKey)
                        ir.import.jsName = jsName
                        ir.import.isDefault = isDefault
                        seen.add(oname)
                        functions.push({ name: oname, ir })
                        bound = true
                    }
                    if (!bound) skipped.push({ name, reason: 'no-call-signature' })
                } catch (e) {
                    skipped.push({ name, reason: 'fn-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
                }
            } else if ((sym.flags & ts.SymbolFlags.Value) && !(sym.flags & (ts.SymbolFlags.Enum | ts.SymbolFlags.Module))) {
                // A plain exported const VALUE (no call signature, not a class/enum/namespace) — e.g.
                // `declare const FOUNDATION_THEME: FoundationTokenType`. Bind it as a typed `@module
                // external` value, but ONLY when its type models cleanly (flag-don't-fake: an
                // unmodellable value stays in the skipped bucket rather than becoming a bogus binding).
                // Gated on SymbolFlags.Value, NOT `sym.valueDeclaration` — a cross-file re-exported
                // DEFAULT const (`export default X` → `export { default as X } from '…'`) de-aliases
                // to a symbol whose valueDeclaration is often undefined while declarations[0] is
                // populated; the `decl` above already carries that fallback. (#105)
                try {
                    const ir = buildValueIR(checker, sym, source, name, from, { ...opts, shared })
                    if (ir.value && !irHasImperfection(ir.value.type)) {
                        ir.import.jsName = jsName
                        ir.import.isDefault = isDefault
                        seen.add(name)
                        functions.push({ name, ir })
                    } else {
                        skipped.push({ name, reason: 'value-not-modellable' })
                    }
                } catch (e) {
                    skipped.push({ name, reason: 'value-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
                }
            } else {
                skipped.push({ name, reason: 'not-a-component' })
            }
            continue
        }
        try {
            const ir = buildComponentIR(checker, sym, source, name, from, { ...opts, shared })
            ir.import.jsName = jsName
            ir.import.isDefault = isDefault
            // Value reachable as a namespace member -> bind through the namespace object
            // (`@scope("Accordion") … = "Root"`); the flat export may be type-only. (#25)
            // `@scope(ns)` only against a namespace THIS entry exports: a binding from an entry
            // that re-exports the member directly (or a #248 qualified binding) has no `ns` object —
            // `require("pkg/sub").V1` is undefined. Two entries exporting the same namespace (base-ui's
            // `.` and `./accordion` both `export * as Accordion`) each keep their own scope.
            const nsRef = scopeOf.get(sym)?.get(from)
            if (nsRef && !isDefault) {
                ir.import.scope = nsRef.ns
                ir.import.jsName = nsRef.member
            }
            componentBySym.set(sym, name)
            seen.add(name)
            // A component with zero OWN props is still real when its whole surface is
            // the HTML-attributes spread (e.g. day-picker's `NextMonthButton(props:
            // ButtonHTMLAttributes<…>)`) — `type props = {...HtmlAttrs.x}` alone.
            if (ir.props.length || ir.attrsBase || (ir.baseSpreads && ir.baseSpreads.length)) {
                components.push({ name, ir })
                // Compound candidate (#100): its own value-properties are checked AFTER the
                // export loop, so an also-exported flat sibling (`MenuItem`) is already
                // registered (componentBySym) and a `typeof MenuItem` static aliases to it
                // instead of duplicating.
                compounds.push({
                    parentName: name, parentIr: ir, type, decl, depth: 0,
                    scopePath: [...(ir.import.scope ? [].concat(ir.import.scope) : []), ir.import.jsName || name],
                })
            } else skipped.push({ name, reason: 'no-props' })
        } catch (e) {
            skipped.push({ name, reason: 'extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
        }
    }
    // Compound-component statics (#100) — `const Menu: FC<…> & { Item: FC<…> }`, the dominant
    // pre-Radix idiom (antd's Menu.Item / Select.Option, react-bootstrap, headlessui). Each
    // component-typed own value-property of a component export becomes a sibling module bound
    // THROUGH the parent object (`@scope("Menu") … = "Item"` — the #25 machinery; runtime-correct
    // because the static lives ON the parent value), plus a zero-cost `module Item = MenuItem`
    // alias inside the parent file enabling the documented `<Menu.Item />` idiom. A non-component
    // static lands in `skipped` — previously every static vanished with no trace. Nested compounds
    // (antd's Table.Summary.Row) recurse via the queue, depth-capped defensively.
    while (compounds.length) {
        const cc = compounds.shift()
        if (evictedIrs.has(cc.parentIr)) continue // #248: parent was an evicted qualified binding
        const aliases = []
        for (const p of callableOwnProps(cc.type, checker, cc.decl)) {
            const member = p.getName()
            const label = `${cc.parentName}.${member}`
            let pt
            try { pt = checker.getTypeOfSymbolAtLocation(p, cc.decl) } catch { skipped.push({ name: label, reason: 'static-type-error' }); continue }
            if (!isReactComponent(pt, checker)) { skipped.push({ name: label, reason: 'compound-static-not-a-component' }); continue }
            // Dedup ONLY on VALUE identity — a `typeof SelectOption` type-query provably names the
            // same runtime value as the flat export, so alias to its module. Structural/type-id
            // matching is unsound here: blend's `Skeleton.Circle/Rectangle/Rounded` share one
            // instantiated props TYPE yet are three different runtime components — collapsing
            // them would render the wrong component.
            let target = null
            const pd = p.valueDeclaration || (p.declarations && p.declarations[0])
            if (pd && pd.type && ts.isTypeQueryNode(pd.type)) {
                try {
                    let qs = checker.getSymbolAtLocation(pd.type.exprName)
                    if (qs && (qs.flags & ts.SymbolFlags.Alias)) qs = checker.getAliasedSymbol(qs)
                    target = (qs && componentBySym.get(qs)) || null
                    // #248: never alias a subpath-QUALIFIED binding — a later compound static may evict
                    // it and take its name, leaving `module Item = <that name>` pointing at a different
                    // component. Build the scope-bound sibling instead (always runtime-correct, and what
                    // a run without the qualified binding emitted).
                    if (target && evictableNames.has(target)) target = null
                } catch { /* unresolvable typeof: build a scope-bound sibling below (always runtime-correct) */ }
            }
            if (!target) {
                let modName = cc.parentName + pascal(member), n2 = 2
                // #248: names under a qualified binding are new — they never displace anything. A static
                // of a QUALIFIED parent takes its name only if no entry exports it and nothing holds it
                // (no `…2` minting); otherwise it is reported. Any other static takes its name back from
                // a qualified binding or such a static (`./menu`'s shadowed `Item` -> `MenuItem` vs the
                // same subpath's `Menu.Item`), which then goes to the reported skip.
                const derived = evictableNames.has(cc.parentName)
                if (derived && (seen.has(modName) || isReservedQualifiedName(modName, reservedNames))) {
                    skipped.push({ name: label, reason: `subpath-qualified-static-name-taken ('${modName}')` })
                    continue
                }
                if (!derived && evictableNames.has(modName)) evictQualified(modName)
                while (seen.has(modName)) modName = cc.parentName + pascal(member) + n2++
                try {
                    const cir = buildComponentIR(checker, p, source, modName, from, { ...opts, shared })
                    cir.import.scope = cc.scopePath.length === 1 ? cc.scopePath[0] : cc.scopePath
                    cir.import.jsName = member
                    if (cir.props.length || cir.attrsBase || (cir.baseSpreads && cir.baseSpreads.length)) {
                        seen.add(modName)
                        components.push({ name: modName, ir: cir })
                        staticParent.set(cir, cc.parentIr)
                        if (derived) evictableNames.add(modName)
                        target = modName
                        if (cc.depth < 3) compounds.push({ parentName: modName, parentIr: cir, type: pt, decl: cc.decl, depth: cc.depth + 1, scopePath: [...cc.scopePath, member] })
                    } else skipped.push({ name: label, reason: 'no-props' })
                } catch (e) {
                    skipped.push({ name: label, reason: 'static-extract-error: ' + e.message.split('\n')[0].slice(0, 50) })
                }
            }
            // The alias must be a valid ReScript module name; a lowercase static still emits its
            // sibling module above (and is listed in the report), it just can't be aliased.
            if (target && /^[A-Z]/.test(member)) aliases.push({ member, target })
        }
        if (aliases.length) cc.parentIr.statics = aliases.sort((a, b) => a.member.localeCompare(b.member))
    }
    } // end per-entry loop (#147) — all subpaths walked into the shared registry / accumulators above

    // Namespace alias modules: `Accordion.res` with `module Root = AccordionRoot` — the
    // package's documented idiom (`<Accordion.Root>`), zero-cost ReScript module aliases
    // over the (scope-bound) flat component files. Only namespaces with ≥1 extracted
    // component member; skipped when the name collides with an emitted module. (#25)
    const namespaces = []
    for (const ns of nsNames) {
        if (seen.has(ns)) { skipped.push({ name: ns, reason: 'ns-name-collision' }); continue }
        const members = []
        for (const [msym, byFrom] of scopeOf) {
            const ref = byFrom.values().next().value
            if (ref.ns === ns && componentBySym.has(msym)) members.push({ member: ref.member, target: componentBySym.get(msym) })
        }
        if (members.length) namespaces.push({ name: ns, members: members.sort((a, b) => a.member.localeCompare(b.member)) })
    }

    healGhostRecords(shared)
    // NB `healGhostsFromTwin` used to run here and was REMOVED in #177. It repaired a depth-truncated
    // all-`string` ghost by transplanting field types from a "twin" it identified by same home + same
    // base-name family + same field NAMES. Distinct instantiations of one generic satisfy all three by
    // construction, so it fused hono's `TypedResponse<T,U,'body'>` with `TypedResponse<undefined,U,
    // 'redirect'>` — `body`/`text`/`json` inherited `_data: unit` ("no data") from `redirect`,
    // unflagged. Its own case is gone (blend's `menuV2VariantToken` resolves fully and shares one entry
    // now), it fired 0 times across 113 fixtures and 9 of 10 benchmark packages, and its single
    // remaining firing WAS that bug. Guard fixture: `generic-instantiation-distinct` — specifically its
    // `Pair<T>` / `Pair<string>` arm, which is the one that keeps every field degraded so this pass
    // would fire on it (the hono arm cannot, since its `_format` polyvar is not an imperfection).
    // #120: re-link fields that truncated to `string` past the bound because their (named, bounded)
    // record type wasn't registered YET — it since materialized at a shallower site. Runs BEFORE
    // propagateTypeParams so the new typeRefs get their `<'b>` threaded. Walks every IR tree.
    {
        const bk = shared.byKey
        // entry fields: relink AND record the new dep on the entry (feeds planSharedModules). Fresh
        // `seen` per entry so each entry's deps are fully recomputed.
        for (const e of shared.entries) { const d = e.deps || (e.deps = new Set()); for (const t of entryChildTypes(e)) relinkRegistered(t, bk, new Set(), d) }
        // component/function/class trees only REFERENCE shared types (one-directional) → no owner deps
        for (const c of components) for (const p of c.ir.props || []) relinkRegistered(p.type, bk, new Set(), null)
        for (const f of functions) {
            for (const p of (f.ir.sig && f.ir.sig.params) || []) relinkRegistered(p.type, bk, new Set(), null)
            if (f.ir.sig && f.ir.sig.ret) relinkRegistered(f.ir.sig.ret, bk, new Set(), null)
            if (f.ir.value && f.ir.value.type) relinkRegistered(f.ir.value.type, bk, new Set(), null)
        }
        for (const c of classes) {
            for (const p of (c.ir.ctor && c.ir.ctor.params) || []) relinkRegistered(p.type, bk, new Set(), null)
            for (const m of c.ir.methods || []) { for (const p of m.params || []) relinkRegistered(p.type, bk, new Set(), null); if (m.ret) relinkRegistered(m.ret, bk, new Set(), null) }
            for (const g of c.ir.getters || []) if (g.type) relinkRegistered(g.type, bk, new Set(), null)
        }
    }
    linkPartialWidenings(shared)
    propagateTypeParams(shared)
    // Component/function IR trees reference shared entries too — re-sync their refs to the
    // CONVERGED tparams. A refTo taken before propagation copies the entry's tparams of that
    // moment; a record that turns generic post-hoc otherwise renders under-applied in prop
    // position (`React.ref<Nullable.t<DistTypes.highchartsReactRefObject>>` while the record
    // converged to `highchartsReactRefObject<'b>` — compile break). (#110 fallout)
    for (const c of components) for (const p of c.ir.props || []) syncRefTparams(p.type, shared.byKey, new Set())
    for (const f of functions) {
        // FunctionIR nests under `sig`; a const-value IR (also in this list) under `value`.
        for (const p of (f.ir.sig && f.ir.sig.params) || []) syncRefTparams(p.type, shared.byKey, new Set())
        if (f.ir.sig && f.ir.sig.ret) syncRefTparams(f.ir.sig.ret, shared.byKey, new Set())
        if (f.ir.value && f.ir.value.type) syncRefTparams(f.ir.value.type, shared.byKey, new Set())
    }
    for (const c of classes) {
        for (const p of (c.ir.ctor && c.ir.ctor.params) || []) syncRefTparams(p.type, shared.byKey, new Set())
        for (const m of c.ir.methods || []) {
            for (const p of m.params || []) syncRefTparams(p.type, shared.byKey, new Set())
            if (m.ret) syncRefTparams(m.ret, shared.byKey, new Set())
        }
        for (const g of c.ir.getters || []) if (g.type) syncRefTparams(g.type, shared.byKey, new Set())
    }

    // #191/#178: reachability sweep. A speculative build that bailed (return-only generic flagged, or a
    // rejected @unboxed classification) can strand the record it registered. Collect the keys the emitted
    // roots reference, then drop every entry unreachable from them — BEFORE naming, so a live sibling
    // reclaims any base name the orphan squatted. Key-based, so a late-bound keyed ref never loses a type.
    {
        // Deep-walk every reference-bearing subtree of the emitted units. Props can be inline records
        // (fields hold refs), a component can spread a shared base (`baseSpreads[].ref`), a function
        // nests under `sig`/`value` — a shallow field-walk misses these and would drop live types.
        const roots = []
        const pushRoot = (n) => { if (n) roots.push(n) }
        for (const c of components) {
            for (const p of c.ir.props || []) pushRoot(p.type)
            for (const b of c.ir.baseSpreads || []) pushRoot(b.ref)
            // A `--variant-props` component emits each branch's OWN field types (emit.mjs), not the
            // merged `props` list — and the merge keeps only the FIRST branch's type for a shared field
            // name, so a type used only by a later branch's same-named field is invisible to `props`.
            // Root every branch field or it gets swept and the `@tag` variant dangles. (#178 review)
            for (const br of c.ir.variantProps?.branches || []) for (const f of br.fields || []) pushRoot(f.type)
        }
        for (const f of functions) { pushRoot(f.ir.sig); pushRoot(f.ir.value); pushRoot(f.ir.context) } // context: React.Context.t<value>
        for (const c of classes) {
            pushRoot(c.ir.ctor)
            for (const m of c.ir.methods || []) pushRoot(m)
            for (const g of c.ir.getters || []) pushRoot(g.type)
            // A type reachable ONLY through a write-only setter or a static member must count as a root
            // too — each emits a `@set`/`@scope` external — else its shared type is dropped and the
            // emitted external dangles. (Getters+setters usually pair up, hiding this behind the getter.)
            for (const s of c.ir.setters || []) pushRoot(s)
            for (const m of c.ir.staticMethods || []) pushRoot(m)
            for (const v of c.ir.staticValues || []) pushRoot(v)
        }
        const rootKeys = new Set(), seen = new Set()
        for (const r of roots) collectAllRefKeys(r, rootKeys, seen)
        sweepUnreachableEntries(shared, rootKeys)
        // #178: `JsFn.t` (a raw node from a bare `Function`, not a keyed ref) can be stranded when its
        // owner entry is swept — e.g. `makeBox<T>(): Box<T>` flags its return, and the `Box` record with
        // a `cb: Function` field is dropped, but `usesJsFn` stayed set. Recompute it from the SURVIVORS
        // (roots + remaining entries) so a dropped `JsFn.t` doesn't leave an orphan `JsFn.res`.
        if (shared.usesJsFn) {
            const s2 = new Set()
            // `entryChildTypes` returns a record's FIELDS but not its `indexValue` (the `@set_index`
            // value type, emit.mjs), so a `Function`-typed index signature — `[k: string]: Function` ->
            // `@set_index …Set: (rec, string, JsFn.t)` — would be missed and drop a still-needed JsFn.res.
            const survivors = [
                ...roots,
                ...shared.entries.flatMap(entryChildTypes),
                ...shared.entries.map((e) => e.indexValue).filter(Boolean),
            ]
            shared.usesJsFn = survivors.some((t) => irUsesJsFn(t, s2))
        }
    }

    // #90 residual: give same-base distinct shapes an order-INDEPENDENT intrinsic name, then resync
    // every reference to the final name. Runs last, so the whole colliding set (post-dedup) is known.
    stabilizeNames(shared) // populates shared.renames; applied at emit's resolveRef chokepoint
    finalizeReadableUnboxedNames(shared)
    // #190: a bindgen upgrade may improve names for NEW types but may never rename an existing source
    // identity. Reuse the previous manifest's permanent assignments; reserve removed identities as
    // tombstones; carry every old readable/legacy name as a compatibility alias.
    applyPublicNameRegistry(shared, shared.priorPublicTypes)

    return { components, functions, classes, skipped, shared, namespaces, globalEntries, qualified }
}

/** Re-link a past-bound `{kind:'opaque', relinkId}` node to the record entry that has since been
 *  registered under that type.id — mutated IN PLACE into a `typeRef` (zero-expansion; the entry
 *  exists). Generic deep walk so every ref-bearing IR shape is covered. Fixes the registration-order
 *  truncation where a series reached `SeriesEventsOptionsObject` past-depth before it materialized
 *  elsewhere. (#120) */
function relinkRegistered(t, byKey, seen, ownerDeps) {
    if (!t || typeof t !== 'object' || seen.has(t)) return
    seen.add(t)
    if (t.kind === 'opaque' && t.relinkId != null) {
        const e = byKey.get(keyOf(t.relinkId, t.relinkNp, t.relinkRb))
        if (e && e.kind === 'record') {
            const r = refTo(e)
            delete t.text; delete t.relinkId; delete t.relinkNp; delete t.relinkRb
            Object.assign(t, r)
            // Register the NEW cross-reference on the owning entry, so planSharedModules sees the
            // edge and homes/orders the target correctly (else a `Module.t`/type-rec ordering miss).
            if (ownerDeps && e.key) ownerDeps.add(e.key)
            return
        }
        delete t.relinkId; delete t.relinkNp; delete t.relinkRb // never registered → stays the honest opaque/string fallback
        return
    }
    for (const k in t) {
        const v = t[k]
        if (v && typeof v === 'object') {
            if (Array.isArray(v)) { for (const x of v) relinkRegistered(x, byKey, seen, ownerDeps) }
            else relinkRegistered(v, byKey, seen, ownerDeps)
        }
    }
}

/** Object-nesting depth `healGhostRecords` will certify as bounded before accepting a rebuild that
 *  registers new entries. Higher than the `PAST_BOUND_CAP` used mid-classify because the heal is a
 *  one-shot recovery (no per-field chaining to bound), and blend's token configs nest several levels
 *  (`trigger.text.title.fontSize`). Highcharts' option graph is cyclic, so `boundedPastDepth` returns
 *  false at ANY budget (cycle-guarded), keeping the unbounded graph truncated. */
const HEAL_BOUND_BUDGET = 12

/**
 * Post-extraction healing pass (#33, probe I-4). A shared record whose FIRST encounter
 * was DEEP (a store/config object nested ≥ MAX_DEPTH levels inside a prop) had every
 * field built past the depth budget -> all opaque -> an all-`string` ghost (e.g.
 * `setOpenConfig2` with `cancel: string`), frozen forever alongside a shallow-encountered
 * sibling that resolved fine (`setOpenConfig`). Re-resolve any mostly-fallback record at
 * depth 0 and keep the result only when strictly fewer fields are fallback.
 *
 * CRITICAL BOUND: `MAX_DEPTH` deliberately truncates UNBOUNDED library graphs (Highcharts
 * options nest dozens of levels). A depth-0 re-resolve would defeat that and re-expand the
 * whole graph (28k lines + dangling `Point.t`/`NavigatorOptions.t` module refs). So a heal
 * is accepted only when it is SAFE: either its re-resolve introduces ZERO new registry entries
 * (`setOpenConfig2`: its enum/records were already registered by a shallow-resolved twin, so
 * re-resolving adds nothing), OR the record's FIELDS are provably bounded (`healFieldsBounded`,
 * which recurses `boundedPastDepth` per field with the record's own id pre-seeded) so its new
 * entries form a finite subtree (blend's token configs, #205). A record that would pull fresh
 * UNBOUNDED library graph (Highcharts options — cyclic, so the field recursion trips the cycle
 * guard and returns false) still registers new entries, fails both tests, is
 * rolled back, and stays truncated. The snapshot/rollback undoes a rejected rebuild's side-effects.
 */
function healGhostRecords(shared) {
    const fallbacks = (fields) => fields.filter((f) => irHasImperfection(f.type)).length
    for (const e of [...shared.entries]) { // copy: a heal appends entries we must not re-scan
        if (e.kind !== 'record' || !e._heal || !e.fields.length) continue
        const bad = fallbacks(e.fields)
        // Attempt ANY record with a fallback field (#208). The old `bad < len*0.8` pre-filter held back
        // ~71 blend `DeepPartial<>` token records that are only PARTIALLY degraded (a few deep fields
        // among many good ones) — they stayed all-`string` ghosts. The accept gate below is the real
        // guard: a rebuild only lands if it has STRICTLY fewer fallbacks and a bounded subtree, so
        // widening what's ATTEMPTED can only turn ghosts into better records, never regress a good one.
        if (!bad) continue
        const { type, ctx } = e._heal
        // Sandboxed rebuild via the SHARED trial (#174 review): this call site predates
        // `registryTrial` and hand-rolled a partial snapshot — entries/byKey/bySig only. It missed
        // `shared.names` and `ctx.typeVars`, so a rebuild that registered successfully and was then
        // REJECTED still leaked its minted names (the `Rect` -> `Rect2` failure mode #39 closed for
        // the vendor trial) and any type vars it minted. One helper, one behaviour.
        const entriesLen = shared.entries.length
        const trial = registryTrial(ctx)
        let rebuilt
        // Re-apply the READING-FLAGS captured at `_heal` time (#208). `_heal.ctx` is a live reference, so
        // its mutable flags have been restored to ambient by now — crucially `noPolyTag` (the #177
        // ambiguous-overload suppression), which is `false` here, so a naïve rebuild would re-resolve a
        // deliberately-flagged literal into a FAKE exact polytag (`_format: string` -> `[#"ordCt"]`),
        // and the count-based accept gate would land it. Restoring `noPolyTag` re-suppresses that field
        // (it stays an `opaque`/flagged fallback, so `fallbacks(rebuilt)` doesn't drop below `bad` for a
        // suppression-only record -> rejected -> byte-identical). `produced` is restored for the same
        // reason (polarity fidelity; belt-and-suspenders — its fake sites are co-gated but a future edit
        // could loosen that). See docs/plans/208-*.md.
        // A `|rb` (concrete-bound, #211) record must heal with the stuck constrained param-only vars STILL
        // UNREGISTERED — else `classify(T)` re-resolves a boundary-truncated `v: T` field via the mapped
        // typeVar to a bare `'a`, an unsound leaf in a concrete record (`c7String<'a> = {v:'a}` accepting
        // an `int` where `T extends string`). Rebuild the heal's `typeVars` without those symbols so the
        // field resolves to its BOUND instead. (#211 review 2)
        let healTv = ctx.typeVars
        if (e._heal.resolveBoundVars && e._heal.resolveBoundVars.size && ctx.typeVars) {
            healTv = new Map(ctx.typeVars)
            for (const sym of e._heal.resolveBoundVars) healTv.delete(sym)
        }
        try { rebuilt = buildRecordFields(type, { ...ctx, visiting: new Set(), typeVars: healTv, noPolyTag: e._heal.noPolyTag, produced: e._heal.produced, resolveBound: e._heal.resolveBound, resolveBoundName: e._heal.resolveBoundName }, 0) } catch { rebuilt = null }
        const newEntries = shared.entries.length - entriesLen
        // The strict `newEntries === 0` gate recovers only a ghost whose whole subtree was ALREADY
        // registered by a shallow twin. It rejects blend's token configs — first reached deep through
        // `DeepPartial<ComponentTokenType>`, their leaves (`FontSize`, `Color`, …) re-resolve to fresh
        // entries — so 350 records stayed all-`string` ghosts (#205). Relax to also accept a rebuild
        // whose new entries form a PROVABLY-BOUNDED subtree (`healFieldsBounded` — the record's fields
        // recurse through `boundedPastDepth` with the record's own id pre-seeded): a finite token tree
        // heals, while Highcharts' cyclic option graph trips the cycle/budget guard → `false` → rejected
        // → truncated, keeping the MAX_DEPTH bound intact. Boundedness here means FINITE, not minimal —
        // `boundedPastDepth` treats an array/tuple as a leaf without inspecting its element, so the
        // depth-0 rebuild can re-expand that element up to MAX_DEPTH (still finite, never dangling —
        // past-bound links are record-only). Checking the FIELDS, not the record, is essential: the
        // ghost's own entry is registered, so `boundedPastDepth(type)` would short-circuit to `true`.
        const bounded = healFieldsBounded(type, ctx, ctx.checker, HEAL_BOUND_BUDGET)
        const accept = rebuilt && fallbacks(rebuilt.fields) < bad && (newEntries === 0 || bounded)
        if (!accept) { trial.rollback(); continue }
        e.fields = rebuilt.fields
        e.spread = rebuilt.spread
        e.deps = new Set()
        for (const f of rebuilt.fields) collectRefKeys(f.type, e.deps)
        const tvars = new Set()
        for (const f of rebuilt.fields) collectTypeVars(f.type, tvars)
        e.tparams = tvars.size ? [...tvars] : undefined
    }
}

/** #243: pair each `Partial`/`DeepPartial` record with the FULL record it widens, so emit can add a
 *  zero-cost `<partial>FromFull: <full> => <partial> = "%identity"` external. TS accepts a complete `T`
 *  wherever `DeepPartial<T>` is expected (that is the documented way to theme in blend — take
 *  `getButtonTokens(theme)`, adjust, pass to `ThemeProvider.componentTokens`), but the two generated
 *  ReScript records are distinct types, forcing a consumer `%identity` on every component. Runs after
 *  `healGhostRecords` (fields are final) and `relinkRegistered` (refs resolved). Each gate MUST hold:
 *   (a) every field of the partial is OPTIONAL — it really is a partial (excludes `Required`/`Readonly`,
 *       which are all-required/same and whose widening would be a no-op anyway);
 *   (b) neither side is generic — a generic widening would need matching tparams (out of scope, rare);
 *   (c) the source `T` materialized as its OWN record entry (else there is nothing to widen from);
 *   (d) TS deems the full source ASSIGNABLE to the mapped type — the exact soundness condition for the
 *       `%identity`, and it excludes an all-optional mapped type that rewrites field VALUES rather than
 *       just adding `?` (e.g. `{ [P in keyof T]?: () => T[P] }`, assignable=false).
 *  Only the full→partial direction is emitted; partial→full would be unsound. */
function linkPartialWidenings(shared) {
    for (const e of shared.entries) {
        const src = e && e._widenFromType
        if (!src || e.kind !== 'record' || !e._heal) continue
        if (!e.fields.length || !e.fields.every((f) => f.optional)) continue   // (a)
        if (e.tparams && e.tparams.length) continue                            // (b) partial not generic
        let full = null
        for (const k of ['id:' + src.id, 'id:' + src.id + '|np', 'id:' + src.id + '|rb', 'id:' + src.id + '|np|rb']) {
            const x = shared.byKey.get(k)
            if (x && x.kind === 'record' && x !== e && !(x.tparams && x.tparams.length)) { full = x; break } // (c)
        }
        if (!full) continue
        const chk = e._heal.ctx && e._heal.ctx.checker
        if (!chk || typeof chk.isTypeAssignableTo !== 'function' || !chk.isTypeAssignableTo(src, e._heal.type)) continue // (d)
        // Deliberately NOT added to `e.deps`: deps drive module SCC merging (planSharedModules) and
        // in-module `type rec` grouping, so a widening edge could glue unrelated types into one rec group
        // or merge modules and MOVE public types (#190). The `…FromFull` external is emitted after every
        // type, and the CLI keeps it only if the full type survived the sweep and referencing it closes no
        // module cycle — otherwise it is dropped: a safe miss, never a broken ref.
        e.widenFromKey = full.key
    }
}

/** The type nodes a shared entry directly contains — record fields' types, or union
 *  members' types. (enums have no nested types.) */
function entryChildTypes(e) {
    if (e.kind === 'record') return e.fields.map((f) => f.type)
    if (e.kind === 'tagVariant') return (e.branches || []).flatMap((b) => b.fields.map((f) => f.type)) // #167
    if (e.kind === 'unboxed') return e.members.map((m) => m.type)
    // opaque-views modules reference records through their `from*` externals (and overload /
    // callable modules through their signature views and property accessors) — those refs must
    // re-sync tparams too, or a record that turns generic post-hoc renders bare
    // (`fromZAxisOptions: zAxisOptions => t` while the record is `zAxisOptions<'b>` — compile
    // break). (#110 fallout)
    if (e.kind === 'opaque') return [...(e.members || []).map((m) => m.type), ...(e.sigs || []).map((s) => s.fn), ...(e.props || []).map((m) => m.fn || m.get), ...(e.sharedGetters || []).map((g) => g.type)].filter(Boolean) // #242: shared-arm readers
    return []
}

/** Equal tparam lists? Each is an array of `'a`-style strings, or undefined. */
function sameTparams(a, b) {
    const x = a || [], y = b || []
    return x.length === y.length && x.every((v, i) => v === y[i])
}

/** Re-establish the `refTo` invariant — a typeRef carries exactly its target entry's
 *  type parameters — across one type tree, reading the target's CURRENT tparams from the
 *  registry. Refs to types outside the registry (no key, or external) are left untouched. */
function syncRefTparams(t, byKey, seen) {
    if (!t || typeof t !== 'object' || seen.has(t)) return
    seen.add(t)
    if (t.kind === 'typeRef' && t.key && byKey.has(t.key)) {
        const tp = byKey.get(t.key).tparams
        if (tp && tp.length) t.tparams = [...tp]
        else delete t.tparams
    }
    for (const k of ['of', 'ret', 'arg', 'mapKey', 'mapVal', 'thisArg']) if (t[k]) syncRefTparams(t[k], byKey, seen)
    if (Array.isArray(t.params)) for (const p of t.params) syncRefTparams(p, byKey, seen)
    if (Array.isArray(t.fields)) for (const f of t.fields) syncRefTparams(f.type, byKey, seen)
    if (Array.isArray(t.members)) for (const m of t.members) syncRefTparams(m.type, byKey, seen)
}

/**
 * Fixpoint pass: propagate type parameters across the shared-type reference graph.
 *
 * Shared records/unions are built bottom-up, but a CYCLE (Highcharts annotations:
 * `annotationsOptions<'a>` -> `events` -> `annotation<'a>` -> `annotationsOptions<'a>`)
 * means a member can be referenced BEFORE it has acquired its type parameter: `refTo`
 * bakes a bare `annotation` ref (no `<'a>`), `collectTypeVars` then never sees the var,
 * and the referencing record (`annotationsEventsOptions`) stays NON-generic while
 * referencing a generic type. The output `option<annotation>` is under-applied —
 * "type constructor annotation expects 1 argument(s), but is here applied to 0" — and
 * does not compile.
 *
 * The bottom-up build gives a partial assignment; this closes it. Iterate to a fixpoint:
 * any entry that transitively reaches a parameterized entry becomes parameterized too
 * (its tparams = vars in its own fields ∪ tparams of every entry it references). Then a
 * final sync rewrites every reference to its target's converged tparams, so no emitted
 * type-constructor reference is left under-applied. Monotonic (param sets only grow), so
 * it converges; the guard is a belt-and-braces backstop.
 */
function propagateTypeParams(shared) {
    const byKey = shared.byKey
    let changed = true, guard = 0
    while (changed && guard++ < 1000) {
        changed = false
        for (const e of shared.entries) {
            if (e.kind !== 'record' && e.kind !== 'unboxed' && !(e.kind === 'opaque' && e._highchartsSeriesUnion)) continue
            const kids = entryChildTypes(e)
            for (const t of kids) syncRefTparams(t, byKey, new Set())
            const tvars = new Set()
            for (const t of kids) collectTypeVars(t, tvars)
            const next = tvars.size ? [...tvars] : undefined
            if (!sameTparams(e.tparams, next)) { e.tparams = next; changed = true }
        }
    }
    // Final sync: reference sites now carry the converged tparams of their target.
    for (const e of shared.entries) for (const t of entryChildTypes(e)) syncRefTparams(t, byKey, new Set())
}

/**
 * Derive a component name from a file path: `.../Button.d.ts` -> `Button`.
 * @param {string} file
 * @returns {string}
 */
function guessName(file) {
    const base = file.split('/').pop().replace(/\.d\.ts$/, '').replace(/\.tsx?$/, '')
    return base
}

/**
 * Binding name of a DEFAULT export: the declaration's own identifier (`function mitt` -> `mitt`), else
 * the resolved symbol's name, else the file name. Shared by `extractModule`'s loop and its #248 name
 * pre-pass so the two can never disagree.
 * @param {ts.Symbol} sym  the de-aliased default-export symbol
 * @param {string} entryFile
 * @returns {string}
 */
function defaultBindingName(sym, entryFile) {
    const d0 = sym.valueDeclaration || (sym.declarations && sym.declarations[0])
    const declName = d0 && d0.name && d0.name.getText && d0.name.getText()
    const real = sym.getName()
    return (declName && declName !== 'default') ? declName
        : (real && real !== 'default' && real !== 'export=') ? real
        : guessName(entryFile)
}

/**
 * The `exports`-map suffix of a subpath entry's `@module` name: `pkg/deprecated/button` under base
 * `pkg` -> `/deprecated/button`. A `from` not under the base (a custom `--from`) is used whole. (#248)
 * @param {string} from  the entry's `@module` name
 * @param {string} base  the main entry's `@module` name
 * @returns {string}
 */
function subpathSuffix(from, base) {
    return base && from.startsWith(base + '/') ? from.slice(base.length) : from
}

/**
 * Deterministic binding name for a subpath export shadowed by a different same-name export (#248).
 * Subpath segments that ARE the export name (case / `-` / `_` insensitive: `button-group` ≡
 * `ButtonGroup`) are dropped so `./deprecated/button` + `Button` reads `DeprecatedButton`, not
 * `DeprecatedButtonButton`; the rest PascalCase into a prefix. If every segment was the name
 * (`./button` re-exporting a DIFFERENT `Button`) all segments are kept. A lowercase export keeps
 * its case: `./lite` + `clsx` -> `liteClsx`. Returns null when the suffix has no usable segment.
 * @param {string} suffix  e.g. `/deprecated/button`
 * @param {string} name    the export's binding name, e.g. `Button`
 * @returns {string|null}
 */
export function subpathQualifiedName(suffix, name) {
    // Only plain identifiers and ASCII path segments: a `_priv`/`$x` export or a `déprécié` segment
    // would be mangled by emit's id sanitizer into a name the run log and consumers can't predict —
    // such exports keep the reported skip instead.
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) return null
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    // A file-style segment (`./deprecated/button.js`) is compared and prefixed without its extension.
    const segs = suffix.split('/').filter((s) => s.length).map((s) => s.replace(/\.(m|c)?js$/, ''))
    if (!segs.length || segs.some((s) => !/^[A-Za-z0-9._-]+$/.test(s))) return null
    const kept = segs.filter((s) => norm(s) !== norm(name))
    const parts = (kept.length ? kept : segs).flatMap((s) => s.split(/[^A-Za-z0-9]+/)).filter(Boolean)
    if (!parts.length) return null
    const prefix = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join('')
    const q = /^[a-z]/.test(name)
        ? prefix[0].toLowerCase() + prefix.slice(1) + name[0].toUpperCase() + name.slice(1)
        : prefix + name
    // A ReScript module / value id cannot start with a digit (`./2d` + `Canvas`).
    return /^[0-9]/.test(q) ? null : q
}

// Module names bindgen itself generates (cli.mjs / emit.mjs) besides the `<Home>Types` / `<Pkg>Bindings`
// families — a qualified component must never overwrite one of these files. (#248)
const GENERATED_MODULES = new Set(['commontypes', 'instancetypes', 'sharedtypes', 'webtypes', 'htmlattrs', 'jsfn'])

/**
 * Whether a subpath-qualified name (#248) would collide with something it must not replace: a bare
 * export name of any entry (`reserved`, case-folded) or a generated module/file. An UPPERCASE name is
 * its own `.res` file, so it also may not end in `Types` / `Bindings` (the shared-type homes and the
 * functions file are named that way and are not in `seen`). A lowercase name is a value inside the
 * functions file, where only `seen` / `reserved` matter.
 * @param {string} q
 * @param {Set<string>} reserved
 * @returns {boolean}
 */
function isReservedQualifiedName(q, reserved) {
    const lq = q.toLowerCase()
    if (reserved.has(lq)) return true
    if (/^[a-z]/.test(q)) return false
    return GENERATED_MODULES.has(lq) || /(types|bindings)$/.test(lq)
}

/** Max recursion depth for classify (complex library types are deeply nested). */
const MAX_DEPTH = 6

/** The dependency-free sink module that holds every class's abstract instance `type`.
 *  Class files and shared records reference these instead of each other, so a type module
 *  that mentions a class can never cycle back through the class file. */
const INSTANCE_MODULE = 'InstanceTypes'

/** Dependency-free sink module for web-platform classes (Request, Response, …) — the
 *  WebTypes analogue of `InstanceTypes`. ReScript 12's stdlib has no Fetch types, so an
 *  abstract `type request` is the honest zero-cost mapping: values pass through untouched
 *  and stay chainable, instead of a flagged `string` placeholder. (#24) */
const WEB_MODULE = 'WebTypes'

/** The dependency-free SINK modules. A synthetic type (opaque union / overload / @unboxed) with no
 *  TS source is homed by its first dependency — but it must NEVER land in a sink while it also has a
 *  NON-sink dep, or it manufactures a sink OUT-edge (`CommonTypes → HighchartsTypes`) that closes a
 *  spurious cross-module cycle and collapses the sink (and everything Tarjan then fuses) into one
 *  giant `…SharedTypes` module. Sinks must stay edge-free so each is always its own module. (#115 pkg) */
const SINK_HOMES = new Set(['CommonTypes', INSTANCE_MODULE, WEB_MODULE])

/** The #115 home preference: co-locate a synthetic entry with its first NON-sink dep (see
 *  SINK_HOMES above — a sink must never gain an out-edge). Falls back to the first dep with
 *  a home, then to `fallback` when no dep resolves.
 *  `nonSinkOnly` (a callable-module re-pick, #128): re-home ONLY to a genuine non-sink dep;
 *  when every dep is sink-homed, keep `fallback` rather than sinking a callable MODULE into a
 *  sink (CommonTypes is the leaf for primitive unions, not a home for `module <Name> = {…}`). */
function depHome(deps, shared, fallback, nonSinkOnly = false) {
    const ds = [...deps].map((k) => shared.byKey.get(k)).filter((d) => d && d.home)
    const pick = ds.find((d) => !SINK_HOMES.has(d.home)) || (nonSinkOnly ? null : ds[0])
    return pick ? pick.home : fallback
}

/** lib.dom classes worth an abstract sink type. Conservative allowlist: names common in
 *  server/client APIs that do NOT collide with frequent first-party type names (no
 *  `Event`, `Body`, `Text`, …). The lib.dom-declaration guard protects the rest. */
/** React's ref-alias family — shared by classify() (solo ref props) and memberOf()
 *  (ref arms inside @unboxed unions) so the two dispatches can't drift. (#39) */
const REF_NAMES = /^(Ref|RefObject|MutableRefObject|LegacyRef)$/

/**
 * THE REGISTER-EARLY INVARIANT, and the one snapshot that makes it safe. (#173)
 *
 * Every builder that registers a shared entry keyed by `type.id` — `recordNode`, `tagVariantNode`,
 * `opaqueUnion` and `overloadModule` (the last joined in #179; before that its signature loop ran
 * before its registration) — MUST register its entry BEFORE recursing into its members, because that entry is
 * the CYCLE GUARD: a self-referential type re-enters the builder from inside its own build, and the
 * early entry is what the re-entry resolves to. A builder that registers last has no guard, and the
 * re-entry either recurses forever (`tagVariantNode`, #170) or silently builds a DUPLICATE entry for
 * the same type — which mints a second `uniqueName`, so `byKey` ends up pointing at the last writer
 * while refs handed out by the earlier one dangle at a name nothing declares (`opaqueUnion`, #173:
 * `children: array<Poisoned.t>` beside `module Poisoned2` — output that does not compile).
 *
 * The tension is that these builders may still BAIL after their members resolve (a lossy field, an
 * ident collision, too few arms) — so registering early means a bail must un-register. This helper
 * is that half: snapshot the registry, then `rollback()` restores it exactly — including every entry
 * the attempt's own recursion minted (else a bail strands orphans: measured at +50 types in blend,
 * #168) and every NAME it reserved (else a failed trial makes a later legitimate `Rect` become
 * `Rect2`, #39). Covers module mode and the single-file local registries alike.
 *
 * It also restores every ctx-level MEMO that points INTO the state above — today that is
 * `highchartsSeriesDataVar`, which caches WHICH type variable carries the Highcharts series payload.
 * Restoring `typeVars` without it left the memo naming a variable the rollback had just removed, so a
 * later, independent Highcharts record silently reused it and coupled two unrelated props to one
 * variable (`later?: 'a` + `live?: seriesLiveOptions<'a>` instead of `'a` and `'b`). Any future cache
 * of this shape — a value derived from the registry or from `typeVars`, held on ctx across builds —
 * belongs in the snapshot for the same reason. (#174 review)
 *
 * Known limit: it restores registry MEMBERSHIP, not mutations to entries that already existed before
 * the attempt (a tparam sync, a `_heal` fill). No builder relies on undoing those today.
 */
function registryTrial(ctx) {
    const shared = ctx.shared
    const snap = shared ? {
        entriesLen: shared.entries.length,
        keys: new Set(shared.byKey.keys()),
        sigs: new Set(shared.bySig.keys()),
        names: new Set(shared.names),
        compatNames: new Set(shared.compatNames || []),
        typeVars: ctx.typeVars ? new Map(ctx.typeVars) : null,
        hcDataVar: ctx.highchartsSeriesDataVar,
        usesJsFn: shared.usesJsFn,
    } : {
        recordsLen: ctx.records.length,
        enumsLen: ctx.enums.length,
        unboxedLen: ctx.unboxed.length,
        seenRecords: new Set(ctx.seenRecords.keys()),
        seenEnums: new Set(ctx.seenEnums.keys()),
        seenUnboxed: new Set(ctx.seenUnboxed.keys()),
        typeVars: ctx.typeVars ? new Map(ctx.typeVars) : null,
        hcDataVar: ctx.highchartsSeriesDataVar,
    }
    return {
        /** Undo everything the attempt registered. Returns null, so callers can `return trial.rollback()`. */
        rollback() {
            if (shared) {
                shared.entries.length = snap.entriesLen
                for (const k of [...shared.byKey.keys()]) if (!snap.keys.has(k)) shared.byKey.delete(k)
                for (const s of [...shared.bySig.keys()]) if (!snap.sigs.has(s)) shared.bySig.delete(s)
                for (const n of [...shared.names]) if (!snap.names.has(n)) shared.names.delete(n)
                for (const n of [...(shared.compatNames || [])]) if (!snap.compatNames.has(n)) shared.compatNames.delete(n)
                // A rejected candidate that contained a bare `Function` would otherwise leave this
                // set and emit an unreferenced `JsFn.res` — the same orphan class as a stray entry. (#178)
                shared.usesJsFn = snap.usesJsFn
            } else {
                ctx.records.length = snap.recordsLen
                ctx.enums.length = snap.enumsLen
                ctx.unboxed.length = snap.unboxedLen
                for (const k of [...ctx.seenRecords.keys()]) if (!snap.seenRecords.has(k)) ctx.seenRecords.delete(k)
                for (const k of [...ctx.seenEnums.keys()]) if (!snap.seenEnums.has(k)) ctx.seenEnums.delete(k)
                for (const k of [...ctx.seenUnboxed.keys()]) if (!snap.seenUnboxed.has(k)) ctx.seenUnboxed.delete(k)
            }
            if (snap.typeVars && ctx.typeVars) { ctx.typeVars.clear(); for (const [k, v] of snap.typeVars) ctx.typeVars.set(k, v) }
            ctx.highchartsSeriesDataVar = snap.hcDataVar
            return null
        },
    }
}

/** Trial-extract a VENDOR library record (#39): the library gate normally refuses
 *  records for dependency-declared types (anti-hijack, anti-graph-pull), but small
 *  consumer-CONSTRUCTED shapes like @floating-ui's `Rect`/`VirtualElement` lose their
 *  whole prop to a review flag that way — and an opaque sink can't serve a value the
 *  consumer must BUILD. So: attempt the record extraction sandboxed (snapshot/rollback,
 *  the #33 heal pattern) and accept ONLY a perfect result — every field of every newly
 *  registered entry imperfection-free, and a bounded entry count (no graph pull).
 *  Anything less rolls back fully and keeps the honest flag. */
const VENDOR_TRIAL_ENTRY_CAP = 8
// At/above this many string-literal arms in an opaque module, collapse them into ONE
// `fromTag: [#"…" | …]` polyvar constructor instead of one named constant each. Below it,
// keep readable named constants (`Boundary.clippingAncestors`). (#53)
const LITERAL_COLLAPSE_THRESHOLD = 4
// Public-name readability boundary for structural `aOrBOrC` @unboxed names. This is an allocation
// rule for NEW source identities, never a rename rule: `.bindgen-manifest.json` permanently locks an
// existing identity's assigned name. Large named unions follow the library alias; anonymous unions
// retain the established structural/path convention. The previous structural name remains an alias.
const STRUCTURAL_UNBOXED_NAME_MAX_MEMBERS = 4
// Char cap for an ENUMERATED anonymous `@unboxed` name (#200). An anonymous union that mixes dozens of
// string literals (csstype `Property.*` — blend's DeepPartial token types) enumerates every member into
// a 2000+ char name. Past this length the name is capped to a readable prefix + a member-derived shape
// hash: identical unions still dedupe (the hash is a pure function of the members, like the full name),
// but the name stays short. Cosmetic only — the emitted `@unboxed` type is unchanged.
const STRUCTURAL_UNBOXED_NAME_MAX_CHARS = 64
// Most arms a discriminated union may have before we stop trying to model it as a `@tag` variant
// (#167). Real ones are 2–10 arms (`RowAnimationConfig`, `ColumnConfig`, blend's `ColumnDefinition`);
// Highcharts' `SeriesOptionsType` is **118**, and a 118-branch inline-record variant would be
// unreadable output even if every field were clean — it isn't, so the attempt bailed anyway after
// speculatively classifying that entire subtree, which reordered unrelated members across 5 of blend's
// files. Capping keeps the attempt cheap and the churn at zero. A union above the cap keeps the
// flattened record — complete, just without per-arm requiredness (documented in docs/TYPE_MAPPING.md).
const TAG_VARIANT_MAX_ARMS = 12
function trialVendorRecord(type, ctx, propName, named) {
    const shared = ctx.shared
    if (!shared) return null
    const entriesLen = shared.entries.length
    const keysBefore = new Set(shared.byKey.keys())
    const sigsBefore = new Set(shared.bySig.keys())
    const namesBefore = new Set(shared.names)
    const compatNamesBefore = new Set(shared.compatNames || [])
    const typeVarsBefore = ctx.typeVars ? new Map(ctx.typeVars) : null
    let ref = null
    // Fresh depth budget: a vendor shape is often reached DEEP (anchor's fn-return inside
    // a positioner config), where MAX_DEPTH would starve its fields into opaque and fail
    // the trial. Safe here: acceptance demands perfect cleanliness + a hard entry cap, so
    // the budget reset cannot smuggle in a graph pull. (#39, same reasoning as #33's heal)
    try { ref = recordNode(type, ctx, propName, 0, named) } catch { ref = null }
    const fresh = shared.entries.slice(entriesLen)
    // NOTE: fresh.length === 0 with a valid ref is the structural-DEDUP hit — the
    // extracted record was identical to an already-vetted entry and collapsed into it.
    const clean = ref &&
        fresh.length <= VENDOR_TRIAL_ENTRY_CAP &&
        fresh.every((e) => e.kind !== 'record' || (e.fields.length > 0 && !e.fields.some((f) => irHasImperfection(f.type))))
    if (clean) return ref
    // FULL rollback — including minted names (else a failed trial makes a later legitimate
    // `Rect` become `Rect2`) and any type variables salvaged params minted. (#39 review)
    shared.entries.length = entriesLen
    for (const k of [...shared.byKey.keys()]) if (!keysBefore.has(k)) shared.byKey.delete(k)
    for (const s of [...shared.bySig.keys()]) if (!sigsBefore.has(s)) shared.bySig.delete(s)
    for (const n of [...shared.names]) if (!namesBefore.has(n)) shared.names.delete(n)
    for (const n of [...(shared.compatNames || [])]) if (!compatNamesBefore.has(n)) shared.compatNames.delete(n)
    if (typeVarsBefore && ctx.typeVars) { ctx.typeVars.clear(); for (const [k, v] of typeVarsBefore) ctx.typeVars.set(k, v) }
    return null
}

/** Mint a fresh component-scoped type variable (the #31 machinery): 'a, 'b, … per
 *  component, registered in ctx.typeVars so the shared @unboxed entry parameterizes
 *  itself via collectTypeVars. Used to SALVAGE unmodellable fn params (#41). */
function freshTypeVar(ctx) {
    if (!ctx.typeVars) return { kind: 'unknown' } // no component scope -> keep the flag
    const TV = ['a', 'b', 'c', 'd', 'e', 'f']
    const key = Symbol('salvaged-param')
    const i = ctx.typeVars.size
    ctx.typeVars.set(key, "'" + (TV[i] || `t${i}`))
    return { kind: 'typeVar', name: ctx.typeVars.get(key) }
}

function isHighchartsSeriesOptionsName(name) {
    return /^Series[A-Z].*Options$/.test(name || '') || /^series[A-Z].*Options$/.test(name || '')
}

function isHighchartsSeriesOptionsNode(node) {
    return node && node.kind === 'typeRef' && isHighchartsSeriesOptionsName(String(node.to || '').replace(/\.t$/, ''))
}

/** Highcharts `Series*Options.data` is intentionally user payload: point objects may
 *  carry arbitrary application fields, and the series/tooltip/point graph already has a
 *  payload type variable for that data. Keep the array shape but make its element generic
 *  instead of forcing `JSON.t`, so typed point records can pass through unchanged. */
function highchartsSeriesDataNode(ctx) {
    if (ctx.highchartsSeriesDataVar) return { kind: 'typeVar', name: ctx.highchartsSeriesDataVar }
    const TV = ['a', 'b', 'c', 'd', 'e', 'f']
    if (ctx.typeVars) {
        const existing = new Set(ctx.typeVars.values())
        if (existing.has("'b")) {
            ctx.highchartsSeriesDataVar = "'b"
            return { kind: 'typeVar', name: ctx.highchartsSeriesDataVar }
        }
        const key = Symbol('highcharts-series-data')
        const i = ctx.typeVars.size
        ctx.typeVars.set(key, "'" + (TV[i] || `t${i}`))
        ctx.highchartsSeriesDataVar = ctx.typeVars.get(key)
        return { kind: 'typeVar', name: ctx.highchartsSeriesDataVar }
    }
    ctx.highchartsSeriesDataVar = "'a"
    return { kind: 'typeVar', name: ctx.highchartsSeriesDataVar }
}

function isHighchartsSeriesDataField(recordType, fieldName, fieldType, checker) {
    if (fieldName !== 'data') return false
    const recordName = typeName(recordType) || ''
    if (!isHighchartsSeriesOptionsName(recordName)) return false
    if (asArray(fieldType, checker) || checker.isTupleType?.(fieldType)) return true
    if (fieldType.isUnion && fieldType.isUnion()) {
        return fieldType.types
            .filter((t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)))
            .some((t) => asArray(t, checker) || checker.isTupleType?.(t))
    }
    return false
}

/** Salvage a callback whose RETURN is clean but whose PARAM(s) couldn't be modelled:
 *  replace each imperfect param with a fresh type variable, so the prop stays a usable
 *  typed callback (`('a, string) => unit`) instead of collapsing the WHOLE thing to a
 *  `string` placeholder. Sound because params flow library->consumer (the consumer
 *  RECEIVES the value; a hole they must annotate is honest). A clean return is REQUIRED —
 *  a faked return feeds wrong values INTO the library (gated, same rule as #41's @unboxed
 *  Fn members). (#30, probe I-1a) */
function salvageCallbackParams(node, ctx) {
    if (!node || node.kind !== 'callback' || !Array.isArray(node.params)) return node
    if (irHasImperfection(node.ret)) return node          // bad return -> leave the prop flagged
    if (!node.params.some(irHasImperfection)) return node  // nothing to salvage
    return {
        ...node,
        params: node.params.map((p) => (irHasImperfection(p) ? { ...freshTypeVar(ctx), optional: p.optional } : p)),
        note: 'a parameter type could not be modelled — received as a type variable; annotate at the call site',
    }
}

/** Walk an IR type tree for imperfection kinds (opaque/review/unknown/any) — the
 *  extract-side mirror of emit's `imperfection()`, used to gate @unboxed Fn members
 *  (flag-don't-fake: a fake inside a shared variant would render UNFLAGGED). */
function irHasImperfection(t) {
    if (!t || typeof t !== 'object') return false
    if (t.kind === 'opaque' || t.kind === 'review' || t.kind === 'unknown' || t.kind === 'any') return true
    for (const k of ['of', 'ret', 'arg', 'mapKey', 'mapVal', 'thisArg']) if (t[k] && irHasImperfection(t[k])) return true
    if (Array.isArray(t.params)) for (const p of t.params) if (irHasImperfection(p)) return true
    return false
}

const WEB_PLATFORM_TYPES = {
    Request: 'request', Response: 'response', Headers: 'headers',
    URL: 'url', URLSearchParams: 'urlSearchParams',
    AbortSignal: 'abortSignal', AbortController: 'abortController',
    Blob: 'blob', ReadableStream: 'readableStream', WritableStream: 'writableStream',
    WebSocket: 'webSocket',
    // webapi-OFF fallbacks only — with rescript-webapi installed these three map to the
    // full Webapi.* bindings instead (see the File/FileList/FormData ladder in classify). (#41)
    File: 'file', FileList: 'fileList', FormData: 'formData',
    // pass-through value (obtained from `range.getClientRects()` etc.) — needed so
    // VirtualElement's `getClientRects` return union stays clean. (#39)
    DOMRectList: 'domRectList',
}

/** True when the type's symbol is DECLARED in lib.dom/lib.webworker — so a package's OWN
 *  class named `Response`/`Request` is never hijacked into the WebTypes sink. */
function isWebPlatformDecl(type) {
    const sym = type.aliasSymbol || (type.getSymbol && type.getSymbol())
    const d = sym && sym.declarations && sym.declarations[0]
    const f = (d && d.getSourceFile && d.getSourceFile().fileName) || ''
    return /\/lib\.(dom|webworker)/.test(f)
}

/** A declaration from an EXTERNAL dependency (React types, Radix, csstype, styled-components,
 *  lib.*) — NOT the package being bound. Used to pick the FIRST-PARTY signature of a merged
 *  intersection property so its own optionality/type wins (`UnitInput.value: number | undefined`
 *  own vs `@types/react`'s `value?: string|…`). (#65 B1) */
function isVendorDecl(decl) {
    const f = (decl && decl.getSourceFile && decl.getSourceFile().fileName) || ''
    return /node_modules\/(@types|react|react-dom|@radix-ui|@floating-ui|csstype|styled-components|@emotion|@stitches)\b/.test(f) ||
        /\/lib\.(dom|es|scripthost|webworker)/.test(f)
}

/** Lazily register `WebTypes.<name>` in the shared registry (module mode only) and return
 *  its classRef. Only types actually referenced get emitted. */
function webSink(ctx, tsName) {
    const key = 'web:' + tsName
    let entry = ctx.shared.byKey.get(key)
    if (!entry) {
        const base = WEB_PLATFORM_TYPES[tsName]
        entry = seedSyntheticAnchor(
            { key, kind: 'nominal', name: uniqueName(base, ctx.shared), base, home: WEB_MODULE, deps: new Set() },
            `nominal|${WEB_MODULE}|web:${tsName}`,
        )
        ctx.shared.byKey.set(key, entry)
        ctx.shared.entries.push(entry)
    }
    return { kind: 'classRef', to: entry.name, home: WEB_MODULE }
}

/**
 * Map one resolved TypeScript type to an IR type node — the central decision
 * tree. Checks categories most-specific first (unknown, primitives, well-known
 * names, enum, array, Record, function, union, object) and recurses into
 * containers. `ctx` accumulates the named enum/record/@unboxed declarations the
 * type references, plus depth/cycle guards.
 *
 * @param {ts.Type} type
 * @param {{checker: ts.TypeChecker, decl: ts.Node, enums:any[], records:any[], unboxed:any[], visiting?:Set<number>}} ctx
 * @param {string} [propName]  owning prop name (used to name inline enums/unions)
 * @param {number} [depth]
 * @returns {object}  an IR type node, e.g. `{kind:'string'}` or `{kind:'typeRef', to:'size'}`
 */
/** Can `t` materialize past MAX_DEPTH within `budget` object-nesting levels WITHOUT unbounded
 *  registry growth? Leaves / already-registered links / containers / functions are bounded at any
 *  budget; a union is bounded iff every arm is; an object costs one budget level and is bounded iff
 *  every field is bounded at budget-1 (cycle-guarded via `seen`). Anything else → conservatively
 *  unbounded, so the caller truncates, keeping the unbounded Highcharts graph bounded. Gate for the
 *  named-bounded-record escape (recovers `XAxisLabelsOptions` and co.). (#115 item 1) */
/** The bare, untyped global `Function` (lib.es5) — `Object`-flagged, ZERO call signatures, symbol
 *  name `Function`, from a lib/@types declaration, carrying the `apply`/`call`/`bind` prototype. A
 *  TYPED function (`() => void`, a callback alias) has ≥1 call signature and never matches. It has no
 *  signature to model, but IS a callable runtime leaf → bound to the shared `JsFn` opaque module
 *  (`fromFnN`/`asFnN`) instead of a flagged `string`. The `isLibraryType` guard + prototype
 *  fingerprint keep a first-party `interface Function {}` from matching. (#120) */
function isBareFunction(type) {
    if (!type || !(type.flags & ts.TypeFlags.Object)) return false
    if (type.getCallSignatures?.().length) return false
    const sym = (type.getSymbol && type.getSymbol()) || type.symbol
    if (!sym || sym.getName?.() !== 'Function' || !isLibraryType(type)) return false
    const props = new Set((type.getProperties?.() || []).map((p) => p.getName()))
    return ['apply', 'call', 'bind'].every((n) => props.has(n))
}

/** Is the RECORD `type`'s subtree provably bounded (finite, non-cyclic) for a depth-0 heal rebuild?
 *  `boundedPastDepth(type, …)` can't answer this directly: `type` is the ghost's own registered entry,
 *  so it hits the "registered → link" short-circuit and returns `true` unconditionally. Instead recurse
 *  through the record's FIELDS with the record's id pre-seeded into the cycle guard. A field that links
 *  to an already-registered entry is zero-growth (safe, `true` via the same short-circuit); a field that
 *  the rebuild would REGISTER anew is not yet keyed, so it gets the real structural check — a finite
 *  token subtree passes, a cyclic/too-deep graph (Highcharts) trips the cycle/budget guard → `false`. */
function healFieldsBounded(type, ctx, checker, budget) {
    if (!type || type.id == null) return false
    const props = (type.getProperties && type.getProperties()) || []
    if (!props.length) return false
    const seen = new Set([type.id])
    return props.every((p) => {
        // `DeepPartial<>` yields SYNTHESIZED property symbols with no declaration node, so
        // `getTypeOfSymbolAtLocation` can't be used; `getTypeOfSymbol` reads a synthetic symbol's type
        // directly. (The object-branch of `boundedPastDepth` bails on such props, but this heal root is
        // exactly the DeepPartial-projected record, so it must resolve them.)
        const d = p.valueDeclaration || (p.declarations && p.declarations[0])
        let ft
        try { ft = checker.getNonNullableType(d ? checker.getTypeOfSymbolAtLocation(p, d) : checker.getTypeOfSymbol(p)) } catch { return false }
        return boundedPastDepth(ft, ctx, checker, budget - 1, seen)
    })
}

function boundedPastDepth(t, ctx, checker, budget, seen) {
    if (!t) return false
    const f = t.flags
    if (f & (ts.TypeFlags.String | ts.TypeFlags.Number | ts.TypeFlags.Boolean | ts.TypeFlags.BigInt |
        ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.BooleanLiteral |
        ts.TypeFlags.BigIntLiteral | ts.TypeFlags.Unknown | ts.TypeFlags.Any | ts.TypeFlags.Index |
        ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.EnumLike |
        ts.TypeFlags.NonPrimitive)) return true // the bare `object` keyword → a `JSON.t` leaf (#149)
    if (isCssType(t)) return true
    // Keyed like every other registry read, so this predicate cannot disagree with the lookup that
    // immediately follows it: under suppression the entry that will actually be linked is the `|np` one.
    // No demonstrated wrong type came out of the mismatch, but it is the same class as the order-dependence
    // bug just fixed — a raw `id:` read silently reaching the other reading of a type.
    //
    // SIDE EFFECT, accepted: under suppression this shortcut now DECLINES when the entry exists only under
    // the plain key, so a deep named record inside an ambiguous overload slot truncates to a flagged
    // `string` instead of linking. That widens the suppression past the literals it targets — safe
    // direction, zero benchmark impact, and it is not what the TYPE_MAPPING row describes. Kept because it
    // also closes the opposite hole: the raw read promised a free link while the keyed lookup that follows
    // then built a new entry anyway. (#189 r5)
    if (t.id != null && ctx.shared && ctx.shared.byKey.has(entryKey(ctx, t))) return true // registered → link
    if (checker.isArrayType?.(t) || checker.isTupleType?.(t)) return true
    if (t.getCallSignatures?.().length === 1 && !(t.getProperties?.().length)) return true
    if (isBareFunction(t)) return true // a bare `Function` → the fixed `JsFn` module: zero registry growth (#120)
    if (t.isUnion && t.isUnion()) return t.types.every((a) => boundedPastDepth(a, ctx, checker, budget, seen))
    if (f & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) {
        if (checker.getIndexInfoOfType?.(t, ts.IndexKind.String) && !(t.getProperties?.().length)) return true
        if (budget <= 0 || t.id == null || seen.has(t.id)) return false
        const props = t.getProperties?.() || []
        if (!props.length || t.getCallSignatures?.().length) return false
        seen.add(t.id)
        const ok = props.every((p) => {
            const d = p.valueDeclaration || (p.declarations && p.declarations[0])
            if (!d) return false
            let ft; try { ft = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(p, d)) } catch { return false }
            return boundedPastDepth(ft, ctx, checker, budget - 1, seen)
        })
        seen.delete(t.id)
        return ok
    }
    return false
}
/**
 * Can this string literal be a ReScript polyvar TAG that round-trips EXACTLY? A polyvar tag is not a
 * general string slot, and every rejection below is a compiler-verified wire-format or parse failure
 * rather than a style preference. Rejected values keep the flagged `string` mapping. (#189 review)
 *
 *  - CANONICAL DECIMAL INTEGER ("2", "0"): ReScript emits a JS NUMBER, `{v: #"2"}` -> `{v: 2}`, so a TS
 *    *string* literal would silently put a number on the wire. Only the canonical form coerces —
 *    verified that "01", "-1", "1.5", "1e3" and "0x1" all stay strings — hence `0 | [1-9]\d*` and not
 *    `\d+`, which needlessly dropped '007'.
 *  - `"` / `\` / CONTROL CHAR: a quoted tag is taken LITERALLY and does NOT unescape. `#"a\"b"` yields
 *    the 4-char `a\"b` and `#"C:\\Users"` yields two backslashes — wrong strings on the wire, unflagged.
 *    A `"` appears to be unrepresentable in a tag at all.
 *  - BARE `_`: `[#_]` parses in the TYPE position but `#_` is invalid in the VALUE position, so the type
 *    would be uninhabitable — nothing could construct it. (`_blank`, `__`, `_1` are all fine.)
 *
 * Verified safe and deliberately still narrowed: the empty string, spaces, `café`/`日本語`/emoji, `x-y`,
 * `2xl`, leading zeros, signs, decimals, exponent/hex forms, `true`/`false`/`null`, `Infinity`/`NaN`,
 * and every ReScript keyword (emit quotes all tags, so keywords are safe).
 * @param {string} v
 * @returns {boolean}
 */
function polyTagSafe(v) {
    if (/^(0|[1-9]\d*)$/.test(v)) return false // would emit a JS number, not a string
    if (/["\\]/.test(v)) return false // a quoted tag does not process escapes
    if (/[\u0000-\u001f\u007f]/.test(v)) return false // control chars, same reason
    if (v === '_') return false // uninhabitable: `#_` is invalid in the value position
    return true
}

const PAST_BOUND_CAP = 3 // deepest object nesting materialized past MAX_DEPTH

function classify(type, ctx, propName = '', depth = 0) {
    const { checker } = ctx
    const flags = type.flags

    // Branded primitive intersections are dependency-free runtime leaves. Handle
    // them before the depth/object paths so they can never become a fake record
    // (or a deep `string` fallback) merely because the checker exposes the marker.
    const branded = brandedPrimitiveNode(type, ctx, propName)
    if (branded) return branded

    // `void` / `undefined` IS ReScript's `unit` — its runtime value is literally `undefined`, the same
    // identity the views-module `none` constant already relies on. That mapping was applied in RETURN
    // position (`functionNode`) and for a zero-arg signature, but nowhere else — so the same type in
    // any OTHER position fell through to the salvage/opaque path and came out WORSE than the exact
    // answer sitting right here:
    //   · a callback PARAM (`(e: void) => number` — monaco's `IEvent<void>`, 25 fields on blend's
    //     editor surface) became a salvaged type VARIABLE, which also dragged a spurious `<'a>` onto
    //     the enclosing `type props` and every consumer annotation, for a param carrying no data;
    //   · a record FIELD declared exactly `undefined` (blend's `[CardVariant.CUSTOM]: undefined`
    //     token slots — 330 fields, the largest single ⚪ group) became a `string` placeholder, which
    //     is not merely loose but actively MISLEADING: it invites a consumer to pass a string where
    //     the library requires the ABSENCE of a value.
    // Placed with `brandedPrimitiveNode` ABOVE the depth/object paths for the reason stated there —
    // a dependency-free runtime leaf can never expand the registry, so the depth bound is irrelevant
    // to it and must not degrade it. That placement matters: 323 of blend's 330 cases are DEEP inside
    // the Highcharts graph, where the past-bound branch would otherwise answer first with `string`.
    // NB `null` is deliberately NOT included: ReScript distinguishes it from `undefined`, and it is
    // recovered separately as `Nullable.t` from the syntactic node. (#175)
    if (flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) return { kind: 'unit' }

    // The `(string & {})` / `(number & {})` OPEN-LITERAL idiom is JUST the primitive (no data). Reduce it
    // HERE — with `brandedPrimitiveNode` above, before the depth/object paths — so it can never be routed
    // to `recordNode` and mint a bogus `{ ...JsxDOM.domProps }` bag (`hasHtml` misfires on String's lib.es
    // prototype). Depth-invariant → every position (union arm, opaque-module union, record field, array
    // element) is covered at once. Branded primitives ran first, so a real marker is never swallowed. (#210)
    const openIdiom = openPrimitiveIdiom(type)
    if (openIdiom === 'string') return { kind: 'string' }
    if (openIdiom === 'float') return { kind: 'number', _float: true }

    // depth / cycle guards — complex library types resolve to deep self-referential object graphs;
    // beyond a few levels we emit opaque + flag (truncates UNBOUNDED NEW expansion).
    if (depth > MAX_DEPTH) {
        // Exception: a DIRECT self-reference — the field's type IS the record whose fields we're
        // building right now (`ctx.selfId`) — is a cycle to a known type (zero new expansion), so
        // resolve it even past the depth bound. Truncating a recursive self-ref like
        // `subMenu?: SingleSelectV2ItemType[]` to a silent `string` is a defect (it degraded
        // single-select while the shallower multi-select stayed recursive). Scoped to the IMMEDIATE
        // self type only — a deep back-ref to an ANCESTOR record still truncates, so the unbounded
        // Highcharts graph (whose deep records dangle `NavigatorOptions.t` / `Point.t`) stays
        // bounded. (#63 validation)
        if (type.id != null && type.id === ctx.selfId && ctx.shared) {
            const e = ctx.shared.byKey.get(entryKey(ctx, type))
            if (e && e.kind === 'record') return refTo(e)
        }
        // The self-ref exception, GENERALIZED (#98, #110): a reference to an already-REGISTERED
        // shared entry is a zero-expansion link — the entry exists (recordNode registers the name
        // BEFORE building fields, the same guarantee the below-bound visiting branch relies on),
        // so no new registry growth is possible. Covers both a COMPLETED shallow-site type
        // (Highcharts' `Point`, reached deep inside `TooltipOptions`) and an IN-PROGRESS ancestor
        // (`tooltip → options → tooltipOptions → formatter → tooltip: Tooltip`, #110 — the cycle
        // lands as `type rec`, exactly like below-bound back-refs). A type FIRST reached past the
        // bound was never registered, so the unbounded-graph bound still holds. RECORD entries
        // only (the selfId precedent): an opaque-module/views entry emits as a submodule whose
        // materialization is driven by below-bound references — linking one from past-depth
        // produced a `Module.t` reference to a file that never emitted (blend's
        // `ChartsPlotZigzagOptionsDataLabels.t`, benchmark compile break).
        // GENERIC records link too (#115): `chart<'b>.options` is `options<'b>`, an already-
        // registered generic record — the link lands in a `type rec chart<'b> = {… options?:
        // options<'b>} and options<'b>` group (the emitter already emits generic `type rec` groups,
        // e.g. `zAxisOptions<'b>`). The `syncRefTparams` post-pass (#110) re-syncs the ref's tparams
        // to the entry's converged set, so the `<'b>` threads correctly — the earlier non-generic
        // restriction predated that pass. Recovers `chart.options` / `chart.addSeries` return from a
        // loose `string`. In-progress ancestors still link ONLY from a past-depth FUNCTION signature
        // (ctx.pastDepthFn — the #110 shape); letting ordinary record FIELDS link in-progress
        // ancestors merged huge slabs into one `type rec` group with an unorderable record↔module
        // cycle. RECORD entries only (the selfId precedent): an opaque-module/views entry emits as a
        // submodule, and a past-depth `Module.t` link references a file that never emitted.
        if (type.id != null && ctx.shared) {
            const e = ctx.shared.byKey.get(entryKey(ctx, type))
            if (e && e.kind === 'record') return refTo(e)
        }
        // A FUNCTION reached past the bound classifies through its signature: the function node
        // itself cannot expand the registry — only its params/return can, and each of those either
        // links to an already-materialized record (above), resolves as a leaf (below), or truncates
        // flagged. Recovers deep `formatter?: TooltipFormatterCallbackFunction` as a real `@this`
        // callback instead of an opaque string. Guarded against SELF-recursive function types
        // (react-rating's `HF`, whose param references `HF`): past the bound the normal
        // ctx.visiting check never runs, so without this guard the re-entry loops forever — a
        // function id already on the visiting path (or anything past the hard cap) truncates to
        // the flagged opaque instead. (#98)
        if (type.getCallSignatures && depth <= MAX_DEPTH * 3 &&
            !(type.id != null && ctx.visiting && ctx.visiting.has(type.id))) {
            const dSigs = type.getCallSignatures()
            if (dSigs.length === 1 && !(type.getProperties && type.getProperties().length)) {
                if (type.id != null) (ctx.visiting || (ctx.visiting = new Set())).add(type.id)
                const prevPDF = ctx.pastDepthFn
                ctx.pastDepthFn = true // in-progress ancestors may link from this signature (#110)
                try { return functionNode(dSigs[0], ctx, propName, depth) }
                finally { ctx.pastDepthFn = prevPDF; if (type.id != null) ctx.visiting.delete(type.id) }
            }
        }
        // A bare `Function` past the bound is a callable runtime leaf → the shared `JsFn` module,
        // same as below the bound. MUST precede the named-bounded-record escape (which now sees
        // `Function` as bounded, #120) — else a past-depth `Function` would be sent to `recordNode`
        // and build a junk record from `apply`/`call`/`bind`. (#120)
        if (ctx.shared && isBareFunction(type)) {
            ctx.shared.usesJsFn = true
            return { kind: 'raw', res: 'JsFn.t', note: 'was `Function` — build with JsFn.fromFn0/1/2/3, read with JsFn.asFn0/1/2/3' }
        }
        // Zero-cost leaves resolve even past the bound — a primitive CANNOT expand the graph, so
        // truncating `enabled?: boolean` to an opaque `string` was pure loss. Without this, every
        // record first reached past MAX_DEPTH (Highcharts' `TooltipOptions`) emitted ALL its fields
        // as `string`, primitives included. A literal folds to its base primitive here: past the
        // bound the alternative was an opaque `string` anyway, so `number` for `1000` is strictly
        // more faithful. (#98)
        if (flags & (ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return { kind: 'raw', res: 'JSON.t' } // `unknown`/bare `object` (#149)
        if (flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) return { kind: 'string' }
        if (flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) return { kind: 'number' }
        if (flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return { kind: 'boolean' }
        if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return { kind: 'bigint' }
        if (flags & ts.TypeFlags.Index) return { kind: 'string' }
        if (isCssType(type)) return { kind: 'string' }
        // CONTAINERS keep their certain shape past the bound — the wrapper is a runtime fact
        // (an array / a plain object), only the ELEMENT may be unmodellable. An element that
        // links/resolves keeps its real type; an imperfect one becomes the honest opaque payload
        // `JSON.t` (the same mapping `unknown` gets), NOT a fake `string`. Unblocks Highcharts'
        // `series*Options.data: (number | PointOptionsObject | […])[]` (→ `array<JSON.t>`) and
        // `custom?: Dictionary<any>` (→ `Dict.t<JSON.t>`) — both previously collapsed to a `string`
        // that can never carry the value, forcing an %identity in every consumer. (#111 downstream)
        if (checker.isArrayType?.(type) || checker.isTupleType?.(type)) {
            const els = checker.getTypeArguments(type) || []
            const nodes = els.map((el) => classify(el, ctx, propName, depth + 1))
            // a tuple keeps a typed element only when every element agrees (`[x, y]` → array<float>)
            const uniq = new Set(nodes.map((n) => JSON.stringify(n)))
            const of = nodes.length && uniq.size === 1 && !irHasImperfection(nodes[0])
                ? nodes[0] : { kind: 'raw', res: 'JSON.t' }
            return { kind: 'array', of }
        }
        {
            // String index (`{ [k: string]: V }`) -> `Dict.t<V>`. A NUMERIC index (`{ [n: number]: V }`,
            // #109.6) is the same at runtime — JS object keys are always strings — so it maps to
            // `Dict.t<V>` too, instead of collapsing to an opaque `JSON.t`.
            const si = checker.getIndexInfoOfType?.(type, ts.IndexKind.String) || checker.getIndexInfoOfType?.(type, ts.IndexKind.Number)
            if (si && si.type && !(type.getProperties && type.getProperties().length)) {
                const of = classify(si.type, ctx, propName, depth + 1)
                return { kind: 'dict', of: irHasImperfection(of) ? { kind: 'raw', res: 'JSON.t' } : of }
            }
        }
        // A past-bound UNION whose every arm is bounded is SPLIT, not truncated wholesale: a union
        // type's `getProperties()` is empty, so without this the guard returned opaque before
        // `unionNode` saw the arms — `PlotXrangeDataLabelsOptions | […][]` (dataLabels) collapsed to
        // `string` instead of `@unboxed One(a) | Many(array<a>)`. Routing to `unionNode` lets the
        // object arm materialize via the bounded-record / memberOf escapes. (#115 item 1)
        if ((flags & ts.TypeFlags.Union) && ctx.shared && (ctx.pastBoundBudget ?? PAST_BOUND_CAP) > 0 &&
            type.types.every((a) => boundedPastDepth(checker.getNonNullableType(a), ctx, checker, PAST_BOUND_CAP, new Set()))) {
            return unionNode(type, ctx, propName, depth)
        }
        // A provably-BOUNDED record materializes past the bound instead of truncating to `string` —
        // recovers deep option records first reached past MAX_DEPTH (Highcharts' `XAxisLabelsOptions`;
        // `yAxisLabelsOptions` already resolved shallowly). Also recovers blend's token configs, which
        // a homomorphic mapped type (`DeepPartial<ComponentTokenType>`) reaches deep AND renames to an
        // ANONYMOUS `{…}` — the original name is stripped, so a name-only gate left ~185 of them as
        // `string` ghosts (#205). Anonymous is safe now: names are path-scoped (`<home><Path>Config`,
        // #90/#63), not an order-churny global `…Config2/3` counter, so the same shape gets one stable
        // name. The budget-capped, cycle-guarded `boundedPastDepth` gate keeps the unbounded (cyclic)
        // graph truncated; `pastBoundBudget` blocks chaining so each escape adds a bounded subtree.
        if (ctx.shared && type.id != null && type.getProperties?.().length &&
            !type.getCallSignatures().length && !checker.getIndexInfoOfType?.(type, ts.IndexKind.String)) {
            const budget = ctx.pastBoundBudget ?? PAST_BOUND_CAP
            if (budget > 0 && boundedPastDepth(type, ctx, checker, budget, new Set())) {
                const prev = ctx.pastBoundBudget ?? PAST_BOUND_CAP
                ctx.pastBoundBudget = prev - 1
                try { return recordNode(type, ctx, propName, MAX_DEPTH, typeName(type)) }
                finally { ctx.pastBoundBudget = prev }
            }
        }
        // A named object truncated here past the bound MIGHT get registered later by a shallower
        // site (Highcharts' `seriesEventsOptionsObject`: 119 series link it, but ~118 reached it
        // past-depth BEFORE it first materialized → `string`). Stamp its type.id so the
        // `relinkRegistered` post-pass can re-resolve it to the now-registered record — a
        // zero-expansion link, order-independent. (#120)
        if (type.id != null && type.getProperties?.().length && !type.getCallSignatures().length) {
            // `relinkNp` records WHICH reading of the type this node was truncated under, because
            // `relinkRegistered` runs post-traversal with no ctx and would otherwise relink a
            // suppression-built node to the un-suppressed entry, defeating the suppression on that path.
            return { kind: 'opaque', text: checker.typeToString(type), relinkId: type.id, ...(ctx.noPolyTag ? { relinkNp: true } : {}), ...(ctx.resolveBound ? { relinkRb: true } : {}) }
        }
        return { kind: 'opaque', text: checker.typeToString(type) }
    }
    if (type.id != null) {
        if (!ctx.visiting) ctx.visiting = new Set()
        if (ctx.visiting.has(type.id)) {
            // A back-reference into a record we're still building (e.g. MenuItemType's
            // `subMenu?: MenuItemType[]`): resolve to that record's typeRef instead of a
            // lossy `opaque`/string. The name was registered early in recordNode.
            if (ctx.shared) {
                const e = ctx.shared.byKey.get(entryKey(ctx, type))
                if (e) return refTo(e)
            }
            const nm = typeName(type)
            const k = nm && lower(nm)
            if (k && ctx.seenRecords.has(k)) return { kind: 'typeRef', to: k }
            return { kind: 'opaque', text: checker.typeToString(type) }
        }
    }

    // `unknown` -> `JSON.t`: an opaque value the consumer builds/decodes. This is the
    // honest mapping for a genuinely-unknown value (a callback-supplied id, an opaque
    // filter) — unlike a type variable, which would be unsound in callback position.
    // The bare `object` KEYWORD (`ts.TypeFlags.NonPrimitive` — "any non-primitive", no shape)
    // is the same honest opaque value, so it maps to `JSON.t` too (was a flagged `string`). (#149)
    if (flags & (ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)) return { kind: 'raw', res: 'JSON.t' }
    // Prop-position `any` -> an implicit component generic, the same treatment an
    // EXPLICIT generic already gets (`SliderRoot<Value>` -> 'a). Keyed by the alias that
    // carried it (`AccordionValue = (any | null)[]`) so `value`/`defaultValue`/
    // `onValueChange` over one alias unify on ONE variable; a bare `any` gets a fresh var
    // per occurrence. Exactly as sound as the upstream `any`, strictly better than a
    // string placeholder that silently does nothing. Inside SHARED record fields it stays
    // a flagged defect (a shared type can't be component-generic). (#31, probe I-2)
    if (flags & ts.TypeFlags.Any) {
        // ERROR-any (#107): the checker's error type (intrinsicName 'error' — or its sibling
        // 'unresolved', used by some unresolvable-reference paths) means the TYPE REFERENCE
        // ITSELF DOES NOT RESOLVE — a broken import in the package's .d.ts (blend's `ThemeType`
        // through the shadowed `../tokens` path), NOT an author-written `any`. The
        // implicit-generic salvage below would turn it into a silent `'a` (ThemeProvider's
        // `~foundationTokens: 'a=?`, defects=0) — a contract violation twice over: `'a` is
        // reserved for genuine round-trip generics, and nothing may degrade unflagged. Emit a
        // marked placeholder instead; the report's declText names the failing reference.
        if (type.intrinsicName === 'error' || type.intrinsicName === 'unresolved') return { kind: 'any', unresolved: true }
        // A record-field `any` normally stays a flagged defect (#31) — a shared record
        // can't carry a per-component var, and a generic record referenced as a callback
        // param inside a shared `className`/`style` @unboxed doesn't thread its `<'a>`
        // (compile break). BUT for an ARRAY-ELEMENT record at a produce position (`items:
        // {value: any}[]`, round-tripping with `itemToStringValue`) the var threads cleanly
        // through `array<item<'a>>` -> the union -> the component (proven; refTo copies
        // tparams, collectTypeVars/collectVarNames surface them). Narrowly scoped to exactly
        // that case so state records consumed by className/style stay as-is. (#50)
        const fieldVarOk = ctx.inRecordField && ctx.inArrayElem && ctx.produced !== false
        if (ctx.typeVars && (!ctx.inRecordField || fieldVarOk)) {
            const TV = ['a', 'b', 'c', 'd', 'e', 'f']
            const key = ctx.lastAnyAlias || Symbol('bare-any')
            if (!ctx.typeVars.has(key)) {
                const i = ctx.typeVars.size
                ctx.typeVars.set(key, "'" + (TV[i] || `t${i}`))
            }
            return { kind: 'typeVar', name: ctx.typeVars.get(key) }
        }
        return { kind: 'any' }
    }

    // A generic type parameter `T` -> the ReScript type variable it was mapped to ('a).
    // An unmapped param (e.g. from a nested generic not on the component signature) is
    // flagged rather than silently widened.
    if (flags & ts.TypeFlags.TypeParameter) {
        const tv = ctx.typeVars && ctx.typeVars.get(type.symbol)
        if (tv) return { kind: 'typeVar', name: tv }
        // #192: an unmapped constrained param resolves to its declared BOUND — the promise the library
        // makes about `T` (`T extends string` -> `string`; hono's `U extends ContentfulStatusCode` ->
        // the union, now the readable `CommonTypes.contentfulStatusCode` since #190 fixed the naming
        // blocker that deferred this). This is the FALLBACK: a registered param returns its type
        // variable above and the demote pass decides its fate — only a param that reached classify
        // unmapped (a bound that itself mentions a param, or a path with no registration) lands here.
        // Unbounded -> flagged, unchanged. The `constraint !== type` guard avoids a degenerate
        // self-bound loop; classify's depth guards cover deeper recursion.
        const constraint = type.getConstraint && type.getConstraint()
        if (constraint && constraint !== type) return classify(constraint, ctx, propName, depth)
        return { kind: 'unknown' }
    }

    // primitives
    if (flags & ts.TypeFlags.String) return { kind: 'string' }
    if (flags & ts.TypeFlags.Number) return { kind: 'number' }
    // A fresh string/number LITERAL widens to its runtime primitive — but ONLY for a const-value
    // binding (`ctx.constValue`: `DEFAULT_AVATAR_ALT = "Avatar"` → string), and NEVER for an enum
    // member. TS sets `StringLiteral`/`NumberLiteral` ALSO on `Size.Sm`/`Mode.A`, so without the
    // `EnumLike` guard a prop/const typed as a specific enum member would silently drop to
    // `string`/`float` instead of keeping its enum. Scoping to const also preserves the
    // `⚪ loose — was "x"` discriminant/brand flag in prop/record contexts (a bare `"line"` isn't
    // enum-like, so it stays flagged, not silently widened). (#108)
    if (ctx.constValue && (flags & ts.TypeFlags.StringLiteral) && !(flags & ts.TypeFlags.EnumLike)) return { kind: 'string' }
    if (ctx.constValue && (flags & ts.TypeFlags.NumberLiteral) && !(flags & ts.TypeFlags.EnumLike)) return { kind: 'number' }
    if (flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return { kind: 'boolean' }
    // `bigint` is a first-class ReScript 12 type (`Stdlib_BigInt`, `123n` literals). A bigint
    // LITERAL (`123n`) folds into the `bigint` type — ReScript has no `@as` for bigint literals.
    if (flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return { kind: 'bigint' }
    // `keyof T` (an index type, incl. over a generic param) — a key is a string at runtime. Mapping it
    // to `string` keeps an array faithful: `(keyof T)[]` → `array<string>` (without this it classified
    // opaque, and the whole prop collapsed to a flat `string`). (#79)
    if (flags & ts.TypeFlags.Index) return { kind: 'string' }

    // CSS property values (csstype) are correctly `string`, not a loose fallback.
    if (isCssType(type)) return { kind: 'string' }

    const name = typeName(type)
    // React's "all DOM attributes of an element" wrappers — `ComponentProps<'div'>` (resolves to
    // `DetailedHTMLProps<HTMLAttributes<…>, …>`) and `ComponentPropsWith(out)Ref` — are exactly the
    // DOM-attribute bag `JsxDOM.domProps` already models. Map them so a prop typed
    // `React.ComponentProps<'div'>` is `JsxDOM.domProps`, not a flagged `string`. (#79)
    // (`HTMLProps` is deliberately NOT included — base-ui uses it for render-prop params already modelled
    // as a record; mapping it here would churn ~180 files beyond this fix's scope.)
    if (name && /^(DetailedHTMLProps|ComponentProps|ComponentPropsWithRef|ComponentPropsWithoutRef)$/.test(name)) {
        return { kind: 'raw', res: 'JsxDOM.domProps' }
    }
    // Remember the most recent ALIAS on the way down, so an `any` leaf deep inside it
    // (`AccordionValue = (any | null)[]` -> array -> union -> any) can key its implicit
    // type variable by the alias that carried it. (#31)
    if (type.aliasSymbol) ctx.lastAnyAlias = type.aliasSymbol

    // A reference to an exported CLASS instance -> its abstract type in the `InstanceTypes`
    // sink (M2). The class currently being built renders as bare `t` (its module's local
    // alias); any other class as `InstanceTypes.<name>`. Gated on ctx.classTypes, so the
    // component/function paths are unaffected.
    if (ctx.classTypes && type.symbol && ctx.classTypes.has(type.symbol)) {
        const cn = ctx.classTypes.get(type.symbol)
        const sink = (ctx.classSink && ctx.classSink.get(cn)) || lower(cn)
        return { kind: 'classRef', to: sink, home: INSTANCE_MODULE, self: cn === ctx.currentClass }
    }

    // `typeof import("highcharts")` / `typeof SomeNamespace` — a MODULE OBJECT in value position
    // (highcharts-react's `highcharts?: typeof Highcharts` prop). Its hundreds of members are
    // useless to model structurally, but the value must be PASSABLE: an abstract nominal type in
    // the InstanceTypes sink lets the consumer thread the module object through untouched (they
    // hold it via their own import binding). Was: opaque → loose `string`, which can never carry
    // the module object, forcing an %identity cast downstream. (#98)
    if (ctx.shared && type.symbol && (type.symbol.flags & ts.SymbolFlags.ValueModule)) {
        const raw = type.symbol.getName().replace(/^"|"$/g, '')
        const last = raw.split(/[\\/]/).pop().replace(/\.d\.(m|c)?ts$|\.(m|c)?ts$/, '') || 'module'
        const key = 'module:' + raw
        let entry = ctx.shared.byKey.get(key)
        if (!entry) {
            const base = lower(pascal(last)) + 'Module'
            const source = stableDeclPath(declFileOf(type) || ctx.sourceFile, ctx.shared)
            entry = seedSyntheticAnchor(
                { key, kind: 'nominal', name: uniqueName(base, ctx.shared), base, home: INSTANCE_MODULE, deps: new Set() },
                `nominal|${INSTANCE_MODULE}|module:${source}:${last}`,
            )
            ctx.shared.byKey.set(key, entry)
            ctx.shared.entries.push(entry)
        }
        return { kind: 'classRef', to: entry.name, home: INSTANCE_MODULE }
    }

    // JS built-in containers -> precise ReScript stdlib types (`Map.t` / `Set.t`). Detected by
    // the RESOLVED symbol name, so a first-party alias (`type EventHandlerMap = Map<…>`) is
    // caught too. MUST precede the object/record branch: a Map/Set's methods are all
    // lib-inherited, which would otherwise misfire the domProps-spread heuristic and emit a
    // nonsensical (and unflagged) `{...JsxDOM.domProps}` record.
    const builtin = (type.getSymbol && type.getSymbol() && type.getSymbol().getName()) || ''
    if (/^(Map|WeakMap|ReadonlyMap|Set|WeakSet|ReadonlySet)$/.test(builtin)) {
        const args = (checker.getTypeArguments && checker.getTypeArguments(type)) || type.aliasTypeArguments || []
        const cl = (i, fb) => (args[i] ? classify(args[i], ctx, propName, depth + 1) : { kind: 'opaque', text: fb })
        return /Set$/.test(builtin)
            ? { kind: 'set', of: cl(0, 'value') }
            : { kind: 'map', mapKey: cl(0, 'key'), mapVal: cl(1, 'value') }
    }

    // well-known named types
    if (name === 'Date') return { kind: 'date' }
    if (name === 'ReactNode' || name === 'ReactElement' || name === 'ReactNode[]')
        return { kind: 'reactElement' }
    if (name === 'CSSProperties') return { kind: 'style' }
    if (name && REF_NAMES.test(name)) {
        // Read the ref's element type arg: `React.Ref<HTMLInputElement>` ->
        // `React.ref<Nullable.t<Dom.htmlInputElement>>` (specificity), handling a
        // `HTMLElement | null` arg by stripping null. Falls back to the generic ref when
        // the arg isn't a concrete element. (#34, probe I-8)
        const arg = ((checker.getTypeArguments && checker.getTypeArguments(type)) || type.aliasTypeArguments || [])[0]
        const argParts = arg && arg.isUnion?.() ? arg.types : [arg]
        const elemPart = (argParts || []).find((t) => { const n = t && typeName(t); return n && /Element$/.test(n) && /^(HTML|SVG)/.test(n) })
        const en = elemPart && typeName(elemPart)
        if (en && DOM_ELEMENT_BY_LOWER.has(en.toLowerCase())) {
            // In component-PROP position (depth 0) the consumer must CREATE the ref, and ReScript
            // JSX can only produce the generic `React.ref<Nullable.t<Dom.element>>`
            // (`ReactDOM.Ref.domRef`) — an element-specific ref prop is unconstructable without an
            // %identity widening, in every single consumer (#98). Reads of the node don't need the
            // specific element type, so the generic domRef is the USABLE faithful form there.
            // Nested positions (record fields, callback params — the read side) keep specificity.
            if (depth === 0 && !ctx.inRecordField) return { kind: 'domRef' }
            return { kind: 'raw', res: `React.ref<Nullable.t<${domElementType(en)}>>` }
        }
        // An IMPERATIVE-HANDLE ref — `Ref<HighchartsReactRefObject>`, a forwardRef +
        // useImperativeHandle surface. The generic domRef would type the ref's payload as a DOM
        // element, which the handle is not: classify the handle type and keep it —
        // `React.ref<Nullable.t<highchartsReactRefObject>>` (the consumer creates it with
        // `React.useRef(Nullable.null)` and reads the typed handle back). Falls back to the
        // generic domRef when the handle can't be modelled cleanly. (#98 ~ref follow-up)
        const handle = (argParts || []).find((t) => t && (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)))
        if (handle && !typeName(handle)?.match(/Element$/)) {
            const node = classify(handle, ctx, propName, depth + 1)
            if (!irHasImperfection(node)) return { kind: 'reactRef', of: node }
        }
        return { kind: 'domRef' }
    }
    // Specific DOM elements -> Dom.htmlDivElement etc. (built-in, no dep);
    // generic Element/Node -> Dom.element/Dom.node.
    if (name && /Element$/.test(name) && /^(HTML|SVG|Dom)/.test(name))
        return { kind: 'raw', res: domElementType(name) }
    if (name === 'Element') return { kind: 'domElement' }
    if (name === 'Node') return { kind: 'raw', res: 'Dom.node' }
    // lib-declaration guarded (isLibraryType) so a package's OWN type named ShadowRoot/
    // LocalesArgument is never silently hijacked into the stdlib mapping. (#39 review)
    if (name === 'ShadowRoot' && isLibraryType(type)) return { kind: 'raw', res: 'Dom.shadowRoot' } // base-ui `container`

    // `Intl.LocalesArgument` (string | Intl.Locale | readonly array) -> `string` with a
    // ⓘ note — a BCP-47 tag ("en-US") is the 99% case; `Intl.Locale` objects aren't
    // modelled. Beats an unexplained review flag on every Meter/NumberField. (#39)
    if (name === 'LocalesArgument' && isLibraryType(type)) return { kind: 'string', note: 'Intl.LocalesArgument — pass a BCP-47 tag ("en-US"); Intl.Locale objects not modelled' }

    // File / FileList / FormData — most-specific-type ladder (#41):
    //   webapi installed -> the FULL ecosystem binding (Webapi.File.t — methods and all);
    //   webapi absent, module mode -> OUR abstract WebTypes sink type (holdable/passable,
    //     honest — previously a flagged opaque that degraded into an UNFLAGGED `string`
    //     inside shared @unboxed unions, e.g. formAction's `Fn(string => 'a)` fake);
    //   single-file mode -> today's flagged opaque (can't emit a second file).
    if (name === 'File') return ctx.webapi ? { kind: 'raw', res: 'Webapi.File.t' } : (ctx.shared ? webSink(ctx, 'File') : { kind: 'opaque', text: 'File' })
    if (name === 'FileList') return ctx.webapi ? { kind: 'raw', res: 'Webapi.FileList.t' } : (ctx.shared ? webSink(ctx, 'FileList') : { kind: 'opaque', text: 'FileList' })
    if (name === 'FormData') return ctx.webapi ? { kind: 'raw', res: 'Webapi.FormData.t' } : (ctx.shared ? webSink(ctx, 'FormData') : { kind: 'opaque', text: 'FormData' })

    // The global `Error` class (lib.es*) -> ReScript stdlib `Error.t`, so an `(e: Error) => void`
    // callback types its param faithfully instead of degrading to a bare/unflagged `string` (in a
    // shared record the param can't salvage to a component type variable). Guarded on a lib.es
    // declaration so a package's OWN `Error` interface is unaffected. (#63 validation)
    if (name === 'Error') {
        const esym = type.aliasSymbol || (type.getSymbol && type.getSymbol())
        const ef = (esym && esym.declarations && esym.declarations[0] && esym.declarations[0].getSourceFile().fileName) || ''
        if (/\/lib\.es/.test(ef)) return { kind: 'raw', res: 'JsError.t' }
    }

    // Web-platform classes (Request, Response, Headers, URL, …) -> abstract types in the
    // dependency-free `WebTypes` sink (module mode only — it's a second output file).
    // lib.dom-declaration guarded, so a package's own `Response` class is unaffected.
    // Single-file mode keeps the flagged fallback below. (#24)
    if (name && ctx.shared && Object.prototype.hasOwnProperty.call(WEB_PLATFORM_TYPES, name) && isWebPlatformDecl(type)) {
        return webSink(ctx, name)
    }

    // A solo DOM event type (`event: FocusEvent`, or distributed per-member event fields)
    // -> `Dom.event`, the built-in supertype. Same rationale as the all-event-union
    // collapse in unionNode — without this, a lib.dom event object hits the library gate
    // and the field goes opaque, poisoning its record (probe I-1/I-6). (#30)
    if (name && /Event$/.test(name) && isWebPlatformDecl(type)) return { kind: 'raw', res: 'Dom.event' }

    // A React synthetic event TYPE in ANY position (param / return / field), not only an `on*`
    // handler prop — e.g. `createStubAnchorClickEvent(): React.MouseEvent<…>` -> `ReactEvent.Mouse.t`.
    // The REACT_EVENTS map was previously consulted only in the handler paths (sigToMembers /
    // functionNode), so a bare event type elsewhere went opaque -> `string`. Gated to React's
    // @types/react declarations: a DOM `MouseEvent` is lib.dom and already became `Dom.event` above,
    // so `!isWebPlatformDecl` leaves it untouched (never hijacks the native event). (#83)
    if (name && Object.prototype.hasOwnProperty.call(REACT_EVENTS, name) && isLibraryType(type) && !isWebPlatformDecl(type))
        return { kind: 'event', res: REACT_EVENTS[name] }

    // `Promise<T>` -> `promise<t>` (ReScript built-in). Handled here so async APIs
    // (`json(): Promise<unknown>`, `arrayBuffer(): Promise<ArrayBuffer>`) type as real
    // promises instead of falling to the library-object gate; an unresolvable `T` still
    // flags the whole prop via the imperfection walker. (#24)
    if (name === 'Promise') {
        const arg = ((checker.getTypeArguments && checker.getTypeArguments(type)) || type.aliasTypeArguments || [])[0]
        if (arg && (arg.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))) return { kind: 'promise', of: { kind: 'unit' } }
        return { kind: 'promise', of: arg ? classify(arg, ctx, propName, depth + 1) : { kind: 'unknown', text: 'Promise' } }
    }

    // React `*EventHandler` alias (e.g. InputEventHandler<T>) -> a typed callback.
    // Handled here because these often expose no call signature to fall through to.
    // Uses `params` (not `arg`) so emit's callback renderer picks it up — an `arg`
    // here renders as `unit => unit` (the event payload is silently dropped).
    if (name && Object.prototype.hasOwnProperty.call(EVENT_HANDLERS, name)) {
        return { kind: 'callback', params: [{ kind: 'event', res: EVENT_HANDLERS[name] }], ret: { kind: 'unit' } }
    }

    // A component-VALUED prop (`ComponentType<P>`, `FC<P>`, `FunctionComponent<P>`,
    // `ComponentClass<P>`) -> `React.component<p>`, where `p` is the bound props record.
    // Only used when the props argument classifies cleanly; otherwise we fall through.
    if (name && /^(ComponentType|ComponentClass|FunctionComponent|FC)$/.test(name)) {
        const pArg = (type.aliasTypeArguments || checker.getTypeArguments?.(type) || [])[0]
        const props = pArg ? classify(pArg, ctx, propName, depth + 1) : null
        if (props && !['opaque', 'review', 'unknown', 'any'].includes(props.kind)) {
            return { kind: 'reactComponent', of: props }
        }
    }

    // `ReactNode & (string | number)` etc. — a children-style intersection. The
    // `& ReactNode` is noise the component wrapper adds; treat the whole thing as
    // `React.element` (which already covers strings/numbers as renderable nodes).
    if ((flags & ts.TypeFlags.Intersection) &&
        (type.types || []).some((p) => /ReactElement|ReactNode/.test(typeName(p) || ''))) {
        return { kind: 'reactElement' }
    }

    // An intersection of ARRAY types — `SelectDrawerItem[] & Array<SelectDrawerItem & {nestedItems}>`
    // (TS distributes a `& { items: X[] }` override over a base `items: Y[]`). `isArrayType` is
    // FALSE for the intersection, so without this it fell to recordNode and built a bogus record
    // from the array's lib.es prototype methods (all inherited -> `{...JsxDOM.domProps}`, array
    // wrapper lost — NestedSelectDrawer's `items`). Treat it as an array whose element is the
    // intersected element type (TS's number-index type of the array intersection). (#63 review)
    if ((flags & ts.TypeFlags.Intersection) && (type.types || []).length &&
        type.types.every((p) => checker.isArrayType?.(p))) {
        const elem = checker.getIndexTypeOfType(type, ts.IndexKind.Number)
        if (elem) {
            const prevAE = ctx.inArrayElem; ctx.inArrayElem = true
            const of = classify(elem, ctx, propName, depth + 1)
            ctx.inArrayElem = prevAE
            return { kind: 'array', of }
        }
    }

    // enum (real TS enum used as a type)
    if (flags & ts.TypeFlags.EnumLike) {
        return enumNode(type, ctx, propName)
    }

    // Fixed-arity tuple `[number, number]` -> ReScript tuple `(float, float)`. Only a plain
    // fixed tuple of ≥2 elements: ReScript tuples can't express a variadic/rest tuple
    // (`[number, ...string[]]`) or an optional element (`[number, number?]`) — those stay the
    // flagged fallback. A 1-tuple (`[T]` / `[T?]`) has no ReScript tuple form either, but it IS
    // faithfully an `array<T>` (a 0-or-1 sequence — `getItemSlots(): [ReactNode?]` →
    // `array<React.element>`), so map it there instead of collapsing the whole thing to `string`.
    // Elements go in `params` so every type-tree walker traverses them for free. (#65 B5, #83)
    if (checker.isTupleType?.(type)) {
        const tref = type.target || type
        const variadic = (tref.elementFlags || []).some((f) => f & (ts.ElementFlags.Rest | ts.ElementFlags.Variadic | ts.ElementFlags.Optional))
        const elems = checker.getTypeArguments(type) || []
        const classifyElems = () => {
            const prevAE = ctx.inArrayElem; ctx.inArrayElem = true
            const nodes = elems.map((e) => classify(e, ctx, propName, depth + 1))
            ctx.inArrayElem = prevAE
            return nodes
        }
        if (ctx.constValue && tref.readonly && elems.length) {
            const nodes = classifyElems()
            const first = nodes[0]
            if (first && !irHasImperfection(first) && nodes.every((n) => n && !irHasImperfection(n) && typeSig(n) === typeSig(first))) {
                return { kind: 'array', of: first }
            }
        }
        if (elems.length === 1) {
            const prevAE = ctx.inArrayElem; ctx.inArrayElem = true
            const of = classify(elems[0], ctx, propName, depth + 1)
            ctx.inArrayElem = prevAE
            return { kind: 'array', of }
        }
        if (!variadic && elems.length >= 2) {
            const prevAE = ctx.inArrayElem; ctx.inArrayElem = true
            const params = elems.map((e) => classify(e, ctx, propName, depth + 1))
            ctx.inArrayElem = prevAE
            return { kind: 'tuple', params }
        }
    }

    // #109.2: a PURE `interface X extends Array<T> {}` (classnames' `ArgumentArray`, Highcharts'
    // `AxisTickPositionsArray`) IS an array, not a record. `isArrayType` is FALSE for the interface
    // itself, so it fell to `recordNode` which built a bogus record from the Array prototype methods
    // (`{ ...JsxDOM.domProps }`, shape lost). Follow the base to the Array element type. Gated on the
    // interface adding NO OWN members: a HYBRID (`TimeTicksInfoObject extends Array<number> { higherRanks;
    // totalRange }`) can't be both an array and a record in ReScript, so it keeps the record of its own
    // fields (dropping array-indexing) rather than dropping the fields.
    if ((flags & ts.TypeFlags.Object) && type.isClassOrInterface?.() && !checker.isArrayType?.(type)) {
        // Match a genuine `Array<T>` base (isArrayType) OR a `ReadonlyArray<T>` one — `isArrayType` is
        // FALSE for ReadonlyArray, so catch it by symbol name + the library guard (else a first-party
        // `ReadonlyArray` couldn't reach here anyway). Both flatten to `array<T>`. (#144)
        const arrBase = (checker.getBaseTypes?.(type) || []).find((b) =>
            checker.isArrayType?.(b) || (b.getSymbol?.()?.getName?.() === 'ReadonlyArray' && isLibraryType(b)))
        // "No own members" is measured against the resolved property SET, not the first declaration's
        // syntax — so DECLARATION MERGING (`interface M extends Array<T> {}` + `interface M { extra }`)
        // is handled: `extra` is in `getProperties()` (which merges all declarations) but not in the
        // Array base, so the delta is non-empty and M keeps its record (no silent field drop). (#109.2 rev)
        const baseProps = arrBase && new Set((arrBase.getProperties?.() || []).map((p) => p.getName()))
        const ownProps = arrBase && (type.getProperties?.() || []).filter((p) => !baseProps.has(p.getName()))
        const elem = arrBase && ownProps.length === 0 && (checker.getTypeArguments?.(arrBase) || [])[0]
        if (elem) return { kind: 'array', of: classify(elem, ctx, propName, depth + 1) }
    }

    // arrays
    if (checker.isArrayType?.(type)) {
        const elem = checker.getTypeArguments(type)[0]
        // A single array of a MIXED union — `(DateRangePreset | CustomPresetConfig |
        // CustomPresetDefinition)[]` (DateRangePicker's `PresetsConfig` after the lib collapsed its
        // `A[] | B[] | … | (A|B|C)[]` to just the general arm). Its element is multiple object/record
        // shapes that can't be `@unboxed`-discriminated, so bind it as the same opaque-module-views as
        // the union-of-arrays form — `opaqueUnion` directly on the distinct element members. Done HERE
        // (not via `unionNode`'s isStructured-gated path) because the record arms are `type X = {…}`
        // aliases of object literals (`__type` symbol), which that gate rejects → `string`. Named after
        // the array's alias so `(A|B|C)[]` and `A[]|…|(A|B|C)[]` yield the SAME binding (no churn). (#65 ↩)
        if (elem && elem.isUnion && elem.isUnion()) {
            const members = unionMembers(checker, elem)
            const objArms = members.filter((m) => asArray(m, checker) || checker.isTupleType?.(m) ||
                ((m.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) && m.getProperties && m.getProperties().length))
            // A DISCRIMINATED element union gets the `@tag` variant instead of the views module (#167/#169).
            // Strictly stronger: the views module preserves per-arm requiredness, but READING one is an
            // unchecked `%identity` cast — the consumer must already know which arm they hold, and calling
            // the wrong `as*` is undefined behaviour with no runtime check. A `@tag` variant is
            // exhaustively matchable and the compiler verifies the arm (blend's `MenuV2FlatRow`, tagged
            // `type: label | separator | item`). Same gates as everywhere else, so anything that can't
            // carry a faithful variant keeps the views module below.
            if (objArms.length >= 2) {
                const elemName = (elem.aliasSymbol && /^[A-Z]/.test(elem.aliasSymbol.getName()) && elem.aliasSymbol.getName()) ||
                    (type.aliasSymbol && /^[A-Z]/.test(typeName(type) || '') ? typeName(type) : null)
                const v = members.every((m) => (m.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) &&
                    m.getProperties && m.getProperties().length && !(m.getCallSignatures && m.getCallSignatures().length))
                    ? tagVariantNode(elem, members, ctx, propName, depth, elemName)
                    : null
                if (v) return { kind: 'array', of: v }
                // IDENTICAL KEY SETS -> fall through to the RECORD COLLAPSE (#30), don't build a module.
                // The collapse is lossless here (no arm has a field another lacks) and strictly better
                // than opaque views: it yields ONE directly-constructible record whose discriminant is a
                // real `@as` variant — `{tag: | @as("a") A | @as("b") B, v: string}` — instead of a `t`
                // reachable only through unchecked `%identity` doors.
                //
                // This branch had no such fallback and never needed one: both arms' single-literal
                // discriminants used to classify to the same flagged `string`, so the arms deduped to one
                // record and `objArms` never reached 2. Making those literals distinct polyvars (#177)
                // exposed the gap, and the symptom was a POSITION ASYMMETRY — the same union collapsed
                // correctly as a record FIELD while degrading to a module as an ARRAY ELEMENT, which is
                // exactly the defect class #181 exists to prevent. (#189 review)
                // The gate is NOT just "identical key sets" — that was the first version and it was too
                // loose in the way the SKILL warns about ("a function union is not unionable"). Identical
                // keys do not make a collapse lossless if the arms' field TYPES differ unmergeably:
                // `{on:(x:string)=>void} | {on:(x:number)=>void}` has one key, but TS intersects the two
                // params to `never`, which then widened to `on: string => unit` — the float arm simply
                // GONE, and wrong for anyone holding it. So the collapse is taken only when the arms
                // differ EXCLUSIVELY in single-literal discriminant fields, which is the shape it exists
                // for and the one the record collapse merges losslessly (into a real `@as` variant). Any
                // other difference keeps the views module, which also preserves the library's own alias
                // name (#62) — `type Shared = {v:string}|{v:number}` stays `Shared.t` instead of being
                // renamed to a position-derived `<home><Prop>Config`. (#189 review round 2)
                const propsOf = (m) => new Map((m.getProperties() || []).map((p) => [p.getName(), p]))
                // SYNTACTIC, like `collapseAmbiguity` and for the same two reasons: a gate must not force
                // resolution (the churn trap), and resolved-type IDENTITY is the wrong question. The first
                // cut compared `t.id` per property, so two arms sharing an identical `go(): void` or an
                // inline `{n: number}` counted as DIFFERENT (distinct ids for identical shapes) and the
                // collapse was declined — reintroducing the #181 position asymmetry it exists to remove,
                // with the array position landing on the views module while the field position collapsed.
                // Its verdict effectively tracked TS's id caching (`string[]` happens to be cached to one
                // id, an inline object is not), which is not a property anyone should depend on.
                //
                // Comparing each member's DECLARATION TEXT asks the right question: arms that agree
                // textually merge trivially, and where they differ the only losslessly mergeable case is a
                // set of string literals (-> a real `@as` variant). Anything else — notably a function
                // union, whose params TS intersects to `never` — keeps the views module.
                const memberText = (sym) => {
                    const d = (sym.declarations || [])[0]
                    if (!d) return null
                    try { return d.getText() } catch { return null }
                }
                const isStrLitMember = (sym) => {
                    const d = (sym.declarations || [])[0]
                    return !!(d && ts.isPropertySignature(d) && d.type && ts.isLiteralTypeNode(d.type) &&
                        ts.isStringLiteral(d.type.literal))
                }
                const collapsible = () => {
                    if (members.length < 2 || !members.every((m) => m.getProperties)) return false
                    const first = propsOf(members[0])
                    const names = [...first.keys()].sort().join(',')
                    if (!members.every((m) => [...propsOf(m).keys()].sort().join(',') === names)) return false
                    if (!first.size) return false
                    for (const n of first.keys()) {
                        const syms = members.map((m) => propsOf(m).get(n))
                        if (syms.some((x) => !x)) return false
                        const texts = syms.map(memberText)
                        if (texts.some((t) => t === null)) return false
                        if (new Set(texts).size === 1) continue // identical declarations -> merge trivially
                        if (!syms.every(isStrLitMember)) return false
                    }
                    return true
                }
                if (!collapsible()) {
                    const opaque = opaqueUnion(ctx, elem, members, propName, depth, type.aliasSymbol ? { nameHint: typeName(type) } : {})
                    if (opaque) return { kind: 'array', of: opaque }
                }
            }
        }
        // A bounded tagged-tuple union element (SVG path data) is safe to classify past MAX_DEPTH
        // (it can't expand unboundedly) — reset depth so it reaches the opaque-module path. (#72)
        const ed = isBoundedTaggedTupleUnion(elem, checker) ? 0 : depth + 1
        const prevAE = ctx.inArrayElem; ctx.inArrayElem = true // element-record field-any may go generic (#50)
        const of = classify(elem, ctx, propName, ed)
        ctx.inArrayElem = prevAE
        return { kind: 'array', of }
    }

    // Record<K,V> -> `Dict.t<V>`. A mapped `Record<>` isn't a TypeReference, so
    // `getTypeArguments` is empty; read the value type from the alias args, falling
    // back to the string index signature.
    if (name === 'Record') {
        const args = type.aliasTypeArguments || checker.getTypeArguments(type) || []
        let val = args[1]
        if (!val) { const si = checker.getIndexInfoOfType?.(type, ts.IndexKind.String); val = si && si.type }
        return { kind: 'dict', of: val ? classify(val, ctx, propName, depth + 1) : { kind: 'opaque', text: 'JSON.t' } }
    }
    // `{ [k: string]: V }` — a string-index map with no named props -> `Dict.t<V>`. A NUMERIC index
    // (`{ [n: number]: V }`, #109.6) is the same at runtime (JS object keys are always strings), so it
    // maps to `Dict.t<V>` too instead of collapsing to an opaque `JSON.t`.
    const strIndex = checker.getIndexInfoOfType?.(type, ts.IndexKind.String) || checker.getIndexInfoOfType?.(type, ts.IndexKind.Number)
    if (strIndex && type.getProperties().length === 0) {
        return { kind: 'dict', of: classify(strIndex.type, ctx, propName, depth + 1) }
    }

    // functions / callbacks
    const callSigs = type.getCallSignatures()
    if (callSigs.length) {
        // First-party signature selection, shared by the callable-with-properties and overload
        // paths. NOT every multi-call-signature type is a real overload:
        //   (a) a MERGED function property reports an inherited signature too — `onClick?:
        //       (e?: MouseEvent) => void` (own) merged with `@types/react`'s `MouseEventHandler`
        //       (Button.onClick). The FIRST-PARTY signature is the library's intent.
        //   (b) an OPTIONAL parameter expands ONE declaration into several sigs (`(e?: X) => void`
        //       -> `() => void` + `(e: X) => void`).
        // In both, use the most-complete relevant signature so the param maps to `option<…>`,
        // not a misleading opaque overload module. A GENUINE overload (≥2 separate first-party
        // declarations) still becomes the views module so no overload is dropped. (#65 B4)
        const ownSigs = callSigs.filter((s) => s.declaration && !isVendorDecl(s.declaration))
        const effective = ownSigs.length ? ownSigs : callSigs
        const decls = new Set(effective.map((s) => s.declaration).filter(Boolean))
        const collapsed = (effective.length === 1 || decls.size === 1)
            ? [effective.slice().sort((a, b) => b.getParameters().length - a.getParameters().length)[0]]
            : effective
        // Callable-with-properties (#103) — i18next's `t`, framer-motion's `motion`, axios
        // instances: the value is a function AND an object; a bare arrow type silently drops
        // the object side. Model it as an opaque module — zero-cost `as*` call view(s) plus
        // runtime-real `@get`/`@send` accessors per carried property.
        const carried = callableOwnProps(type, ctx.checker, ctx.decl)
        if (carried.length) {
            const cm = overloadModule(ctx, type, collapsed, propName, depth, carried)
            if (cm) return cm
            return { kind: 'review', note: `callable with ${carried.length} propert${carried.length === 1 ? 'y' : 'ies'} (${carried.map((p) => p.getName()).join(', ')}) — couldn't be modelled as an opaque module` }
        }
        // Overloaded function — ≥2 first-party call signatures (a TS intersection of call sigs
        // `A & B`, or a multi-call-signature interface). No native ReScript overload type, so
        // model it as an opaque module with one zero-cost `%identity` accessor VIEW per
        // signature (so NEITHER overload is dropped). Falls back to 🔍 review otherwise.
        if (callSigs.length > 1) {
            if (collapsed.length === 1) return functionNode(collapsed[0], ctx, propName, depth)
            const ov = overloadModule(ctx, type, callSigs, propName, depth)
            return ov || { kind: 'review', note: `overloaded function (${callSigs.length} call signatures) — no single ReScript type` }
        }
        return functionNode(callSigs[0], ctx, propName, depth)
    }

    // unions
    if (flags & ts.TypeFlags.Union) {
        // SELF-RECURSION guard (#72): a union that transitively references itself (clsx's
        // `ClassValue = string | number | ClassValue[]`) must not unroll into a per-depth monster.
        // Track active union ids on a stack; on re-entry into the same union, terminate the cycle
        // as the opaque value `JSON.t` (so e.g. the self `ClassValue[]` arm becomes
        // `array<JSON.t>` and the union stays a single finite `@unboxed`). Plain REUSE of a union
        // in two positions is separate classify calls (stack popped between them) and unaffected.
        if (type.id != null) {
            ctx.unionStack = ctx.unionStack || new Set()
            if (ctx.unionStack.has(type.id)) return { kind: 'raw', res: 'JSON.t' }
            ctx.unionStack.add(type.id)
            try { return unionNode(type, ctx, propName, depth) }
            finally { ctx.unionStack.delete(type.id) }
        }
        return unionNode(type, ctx, propName, depth)
    }

    // object / intersection types -> records (the checker flattens `A & B`):
    //  - anonymous literals (symbol "__type") -> inline record named after the prop
    //  - first-party NAMED interface (AvatarData) or alias-to-intersection (ButtonProps)
    //    -> a record named after the type, spreading JsxDOM.domProps for the HTML part
    //  - utility-wrapped first-party object (Partial<MenuProps>, Omit<TagProps,…>,
    //    nested Partial<Omit<…>>) -> "see through" the wrapper: judge library-ness by
    //    the unwrapped core, and name the record after the PROP (the wrapped shape
    //    differs from the bare type, so it must be its own distinct record).
    const core = unwrapUtility(type)
    const isUtilityWrap = core !== type
    const libCore = isUtilityWrap ? core : type
    // `Omit<ButtonHTMLAttributes,"type">` (and bare `*HTMLAttributes`) = "all HTML attrs".
    // The core is a library (@types/react) type, but it maps cleanly to a record that
    // spreads `JsxDOM.domProps`, so allow it through the library gate. (Scoped to
    // /HTMLAttributes/ so no other library type becomes a record.)
    const isHtmlAttrs = /HTMLAttributes/.test(typeName(libCore) || '')
    const isObjectish = flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)
    if (isObjectish && type.getProperties().length > 0 && (!isLibraryType(libCore) || isHtmlAttrs)) {
        const sym = type.getSymbol() || type.symbol
        const symName = sym && sym.getName()
        const cap = (n) => (n && /^[A-Z]/.test(n) ? n : null)
        const named = isUtilityWrap
            ? null
            : cap(type.aliasSymbol && type.aliasSymbol.getName()) ||
              cap(symName && symName !== '__type' ? symName : null)
        if (named || isUtilityWrap || isHtmlAttrs || symName === '__type' || (flags & ts.TypeFlags.Intersection)) {
            return recordNode(type, ctx, propName, depth, named)
        }
    }

    // VENDOR-record exception (#39): a dependency-declared object type the gate above
    // refused (e.g. @floating-ui's `Rect`/`VirtualElement` — consumer-CONSTRUCTED, so an
    // opaque sink can't serve it) gets ONE sandboxed extraction attempt; accepted only
    // if every field of every pulled entry is imperfection-free (else full rollback,
    // honest flag kept). Platform surfaces (lib.*, @types, csstype) never qualify.
    if (isObjectish && type.getProperties().length > 0 && isLibraryType(libCore) && isVendorLibType(libCore) && !isWebPlatformDecl(type)) {
        const sym = type.getSymbol() || type.symbol
        const symName = sym && sym.getName()
        const cap = (n) => (n && /^[A-Z]/.test(n) ? n : null)
        const named = cap(typeName(libCore)) || cap(symName && symName !== '__type' ? symName : null)
        const trial = trialVendorRecord(type, ctx, propName, named)
        if (trial) return trial
    }

    // An EMPTY object type (`interface ComboboxEmptyState {}` — base-ui's stateless
    // components): zero fields to model, but a real object arrives at runtime ->
    // `JSON.t`, the same honest opaque-value mapping `unknown` gets. Without this,
    // `{}` fell to opaque and rendered as an UNFLAGGED `string` param inside shared
    // @unboxed variants (`Fn(string => string)` — the #41 fake). (#41)
    if (isObjectish && type.getProperties().length === 0 && !type.getCallSignatures().length) {
        return { kind: 'raw', res: 'JSON.t' }
    }

    // A bare untyped global `Function` (Highcharts `proj4`, `pointDescriptionFormatter?: Function`,
    // records' `complete?/step?: Function`) has no signature to type but IS a callable runtime leaf.
    // Bind it to the shared hand-authored `JsFn` opaque module — honest, non-imperfect, zero-cost,
    // consumer-usable — instead of a flagged `string`. Module mode only (like the other %identity
    // strategies; --stdout has no shared file to write). (#120)
    if (ctx.shared && isBareFunction(type)) {
        ctx.shared.usesJsFn = true
        return { kind: 'raw', res: 'JsFn.t', note: 'was `Function` — build with JsFn.fromFn0/1/2/3, read with JsFn.asFn0/1/2/3' }
    }

    // A LONE string-literal type — hono's `_format: 'body'`, a brand field `__brand: 'element'` — is
    // exactly expressible as a single-tag POLYVAR, `[#"body"]`. The tag's runtime value IS the bare
    // string (compiler-verified: `{_format: #"body"}` emits `{_format: "body"}`), so this is exact and
    // zero-cost, where the flagged `string` below both lost the value AND accepted any string at all.
    //
    // It is also load-bearing for CORRECTNESS, not just fidelity: the flagged node carries the literal
    // only as comment TEXT, while `typeSig` hashes the KIND — so two records differing solely in this
    // field hashed identically and deduped onto ONE entry. That is how hono's
    // `TypedResponse<…,'body'>`, `…,'text'>` and `…,'json'>` collapsed together, leaving `text` and
    // `json` bound to a record whose comment read `"body"`. As distinct polyvar types they now separate
    // for the right reason (see `typeSig`'s `polyTag` case).
    //
    // ENUM MEMBERS ARE EXCLUDED. TS sets `StringLiteral` on `Size.Sm` too, and an enum member must keep
    // its enum ref — the same `EnumLike` trap the `ctx.constValue` widening above guards against. A
    // const binding is already widened above, so it never reaches here. (#177)
    // A literal only becomes a polyvar when the tag round-trips EXACTLY. `polyTagSafe` is the gate, and
    // every exclusion in it was found by compiling and reading the emitted `.mjs` rather than reasoning
    // about ReScript semantics. Anything it rejects falls through to the flagged `string` below —
    // honest, with the real literal preserved in the ⚪ comment. (#189 review)
    if ((flags & ts.TypeFlags.StringLiteral) && !(flags & ts.TypeFlags.EnumLike) && !ctx.noPolyTag && polyTagSafe(String(type.value))) {
        return { kind: 'polyTag', tags: [String(type.value)] }
    }

    // give up -> opaque, flagged for review
    return { kind: 'opaque', text: checker.typeToString(type) }
}

/**
 * Turn an enum / string-literal-union type into an `@as` variant declaration,
 * register it on `ctx.enums` (deduped), and return a reference to it.
 * @param {ts.Type} type
 * @param {object} ctx
 * @param {string} propName
 * @returns {{kind:'typeRef', to:string, _enum:true}}
 */
function enumNode(type, ctx, propName) {
    const ename = typeName(type) || pascal(propName)
    const members = []
    const constituents = type.isUnion?.() ? type.types : [type]
    for (const c of constituents) {
        if (c.isLiteral && c.isLiteral()) {
            const value = c.value
            // Derive the ReScript constructor from the string VALUE (primary -> Primary)
            // so output matches canonical style; fall back to the member name for numerics.
            const basis = typeof value === 'string' ? value : (c.symbol ? c.symbol.getName() : String(value))
            // `num` marks a NUMERIC enum member (`vertical = 0`) so emit prints `@as(0)` (the int
            // runtime value), not `@as("0")` — a string tag would mismatch the library at runtime. (#63)
            members.push({ as: String(value), ctor: pascal(basis), num: typeof value === 'number' })
        }
    }
    dedupeCtors(members) // case-only collisions ('a' vs 'A' -> A, A2) (#33)
    if (ctx.shared) return registerNamed(ctx, type, 'enum', lower(ename), { members })
    const key = lower(ename)
    if (!ctx.seenEnums.has(key)) {
        ctx.seenEnums.set(key, true)
        ctx.enums.push({ name: key, members })
    }
    return { kind: 'typeRef', to: key, _enum: true }
}

/**
 * Detect the LiteralUnion idiom `'a' | 'b' | string` from the SYNTACTIC type node. TS collapses
 * this to bare `string` in the resolved type (the literals are gone), so we read the AST node
 * pre-collapse. Returns the literal string values, or null. Skips the `(string & {})` brand form
 * (its member isn't a `string` keyword, so it bails) — that stays a closed enum via the type path.
 * @returns {string[] | null}
 */
function literalUnionOpen(typeNode, checker) {
    if (!typeNode || !ts.isUnionTypeNode(typeNode)) return null
    let hasString = false
    const literals = []
    for (const member of typeNode.types) {
        if (member.kind === ts.SyntaxKind.StringKeyword) { hasString = true; continue }
        const mt = checker.getTypeFromTypeNode(member)
        const parts = mt.isUnion && mt.isUnion() ? mt.types : [mt]
        for (const p of parts) {
            if (p.isStringLiteral && p.isStringLiteral()) literals.push(p.value)
            else return null // a non-string-literal, non-`string` member -> not this idiom
        }
    }
    if (!hasString || !literals.length) return null
    return [...new Set(literals)] // dedupe, preserve order
}

/** True when a syntactic type node is `<primitive> | null` (in any order, `| undefined`/`| void`
 *  allowed too) — exactly ONE primitive keyword (number/string/boolean) plus an explicit
 *  `null`, no other members. Used to recover the explicit-null arm that strictNullChecks-off
 *  resolution swallowed. (#34, I-5) */
function syntacticNullability(typeNode) {
    if (!typeNode || !ts.isUnionTypeNode(typeNode)) return null
    let hasNull = false, hasUndef = false, hasVoid = false, nonNull = 0
    for (const m of typeNode.types) {
        const isNull = m.kind === ts.SyntaxKind.NullKeyword ||
            (ts.isLiteralTypeNode(m) && m.literal.kind === ts.SyntaxKind.NullKeyword)
        if (isNull) hasNull = true
        else if (m.kind === ts.SyntaxKind.UndefinedKeyword) hasUndef = true
        else if (m.kind === ts.SyntaxKind.VoidKeyword) hasVoid = true
        else nonNull++
    }
    // `single`: exactly one non-null/undefined/void member, so `T | null` wraps cleanly as
    // `Nullable.t<T>` (a multi-arm `A | B | null` is a real union, handled elsewhere).
    return { hasNull, hasUndef, hasVoid, single: nonNull === 1 }
}

/** Classify one record/component property (or optional callback parameter) while remembering that
 *  its own optional marker, or a syntactic `| undefined`/`| void`, already represents the absent
 *  value. The depth makes this a one-node hint: nested container elements and nested record fields
 *  still classify their own unions normally. */
function classifyOptionalField(type, ctx, propName, depth, nb, alreadyOptional = false) {
    const prev = ctx.nullishAsOptionalDepth
    if (alreadyOptional || (nb && (nb.hasUndef || nb.hasVoid))) ctx.nullishAsOptionalDepth = depth
    try {
        return classify(type, ctx, propName, depth)
    } finally {
        ctx.nullishAsOptionalDepth = prev
    }
}

/** Recover a value-position `T | undefined`/`T | void` that strictNullChecks-off may have collapsed.
 *  Exact `undefined`/`void` is already `unit`; an opaque return-views module may already carry its
 *  own `none` constructor. */
function applyOptionalValue(baseType, nb) {
    if (!nb || !(nb.hasUndef || nb.hasVoid)) return baseType
    if (baseType.kind === 'unit' || baseType.kind === 'option' || baseType._coversNullish) return baseType
    return { kind: 'option', of: baseType }
}

/** A prop typed by indexed access into an OPTIONAL source prop — `value: StatCardV2Props["value"]`
 *  where `StatCardV2Props.value?` is optional — resolves to `T | undefined`, so this field can be
 *  omitted too. strictNullChecks is off (undefined is stripped from both the syntactic and resolved
 *  types), so recover it from the referenced property's optional flag. (#63 C5) */
function indexedAccessOptional(typeNode, checker) {
    if (!typeNode || !ts.isIndexedAccessTypeNode(typeNode)) return false
    const idx = typeNode.indexType
    if (!ts.isLiteralTypeNode(idx) || !ts.isStringLiteral(idx.literal)) return false
    const objType = checker.getTypeFromTypeNode(typeNode.objectType)
    const prop = objType && objType.getProperty(idx.literal.text)
    if (!prop || !(prop.getFlags() & ts.SymbolFlags.Optional)) return false
    // Only propagate optionality from a FIRST-PARTY source. csstype / styled-components CSS-value
    // types (`CSSObject`, `Properties`, …) mark EVERY property optional by convention, so
    // `CSSObject['fontSize']` looks optional even when the consuming field is declared REQUIRED
    // (ResponsiveText.fontSize). Only a first-party props type's optionality is meaningful
    // (StatCardV2Props['value']). (#64)
    const d = prop.declarations && prop.declarations[0]
    const f = (d && d.getSourceFile && d.getSourceFile().fileName) || ''
    if (/node_modules\/(csstype|styled-components|@emotion|@types)\b/.test(f)) return false
    return true
}

/** Wrap a base IR type in `Nullable.t<…>` for a syntactic `T | null` (#34/#63 C5) — for ANY
 *  single `T` (primitive, array, record), not just primitives. Skips placeholder/already-
 *  nullable bases (wrapping a flagged `string` in Nullable is noise). */
function applyNullable(baseType, nb) {
    if (!nb || !nb.hasNull) return baseType
    // `Nullable.t` admits BOTH `null` and `undefined`, so once we wrap, an inner `option` layer is a
    // second spelling of a case `Nullable` already covers. Not merely redundant — `None` and
    // `Nullable.undefined` compile to the SAME JS, so `Nullable.t<option<bool>>` gives one runtime
    // value two type-level spellings that nothing can tell apart, and a consumer has to match two
    // indistinguishable branches. Verified against the compiler:
    //     Nullable.make(None) -> undefined        Nullable.undefined -> undefined
    // Collapse to `Nullable.t<T>`. This is the ONE place the two layers meet: the option arrives from
    // either `unionNode` (the RESOLVED type carries `| undefined`/`| void`) or `applyOptionalValue`
    // (the SYNTACTIC node does), while `| null` is only ever syntactic — so normalising here catches
    // both sources. A plain `T | undefined` never reaches this line and keeps its `option<T>`.
    // (react-markdown's `allowElement`: `boolean | null | undefined`.)
    if (baseType.kind === 'option') baseType = baseType.of
    // Wrap for `T | null` AND for a multi-type `(A | B) | null` (e.g. `number | string | null` ->
    // `Nullable.t<[#String|#Number]>`) — the latter previously dropped `| null` (Drawer snap-points).
    // Skip placeholders (wrapping a flagged `string` is noise), an already-nullable, and
    // `React.element` (abstract — its nullability is conventional, not a `Nullable.t<React.element>`).
    if (baseType.kind === 'nullable' || /^(opaque|review|unknown|any|reactElement)$/.test(baseType.kind)) return baseType
    // Skip an OPAQUE-MODULE / views ref (`Anchor.t`, `Container.t`): a multi-object union's null arm
    // is the module's own concern (a `none`/`from*` view), not an outer `Nullable.t<Module.t>` —
    // keeps the opaque-module idiom intact and B2 scoped to value unions (`stringOrNumber`) + records.
    if (baseType.kind === 'typeRef' && /\.t$/.test(baseType.to || '')) return baseType
    return { kind: 'nullable', of: baseType }
}

/** First TypeReference name in a union node (`ToastPosition | string` -> "ToastPosition"), for naming. */
function unionRefName(typeNode) {
    for (const m of typeNode.types) if (ts.isTypeReferenceNode(m)) return m.typeName.getText()
    return null
}

/**
 * Build the `LiteralUnion | string` mapping: an `@unboxed` variant with the known literals as
 * `@as` arms PLUS a `Custom(string)` catch-all (the `| string` escape hatch). Zero-cost, typo-safe
 * on the known values, still accepts any other string. Registered like any other `@unboxed` variant.
 * @returns {{kind:'typeRef', to:string, _unboxed:true}}
 */
function literalUnionOpenNode(literals, baseName, ctx, propName) {
    const members = dedupeCtors(literals.map((v) => ({ ctor: pascal(String(v)), as: String(v) }))) // (#33)
    members.push({ ctor: 'Custom', type: { kind: 'string' } }) // the `| string` escape hatch
    // `<base>OrString` (matches the `boolOrString` / `stringOrNumber` convention) — the `OrString`
    // signals the open `Custom(string)` arm and leaves the bare name free for the closed enum.
    // No named alias -> path-anchored base, not a bare prop name + churny counter (#96).
    const sname = (baseName ? lower(pascal(baseName)) : stableAnonBase(ctx, null, propName)) + 'OrString'
    if (ctx.shared) {
        // Key by the literal SET (NOT the collapsed `string` type.id, which every `| string`
        // prop shares) so distinct literal sets get distinct types and identical ones dedupe.
        const key = 'lu:' + sname + ':' + literals.join('|')
        if (ctx.shared.byKey.has(key)) return refTo(ctx.shared.byKey.get(key))
        const entry = seedPublicAnchor(
            { key, kind: 'unboxed', name: uniqueName(sname, ctx.shared), base: sname, home: 'CommonTypes', members, deps: new Set() },
            null, ctx, 'unboxed', sname, 'CommonTypes',
        )
        ctx.shared.byKey.set(key, entry)
        ctx.shared.entries.push(entry)
        return refTo(entry)
    }
    if (!ctx.seenUnboxed.has(sname)) {
        ctx.seenUnboxed.set(sname, true)
        ctx.unboxed.push({ name: sname, members })
    }
    return { kind: 'typeRef', to: sname, _unboxed: true }
}

/**
 * The registry key for a type. `'id:' + type.id` alone is NOT enough: a record's FIELDS depend on
 * `ctx.noPolyTag` (an ambiguous overload slot suppresses literal narrowing throughout its subtree), and
 * shared entries are memoized and built ONCE at whichever site reaches them first. So without the flag in
 * the key the suppression was defeated by visit order, and one order was unsound — same `.d.ts`, two class
 * members swapped:
 *
 *     put first:   type tagged = { _format: string   // loose, was "set-ct"
 *     peek first:  type tagged = { _format: [#"set-ct"]
 *
 * In the second, `put(~name="X-Foo")` type-checks and claims `[#"set-ct"]` while the runtime value is
 * `"set-other"` — a `switch` compiles away to an arm that can never match. In the first, the unambiguous
 * `peek()` is needlessly downgraded because `put` happened to be built first. hono was correct only by
 * luck of ordering, and no golden could catch it: the record must be reached from BOTH an ambiguous and an
 * unambiguous site.
 *
 * Keying on the flag gives the two readings separate entries, which is right — they are genuinely
 * different ReScript types. When a type contains no literal at all both readings are identical, so
 * `bySig` merges them and nothing is duplicated. The suffix is EMPTY when the flag is off, so every
 * existing key is byte-identical and nothing else churns. (#189 r5)
 * @param {object} ctx
 * @param {object} type
 * @returns {string}
 */
function entryKey(ctx, type) {
    return keyOf(type.id, ctx.noPolyTag, ctx.resolveBound)
}

/** #243: the SOURCE type `T` of a homomorphic mapped type `{ [P in keyof T]?: … }` (`DeepPartial<T>`,
 *  `Partial<T>`, …). Its `constraintType` is `keyof T`; once TS has resolved that to a literal-key union,
 *  the `keyof` index type is stashed on the union's (undocumented) `.origin`. Returns `T`, or null when
 *  the type is not a mapped type or the source can't be recovered. Best-effort by design: a null result
 *  only MISSES a widening — `linkPartialWidenings` still gates soundness on TS assignability, so an
 *  unrecoverable or mis-recovered source can never produce an unsound `%identity`. */
function mappedSource(type) {
    if (!type || !(type.objectFlags & ts.ObjectFlags.Mapped)) return null
    const ct = type.constraintType
    if (!ct) return null
    const idx = (ct.flags & ts.TypeFlags.Index) ? ct
        : (ct.origin && (ct.origin.flags & ts.TypeFlags.Index) ? ct.origin : null)
    return idx ? (idx.type || null) : null
}

/** The one formatter for a registry key. `entryKey` covers every read that has a `ctx`; this lower-level
 *  form exists for `relinkRegistered`, which runs post-traversal with no ctx and carries the reading on
 *  the node instead. Both go through here so a future dimension is added in ONE place — the alternative
 *  is a second hand-built key, which is the "keyed one way, read another" shape that caused the
 *  order-dependence bug. (#189 r5) */
function keyOf(id, np, rb) {
    return 'id:' + id + (np ? '|np' : '') + (rb ? '|rb' : '')
}

/** Name suffix for a record built under a concrete-bound rebuild (`ctx.resolveBound`, #211) — appended
 *  to the base so `Box` -> `boxString` (not a counter-suffixed `box2`, since the generic `box<'a>` wants
 *  base `box` too). Empty in the normal (non-rebuild) case -> every existing base unchanged. Cosmetic:
 *  correctness of coexistence comes from the `|rb` KEY dimension; a name clash only draws a counter. */
function rbNameSuffix(ctx) {
    return ctx.resolveBound && ctx.resolveBoundName ? ctx.resolveBoundName : ''
}

/**
 * Register a NAMED type (enum/record) in the module-level registry, deduped by
 * `type.id`. Returns its typeRef. For records, `data` is filled by the caller AFTER
 * this returns the entry (so self-references resolve during field building).
 * @returns {object} the typeRef (when reused) — see registerEntry for new ones
 */
function registerNamed(ctx, type, kind, base, data) {
    // An ENUM shape never contains a type variable, so a concrete-bound rebuild (`ctx.resolveBound`, #211)
    // must REUSE the generic enum entry -- keying it under the resolve-bound dimension would mint a
    // byte-identical duplicate (`flag`/`flag2`, the double-registration trap), because enums have no
    // `bySig` structural merge. Records/tagVariants DO carry the dimension (they may hold the var, and
    // `bySig` still merges identical concrete shapes). (#211 review)
    const key = kind === 'enum' ? keyOf(type.id, ctx.noPolyTag, false) : entryKey(ctx, type)
    if (ctx.shared.byKey.has(key)) return refTo(ctx.shared.byKey.get(key))
    const home = homeOf(type, ctx)
    const entry = seedPublicAnchor(
        { key, kind, name: uniqueName(base, ctx.shared), base, home, deps: new Set(), ...data },
        type, ctx, kind, base, home,
    )
    ctx.shared.byKey.set(key, entry)
    ctx.shared.entries.push(entry)
    return refTo(entry)
}

/**
 * The "logical" members of a union, re-grouping flattened enum literals back into their
 * enum type. TS represents `DateRangePreset | Foo` as `(CUSTOM | TODAY | … | Foo)` (the
 * enum is spread into its literals); this collapses each enum's literals back to the one
 * enum type. Null/undefined are dropped. Deduped by type id.
 * @returns {ts.Type[]}
 */
function unionMembers(checker, u) {
    const out = [], seen = new Set(), seenEnum = new Set()
    for (const t of (u.types || [])) {
        if (t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) continue
        const sym = t.symbol
        if ((t.flags & ts.TypeFlags.EnumLiteral) && sym && sym.parent) {
            if (seenEnum.has(sym.parent)) continue
            seenEnum.add(sym.parent)
            const et = checker.getDeclaredTypeOfSymbol(sym.parent)
            if (et && et.id != null && !seen.has(et.id)) { seen.add(et.id); out.push(et) }
            continue
        }
        if (t.id != null && !seen.has(t.id)) { seen.add(t.id); out.push(t) }
    }
    return out
}

/**
 * A union of MULTIPLE object shapes (e.g. `PresetsConfig = DateRangePreset |
 * CustomPresetConfig | CustomPresetDefinition`) can't be an `@unboxed` variant (ReScript
 * allows at most one object case). Bind it as an OPAQUE-type module (the idiomatic ReScript
 * pattern — like `React.element` + `React.string`/`React.int`): an abstract `t` plus a
 * zero-cost `%identity` `from*` constructor per member. The prop type is `Module.t` (kept
 * TYPED), and the consumer builds a typed value and `->fromX`-casts it (compiles to the raw
 * value). Returns the prop's typeRef (`<Module>.t`), or null if any member can't be cleanly
 * typed (then the caller keeps it flagged).
 * @returns {{kind:'typeRef', to:string, home:string, key:string} | null}
 */
/** #242: fields that EVERY record arm of an opaque-views union declares IDENTICALLY (same name,
 *  same emitted type, required in all) are always safe to read off the opaque `t`, yet a consumer
 *  otherwise `%identity`-casts `t` to a one-field record to read them (blend's `ColumnDefinition`:
 *  20 arms all declare `field`/`header`). Return `[{name, type}]` for each such field so emit adds a
 *  `@get` reader. Scope is deliberately tight for SOUNDNESS: only when every arm is a plain record
 *  (a literal/bool/tagSet/none/array/fn arm has no fields to share → `[]`), and only REQUIRED fields
 *  (a bare `@get` returning `T` is unsound for a maybe-absent prop — an all-optional field is left
 *  out, not widened to `option`). A field whose type OR optionality differs across arms is left out.
 *  A `from*`/`as*` ident collision is resolved at emit (the reader is skipped). */
function sharedArmGetters(members, shared) {
    if (members.length < 2) return []
    const recs = []
    for (const m of members) {
        if (!m.type || m.type.kind !== 'typeRef' || !m.type.key) return []
        const re = shared.byKey.get(m.type.key)
        if (!re || re.kind !== 'record' || !Array.isArray(re.fields)) return []
        recs.push(re)
    }
    const sigOf = (t) => structuralTypeSig(t, shared, new Set())
    const out = []
    for (const f of recs[0].fields) {
        if (f.optional) continue // required-in-all only (a bare `@get` on an absent prop is unsound)
        // A field whose type carries a TYPE VARIABLE (generic record arms, e.g. `v: T` → `'a`) would
        // emit `@get external v: t => 'a`, which unifies with ANY type at the call site — the universal
        // unsafe cast emit's `as*` readers also refuse (#186). The opaque `t` doesn't bind the var, so
        // leave such a field out. (The arm's own `from*`/`as*` already express the generic faithfully.)
        const tv = new Set(); collectTypeVars(f.type, tv)
        if (tv.size) continue
        const sig = sigOf(f.type)
        if (recs.every((re) => re.fields.some((g) => g.name === f.name && !g.optional && sigOf(g.type) === sig))) {
            out.push({ name: f.name, type: f.type })
        }
    }
    return out
}

function opaqueUnion(ctx, type, memberTypes, propName, depth, opts = {}) {
    if (!ctx.shared) return null // module mode only
    const key = 't:' + type.id
    // carry the entry's `note` (how to construct the opaque value) onto each ref so
    // emit can surface it inline on the prop — even on a memoized cache-hit.
    const ref = (e) => ({
        kind: 'typeRef', to: e.name + '.t', home: e.home, key: e.key,
        ...(e.note ? { note: e.note } : {}),
        ...(e._coversNullish ? { _coversNullish: true } : {}),
    })
    // RECEIVE-position guard (#39 review): a views module is CONSTRUCT-only (`from*`, no
    // `as*` accessors). For a value the library PRODUCES (`ctx.produced === false`, e.g. a
    // callback param) that's an uninspectable black box — strictly worse than the honest
    // 'a salvage / review flag. Literal/none arms are new in #39, so they must never reach
    // a receive position — neither freshly (gate below) nor via the `t:`-cache
    // (entry._construct gate here).
    const received = ctx.produced === false
    const hasLiteralArm = memberTypes.some((mt) => mt.isStringLiteral && mt.isStringLiteral())
    if (received && (hasLiteralArm || opts.addNone)) return null
    if (ctx.shared.byKey.has(key)) {
        const e = ctx.shared.byKey.get(key)
        if (e._construct && received) return null
        return ref(e)
    }
    // REGISTER BEFORE BUILDING MEMBERS — the cycle guard (#173, the register-early invariant; see
    // `registryTrial`). A SELF-REFERENTIAL union (`Poisoned = {ok, children: Poisoned[]} | {bad, …}`)
    // re-enters here from inside its own arm; the early entry is what that re-entry resolves to, so
    // ONE entry with ONE minted name serves every reference. Registering last (the previous shape)
    // let the re-entry build a duplicate: two entries for one `type.id`, two `uniqueName`s, `byKey`
    // left pointing at the last writer, and the earlier writer's refs dangling at a name nothing
    // declares — `children: array<Poisoned.t>` beside `module Poisoned2`, which does not compile.
    //
    // The name and `_construct` are computable up front; `members`/`deps`/`home`/`note` are filled in
    // place after the build (home is late-bound at emit for keyed refs, #128, so refining it after
    // the self-ref was minted is safe). Any bail below restores the registry via the trial.
    // Registering early means an EXCEPTION is now a visible failure mode, not just a bail: `classify`
    // can throw (a checker edge, a depth blow-up), and a half-built entry would survive to emit as an
    // uninhabitable `module X = { type t }` — no `from*`, no `as*`, nothing that can construct or read
    // it. Before early registration a throw simply left nothing behind. So the transaction opens HERE,
    // immediately after the snapshot, and spans naming, registration, the member build AND
    // finalization: a throw anywhere inside rolls back and RETHROWS, preserving what the caller always
    // saw (the CLI catches per-component and reports `extract-error`). Opening it after the
    // `entries.push` — as the first cut did — leaves exactly the window this guard exists to close.
    // (#173, #174 review)
    const trial = registryTrial(ctx)
    try {
    const base = pascal(opts.nameHint || typeName(type) || stableAnonBase(ctx, type, propName))
    const name = uniqueName(base, ctx.shared)
    let home = homeOf(type, ctx)
    const entry = seedPublicAnchor(
        { key, kind: 'opaque', name, home, members: [], deps: new Set(), _construct: hasLiteralArm || !!opts.addNone, _coversNullish: !!opts.addNone },
        type, ctx, 'opaque', base, home,
    )
    ctx.shared.byKey.set(key, entry)
    ctx.shared.entries.push(entry)
    const { checker } = ctx
    const members = []
    let sawBool = false
    // Collect string-literal arms in one slot (keeps their original position). A SMALL set
    // stays individual ready-made constants (`let clippingAncestors`); a LARGE run (React's
    // `ElementType`/`keyof JSX.IntrinsicElements` expands to ~170 tag literals) collapses to
    // ONE polyvar constructor `external fromTag: [#"a" | #"div" | …] => t` instead of
    // ~340 lines — same exactness (the polyvar admits exactly that set), leak-free. (#53)
    const literalRun = []
    let litSlot = -1
    for (const mt of memberTypes) {
        if (mt.isStringLiteral && mt.isStringLiteral()) {
            if (litSlot < 0) { litSlot = members.length; members.push(null) } // reserve position
            literalRun.push(String(mt.value))
            continue
        }
        // TS expands `boolean` to `true | false` — collapse to ONE fromBool arm. (#39)
        if (mt.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) {
            if (!sawBool) { sawBool = true; members.push({ type: { kind: 'boolean' }, name: 'Bool' }) }
            continue
        }
        // Anchor a discriminated arm to its own tag so distinct arms at the same prop path get
        // stable, tag-named records (`…TextConfig`) not order-numbered ones (`…Config2`). (#90)
        const disc = discriminantSeg(mt, ctx)
        const node = disc
            ? withPath(ctx, disc, () => classify(mt, ctx, propName, depth + 1))
            : classify(mt, ctx, propName, depth + 1)
        // DEEP imperfection check (#39): a member that is itself clean-KINDED can still
        // carry a fake inside (a callback whose return classified opaque renders as an
        // UNFLAGGED `=> string`). Reject the whole module — flag-don't-fake.
        if (!node || irHasImperfection(node)) return trial.rollback()
        // Constructor-name hint so emit produces clean `from*` names regardless of
        // how the member renders: `Element` -> fromElement, `Element[]` ->
        // fromElements (plural of the element's name), `File`/`File[]` ->
        // fromFile/fromFiles. A FUNCTION arm is named `Fn` (the TS-internal `__type`
        // symbol must not leak as `fromType`). Falls back in emit otherwise.
        // Constructor-name hint. NEVER leak the TS-internal `__type` symbol (anonymous
        // records/intersections like @floating-ui's `ClientRectObject = Prettify<…>`):
        // for an array of an anon element, derive from the element's RENDERED record name
        // (`array<clientRectObject>` -> fromClientRectObjects); a bare anon record from the
        // node's typeRef; a function arm -> `Fn`. (#39 review)
        const elem = asArray(mt, checker)
        const raw = typeName(mt)
        const en = elem && typeName(elem)
        const refName = (n) => (n && n.kind === 'typeRef' ? n.to.replace(/\.t$/, '') : null)
        // A non-array builtin container arm (`Map<string, OnClick>`) has the bare container name
        // (`Map`) for EVERY arm, so distinguish it by its value/element type — `MapOnClick` /
        // `MapOnHover` — else `from*` views collide. (#68)
        const contArg = (t) => {
            const args = (checker.getTypeArguments && (t.objectFlags & ts.ObjectFlags.Reference)) ? checker.getTypeArguments(t) : []
            const last = args[args.length - 1]
            const n = last && typeName(last)
            return (n && n !== '__type') ? pascal(n) : ''
        }
        // A TUPLE arm (SVG path `[cmd, …number]`, #72) is anonymous — name the `from*` view by its
        // ARITY (`Tuple3` -> fromTuple3) so distinct-arity arms don't collide on one ident.
        const name = (node && node.kind === 'tuple')
            ? 'Tuple' + node.params.length
            : elem
            ? (en && en !== '__type' ? en + 's' : (refName(node && node.of) ? refName(node.of) + 's' : undefined))
            : (raw && raw !== '__type' && isBuiltinContainer(mt, checker)) ? (raw + contArg(mt))
            : (raw && raw !== '__type') ? raw
            : (mt.getCallSignatures && mt.getCallSignatures().length) ? 'Fn'
            // A raw arm with NO TS type name — the bare `object` keyword → `JSON.t` (#149). Named from
            // the rendered type (`fromJson`) so it doesn't fall to a bare `fromraw`. Placed LAST so a
            // named raw arm (`HTMLElement` → `Dom.element`, `File` → `Webapi.File.t`) keeps its TS name.
            : refName(node) || (node && node.kind === 'raw' ? pascal(node.res.replace(/\.t$/, '')) : undefined)
        members.push({ type: node, name })
    }
    // Fold the literal run into its reserved slot: collapse a large set to one `tagSet`
    // polyvar arm; keep a small set as individual named constants. (#53)
    if (litSlot >= 0) {
        const uniq = [...new Set(literalRun)]
        const folded = uniq.length >= LITERAL_COLLAPSE_THRESHOLD
            ? [{ tagSet: uniq, name: 'Tag' }]
            : uniq.map((v) => ({ literal: v, name: v }))
        members.splice(litSlot, 1, ...folded)
    }
    // `T | null/void` in a consumer-PRODUCED position (a callback's return, #39):
    // `none` constant (unit cast — `()` compiles to `undefined`, exactly what `void`
    // returns; the library treats null/undefined alike here).
    if (opts.addNone) members.push({ none: true, name: 'none' })
    if (members.length < 2) return trial.rollback()
    // Constructor-ident COLLISION check (#39 review): two literals that camel to the same
    // ident (`'trap-focus'` vs `'trapFocus'`), or two same-named arms, would silently drop
    // a TS variant (emit's `seen` dedup). All-cases-or-flag: reject the module instead.
    // (A `tagSet` arm carries no collision risk — its polyvar values are the raw strings,
    // so `#"trap-focus"` and `#"trapFocus"` stay distinct; only ident-bearing arms count.)
    const identOf = (m) => m.tagSet ? 'fromTag' : m.literal !== undefined ? lower(pascal(m.literal)) : m.none ? 'none' : ('from' + (m.name ? pascal(m.name) : (m.type && m.type.kind) || 'value'))
    const idents = members.map(identOf)
    if (new Set(idents).size !== idents.length) return trial.rollback()
    // (The MODULE name was minted with the early registration above — named alias/hint wins; an
    // anonymous union is path-anchored, not bare-prop + counter, #96.)
    const deps = new Set()
    for (const m of members) { if (m.type) collectRefKeys(m.type, deps) }
    // Sit with the records it references (first dep's home); else the prop's own
    // domain module (so anonymous prop-unions land in <Component>Types, not Common).
    if (deps.size) home = depHome(deps, ctx.shared, home) // prefer a non-sink dep's home so a sink never gains an out-edge (#115 pkg)
    // Note telling the caller how to build this opaque value (the `from*` ctors),
    // since the prop only shows `<Module>.t`. Mirrors the Dom-node note convention.
    // Name each constructor exactly as emit's `fromName` (emit.mjs) does, so the "build with …" hint is
    // always correct — INCLUDING an UNNAMED primitive arm (`fromString` for a `(string & {})` idiom
    // reduced to `string`, #210). Emit uses simple `titleCase` (capitalize first char) for an unnamed
    // member's kind/res, NOT full `pascal`; mirror that so `string` → `fromString`. Previously the note
    // required EVERY member to carry a `.name`, so one unnamed arm silently dropped the whole hint from
    // the prop (e.g. styled-components' `as` → `WebTarget.t`).
    const titleCase = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1)
    const ctorName = (m) =>
        m.tagSet ? `${name}.fromTag`
            : m.literal ? `${name}.${lower(pascal(m.literal))}`
                : m.none ? `${name}.none`
                    : m.name ? `${name}.from${pascal(m.name)}`
                        : `${name}.from${titleCase(m.type && (m.type.kind === 'typeRef' ? String(m.type.to).replace(/\.t$/, '') : (m.type.res || m.type.kind)) || 'value')}`
    const note = `was \`${checker.typeToString(type).replace(/ \| (null|undefined)\b/g, '')}\` — opaque; build with ${members.map(ctorName).join(' / ')}`
    // Fill the already-registered entry in place (it is what the self-reference points at).
    // `_construct`/`_coversNullish` were set at registration — both depend only on `opts`/the member
    // TYPES, so they are known before the build and must be visible to a self-referential re-entry.
    entry.home = home
    entry.members = members
    entry.deps = deps
    entry.note = note
    // #242: readers for fields every record arm shares. Their field types become direct refs of this
    // module, so add them to `deps` (drives both module planning and emit's intra-file ordering).
    const getters = sharedArmGetters(members, ctx.shared)
    if (getters.length) { entry.sharedGetters = getters; for (const g of getters) collectRefKeys(g.type, deps) }
    if (members.some((m) => isHighchartsSeriesOptionsNode(m.type))) entry._highchartsSeriesUnion = true
    // STRUCTURAL DEDUP, the last builder to get it (#180). Records and tag variants have always
    // collapsed an identical shape into one entry; `opaqueUnion` registered unconditionally, so two
    // distinct `type.id`s that widen to the same module each got their own — blend emitted
    // `ColumnDefinition` and `ColumnDefinition2` with byte-identical bodies. That is not cosmetic:
    // each `module` declares its own abstract `type t`, so a value built through one CANNOT be passed
    // where the other is expected, and the consumer's only escape is a cast this project refuses to
    // emit. Scoped per home, like the others. A SELF-referential module can't falsely merge: its
    // members carry a ref keyed by its own `type.id`, so the signature differs from any other's.
    const sig = entry.home + '|' + entrySig(entry)
    const canon = ctx.shared.bySig.get(sig)
    if (canon && canon !== entry) {
        mergePublicAnchors(canon, entry)
        const i = ctx.shared.entries.indexOf(entry)
        if (i >= 0) ctx.shared.entries.splice(i, 1)
        ctx.shared.names.delete(entry.name)
        ctx.shared.byKey.set(key, canon)
        return ref(canon)
    }
    ctx.shared.bySig.set(sig, entry)
    return ref(entry)
    } catch (e) { trial.rollback(); throw e } // never leave a half-built entry behind (#174 review)
}

/** True if a callback/type node tree contains anything we won't fake (unknown/any/review/opaque). */
function nodeImperfect(t) {
    if (!t || typeof t !== 'object') return false
    if (['unknown', 'any', 'review', 'opaque'].includes(t.kind)) return true
    if (t.of && nodeImperfect(t.of)) return true
    if (t.ret && nodeImperfect(t.ret)) return true
    if (t.thisArg && nodeImperfect(t.thisArg)) return true
    if (t.arg && nodeImperfect(t.arg)) return true
    if (Array.isArray(t.params)) return t.params.some(nodeImperfect)
    return false
}

/**
 * Own VALUE properties carried on a callable type — the object side of a
 * callable-with-properties interface/intersection (i18next's `t.locale`, framer-motion's
 * `motion.div`). Vendor/lib-declared members (`FC.displayName`, `Function.bind`) are not the
 * library's own surface and don't qualify; neither does a class-static `prototype`. PHANTOM
 * BRAND markers don't either: a `$`-prefixed name (i18next's `TFunction.$TFunctionBrand`) or a
 * property whose type resolves to `never` (a `never` property can't exist at runtime) is a
 * compile-time-only nominal tag, and counting it would needlessly reroute a plain callable
 * through the opaque-module path. (#103)
 * @param {ts.TypeChecker} checker
 * @param {ts.Node} decl  location for symbol->type resolution
 * @returns {ts.Symbol[]}
 */
function callableOwnProps(type, checker, decl) {
    return (type.getProperties() || []).filter((p) => {
        const n = p.getName()
        if (n === 'prototype' || /^[#_@$]/.test(n)) return false
        const d = p.declarations && p.declarations[0]
        if (!d || isVendorDecl(d)) return false
        try { if (checker.getTypeOfSymbolAtLocation(p, decl).flags & ts.TypeFlags.Never) return false } catch { /* unresolvable: keep — downstream classify flags it */ }
        return true
    })
}

/**
 * An overloaded function (≥2 call signatures) OR a callable-with-properties value (#103) has
 * no native ReScript type. Model it as an opaque-type module with one zero-cost `%identity`
 * ACCESSOR per signature — `external asReason: t => (option<…> => unit) = "%identity"` — so
 * EVERY overload stays callable with no runtime cost (the value passes straight through,
 * unchanged); a lone signature is exposed as `asFn`. Carried properties (`props`) additionally
 * emit runtime-real accessors: `@get external locale: t => string` for data,
 * `@send external setLocale: (t, string) => unit` for methods — no `%identity` involved.
 * The fidelity fallback for "can't @unboxed". Module mode only. Returns the prop's
 * `<Module>.t` typeRef, or null if it can't be modelled cleanly (the caller then flags it 🔍).
 * @param {ts.Symbol[]|null} props  carried value properties (callable-with-properties mode)
 * @returns {{kind:'typeRef', to:string, home:string, key:string} | null}
 */
function overloadModule(ctx, type, callSigs, propName, depth, props = null) {
    if (!ctx.shared) return null // needs the shared-type registry (module mode)
    const key = 't:' + type.id
    const ref = (e) => ({ kind: 'typeRef', to: e.name + '.t', home: e.home, key: e.key, ...(e.note ? { note: e.note } : {}) })
    if (ctx.shared.byKey.has(key)) return ref(ctx.shared.byKey.get(key))
    // REGISTER BEFORE BUILDING SIGNATURES — the fourth builder on this keyspace finally follows the
    // register-early invariant (#179). It already registered before classifying carried PROPERTIES
    // (a method returning the callable itself), but the SIGNATURE loop below ran first, so a
    // self-returning or mutually-recursive overload re-entered with no entry to find: instrumented,
    // one type re-enters four times at depths 2/4/6. It never broke in practice only because every
    // cyclic path happens to bail to `review` before reaching the old registration point — correct by
    // accident of the depth/imperfection gates, not by construction. Name and home are computable up
    // front (home is refined below and again after props; emit late-binds it for keyed refs, #128).
    const trial = registryTrial(ctx)
    try {
    const base = pascal(typeName(type) || stableAnonBase(ctx, type, propName))
    const name = uniqueName(base, ctx.shared) // a MODULE name; anonymous -> path-anchored (#96)
    let home = homeOf(type, ctx)
    const entry = seedPublicAnchor(
        { key, kind: 'opaque', variant: (props && props.length) ? 'callable' : 'overload', name, home, sigs: [], deps: new Set(), note: '' },
        type, ctx, 'opaque', base, home,
    )
    ctx.shared.byKey.set(key, entry)
    ctx.shared.entries.push(entry)
    // Build a callback node per signature; bail (→ review) if any param/return can't be typed.
    const sigs = entry.sigs
    const used = new Set()
    for (const s of callSigs) {
        const fn = functionNode(s, ctx, propName, depth + 1)
        if (nodeImperfect(fn)) return trial.rollback()
        // accessor name: `as` + the first param's NAME when descriptive (reason -> asReason);
        // else the React-event type (e: MouseEvent -> asMouse); else a no-arg `asThunk`.
        const p0 = s.getParameters()[0]
        const pname = p0 && p0.getName()
        const ev = fn.params && fn.params[0] && fn.params[0].kind === 'event' ? /ReactEvent\.(\w+)\.t/.exec(fn.params[0].res) : null
        let base = pname && pname.length > 1 ? 'as' + pascal(pname)
            : ev ? 'as' + pascal(ev[1])
            : !fn.params || fn.params.length === 0 ? 'asThunk'
            : pname ? 'as' + pascal(pname) : 'asFn'
        let accessor = base, n = 2
        while (used.has(accessor)) accessor = base + n++
        used.add(accessor)
        sigs.push({ accessor, fn })
    }
    if (sigs.length < 2 && !(props && props.length)) return trial.rollback()
    if (sigs.length === 1) sigs[0].accessor = 'asFn' // one way to call it — the descriptive per-overload name adds nothing
    const deps = entry.deps
    for (const s of sigs) collectRefKeys(s.fn, deps)
    // Home pick runs TWICE for a callable: this best-effort pass sees only sig-derived deps (props
    // aren't classified yet — nested entries built inside them read `entry.home` for their own
    // naming/home picks, so it must be plausible now), then the pick re-runs after carried-prop
    // classification with the complete dep set (#128). Re-homing post-registration is safe because
    // render homes are LATE-BOUND: makeResolveRef resolves a keyed ref through the registry entry,
    // so refs minted during prop classification (recursion cache, records referencing this module)
    // never strand on a stale mint-time home. For a CALLABLE, both picks are `nonSinkOnly` — a
    // `module <Name> = {…}` never sinks into a primitive sink, even when the SIGNATURE's only dep is
    // a sink (`(x: string|number) => …`); it keeps its own module. Overloads keep the legacy pick.
    const isCallable = !!(props && props.length)
    if (deps.size) home = depHome(deps, ctx.shared, home, isCallable) // prefer a non-sink dep's home so a sink never gains an out-edge (#115 pkg)
    entry.home = home // refine the registration made above (late-bound at emit for keyed refs, #128)
    const members = []
    const dropped = []
    if (props && props.length) {
        const prevP = ctx.produced
        for (const p of props) {
            const jsName = p.getName()
            const pt = ctx.checker.getTypeOfSymbolAtLocation(p, ctx.decl)
            const psigs = pt.getCallSignatures()
            if (psigs.length) {
                const fn = functionNode(psigs[0], ctx, jsName, depth + 1)
                if (nodeImperfect(fn)) { dropped.push(jsName); continue }
                members.push({ jsName, fn })
            } else {
                // read OFF the received value — consumer-received, like class getters (#50 review)
                ctx.produced = false
                const node = withPath(ctx, jsName, () => classify(pt, ctx, jsName, depth + 1))
                ctx.produced = prevP
                if (nodeImperfect(node)) { dropped.push(jsName); continue }
                members.push({ jsName, get: node })
            }
        }
        ctx.produced = prevP
        for (const m of members) collectRefKeys(m.fn || m.get, deps)
        entry.props = members
        // #128: prop-derived deps are in — re-run the home pick so a callable whose only deps
        // come from its props co-locates with them (axios-style `defaults: Config`). The SELF
        // dep (a method returning the callable, `create(): Client`) is excluded: it resolves to
        // this entry's own pre-pick home and would out-vote the real prop deps. Safe
        // post-registration because render homes are late-bound (see the pick above).
        // `nonSinkOnly`: a callable whose props are ALL sink-homed (e.g. only `size: string|number`
        // → CommonTypes) keeps its OWN module rather than sinking a `module <Name> = {…}` into a
        // primitive sink — CommonTypes stays the leaf of primitive unions.
        if (deps.size) entry.home = depHome([...deps].filter((k) => k !== key), ctx.shared, entry.home, true)
    }
    const viewList = sigs.map((s) => `${name}.${s.accessor}`).join(' / ')
    entry.note = props && props.length
        ? `was callable-with-properties \`${typeName(type) || 'function'}\` — opaque; call via ${viewList}${members.length ? `; props: ${members.map((m) => m.jsName).join(', ')}` : ''}${dropped.length ? `; ⚠️ propert${dropped.length === 1 ? 'y' : 'ies'} NOT bound (couldn't be typed): ${dropped.join(', ')}` : ''}`
        : `was overloaded \`${typeName(type) || 'function'}\` (${callSigs.length} call signatures) — opaque; view with ${viewList}`
    return ref(entry)
    } catch (e) { trial.rollback(); throw e } // never leave a half-built entry behind (#179)
}

/**
 * Make a valid lowercase ReScript TYPE name (types must start lowercase, can't
 * be reserved words or start with a digit). `Size` -> `size`, `type` -> `type_`.
 * @param {string} s
 * @returns {string}
 */
function lower(s) {
    // de-acronym a leading uppercase run so `HTMLInputTypeAttribute` -> `htmlInputTypeAttribute`
    // (not `hTMLInput…`); a plain name just gets its first char lowercased.
    let n = s.replace(/^([A-Z]+)([A-Z][a-z])/, (_, run, next) => run.toLowerCase() + next)
    if (n === s) n = s.charAt(0).toLowerCase() + s.slice(1)
    n = n.replace(/[^a-zA-Z0-9_]/g, '_')
    if (RESCRIPT_RESERVED.has(n) || /^[0-9]/.test(n)) n = n + '_'
    return n
}

/**
 * Handle a union type `A | B`. In order: all string-literals -> `@as` variant;
 * all booleans -> `bool`; a genuine multi-runtime-type union (e.g. string|number,
 * string|string[]) -> an `@unboxed` untagged variant IF every member has a
 * distinct runtime type; otherwise flag for human `review` (structured) or fall
 * back to `opaque`/string (CSS-ish unions).
 * @param {ts.Type} type
 * @param {object} ctx
 * @param {string} propName
 * @param {number} [depth]
 * @returns {object}  an IR type node
 */
function unionNode(type, ctx, propName, depth = 0) {
    const hasUndefinedValue = type.types.some((t) => t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    const node = unionNodeCore(type, ctx, propName, depth)
    // A record/component property spells absence with its optional field marker; all other value
    // positions need an explicit option layer. Construct-only return views already include a
    // `none` constructor, and a pure void/undefined union is simply unit.
    if (!hasUndefinedValue || ctx.nullishAsOptionalDepth === depth || node.kind === 'unit' || node._coversNullish) return node
    return { kind: 'option', of: node }
}

function unionNodeCore(type, ctx, propName, depth = 0) {
    const { checker } = ctx
    // Separate null/undefined/void from the value arms. The wrapper above preserves a
    // void/undefined arm as option except where a property/parameter optional marker already
    // represents it. NOTE: the generator
    // runs with strictNullChecks OFF, so `null` is NOT a distinct union member here —
    // `T | null` already collapsed to `T`. The explicit-null case (#34, I-5) is recovered
    // syntactically at the component-prop level (see `syntacticNullable`). In a callback's
    // RETURN position (`ctx.inFnReturn`) a nullish/void arm is real coverage the consumer
    // must be able to produce — remembered here, surfaced as a `none` constant when the
    // return becomes a views module. (#39)
    // consume the syntactic-null hint (set by functionNode for THIS top return union only)
    const synNull = !!ctx.retSynNull
    if (ctx.retSynNull) ctx.retSynNull = false
    const hadNullish = synNull || type.types.some((t) => t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    let parts = type.types.filter(
        (t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void))
    )
    if (parts.length === 0) return { kind: 'unit' }
    if (parts.length === 1) return classify(parts[0], ctx, propName, depth + 1)

    // Collapse `T | (T & X)` to `T`. e.g. blend declares `value: string`, but the
    // component wrapper intersects it with React's `value?: string | number | readonly
    // string[]`, which TS distributes to `string | (string & readonly string[])`. The
    // `string & readonly string[]` part is uninhabitable (no value is both), so the type
    // is exactly `string` — emit it cleanly (not a flagged loose fallback). An
    // intersection counts as primitive `T` when one of its parts is that primitive.
    const primOf = (t) => {
        if (t.flags & ts.TypeFlags.String) return 'string'
        if (t.flags & ts.TypeFlags.Number) return 'number'
        if (t.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return 'boolean'
        if (t.flags & ts.TypeFlags.BigInt) return 'bigint'
        if (t.flags & ts.TypeFlags.Intersection) {
            const p = (t.types || []).map(primOf).find(Boolean)
            if (p) return p
        }
        return null
    }
    const prims = parts.map(primOf)
    if (prims.every(Boolean) && new Set(prims).size === 1) {
        return { kind: prims[0] } // 'string' | 'number' | 'boolean' | 'bigint' — all valid IR kinds
    }

    // Drop a `(string & {})` / `(number & {})` OPEN-LITERAL idiom arm that is REDUNDANT with a bare
    // `string`/`number` arm in the SAME union — `gap: string | number | (string & {})`. The idiom adds
    // no runtime type (only an editor autocomplete nudge, §#210), but the @unboxed builder below would
    // see TWO string-bucket members (bare `string` + the idiom, now reduced to `string` by classify),
    // fail its one-broad-type-per-`typeof`-bucket discriminability check, and bail the WHOLE union to a
    // loose `string` — silently dropping the `number` arm. Removing the redundant arm lets it resolve to
    // the clean `string | number` → `stringOrNumber`. A PURE-LITERAL open union (`"a" | "b" | (string &
    // {})`, no bare `string`) has no bare primitive to be redundant with, so it is untouched here and the
    // literal-variant path below still handles it (dropping the escape into a clean `@as` variant). (#210)
    const barePrims = new Set(parts.filter((t) => !(t.flags & ts.TypeFlags.Intersection)).map(primOf).filter(Boolean))
    if (barePrims.size) {
        const kept = parts.filter((t) => {
            const idiom = openPrimitiveIdiom(t) // 'string' | 'float' | null (null for brands & real records)
            return !idiom || !barePrims.has(idiom === 'float' ? 'number' : 'string')
        })
        if (kept.length !== parts.length) {
            parts = kept
            if (parts.length === 1) return classify(parts[0], ctx, propName, depth + 1)
        }
    }

    // Union of FIXED tuples over ONE primitive — `[boolean] | [boolean, boolean] | [boolean,
    // boolean, boolean]` (highcharts-react's `updateArgs`). Every arm is a runtime array of the
    // same element, differing only in LENGTH — which ReScript can't express anyway — so
    // `array<bool>` is the faithful shape. Was: fell through to a loose `string`, which can never
    // carry the array. Same-primitive only: a mixed tuple union stays the flagged fallback. (#98)
    const tupleElem = (t) => {
        if (!checker.isTupleType?.(t)) return null
        const es = checker.getTypeArguments(t) || []
        if (!es.length) return null
        const ps = es.map(primOf)
        return ps.every(Boolean) && new Set(ps).size === 1 ? ps[0] : null
    }
    const tElems = parts.map(tupleElem)
    if (tElems.every(Boolean) && new Set(tElems).size === 1) {
        return { kind: 'array', of: { kind: tElems[0] } }
    }

    // Sync-or-async VALUE: `T | Promise<T>` (hono's `fetch` returns
    // `Response | Promise<Response>`). Emit `promise<t>` with an ⓘ note — `await`
    // handles a bare T at runtime, so the promise view is the usable binding; an
    // @unboxed can't discriminate two object types and 'a would be unsound in
    // return position. (#24)
    if (parts.length === 2) {
        const pi = parts.findIndex((t) => typeName(t) === 'Promise')
        if (pi !== -1) {
            const other = parts[1 - pi]
            const arg = ((checker.getTypeArguments && checker.getTypeArguments(parts[pi])) || parts[pi].aliasTypeArguments || [])[0]
            if (arg && other && arg.id === other.id) {
                const inner = classify(other, ctx, propName, depth + 1)
                return { kind: 'promise', of: inner, note: `upstream is \`${checker.typeToString(other)} | Promise<…>\` — may also return the bare value synchronously; \`await\` handles both` }
            }
        }
    }

    // An all-DOM-event union (`InputEvent | FocusEvent | KeyboardEvent | … | Event` —
    // base-ui's distributed `ReasonToEvent<Reason>` conditionals): collapse to the safe
    // supertype `Dom.event`. Every member is `typeof "object"` so the `@unboxed`
    // discriminability check below can never succeed, and ONE such field used to poison
    // its whole record/callback into a string placeholder (probe I-1b/I-6). (#30)
    if (parts.length >= 2 && parts.every((t) => {
        const n = typeName(t) || ''
        return /Event$/.test(n) && isWebPlatformDecl(t)
    })) return { kind: 'raw', res: 'Dom.event' }

    // A union of instantiations of the SAME generic record — `BaseUIChangeEventDetails<R>`
    // over a 10-literal `R` distributes into 10 record types differing only in field
    // instantiation. Collapse to ONE record over the union's APPARENT members: the checker
    // unions each field across arms (`reason: "a" | "b" | …` -> enum variant, `event:
    // InputEvent | … | Event` -> Dom.event via the branch above). Without this the union
    // fell to an opaque placeholder, taking the whole callback with it (probe I-1). (#30)
    // An arm's identity symbol: direct for Object arms; for Intersection arms
    // (`interface & {}` — how `BaseUIChangeEventDetails<R, CustomProperties = {}>`
    // instantiates) descend to the first constituent that carries one.
    const armSym = (t) => {
        const direct = (t.getSymbol && t.getSymbol()) || t.symbol
        if (direct) return direct
        if (t.flags & ts.TypeFlags.Intersection) {
            for (const m of t.types || []) {
                const s = (m.getSymbol && m.getSymbol()) || m.symbol
                if (s) return s
            }
        }
        return null
    }
    // Guard: a CALLABLE arm (`CSSProperties & ((state) => CSSProperties)`) shares its
    // object constituent's symbol but is runtime-discriminable as a function — that
    // shape belongs to the @unboxed Style|Fn machinery below, not a record collapse.
    // Guard 2: skip when any arm's type ARGUMENTS carry a type parameter
    // (`ColumnDefinition<T> | …` in a generic component) — the collapsed record would
    // need the variable threaded through its reference (`columnDefinition<'a>`), which
    // this path doesn't do; those unions keep the previous (flagged) behavior.
    // (Regression caught by the benchmark gate on blend's DataTable.)
    const armHasTypeParam = (t, d = 0) => {
        if (!t || d > 3) return false
        if (t.flags & ts.TypeFlags.TypeParameter) return true
        if (t.flags & ts.TypeFlags.Intersection) return (t.types || []).some((m) => armHasTypeParam(m, d + 1))
        const args = [...(t.aliasTypeArguments || []), ...((checker.getTypeArguments && (t.objectFlags & ts.ObjectFlags.Reference) && checker.getTypeArguments(t)) || [])]
        return args.some((a) => armHasTypeParam(a, d + 1))
    }
    // Guard 3: skip when the arms are instantiations of a BUILTIN generic container, not a
    // user record. Every `Array<A> | Array<B>` (DateRangePicker's `PresetsConfig`), and equally
    // `Map<A> | Map<B>`, `Set<…>`, `Promise<…>`, `WeakMap<…>`, shares ONE global lib.es symbol
    // across its instantiations, so `armSym` matches across arms and the union would WRONGLY
    // collapse to one record built from the container's prototype methods (all inherited ->
    // `{...JsxDOM.domProps}`, the real shape lost). `#67` closed only arrays (`!isArrayType`);
    // `isBuiltinContainer` closes the whole container class (Map/Set/Promise/WeakMap/…) in one
    // check. NOT the broader `!isLibraryType` — that also excludes `@types`/csstype records that
    // legitimately collapse (regressed hono's `headerRecord` and react-markdown's `HastTypes.readonly`
    // to `string` in the bench). A first-party record like `@base-ui`'s `BaseUIChangeEventDetails<R>`
    // is no container, so the collapse this branch was built for still fires. (#68, was #65/#67)
    // A DISCRIMINATED union of object arms gets the LOSSLESS mapping FIRST: a `@tag(<field>)` variant
    // with one inline-record branch per arm, so each branch keeps its own fields at their REAL
    // requiredness (`Bezier` can't be built without its curve) and the runtime object stays flat with
    // the real tag. Tried BEFORE the same-generic-record collapse below, which is the fallback: it
    // flattens every arm's fields into ONE record with the arm-specific ones optional — complete, but
    // it cannot express "required only in this arm". `tagVariantNode` returns null (→ fall through)
    // when there's no clean string discriminant, or a branch field is generic/lossy, or an arm carries
    // inherited DOM attrs. Arms with IDENTICAL key sets (`BaseUIChangeEventDetails<R>` #30) have no
    // literal discriminant either, so they keep collapsing to one record. (#167, generalizes #65)
    if (parts.length >= 2 && parts.every((t) =>
        !isBuiltinContainer(t, checker) &&
        (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) &&
        t.getProperties().length > 0 &&
        !(t.getCallSignatures && t.getCallSignatures().length) &&
        !armHasTypeParam(t))) {
        const aliasName = type.aliasSymbol && type.aliasSymbol.getName()
        const symName = armSym(parts[0]) && armSym(parts[0]).getName()
        const named = (aliasName && /^[A-Z]/.test(aliasName)) ? aliasName : (/^[A-Z]/.test(symName || '') ? symName : null)
        const v = tagVariantNode(type, parts, ctx, propName, depth, named)
        if (v) return v
    }

    if (parts.length >= 2 && type.getProperties().length > 0 && parts.every((t) =>
        !isBuiltinContainer(t, checker) &&
        armSym(t) && armSym(t) === armSym(parts[0]) &&
        (t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) &&
        !(t.getCallSignatures && t.getCallSignatures().length) &&
        !armHasTypeParam(t))) {
        const aliasName = type.aliasSymbol && type.aliasSymbol.getName()
        const symName = armSym(parts[0]).getName()
        const named = (aliasName && /^[A-Z]/.test(aliasName)) ? aliasName : (/^[A-Z]/.test(symName || '') ? symName : null)
        return recordNode(type, ctx, propName, depth, named)
    }

    // A union of ANONYMOUS object literals that all share an IDENTICAL key set — e.g. useSkeletonBase's
    // return `{shouldRender,fallback:ReactNode,tokens:null,…} | {…,fallback:null,tokens:SkeletonTokensType,…}`.
    // Each anonymous `{…}` has its OWN `__type` symbol (so the same-generic-record collapse above, which
    // needs a SHARED symbol, misses them), and `isStructured` rejects `__type` objects → the union fell
    // to opaque → `string`. With identical keys they ARE one record whose fields are unioned across arms;
    // collapse via recordNode (the checker unions each field → `fallback: ReactNode|null`,
    // `tokens: null|Tokens` → option fields). Narrow gate (all anon objects + identical keys) keeps a
    // mixed `number | Partial<{…}>` out — arm 1 isn't an object. (#83)
    const isAnonObj = (t) => {
        if (checker.isArrayType?.(t)) return false
        if (t.getCallSignatures && t.getCallSignatures().length) return false
        if (!(t.flags & ts.TypeFlags.Object)) return false
        const s = t.getSymbol && t.getSymbol()
        return !!(s && s.getName() === '__type' && t.getProperties().length)
    }
    if (parts.length >= 2 && parts.every(isAnonObj)) {
        const keysOf = (t) => t.getProperties().map((p) => p.getName()).sort().join(',')
        const k0 = keysOf(parts[0])
        if (parts.every((t) => keysOf(t) === k0)) return recordNode(type, ctx, propName, depth)
    }

    // String-literal union -> `@as` variant. Also covers the `"a" | "b" | (string & {})`
    // open-ended-literal idiom (e.g. `HTMLInputTypeAttribute`): the `string & {}` autocomplete
    // escape is dropped so the binding is a clean shared variant of the known literals
    // (deduped by type.id into one `*Types.res` module, referenced everywhere).
    const isLit = (t) => t.isStringLiteral && t.isStringLiteral()
    const isStrBrand = (t) => (t.flags & ts.TypeFlags.Intersection) && (t.types || []).some((x) => x.flags & ts.TypeFlags.String)
    const litParts = parts.filter(isLit)
    if (litParts.length >= 2 && parts.every((t) => isLit(t) || isStrBrand(t))) {
        const members = dedupeCtors(litParts.map((t) => ({ as: t.value, ctor: pascal(t.value) }))) // (#33)
        // ANONYMOUS union -> path-anchored base (`dataTableColumnsTagColor`), never a bare prop
        // name whose collision counter renumbers on unrelated changes (#96); named alias keeps
        // its own name (#62).
        if (ctx.shared) return registerNamed(ctx, type, 'enum', typeName(type) ? lower(typeName(type)) : stableAnonBase(ctx, type, propName), { members })
        const key = lower(pascal(propName))
        if (!ctx.seenEnums.has(key)) {
            ctx.seenEnums.set(key, true)
            ctx.enums.push({ name: key, members })
        }
        return { kind: 'typeRef', to: key, _enum: true }
    }

    // boolean union (true|false)
    if (parts.every((t) => t.flags & (ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Boolean)))
        return { kind: 'boolean' }

    // Any renderable-React union -> React.element. Covers `ReactElement | ReactElement[]`
    // AND `children: ReactNode & (string | number)` which TS distributes into
    // `string | number | (ReactElement & string) | …` (the reactish parts are
    // intersections, so we detect those too). If React content is allowed at all,
    // React.element is the correct ReScript type (it covers strings/numbers as nodes).
    const isReactish = (t) => {
        const n = typeName(t)
        if (n && /ReactElement|ReactNode/.test(n)) return true
        if ((t.flags & ts.TypeFlags.Intersection) &&
            (t.types || []).some((x) => /ReactElement|ReactNode/.test(typeName(x) || ''))) return true
        const elem = asArray(t, checker)
        const en = elem && typeName(elem)
        return !!(en && /ReactElement|ReactNode/.test(en))
    }
    // A NARROWED children type — `children: string | number` merged with an inherited
    // `children?: ReactNode` — resolves to `ReactNode & (string | number)`, which TS distributes
    // to `string | number | (ReactElement & string) | (ReactPortal & number) | …`. Every
    // `<reactType> & <primitive>` part is an uninhabitable DISTRIBUTION ARTIFACT (a string isn't a
    // React element); the real inhabitable type is just `string | number`. When there's NO genuine
    // plain React part (a bare `ReactElement`/`ReactNode`, an array of it, or a render fn) but such
    // reactish-intersection artifacts ARE present, keep only the plain (non-intersection) parts so
    // the union resolves to its real narrowed type (`stringOrNumber`) instead of the lossy
    // `React.element`. (#64)
    const isReactishInter = (t) => (t.flags & ts.TypeFlags.Intersection) &&
        (t.types || []).some((x) => /React(Element|Node|Portal|Fragment)/.test(typeName(x) || ''))
    const hasPlainReactish = parts.some((t) => isReactish(t) && !(t.flags & ts.TypeFlags.Intersection))
    if (!hasPlainReactish && parts.some(isReactishInter)) {
        const kept = parts.filter((t) => !(t.flags & ts.TypeFlags.Intersection))
        if (kept.length) {
            parts = kept
            if (parts.length === 1) return classify(parts[0], ctx, propName, depth + 1)
        }
    }
    if (parts.some(isReactish)) {
        // `ReactElement | ((props, state) => ReactElement)` (base-ui's `render` prop).
        // The prop binds as `React.element` (the ergonomic common case — an @unboxed
        // `Element | Fn` does NOT compile: React.element is abstract, and untagged
        // variants need each payload's runtime shape statically known). The FUNCTION
        // form is recovered via a zero-cost `<prop>Fn` %identity wrapper emitted in the
        // component module, typed from the signature's EXACT extracted types — imperfect
        // params salvage to fresh type variables, but an imperfect RETURN drops the
        // helper (a faked return would feed wrong values into the library). (#46)
        const fnPart = parts.find((t) => t.getCallSignatures && t.getCallSignatures().length)
        if (fnPart) {
            const fn = functionNode(fnPart.getCallSignatures()[0], ctx, propName, depth)
            if (!irHasImperfection(fn.ret) && Array.isArray(fn.params) && fn.params.length) {
                fn.params = fn.params.map((p) => (irHasImperfection(p) ? { ...freshTypeVar(ctx), optional: p.optional } : p))
                return { kind: 'reactElement', renderFn: fn, note: `function form: wrap with \`${propName}Fn\` (zero-cost)` }
            }
            return { kind: 'reactElement', note: 'function form of this render prop is not bound — pass a React element' }
        }
        return { kind: 'reactElement' }
    }

    // A union of DOM node/element/fragment types (e.g. a portal `container?: Element |
    // DocumentFragment`) -> `Dom.element` (the ergonomic portal-target type). A note is
    // attached so the consumer knows a fragment / shadow-root target isn't covered.
    const isDomNodeType = (t) => {
        const n = typeName(t)
        // lib.dom-declared only: a vendor type merely NAMED *Element (@floating-ui's
        // VirtualElement — a plain object, not a DOM node) must not be swallowed into
        // Dom.element. (#39, same name-hijack guard family as #40's ShadowRoot fix.)
        return !!(n && (/Element$/.test(n) || n === 'Node' || n === 'DocumentFragment' || n === 'ShadowRoot')) && isWebPlatformDecl(t)
    }
    if (parts.every(isDomNodeType)) {
        const note = parts.some((t) => { const n = typeName(t); return n === 'DocumentFragment' || n === 'ShadowRoot' })
            ? `was \`${checker.typeToString(type).replace(/\s+/g, ' ')}\` — bound to Dom.element; a DocumentFragment/ShadowRoot target is not supported`
            : undefined
        return note ? { kind: 'raw', res: 'Dom.element', note } : { kind: 'raw', res: 'Dom.element' }
    }

    // Union of ARRAY types (e.g. `PresetsConfig = A[] | B[] | (A|B|C)[]`) -> `array<E>`.
    // If every member's element is the SAME type, E is that element; otherwise the element
    // is heterogeneous (often multiple object shapes that can't be discriminated) -> JSON.t,
    // so the prop is usable (`array<JSON.t>`) rather than a flagged string placeholder.
    const arrElems = parts.map((p) => asArray(p, checker))
    if (arrElems.every(Boolean)) {
        const sameElem = arrElems.every((e) => e.id != null && e.id === arrElems[0].id)
        if (sameElem) return { kind: 'array', of: classify(arrElems[0], ctx, propName, depth + 1) }
        // Heterogeneous elements (e.g. PresetsConfig's `A[] | B[] | (A|B|C)[]`): collect the
        // distinct element types and bind as a tagged-variant + converter; else `array<JSON.t>`.
        // Collect the distinct element types. A genuine union element `(A|B|C)` expands to
        // its logical members (enum literals re-grouped to their enum); an enum element or a
        // single type stays as one.
        const elemTypes = []
        for (const e of arrElems) {
            if (e.isUnion && e.isUnion() && !(e.flags & ts.TypeFlags.EnumLike)) elemTypes.push(...unionMembers(checker, e))
            else elemTypes.push(e)
        }
        const seen = new Set(), distinct = []
        for (const e of elemTypes) { if (e.id != null && !seen.has(e.id)) { seen.add(e.id); distinct.push(e) } }
        const opaque = distinct.length >= 2 ? opaqueUnion(ctx, type, distinct, propName, depth) : null
        return { kind: 'array', of: opaque || { kind: 'raw', res: 'JSON.t' } }
    }

    // Union of BUILTIN CONTAINERS — `Map<string, OnClick> | Map<string, OnHover>`, `Set<A> | Set<B>`,
    // `Promise<A> | Promise<B>`. Each arm types cleanly on its own (a single `Map<K,V>` → `Map.t<K,V>`),
    // but all arms are `object` at runtime, so the @unboxed variant below can't discriminate them and
    // would drop the whole union to `string`. Bind it as an opaque module with one construct-only
    // `from*` view per arm — the SAME faithful treatment the array-union above gets. Arms are named by
    // their value/element type (`fromMapOnClick`/`fromMapOnHover`) since the bare container name repeats.
    // (#68 — the union-of-arrays companion for the other lib.es containers)
    if (parts.length >= 2 && parts.every((t) => isBuiltinContainer(t, checker))) {
        const opaque = opaqueUnion(ctx, type, parts, propName, depth)
        if (opaque) return opaque
    }

    // Genuine multi-runtime-type union (string|number, string|string[],
    // boolean|"indeterminate", …). Emit a ReScript UNTAGGED (@unboxed) variant —
    // type-safe AND zero-cost (the raw value reaches JS, no %identity, no wrapper).
    // Sound only when members are runtime-discriminable: at most ONE broad type per
    // JS `typeof` bucket (string/number/boolean/array), but several distinct string/
    // number LITERALS may coexist as bare `@as("…")` constructors (distinct constant
    // values) — e.g. `boolean | "indeterminate"` -> Bool(bool) | @as("indeterminate") Indeterminate.
    // TS expands `boolean` into `true | false`, so collapse those into one `bool`.
    // NB the candidate pass below is SPECULATIVE and its `memberOf` calls REGISTER records — which
    // leaves orphans when the candidate is rejected (#178). It is deliberately NOT rolled back here:
    // a speculative registration is load-bearing. `boundedPastDepth` treats an already-registered
    // type as safe to link past MAX_DEPTH ("registered → link"), so un-registering at bail time
    // silently degrades a LATER legitimate deep reference to a `string` placeholder — measured on
    // blend, where `pointOptionsObject` vanished from `point.options` and `optionsToObject` fell to
    // `string` while top-level bucket counts stayed put. Orphan removal has to be a reachability
    // sweep AFTER traversal, not a rollback during it; tracked in #178.
    let hasBool = false, hasString = false, hasNumber = false, hasBigInt = false
    const strLits = [], numLits = [], others = []
    let buildable = true
    for (const p of parts) {
        if (p.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) hasBool = true
        else if (p.flags & ts.TypeFlags.StringLiteral) strLits.push(p)
        else if (p.flags & ts.TypeFlags.NumberLiteral) numLits.push(p)
        else if (p.flags & ts.TypeFlags.String) hasString = true
        else if (p.flags & ts.TypeFlags.Number) hasNumber = true
        // `bigint` is its own JS `typeof` bucket; broad `bigint` AND bigint literals (`1n`) fold
        // into one `Big(bigint)` arm (no `@as` for bigint literals).
        else if (p.flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) hasBigInt = true
        else {
            const m = memberOf(p, ctx, propName, depth)
            if (!m) { buildable = false; break }
            others.push(m)
        }
    }
    if (buildable) {
        const members = []
        const usedRt = new Set()
        const usedCtor = new Set()
        const uniqueCtor = (base) => { let c = base, i = 2; while (usedCtor.has(c)) c = base + i++; usedCtor.add(c); return c }
        const claim = (rt) => { if (usedRt.has(rt)) return false; usedRt.add(rt); return true }
        // Stable order so structurally-identical unions get one shared name: bool,
        // string (broad OR literals), number (broad OR literals), then arrays/others.
        if (hasBool && claim('boolean')) members.push({ ctor: uniqueCtor('Bool'), type: { kind: 'boolean' } })
        if (hasString) { if (claim('string')) members.push({ ctor: uniqueCtor('Str'), type: { kind: 'string' } }) }
        else if (strLits.length && claim('string')) {
            for (const l of strLits) members.push({ ctor: uniqueCtor(pascal(String(l.value))), as: String(l.value) })
        }
        if (hasNumber) { if (claim('number')) members.push({ ctor: uniqueCtor('Num'), type: { kind: 'number', _float: true } }) }
        else if (numLits.length && claim('number')) {
            for (const l of numLits) members.push({ ctor: uniqueCtor('N' + String(l.value).replace(/[^0-9a-zA-Z]/g, '_')), as: l.value, _num: true })
        }
        if (hasBigInt && claim('bigint')) members.push({ ctor: uniqueCtor('Big'), type: { kind: 'bigint' } })
        for (const m of others) { if (!claim(m.rt)) { buildable = false; break } members.push({ ctor: uniqueCtor(m.ctor), type: m.type }) }

        if (buildable && members.length >= 2) {
            // Name by STRUCTURE so identical unions share one type — EXCEPT function-bearing
            // ones (a signature has no short structural token), which are named after the
            // prop (`formAction`, `virtualItemHeight`). A member using a type variable (a
            // sync-or-async `=> 'a` return) makes the variant generic (`formAction<'a>`).
            const hasFn = members.some((m) => m.type && m.type.kind === 'callback')
            const deps = new Set()
            for (const m of members) collectRefKeys(m.type, deps)
            // Function-bearing variants can't be named structurally (a signature has no short
            // token) — anchor by path, not the bare prop name + churny counter (#96).
            const legacyName = hasFn ? null : unboxedName(members)
            let sname = hasFn ? stableAnonBase(ctx, type, propName) : legacyName
            // #190: an enumerated structural name is useful for a SMALL runtime union
            // (`stringOrNumber`) and unusable for a large literal set (hono's 60 HTTP statuses).
            // A named large union follows the upstream alias; an anonymous one follows the stable
            // owner/property path. This is ADDITIVE: `legacyName` is emitted as a permanent type
            // alias, so existing consumer annotations keep compiling. The manifest then locks the
            // readable assignment for every future run, even if this allocation rule evolves.
            // Only an upstream alias is a better permanent name. Anonymous/checker-synthetic unions
            // keep the existing stable structural/path convention — EXCEPT a name past the char cap
            // below, which is capped to a prefix+hash (#200); a small structural name is untouched.
            const upstreamName = typeName(type)
            const largeStructural = !hasFn && members.length > STRUCTURAL_UNBOXED_NAME_MAX_MEMBERS && upstreamName && upstreamName !== '__type'
            if (largeStructural && !ctx.shared) {
                sname = lower(upstreamName)
            }
            // #200: cap a bloated ANONYMOUS enumerated name (a NAMED large union already took the readable
            // upstream name above). Keep as many WHOLE leading member tokens as fit in ~40 chars (no
            // mid-token cut) + `shapeHash(legacyName)`. `legacyName` is a pure function of the members, so
            // the capped name is SHORT, deterministic, and DEDUP-PRESERVING (identical members -> identical
            // capped name -> identical `u:` key). Drops the 2000-char list; not kept as an alias.
            if (!hasFn && !largeStructural && legacyName && legacyName.length > STRUCTURAL_UNBOXED_NAME_MAX_CHARS) {
                const toks = unboxedTokens(members)
                let prefix = ''
                for (const t of toks) { if (prefix && (prefix + 'Or' + t).length > 40) break; prefix += (prefix ? 'Or' : '') + t }
                // `.slice(0, 40)` also caps a single first token that alone exceeds 40 chars (the loop
                // adds the first token in full), so the name stays bounded even in that pathological case.
                sname = lower((prefix || toks[0] || '').slice(0, 40)) + 'Etc' + shapeHash(legacyName)
            }
            // A fn-bearing union over ONE record/enum (base-ui's per-component
            // `style`/`className` over its state record) is named after that dep
            // (`accordionRootState` + `style` -> `accordionRootStyle`) — otherwise 178
            // same-prop unions would degrade to style2..style178. (#22)
            if (hasFn && ctx.shared && deps.size === 1) {
                const d = ctx.shared.byKey.get([...deps][0])
                if (d && d.name) sname = lower(pascal(d.name.replace(/State$/, '')) + pascal(propName))
            }
            const tvars = new Set()
            for (const m of members) collectTypeVars(m.type, tvars)
            const tparams = tvars.size ? [...tvars] : undefined
            if (ctx.shared) {
                // Primitive-only variants have no TS source -> home `CommonTypes`. A variant
                // referencing a record/enum (object payload, or a fn over `menuItemType`)
                // lives WITH that type's module so `CommonTypes` stays a dependency-free sink
                // and never gets SCC-merged. Deduped via the structural `u:` key — the name
                // alone is NOT the key: two components sharing a prop name but differing in
                // payload (per-component state records) must get two distinct types. (#22)
                const key = 'u:' + sname + ':' + members.map((m) => (m.as !== undefined ? '@' + m.as : typeSig(m.type))).join('|')
                if (ctx.shared.byKey.has(key)) return refTo(ctx.shared.byKey.get(key))
                const compatNames = []
                let home = 'CommonTypes'
                if (deps.size) home = depHome(deps, ctx.shared, home) // prefer a non-sink dep's home so a sink never gains an out-edge (#115 pkg)
                const entry = seedPublicAnchor(
                    {
                        key, kind: 'unboxed', name: uniqueName(sname, ctx.shared), base: sname, home,
                        members, deps, tparams, compatNames,
                        ...(largeStructural ? { _readableUnionName: lower(upstreamName) } : {}),
                    },
                    type, ctx, 'unboxed', sname, home,
                )
                ctx.shared.byKey.set(key, entry)
                ctx.shared.entries.push(entry)
                return refTo(entry)
            }
            if (!ctx.seenUnboxed.has(sname)) {
                ctx.seenUnboxed.set(sname, true)
                const compatNames = []
                if (largeStructural && legacyName !== sname && !ctx.seenUnboxed.has(legacyName)) {
                    ctx.seenUnboxed.set(legacyName, true)
                    compatNames.push(legacyName)
                }
                ctx.unboxed.push({ name: sname, members, tparams, compatNames })
            }
            return tparams ? { kind: 'typeRef', to: sname, _unboxed: true, tparams } : { kind: 'typeRef', to: sname, _unboxed: true }
        }
    }

    // Not cleanly discriminable. Flag for human review ONLY if a member is
    // genuinely structured (function / array / named object) — those need a real
    // decision. String-ish unions (CSSObject['width'] = string & {} | Globals |
    // number, etc.) are fine as `string` → loose, matching the canonical bindings.
    // A TAGGED tuple — a fixed tuple whose FIRST element is a string-literal (or literal-union), i.e.
    // a discriminant-headed `[cmd, …payload]` (SVG path segments, #72). Only these become opaque-module
    // views; an UNtagged tuple union (hono's `(handler, route)`) is left to its existing behavior.
    const isTaggedTuple = (t) => {
        if (!checker.isTupleType?.(t)) return false
        const ps = checker.getTypeArguments(t) || []
        if (!ps.length) return false
        const head = ps[0]
        const lits = (head.isUnion && head.isUnion()) ? head.types : [head]
        return lits.length > 0 && lits.every((h) => h.flags & ts.TypeFlags.StringLiteral)
    }
    const isStructured = (t) => {
        if (t.getCallSignatures && t.getCallSignatures().length) return true // function
        if (isTaggedTuple(t)) return true // tagged tuple (SVG path `[cmd, …number]` arms, #72)
        if (asArray(t, checker)) return true // array
        if (t.flags & ts.TypeFlags.NonPrimitive) return true // the bare `object` keyword → a `JSON.t` arm (#149)
        const s = t.getSymbol && t.getSymbol()
        if ((t.flags & ts.TypeFlags.Object) && s && s.getName() !== '__type' && t.getProperties().length) return true // named object
        return false
    }
    // The block below does TWO things, and only one of them should widen for anonymous arms:
    // build a views module (≥2 structured arms), else FLAG FOR REVIEW. The review flag is calibrated
    // for NAMED structured arms — "those need a real decision" — so `isStructured` above keeps its
    // named-only criterion. Widening it wholesale sent single-object unions like base-ui's
    // `Padding` (`number | {top?, …}`, one object arm, no module possible) from ⚪ loose to 🔍 review:
    // the same emitted `string`, a worse bucket, 8 components off the usable list.
    //
    // What SHOULD widen is only the module attempt. `{a: string} | {b: number}` bound three different
    // ways depending on position — a views module as an ARRAY element (that branch has its own check
    // with no `__type` exclusion, added in #65 explicitly to route AROUND this gate) and a flagged
    // `string` as a plain prop or record field, with the module built and unused in the same file:
    //     type holder = { one: string /* ⚪ was `Anon` */, many: array<Anon.t> }
    // Anonymous arms are exactly what a library writes inline (`{label, days} | {from, to}`), so the
    // exclusion dropped the common case. Named arms, identical key sets (#30) and a clean string
    // discriminant (#167) were already covered; this closes the gap between them. (#181)
    // OBJECT arms only. Arrays, tuples and the bare `object` keyword are deliberately left to their
    // existing behaviour — an UNTAGGED tuple union (hono's `(handler, route)`) is not meant to become
    // a views module, and including them here turned `[string] | [string, number]` into one.
    const moduleArms = parts.filter((t) => {
        if (checker.isTupleType?.(t) || asArray(t, checker)) return false
        if (t.flags & ts.TypeFlags.Intersection) return (t.getProperties && t.getProperties().length) > 0
        return !!(t.flags & ts.TypeFlags.Object) && t.getProperties && t.getProperties().length > 0 // named OR anonymous
    })
    if (moduleArms.length >= 2 && !parts.some(isStructured)) {
        // Anonymous-arm union that the named-only gate would have skipped entirely: try the module,
        // and on failure fall through to the SAME loose/review handling as before — never worse.
        const opaque = opaqueUnion(ctx, type, unionMembers(checker, type), propName, depth, retViewOpts(ctx, propName, hadNullish))
        if (opaque) return opaque
    }
    if (parts.some(isStructured)) {
        // ≥2 "structured" members that can't be discriminated by an @unboxed
        // variant (abstract objects / arrays) -> an opaque-type module with
        // zero-cost `from*` constructors. Two shapes qualify: multiple named
        // object types (e.g. customPresets), OR object | array<object> (e.g.
        // `Element | Element[]`, `File | File[]`) — the array is structured too,
        // so we count it. A single object alone still falls through to review.
        const structuredParts = parts.filter((t) => {
            if (isTaggedTuple(t)) return true // tagged tuple arm (#72)
            if (asArray(t, checker)) return true
            if (t.flags & ts.TypeFlags.NonPrimitive) return true // bare `object` keyword → `JSON.t` arm (#149)
            // An INTERSECTION object (`TextInputV2Dropdown = SingleSelectV2Props & { position }`) usually
            // has no `getSymbol()` of its own (only an aliasSymbol), so it was dropped here — leaving an
            // `Obj | Obj[]` union with just 1 structured part → `string`. Count it by its properties so
            // `Obj | Obj[]` reaches `opaqueUnion`. (#79)
            if (t.flags & ts.TypeFlags.Intersection) return (t.getProperties && t.getProperties().length) > 0
            const s = t.getSymbol && t.getSymbol()
            return (t.flags & ts.TypeFlags.Object) && s && t.getProperties().length
        })
        if (structuredParts.length >= 2) {
            const opaque = opaqueUnion(ctx, type, unionMembers(checker, type), propName, depth, retViewOpts(ctx, propName, hadNullish))
            if (opaque) return opaque
        }
        // Consumer-PRODUCED return union (`(closeType) => boolean | HTMLElement | null | void`,
        // #39): even ONE structured arm qualifies for a views module here, because the
        // consumer only needs to CONSTRUCT the value — `FinalFocusTarget.fromBool(true)` /
        // `.fromHTMLElement(el)` / `.none`. Construct-only is complete coverage in this
        // direction; in receive positions the honest flag stays.
        if (ctx.inFnReturn && ctx.produced !== false) {
            const v = opaqueUnion(ctx, type, parts, propName, depth, retViewOpts(ctx, propName, hadNullish))
            if (v) return v
        }
        return { kind: 'review', text: checker.typeToString(type) }
    }
    if (ctx.inFnReturn && ctx.produced !== false) {
        const v = opaqueUnion(ctx, type, parts, propName, depth, retViewOpts(ctx, propName, hadNullish))
        if (v) return v
    }
    return { kind: 'opaque', text: checker.typeToString(type) }
}

/** opaqueUnion options for a callback-RETURN position: a `none` constant when the TS
 *  return allows null/void, and a `<Prop>Target` module name. (#39) */
function retViewOpts(ctx, propName, hadNullish) {
    if (!ctx.inFnReturn || ctx.produced === false) return {}
    return { addNone: !!hadNullish, nameHint: pascal(propName) + 'Target' }
}

/**
 * If `t` is an `Array<X>` / `ReadonlyArray<X>`, return its element type `X`,
 * else null.
 * @param {ts.Type} t
 * @param {ts.TypeChecker} checker
 * @returns {ts.Type | null}
 */
function asArray(t, checker) {
    if (checker.isArrayType && checker.isArrayType(t)) return checker.getTypeArguments(t)[0]
    const n = typeName(t)
    if ((n === 'ReadonlyArray' || n === 'Array') && checker.getTypeArguments) {
        const a = checker.getTypeArguments(t)
        if (a && a[0]) return a[0]
    }
    return null
}

/**
 * A PROVABLY-BOUNDED leaf shape (#72): an array element that is a union whose every arm is a TAGGED
 * tuple (`[string-literal head, …string|number]`) and/or `Array<literal|primitive>` — the SVG
 * path-data shape (`Array<SVGPathCommand> | [SVGPathCommand, number] | …`). It bottoms out at
 * literals/numbers in ≤2 levels (no records, no object/union refs), so it CANNOT expand unboundedly —
 * safe to classify even past `MAX_DEPTH` (the depth bound exists only to truncate UNBOUNDED record
 * graphs). Lets the deep Highcharts `d` reach the opaque-module-views path instead of `array<JSON.t>`.
 * Requires ≥1 tagged tuple (the discriminant) so plain primitive-array unions don't match.
 */
function isBoundedTaggedTupleUnion(elem, checker) {
    if (!elem || !(elem.isUnion && elem.isUnion())) return false
    const PRIM = ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.Number |
        ts.TypeFlags.NumberLiteral | ts.TypeFlags.EnumLike
    let sawTagged = false
    for (const a of elem.types) {
        if (checker.isTupleType?.(a)) {
            const ps = checker.getTypeArguments(a) || []
            if (!ps.length) return false
            const head = ps[0]
            const lits = (head.isUnion && head.isUnion()) ? head.types : [head]
            if (!(lits.length && lits.every((h) => h.flags & ts.TypeFlags.StringLiteral))) return false
            for (let i = 1; i < ps.length; i++) if (!(ps[i].flags & PRIM)) return false
            sawTagged = true
        } else {
            const ae = asArray(a, checker)
            if (!ae) return false
            const lits = (ae.isUnion && ae.isUnion()) ? ae.types : [ae]
            if (!lits.every((h) => h.flags & PRIM)) return false
        }
    }
    return sawTagged
}

/**
 * Map one union member to an `@unboxed` variant constructor, or null if it can't
 * be one (objects/functions). `rt` is the runtime kind (`string`/`number`/
 * `boolean`/`array`) used to check discriminability — two members may NOT share
 * an `rt`, because untagged variants discriminate via JS `typeof`/`Array.isArray`.
 * @param {ts.Type} t
 * @param {object} ctx
 * @param {string} propName
 * @param {number} depth
 * @returns {{ctor:string, rt:string, type:object} | null}
 */
function memberOf(t, ctx, propName, depth) {
    const c = ctx.checker
    if (t.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral)) return { ctor: 'Str', rt: 'string', type: { kind: 'string' } }
    if (t.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) return { ctor: 'Num', rt: 'number', type: { kind: 'number', _float: true } }
    if (t.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return { ctor: 'Bool', rt: 'boolean', type: { kind: 'boolean' } }
    if (t.flags & (ts.TypeFlags.BigInt | ts.TypeFlags.BigIntLiteral)) return { ctor: 'Big', rt: 'bigint', type: { kind: 'bigint' } }
    // The bare `object` keyword (`NonPrimitive`) as an @unboxed arm — e.g. `string | object`. It's a
    // runtime `typeof "object"`, DISJOINT from the primitive arms, so it CAN be discriminated. Typed
    // `Dict.t<JSON.t>` (a recognized untagged-variant object shape) — NOT `JSON.t`, which is an
    // ambiguous shape the compiler rejects as a co-payload with `string`. Its `rt:'object'` also makes
    // `object | Config` (two object arms) fail the @unboxed `claim('object')` and fall to the opaque
    // module, exactly as #149 intends. (#149 follow-up)
    if (t.flags & ts.TypeFlags.NonPrimitive) return { ctor: 'Obj', rt: 'object', type: { kind: 'dict', of: { kind: 'raw', res: 'JSON.t' } } }
    const elem = asArray(t, c)
    if (elem) {
        // inArrayElem: an element record's field-`any` may become a generic (`item<'a>`) —
        // it threads cleanly through `array<…>` (proven by `items`). Set BEFORE memberOf,
        // which is what actually builds the element record. (#50)
        const prevAE = ctx.inArrayElem; ctx.inArrayElem = true
        const inner = memberOf(elem, ctx, propName, depth)
        // bounded tagged-tuple union element (SVG path data) — safe past MAX_DEPTH (#72)
        const ed = isBoundedTaggedTupleUnion(elem, c) ? 0 : depth + 1
        let elemType = inner ? inner.type : classify(elem, ctx, propName, ed)
        ctx.inArrayElem = prevAE
        // HONEST-OPAQUE element (#72): an array whose element can't be modelled (opaque/review/
        // unknown) must NOT silently fake the element as `string` (old `Arr(array<string>)`), and
        // must NOT drop the whole arm (the #71 regression → bare `string`). Keep the array and type
        // the element as `JSON.t` — the sanctioned opaque-value mapping — so `string | X[]` stays
        // `Str(string) | Arr(array<JSON.t>)`. (A self-recursive union bottoms out at the unionNode
        // recursion guard → JSON.t, so it stays finite here too.)
        if (irHasImperfection(elemType)) elemType = { kind: 'raw', res: 'JSON.t' }
        const ctor = inner ? inner.ctor + 'Arr' : 'Arr'
        return { ctor, rt: 'array', type: { kind: 'array', of: elemType } }
    }
    // A single function member -> runtime `typeof "function"` (distinct from string/number/
    // boolean/object/array). Only ONE allowed (`claim('function')` enforces it). Enables
    // `string | (fn)` (formAction) and `number | (fn)` (virtualItemHeight) as @unboxed.
    // FLAG-DON'T-FAKE GATE on the RETURN: a fn member whose return classified
    // opaque/review/unknown returns null so the WHOLE prop keeps its honest ⚠️ REVIEW
    // flag — inside a shared @unboxed the fake would render as an UNFLAGGED
    // `=> string` (e.g. finalFocus's `=> boolean | void | HTMLElement | null`) that
    // actively feeds wrong values INTO the library. (Caught by code review on #39's
    // PR.) PARAM imperfections are SALVAGED instead of gated (#41): each unmodellable
    // param becomes a fresh type variable — `Fn('x => …)` — the type system's own
    // "you receive something unnameable" signal (params flow library -> consumer, so
    // a hole the consumer must annotate beats both a fake `string` and losing the
    // whole otherwise-good callback).
    if (t.getCallSignatures && t.getCallSignatures().length) {
        const fn = functionNode(t.getCallSignatures()[0], ctx, propName, depth)
        if (irHasImperfection(fn.ret)) return null
        if (Array.isArray(fn.params) && fn.params.some(irHasImperfection)) {
            fn.params = fn.params.map((p) => (irHasImperfection(p) ? freshTypeVar(ctx) : p))
        }
        return { ctor: 'Fn', rt: 'function', type: fn }
    }
    // NB: a bare untyped `Function` arm (`easing?: string | Function`) is deliberately NOT given an
    // `@unboxed` member — its `JsFn.t` payload is an ABSTRACT type, so ReScript can't statically know
    // its runtime tag to discriminate the untagged variant (same limit as `React.element`, #46). Such
    // a union falls back to the honest loose `string` rather than an uncompilable `@unboxed`. (#120)
    // NOTE: an INTERSECTION arm with a call signature (`CSSProperties & ((state) =>
    // CSSProperties)`, base-ui's resolved style shape) is caught by the branch above —
    // the checker surfaces constituents' call signatures on the intersection, and at
    // runtime the value IS a function, so `Fn` is the honest mapping. (#22)

    // A `CSSProperties` member -> runtime `typeof "object"` (one allowed via
    // claim('object')). Enables base-ui's `style: CSSProperties | ((state) =>
    // CSSProperties)` as `@unboxed Style(JsxDOM.style) | Fn(state => JsxDOM.style)`
    // — exact and zero-cost. (#22)
    if (typeName(t) === 'CSSProperties') return { ctor: 'Style', rt: 'object', type: { kind: 'style' } }

    // A Ref-family member (`RefObject<HTMLElement>`) -> runtime `typeof "object"`,
    // rendered as the standard ref type — same name list classify() uses for solo ref
    // props (shared REF_NAMES). Enables `boolean | RefObject<…> | (fn)` (base-ui's
    // initialFocus/finalFocus) as `@unboxed Bool | Ref | Fn`. (#39)
    if (REF_NAMES.test(typeName(t) || '')) {
        return { ctor: 'Ref', rt: 'object', type: { kind: 'domRef' } }
    }

    // A `Record<string, V>` / `{ [k: string]: V }` member -> runtime object (a dict),
    // distinct from an array arm (`Array.isArray`) and the single allowed object arm via
    // `claim('object')`. Enables `Record<string, ReactNode> | Array<…>` (Select's `items`)
    // as `@unboxed Dict(Dict.t<…>) | Items(array<…>)`. Purely STRUCTURAL (string index, no
    // named props), so — unlike the named-object arm below — it does NOT exclude library
    // types: `Record` itself is declared in lib.es5. (#50)
    const isObjectish = t.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)
    if (isObjectish && t.getProperties().length === 0) {
        const si = c.getIndexInfoOfType && c.getIndexInfoOfType(t, ts.IndexKind.String)
        if (si && si.type) return { ctor: 'Dict', rt: 'object', type: { kind: 'dict', of: classify(si.type, ctx, propName, depth + 1) } }
    }

    // A single ANONYMOUS inline-object member (e.g. `string | { key, color }`) -> runtime
    // `typeof "object"` (distinct from string/number/boolean/array). Only ONE is allowed
    // (two objects can't be discriminated); `claim('object')` in unionNode enforces that.
    // Restricted to anonymous literals (`__type`): expanding a NAMED cross-domain object
    // here would pull large interconnected graphs (e.g. Highcharts) into one SCC.
    const sym = t.getSymbol && t.getSymbol()
    if (isObjectish && (sym && sym.getName()) === '__type' && t.getProperties().length > 0 && !isLibraryType(t)) {
        const node = classify(t, ctx, propName, depth + 1)
        if (node && node.kind === 'typeRef' && !node._enum && !node._unboxed) {
            return { ctor: pascal(node.to), rt: 'object', type: node }
        }
    }
    // A single NAMED object arm is normally NOT expanded (a cross-domain named object pulls large
    // interconnected graphs into one SCC). BUT a PROVABLY-BOUNDED record (all-leaf / shallow,
    // cycle-guarded) is safe: it materializes as a bounded subtree, so `boolean | ShadowOptionsObject`
    // becomes `@unboxed Bool | Shadow` and `CSSObject | TooltipStyleOptions` an object views union,
    // instead of the whole field collapsing to a `string` REVIEW. The bounded gate is exactly what
    // the exclusion above was protecting against. (#115 item 1)
    if (isObjectish && sym && sym.getName() && sym.getName() !== '__type' &&
        t.getProperties().length > 0 && t.getCallSignatures().length === 0 &&
        boundedPastDepth(t, ctx, c, PAST_BOUND_CAP, new Set())) {
        const node = classify(t, ctx, propName, depth + 1)
        if (node && node.kind === 'typeRef' && !node._enum && !node._unboxed) {
            return { ctor: pascal(node.to), rt: 'object', type: node }
        }
    }
    return null // named/library/Date/function objects — not expanded here
}

/**
 * Derive a STRUCTURAL name for an untagged variant from its members, so two
 * unions with the same shape get the same name (and are deduped into one type).
 * e.g. `string | string[]` -> `stringOrStringArray`, `string | number` -> `stringOrNumber`.
 * @param {Array<{ctor:string, type:object}>} members
 * @returns {string}
 */
function unboxedTokens(members) {
    const tokType = (t) => {
        switch (t.kind) {
            case 'string': return 'String'
            case 'number': return 'Number'
            case 'boolean': return 'Bool'
            case 'bigint': return 'BigInt'
            case 'array': return tokType(t.of) + 'Array'
            case 'reactElement': return 'Element'
            case 'typeRef': return pascal(t.to)
            default: return 'Value'
        }
    }
    // bare `@as("indeterminate")` literal members contribute their value (Indeterminate);
    // payload members contribute their structural token (String/Number/…).
    return members.map((m) => (m.as !== undefined ? pascal(String(m.as)) : tokType(m.type)))
}
function unboxedName(members) {
    return lower(unboxedTokens(members).join('Or'))
}

/**
 * Map a function/callback type to an IR callback node, classifying EVERY parameter
 * and the real return type. A param matching a React event becomes `ReactEvent.X.t`.
 * If a param/return can't be typed exactly it stays opaque/unknown and the emitter
 * flags the whole prop (rather than emitting a half-correct signature).
 * @param {ts.Signature} sig
 * @param {object} ctx
 * @param {string} propName
 * @param {number} [depth]
 * @returns {{kind:'callback', params:object[], ret:object}}
 */
function functionNode(sig, ctx, propName, depth = 0) {
    const { checker } = ctx
    // POLARITY (#39 review): `ctx.produced` tracks who constructs the value being
    // classified (true/undefined = the CONSUMER produces it — prop values, returns of
    // consumer-provided callbacks; false = the LIBRARY produces it — callback params).
    // It FLIPS at each fn boundary: for a fn of polarity P, params are !P and the return
    // is P. Construct-only views (literal/none arms) are only sound where produced holds.
    // inFnReturn must also not leak from an enclosing return into nested params.
    const P = ctx.produced !== false
    const prevRet = ctx.inFnReturn, prevProduced = ctx.produced
    ctx.inFnReturn = false
    ctx.produced = !P
    // A `this`-typed callback — `(this: Point, tooltip: Tooltip) => …` (Highcharts formatters):
    // JS invokes the consumer's function with `this` bound to the DATA CARRIER. Dropping it
    // produced a callback that type-checks but can't reach the value it's about (the tooltip
    // formatter's Point). ReScript expresses this exactly — `@this ((point, tooltip) => …)`,
    // where the first param binds `this` — so classify it like a param (library-produced). (#98)
    const thisArg = sig.thisParameter
        ? classify(checker.getTypeOfSymbolAtLocation(sig.thisParameter, ctx.decl), ctx, propName, depth + 1)
        : null
    const params = sig.getParameters().map((pp) => {
        // An optional param `reason?: T` (or one with a default) -> `option<T>` (emit wraps it).
        // Parameter symbols don't carry SymbolFlags.Optional reliably, so read the declaration's
        // `?`/initializer. The optional marker is the one option layer even when an aliased inner
        // type still exposes a checker-visible `| void`.
        const pdecl = pp.valueDeclaration
        const optional = (pp.getFlags() & ts.SymbolFlags.Optional) !== 0 ||
            !!(pdecl && ts.isParameter(pdecl) && (pdecl.questionToken || pdecl.initializer))
        let pt = checker.getTypeOfSymbolAtLocation(pp, ctx.decl)
        if (optional) pt = checker.getNonNullableType(pt)
        const n = typeName(pt)
        // hasOwnProperty guard: a param whose type resolves to a name like `toString`/`valueOf`
        // must not match an inherited Object.prototype member (which would be a native function).
        let node = (n && Object.prototype.hasOwnProperty.call(REACT_EVENTS, n))
            ? { kind: 'event', res: REACT_EVENTS[n] }
            : optional
            ? classifyOptionalField(pt, ctx, propName, depth + 1, null, true)
            : classify(pt, ctx, propName, depth + 1)
        // A callback PARAM typed `T | null` (e.g. `(item: string | null) => void`) is a value the
        // library PASSES to the consumer, so the consumer must handle null -> `Nullable.t<T>`.
        // strictNullChecks-off strips it from the resolved type; recover from the syntactic node,
        // mirroring the return path's `| null` recovery and top-level props. (#63 validation)
        if (!optional && node.kind !== 'event' && pdecl && ts.isParameter(pdecl) && pdecl.type) {
            const nb = syntacticNullability(pdecl.type)
            node = applyNullable(applyOptionalValue(node, nb), nb)
        }
        return optional ? { ...node, optional: true } : node
    })
    ctx.inFnReturn = prevRet
    ctx.produced = prevProduced
    const retType = sig.getReturnType()
    // `void | Promise<void>` (a handler that may be sync OR async, e.g. formAction) -> a
    // polymorphic return `'a`: it accepts both `=> unit` and `=> promise<unit>` handlers,
    // with `'a` inferred per call site. (Makes the enclosing variant generic.)
    let ret
    if (retType.isUnion && retType.isUnion()) {
        const hasVoid = retType.types.some((t) => t.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))
        const hasPromise = retType.types.some((t) => typeName(t) === 'Promise')
        if (hasVoid && hasPromise) ret = { kind: 'typeVar', name: "'a" }
    }
    if (!ret) {
        const retVoid = !!(retType.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))
        if (retVoid) {
            ret = { kind: 'unit' }
        } else {
            // Mark the RETURN position: a return of polarity P keeps the fn's polarity —
            // for a consumer-provided callback (P=true) the return is CONSUMER-produced,
            // so a non-discriminable union may become a construct-only views module
            // (`FinalFocusTarget.fromBool/…/none`) instead of a review flag. (#39)
            // An explicit `| null` in the return is REAL coverage the consumer must be
            // able to produce, but strictNullChecks-off absorbs it from the resolved
            // type — recover it from the SYNTACTIC return node (the I-5 technique).
            let retNode = sig.declaration && sig.declaration.type
            while (retNode && ts.isParenthesizedTypeNode(retNode)) retNode = retNode.type // #194 review: `(T | null)`
            const retNb = syntacticNullability(retNode)
            const synNull = !!(retNb && retNb.hasNull)
            const prev = ctx.inFnReturn, prevNull = ctx.retSynNull, prevProd = ctx.produced
            ctx.inFnReturn = true
            ctx.retSynNull = synNull
            ctx.produced = P
            ret = classify(retType, ctx, propName, depth + 1)
            // Recover undefined/void even when strictNullChecks-off collapsed the resolved union,
            // then preserve an independent null arm outside it (`Nullable.t<option<T>>`). A views
            // module that already exposes `none` marks itself so neither wrapper is duplicated.
            ret = applyNullable(applyOptionalValue(ret, retNb), retNb)
            // #194 review: a callback whose return is `Promise<T | null>` also needs the inner promise-arg
            // null recovered (the top-level `applyNullable` above only sees the `Promise<…>` node, not a union).
            ret = recoverPromiseArgNullable(ret, retNode)
            ctx.inFnReturn = prev
            ctx.retSynNull = prevNull
            ctx.produced = prevProd
        }
    }
    return thisArg ? { kind: 'callback', params, ret, thisArg } : { kind: 'callback', params, ret }
}

/**
 * A stable structural signature for an IR type node — identical structures produce
 * identical strings. typeRefs key on the registry `key` (stable across naming) so two
 * fields pointing at the same canonical record match; classRefs key on the sink target
 * only (the `self` flag is ignored — in a shared module it always renders to the sink).
 * Used to dedup structurally-identical records (Fix B, the generic-instantiation explosion).
 * @param {object} t
 * @returns {string}
 */
function typeSig(t) {
    if (!t || typeof t !== 'object') return JSON.stringify(t)
    switch (t.kind) {
        case 'typeRef': return 'R(' + (t.key || t.to) + (t.tparams ? '<' + t.tparams.join(',') + '>' : '') + ')'
        case 'classRef': return 'C(' + t.home + '.' + t.to + ')'
        case 'array': return 'A[' + typeSig(t.of) + ']'
        case 'tuple': return 'T[' + (t.params || []).map(typeSig).join(',') + ']'
        case 'nullable': return 'N[' + typeSig(t.of) + ']'
        case 'option': return 'O[' + typeSig(t.of) + ']'
        case 'dict': return 'D[' + typeSig(t.of) + ']'
        case 'map': return 'M[' + typeSig(t.mapKey) + ',' + typeSig(t.mapVal) + ']'
        case 'set': return 'S[' + typeSig(t.of) + ']'
        case 'promise': return 'P[' + typeSig(t.of) + ']'
        // Param OPTIONALITY and a `@this` arg both change what renderType emits (`option<string> => unit`
        // vs `string => unit`; a leading bound `this`), so they must be in the signature — two shapes
        // that render differently must never dedup onto one entry, or whichever registers first wins
        // and the other binding silently becomes over-restrictive or unsound. (#183 review)
        case 'callback': return 'F(' + (t.thisArg ? '@this' + typeSig(t.thisArg) + ';' : '') +
            (t.params || []).map((x) => (x && x.optional ? '?' : '') + typeSig(x)).join(',') + ')=>' + typeSig(t.ret || { kind: 'unit' })
        case 'event': return 'E(' + t.res + ')'
        case 'raw': return 'raw(' + t.res + ')'
        case 'typeVar': return 'V(' + t.name + ')'
        // The TAG VALUES are the type — `[#"body"]` and `[#"text"]` are different ReScript types, so
        // they must hash apart. This is what stops hono's `TypedResponse<…,'body'>` and `…,'text'>`
        // from deduping onto one record: as flagged opaques they both hashed to `opaque` and merged,
        // leaving `text`/`json` on a record whose comment read `"body"`. JSON-encoded so no tag value
        // can forge a separator (#183's lesson). (#177)
        case 'polyTag': return 'PT' + JSON.stringify(t.tags)
        case 'number': return t._float ? 'numF' : 'num'
        // opaque / review / unknown / any all render to the SAME `opaqueFallback` (string),
        // so they're interchangeable for dedup — normalize, ignoring the (display-only) text.
        case 'opaque':
        case 'review':
        case 'unknown':
        case 'any': return 'opaque'
        // Both render their PAYLOAD (`React.component<x>` / `React.ref<Nullable.t<x>>`), so the
        // payload is part of the shape — the default branch below would have hashed every
        // `React.component<…>` alike. (#183 review)
        case 'reactComponent': return 'RC[' + typeSig(t.of) + ']'
        case 'reactRef': return 'RR[' + typeSig(t.of) + ']'
        default: return t.kind
    }
}

/** Structural signature of a whole record entry (spread + type params + each field's
 *  name/optionality/type). Two records with the same signature are interchangeable. */
function recordSig(entry) {
    return 'sp:' + (entry.spread || '') + '|tp:' + ((entry.tparams || []).join(',')) + '|' +
        entry.fields.map((f) => f.name + (f.optional ? '?' : '') + ':' + typeSig(f.type)).join(';')
}

/**
 * A DISCRIMINATED UNION type → a ReScript `@tag(<field>)` variant with one inline-record branch per
 * arm. This is the LOSSLESS mapping for `Base & (A | B)` and friends: each branch carries its own
 * fields at their REAL requiredness, so `Bezier` cannot be constructed without its curve — the
 * guarantee the flatten-optional record (#63 C2 / #167) has to give up. Verified against the
 * compiler: the runtime value is a FLAT object with the real tag (`{transitionType: "bezier",
 * enterDuration: …, bezier: […]}`), exactly what the library expects, and reads compile to
 * `c.transitionType === "bezier"` — so this is zero-cost, no coercion story needed.
 *
 *     @tag("transitionType")
 *     type rowAnimationConfig =
 *       | @as("bezier") Bezier({enterDuration: float, enterOffset: float, duration: float, …})
 *       | @as("spring") Spring({enterDuration: float, enterOffset: float, stiffness: float, …})
 *
 * Same machinery `--variant-props` (#65) applies to a component's top-level props, now for a NESTED
 * type. Returns null — caller falls back to the flatten-optional record — when the shape can't carry
 * a faithful variant:
 *   · no CLEAN string discriminant (a prop in every arm typed as one DISTINCT string literal per
 *     arm). A presence-based discriminant (`mode?: undefined` vs `mode: "single"`) has no literal to
 *     tag, and non-distinct literals can't address a branch.
 *   · a branch field that is GENERIC (an inline-record payload can't declare a free type var →
 *     "Unbound type parameter") or IMPERFECT (a `⚪`/`⚠️`/`🛑` flag can't be rendered in
 *     inline-record position, and dropping it would break flag-don't-fake).
 *   · an arm carrying INHERITED DOM attrs — the flattened record spreads `...JsxDOM.domProps` for
 *     those, and an inline record admits no spread.
 * Naming, dedup, deps, cycle-guarding and the #90 stable-name hash all work exactly as for a record
 * (a variant is a plain type declaration, so it rides in the same `type rec … and …` groups). (#167)
 * @returns {{kind:'typeRef', to:string}|null}
 */
function tagVariantNode(type, parts, ctx, propName, depth, typeName = null) {
    const { checker } = ctx
    const isInherited = (p) => {
        const d = p.declarations && p.declarations[0]
        const f = (d && d.getSourceFile().fileName) || ''
        return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost)/.test(f)
    }
    // The discriminant literal is read SYNTACTICALLY, from the property's declaration node. Resolving
    // it through the checker (`getTypeOfSymbolAtLocation`) forces type resolution earlier than the rest
    // of the pipeline expects, and that measurably REORDERS unrelated output — record fields, enum
    // members and polyvar tag lists across blend's 3300 shared types shifted position — even for unions
    // that never became a variant. Bisected: the member-name gates above are side-effect-free, this call
    // was the whole cause. The declaration node needs no resolution at all.
    // Trade-off: a discriminant written through an ALIAS (`type Kind = "bezier"; {kind: Kind}`) is not
    // matched, so that union keeps the flattened record — complete, just less precise than a variant.
    const litOf = (arm, name) => {
        const p = arm.getProperties().find((s) => s.getName() === name)
        for (const d of (p && p.declarations) || []) {
            if (ts.isPropertySignature(d) && d.type && ts.isLiteralTypeNode(d.type) && ts.isStringLiteral(d.type.literal)) {
                return d.type.literal.text
            }
        }
        return null
    }
    if (parts.length > TAG_VARIANT_MAX_ARMS) return null // 118-arm Highcharts unions: see the constant
    // Depth seatbelt (#170): the cycle guard above the branch build is the real fix for
    // self-reference, but no path through this function may ever be UNBOUNDED again — a shape we
    // haven't imagined (mutual recursion threading types the guard doesn't key on) must degrade to
    // the record collapse, exactly as records themselves degrade past MAX_DEPTH.
    if (depth > MAX_DEPTH) return null
    // GATE 1, and deliberately the cheapest one — it reads member NAMES only, never resolving a
    // property's type, so a union that will not become a variant is left in exactly the state the
    // collapse below expects. (Resolving types here perturbs the checker's member ordering, which
    // showed up as pure reordering churn across blend/base-ui.)
    //
    // The variant only EARNS its verbosity when the flattened record would actually lose something.
    // Arms with an IDENTICAL member set (name + optionality) — `BaseUIChangeEventDetails<R>` over a
    // 10-literal `R`, base-ui's whole change/highlight-event family (#30) — collapse LOSSLESSLY into
    // one record whose discriminant is an enum field; re-expressing that as 10 branches with identical
    // payloads is pure duplication, and it would force a pattern match to read a field that is always
    // present. So identical-member-set unions keep the record; the variant is for arms that genuinely
    // differ, where only it can say "required in THIS arm". (#167)
    const memberSig = (a) => a.getProperties().map((p) => p.getName() + ((p.getFlags() & ts.SymbolFlags.Optional) ? '?' : '')).sort().join(',')
    const sig0 = memberSig(parts[0])
    if (parts.every((a) => memberSig(a) === sig0)) return null
    // GATE 2: no arm may carry inherited DOM attrs (an inline record can't spread `JsxDOM.domProps`).
    if (parts.some((a) => a.getProperties().some(isInherited))) return null

    // The discriminant: a prop of arm 0 that is a single DISTINCT string literal in EVERY arm.
    let tag = null, lits = null
    for (const cand of parts[0].getProperties().map((p) => p.getName())) {
        const ls = parts.map((a) => litOf(a, cand))
        if (ls.some((l) => l == null)) continue
        if (new Set(ls).size !== ls.length) continue
        tag = cand; lits = ls; break
    }
    if (!tag) return null

    // REGISTER BEFORE BUILDING BRANCHES — the cycle guard (#170). A self-referential discriminated
    // union (`MenuEntry = Item | Submenu({entries: MenuEntry[]})` — trees, menus, comment threads,
    // ASTs) re-enters this function from inside its own branch build; the early registration below is
    // what that re-entry finds, resolving the loop to a `typeRef` to the in-progress entry — the
    // ReScript output is the faithful recursive variant (`type rec menuEntry = …`, self-reference via
    // the emit-side SCC grouping). Building-before-registering (the first shipped version) had NO
    // guard, so the re-entry restarted the branch build unboundedly: stack overflow, and the whole
    // component silently dropped from the output — strictly worse than 1.3.0's flagged placeholder.
    //
    // SANDBOXED via the shared `registryTrial` (#173 consolidated it): `classify` has REGISTRY side
    // effects — a branch field mints records, enums and opaque modules as it resolves — so a bail must
    // restore the registry exactly, including the early entry below and every name minted. Same helper
    // `opaqueUnion` uses, so the register-early invariant has ONE implementation.
    const shared = ctx.shared
    const trial = registryTrial(ctx)
    const rollback = () => trial.rollback()
    // The transaction spans naming, registration, the branch build AND finalization — a throw
    // anywhere inside rolls back and rethrows. Opening it only around the build (the first cut)
    // left the registration itself unguarded, so an exception there shipped an entry with EMPTY
    // branches, which later crashed the emitter reading `ctor`. (#174 review)
    try {

    // Names are computable before the build (they depend only on the path/typeName), so the entry can
    // register first. Named exactly as a record is (#90/#96): a NAMED union keeps the library's name;
    // an anonymous one is anchored to its property PATH (home stem added only in shared mode).
    const pathPascal = (ctx.path && ctx.path.length ? ctx.path : [propName]).map(pascal).join('')
    const base = typeName ? lower(typeName) : lower(pathPascal) + 'Config'
    let entry = null // shared-mode early entry; branches filled in place after the build
    if (shared) {
        const key = entryKey(ctx, type)
        if (shared.byKey.has(key)) return refTo(shared.byKey.get(key)) // cycle re-entry or already built
        const home = homeOf(type, ctx)
        const sharedBase = (typeName ? lower(typeName) : lower(home.replace(/Types$/, '')) + pathPascal + 'Config') + rbNameSuffix(ctx)
        entry = seedPublicAnchor(
            { key, kind: 'tagVariant', name: uniqueName(sharedBase, shared), base: sharedBase, home, deps: new Set(), tag, branches: [] },
            type, ctx, 'tagVariant', sharedBase, home,
        )
        // #211: NOT healed (`healGhostRecords` is record-only), but carry the source `type` so the concrete
        // rebuild's `srcGeneric` closure-walk can detect a GENERIC tagVariant twin reached as a field
        // inside a record wrapper — symmetric with `recordNode`'s `_heal.type`. (#211 review — jagguji)
        entry._heal = { type }
        shared.byKey.set(key, entry)
        shared.entries.push(entry)
    } else {
        if (ctx.seenRecords.has(base)) return { kind: 'typeRef', to: base } // cycle re-entry or already built
        ctx.seenRecords.set(base, true)
    }

    const usedCtors = new Set()
    const branches = entry ? entry.branches : []
    const prevInRecord = ctx.inRecordField
    ctx.inRecordField = true // a shared type can't mint component type vars for `any` (#31)
    const prevPath = ctx.path
    if (type.id != null) ctx.visiting?.add(type.id) // same in-progress marker records carry
    try {
        for (let i = 0; i < parts.length; i++) {
            let ctor = pascal(lits[i]) || `Case${i}`
            while (usedCtors.has(ctor)) ctor += '_'
            usedCtors.add(ctor)
            // Each branch is named relative to the variant (or its path) — the same anchor a record
            // uses — so a nested anonymous `{…}` inside a branch gets a stable name (#90).
            ctx.path = typeName ? [typeName] : (prevPath || [propName])
            const fields = parts[i].getProperties()
                .filter((p) => p.getName() !== tag && !/^__@/.test(p.getName()))
                .map((p) => {
                    const optional = (p.getFlags() & ts.SymbolFlags.Optional) !== 0
                    let t; try { t = checker.getTypeOfSymbolAtLocation(p, ctx.decl) } catch { return null }
                    // Same syntactic-nullability recovery record fields get: strictNullChecks is off,
                    // so `| null` / `| undefined` live only on the declaration node. (#63 C5)
                    const propSigs = (p.declarations || []).filter((dd) => ts.isPropertySignature(dd) && dd.type)
                    const ownSigs = propSigs.filter((dd) => !isVendorDecl(dd))
                    const ownDecl = ownSigs.length === 1 ? ownSigs[0] : (propSigs.length === 1 ? propSigs[0] : null)
                    const nb = ownDecl && ownDecl.type && syntacticNullability(ownDecl.type)
                    const node = withPath(ctx, p.getName(), () => classifyOptionalField(t, ctx, p.getName(), depth + 1, nb, optional))
                    return {
                        name: p.getName(),
                        optional: optional || !!(nb && (nb.hasUndef || nb.hasVoid)) || indexedAccessOptional(ownDecl && ownDecl.type, checker),
                        type: applyNullable(node, nb),
                    }
                })
            if (fields.some((f) => !f)) return rollback()
            branches.push({ literal: lits[i], ctor, fields })
        }
    } finally {
        ctx.inRecordField = prevInRecord
        ctx.path = prevPath
        if (type.id != null) ctx.visiting?.delete(type.id)
    }
    // Robustness gate (#65): a free type var can't be declared by an inline-record payload, and a
    // lossy field would lose its bucket flag there. Either way the flattened record serves better —
    // and `rollback()` un-registers the early entry, so the fallback starts from a clean registry.
    const tv = new Set()
    for (const b of branches) for (const f of b.fields) collectTypeVars(f.type, tv)
    if (tv.size) return rollback()
    if (branches.some((b) => b.fields.some((f) => irHasImperfection(f.type)))) return rollback()
    if (!branches.some((b) => b.fields.length)) return rollback() // every branch bare: the enum says it all

    if (!shared) {
        // Single-file mode: the name was reserved up front; land the declaration now.
        ctx.records.push({ name: base, tag, branches })
        return { kind: 'typeRef', to: base }
    }
    for (const b of branches) for (const f of b.fields) collectRefKeys(f.type, entry.deps) // incl. self-key -> `type rec`
    // Structural dedup, scoped per home module — same rule records use (#61 follow-up). The entry is
    // already registered (cycle guard), so a hit must also RETRACT it: drop it from entries, release
    // its minted name, and redirect its key to the canonical — recordNode's exact dance. NB a
    // SELF-referential variant can never falsely merge: its sig embeds its own anchor base via the
    // self typeRef, so two distinct recursive variants with different names hash apart.
    const sig = entry.home + '|' + entrySig(entry)
    const canon = shared.bySig.get(sig)
    if (canon && canon !== entry) {
        mergePublicAnchors(canon, entry)
        const i = shared.entries.indexOf(entry)
        if (i >= 0) shared.entries.splice(i, 1)
        shared.names.delete(entry.name)
        shared.byKey.set(entry.key, canon)
        return refTo(canon)
    }
    shared.bySig.set(sig, entry)
    return refTo(entry)
    } catch (e) { rollback(); throw e } // never leave a half-built entry behind (#174 review)
}

/**
 * Turn an object type into a ReScript record declaration, register it (deduped),
 * and return a reference. Anonymous `{…}` → named `<prop>Config`; a NAMED interface
 * (typeName passed) → `<typeName>`. When the type pulls in inherited HTML fields
 * (it spreads HTMLAttributes), the record spreads `JsxDOM.domProps` and emits only
 * the own fields whose name doesn't collide with domProps (avoids duplicate-field
 * errors and keeps it small). Cycle-guarded via `ctx.visiting`.
 * @param {ts.Type} type
 * @param {object} ctx
 * @param {string} propName
 * @param {number} [depth]
 * @param {string} [typeName]  the named interface name (AvatarData) if first-party named
 * @returns {{kind:'typeRef', to:string}}
 */
function recordNode(type, ctx, propName, depth = 0, typeName = null) {
    // An anonymous `{…}` is named after its PROPERTY PATH (the field chain that reaches it,
    // maintained by `withPath`), not just its immediate field name. Distinct shapes that share
    // a leaf name (`completed`/`sm`/`value` recur across a token tree) are then disambiguated by
    // WHERE they sit (`stepperCircleCompletedConfig` vs `stepperIconCompletedConfig`) instead of
    // by a global encounter-order counter (`stepperCompletedConfig2`/`3`) that renumbered an
    // unchanged shape whenever an unrelated sibling was added/removed upstream. (#90)
    const pathPascal = (ctx.path && ctx.path.length ? ctx.path : [propName]).map(pascal).join('')
    const base = typeName ? lower(typeName) : lower(pathPascal) + 'Config'

    if (ctx.shared) {
        // Module mode: register the entry EARLY (with its final name) so self/mutual
        // references during field building resolve to its typeRef, then fill fields.
        const recTrial = registryTrial(ctx) // throw guard only — this builder has no bail path (#182)
        const key = entryKey(ctx, type)
        if (ctx.shared.byKey.has(key)) return refTo(ctx.shared.byKey.get(key))
        const home = homeOf(type, ctx)
        // An ANONYMOUS `{…}` gets a DESCRIPTIVE, component-scoped name: `<home><Prop>Config`
        // (e.g. `avatarSizeConfig`) instead of a bare `<prop>Config`. Prop names like `sm`/`value`/
        // `gap` recur across dozens of unrelated components, so a bare base collided into ONE global
        // numbered series (`smConfig19`, suffix ≤40) whose number shifted whenever ANY upstream
        // component was added/removed — opaque AND unstable across versions. Prefixing with the home
        // module makes the name say where it belongs and scopes the disambiguation counter to a
        // single component+prop, so unrelated upstream changes no longer renumber it. A NAMED library
        // type keeps its own name (per the user's "follow the library" rule, #62). (#63 naming)
        // The path segments (`pathPascal`, #90) make the per-home base distinct by location, so the
        // disambiguation counter is now a last-resort tiebreak for genuine same-home/same-path clashes.
        const sharedBase = (typeName ? lower(typeName) : lower(home.replace(/Types$/, '')) + pathPascal + 'Config') + rbNameSuffix(ctx)
        const entry = seedPublicAnchor(
            { key, kind: 'record', name: uniqueName(sharedBase, ctx.shared), base: sharedBase, home, deps: new Set(), spread: undefined, fields: [] },
            type, ctx, 'record', sharedBase, home,
        )
        // Heal handle (#33): keep the ts.Type + the ctx so a post-extraction pass can RE-resolve fields
        // with a fresh `visiting` set if this record was first built in a degraded (mid-cycle) context
        // and cached as an all-`string` ghost. `ctx` is a LIVE reference (its mutable flags drift), so
        // SNAPSHOT the reading-flags that would otherwise be stale at heal time and mis-resolve a field:
        // `noPolyTag` (the #177 ambiguous-overload suppression — required, or the heal fakes an exact
        // polytag where the field was deliberately flagged), `produced` (polarity, belt-and-suspenders),
        // and `resolveBound`/`resolveBoundName` (the #211 concrete-bound reading — required for SOUNDNESS:
        // a concrete `|rb` record healed past MAX_DEPTH would otherwise re-resolve under the ambient
        // `resolveBound=false` and link its deep field to the GENERIC `<'a>`-carrying twin, reintroducing
        // the exact caller-pickable `'a` unsoundness #211 removes). (#208/#211 — audit in docs/plans/208,211-*.md)
        entry._heal = { type, ctx, depth, noPolyTag: !!ctx.noPolyTag, produced: ctx.produced, resolveBound: ctx.resolveBound, resolveBoundName: ctx.resolveBoundName, resolveBoundVars: ctx.resolveBoundVars }
        ctx.shared.byKey.set(key, entry)
        ctx.shared.entries.push(entry)
        if (type.id != null) ctx.visiting?.add(type.id)
        const prevSelfId = ctx.selfId; ctx.selfId = type.id // direct-self-ref resolves past depth
        // A NAMED type is a fresh anchor root SEEDED WITH ITS OWN NAME — its fields are named
        // relative to IT, not to the (use-site-dependent) chain that reached it, so the same
        // library type gets one stable name wherever it's consumed. Seeding with the type name
        // (not an empty root) keeps DISTINCT named owners apart: blend declares an inline
        // `inputContainer: {…}` of a different shape inside ~8 separate `*TokensType` records, all
        // homed to `Inputs` — an empty root collapsed them to one `inputsInputContainerConfig` +
        // counter; the owner seed gives `inputsTextInputTokensInputContainerConfig` etc., stable &
        // hash-free. Anonymous shapes keep accumulating the path. (#90)
        const prevPath = ctx.path; if (typeName) ctx.path = [typeName]
        // `recordNode` registers early (it is the ORIGIN of the register-early invariant) and never
        // bails — so it needs no bail-rollback, only a THROW guard: `buildRecordFields` can throw, and
        // the entry would survive with `fields: []`, emitting a dead `type x = {}`. ReScript accepts an
        // empty record so it compiles, but it is an artefact of a failure, not a binding. Roll back and
        // rethrow, matching the other three builders. (#182)
        let built
        try { built = buildRecordFields(type, ctx, depth) }
        catch (e) { recTrial.rollback(); throw e }
        finally {
            ctx.path = prevPath
            ctx.selfId = prevSelfId
            if (type.id != null) ctx.visiting?.delete(type.id)
        }
        entry.spread = built.spread
        entry.fields = built.fields
        entry.indexValue = built.indexValue // #119: `@set_index` setter value type (index-sig records)
        for (const f of built.fields) collectRefKeys(f.type, entry.deps)
        if (built.indexValue) collectRefKeys(built.indexValue, entry.deps)
        // generic record (uses a type variable) -> parameterize: `type foo<'a> = {…}`
        const tvars = new Set()
        for (const f of built.fields) collectTypeVars(f.type, tvars)
        if (tvars.size) entry.tparams = [...tvars]

        // #243: this record came from a homomorphic mapped type (`DeepPartial<T>`/`Partial<T>`), which
        // TS accepts a full `T` for — but the generated partial record is a distinct ReScript type, so a
        // consumer `%identity`-casts every `getXTokens(theme)` result. Stamp the recovered source `T` so
        // `linkPartialWidenings` (post-heal) can pair it with `T`'s own record and emit a `…FromFull`
        // widening. Stamped before structural dedup: a merged-away duplicate's stamp is dropped, but the
        // surviving canonical carries its own (an identical shape has the same source relationship).
        if (type.objectFlags & ts.ObjectFlags.Mapped) {
            const src = mappedSource(type)
            if (src && src.id != null && src.getProperties?.().length) entry._widenFromType = src
        }

        // Structural dedup: many distinct TS generic instantiations widen to the SAME record
        // (e.g. Hono's 1728 `honoNNN`, all `{get: …, post: …}` after the generics collapse).
        // If an identical record already exists, collapse into it: drop this entry, redirect
        // this type.id to the canonical one, and hand back its ref. Built bottom-up, so a
        // record's children are already deduped when we hash it. Recursive records carry a
        // self-key in their signature, so they never falsely merge.
        //
        // SCOPED PER HOME MODULE. An anonymous `{…}` has no declaration file, so its home is
        // whichever component happened to build it first; merging identical inline shapes
        // ACROSS components (e.g. Avatar's `sizeConfig` ≡ DataTable's) pinned the canonical to
        // that arbitrary home and drew a processing-order cross-edge — fusing dozens of
        // unrelated component modules into ONE giant SCC (`HighchartsSharedTypes` held 2409/2578
        // types for @juspay/blend). Keying by `home|sig` keeps the within-module collapse (Hono's
        // 1728 share one home; component files stay compact) while a shared shape now gets its
        // own copy per component — types stay where the library declares them. (#61 follow-up)
        const sig = entry.home + '|' + recordSig(entry)
        const canon = ctx.shared.bySig.get(sig)
        if (canon && canon !== entry) {
            mergePublicAnchors(canon, entry)
            const i = ctx.shared.entries.indexOf(entry)
            if (i >= 0) ctx.shared.entries.splice(i, 1)
            ctx.shared.names.delete(entry.name)
            ctx.shared.byKey.set(key, canon) // future refs to this type.id -> canonical
            return refTo(canon)
        }
        ctx.shared.bySig.set(sig, entry)
        return refTo(entry)
    }

    // Single-file mode: emit into the component's local record list, deduped by name.
    const localTrial = registryTrial(ctx)
    const rname = base
    if (ctx.seenRecords.has(rname)) return { kind: 'typeRef', to: rname }
    ctx.seenRecords.set(rname, true)
    if (type.id != null) ctx.visiting?.add(type.id)
    const prevSelfId = ctx.selfId; ctx.selfId = type.id
    const prevPath = ctx.path; if (typeName) ctx.path = [typeName] // named type = anchor root seeded with its own name (#90)
    let built // same throw guard as module mode, over the local registries (#182)
    try { built = buildRecordFields(type, ctx, depth) }
    catch (e) { localTrial.rollback(); throw e }
    finally {
        ctx.path = prevPath
        ctx.selfId = prevSelfId
        if (type.id != null) ctx.visiting?.delete(type.id)
    }
    const tvars = new Set()
    for (const f of built.fields) collectTypeVars(f.type, tvars)
    const tparams = tvars.size ? [...tvars] : undefined
    ctx.records.push({ name: rname, spread: built.spread, fields: built.fields, tparams, indexValue: built.indexValue })
    return tparams ? { kind: 'typeRef', to: rname, tparams } : { kind: 'typeRef', to: rname }
}

/**
 * Compute a record's `spread` (`JsxDOM.domProps` when it inherits HTML attrs) and
 * its own `fields` (each classified). Shared by both single-file and module modes.
 * @returns {{spread:string|undefined, fields:Array<{name,optional,type}>}}
 */
function buildRecordFields(type, ctx, depth) {
    const { checker } = ctx
    const isInherited = (p) => {
        const d = p.declarations && p.declarations[0]
        const f = (d && d.getSourceFile().fileName) || ''
        return /node_modules\/(@types|typescript)\//.test(f) || /\/lib\.(dom|es|scripthost)/.test(f)
    }
    // A UNION reaching a record build — `Base & (A | B)` distributes to `(Base&A) | (Base&B)`, and the
    // same-generic-record collapse hands THAT union to `recordNode` (its arms share the base's symbol).
    // `getProperties()` on a union returns only the props common to EVERY arm, so each arm-SPECIFIC
    // field was silently DROPPED: blend's `RowAnimationConfig` kept `enterDuration`/`enterOffset`/
    // `transitionType` and lost `duration`/`bezier`/`stiffness`/`damping`/`mass`, so a consumer could
    // build `{transitionType: "bezier"}` with no curve — a runtime crash inside the library, from a
    // binding the report called clean (no bucket, no flag). Gather the arm-only props too and mark them
    // OPTIONAL: each applies only to its own arm and ReScript can't express that discriminated
    // dependency, so flatten-optional is the faithful, compilable model — the SAME one the component
    // PROPS path has used since #63 C2; only `buildRecordFields` never got it, so a nested type stayed
    // lossy. Common props keep their correctly-merged types (the `transitionType` discriminant becomes
    // one enum over all arms). Arms with IDENTICAL key sets (`BaseUIChangeEventDetails<R>` #30, the
    // anonymous-literal collapse #83) have no arm-only props, so they are untouched by construction.
    //
    // An arm-only name declared by SEVERAL arms at DIFFERENT types must not be first-wins: react-day-picker's
    // `selected` is `Date` in the single arm, `Date[]` in the multi arm and `DateRange` in the range arm, so
    // taking arm 1 would emit a confident `Date.t` that is plainly WRONG for the other two — a
    // plausible-but-wrong type, which the contract forbids. Those names are re-typed as the UNION of their
    // arm types and classified as such, so the normal union machinery decides honestly: an exact `@unboxed`
    // variant / views module when the arms are discriminable, else a flagged placeholder the report buckets.
    // (#167)
    const armOnly = new Set()
    const armTypes = new Map() // arm-only name -> its distinct per-arm types
    let props = type.getProperties()
    if (type.isUnion && type.isUnion()) {
        const byName = new Map(props.map((p) => [p.getName(), p]))
        for (const arm of type.types) {
            // Only OBJECT-ish arms carry harvestable members. `getProperties()` on a PRIMITIVE arm goes
            // through `getApparentType` and hands back the whole prototype (`string` -> 52 members:
            // toString/charAt/concat/…), all declared in lib.es*. They'd be dropped as fields by the
            // `isInherited` filter below, but `hasHtml` is computed BEFORE it — so one primitive arm
            // would flip it and staple a spurious `...JsxDOM.domProps` onto a record that has no DOM
            // surface at all. Today's two collapse branches admit only Object|Intersection arms, but
            // this builder is meant to hold for every path that hands it a union, so guard here rather
            // than rely on the callers. Same class of trap `isBuiltinContainer` closes upstream (#68).
            if (!(arm.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection))) continue
            for (const p of arm.getProperties()) {
                const nm = p.getName()
                if (byName.has(nm) && !armOnly.has(nm)) continue // common to every arm: the checker already merged it
                if (!byName.has(nm)) { byName.set(nm, p); armOnly.add(nm) }
                let t; try { t = checker.getTypeOfSymbolAtLocation(p, ctx.decl) } catch { t = null }
                if (!t) continue
                const seen = armTypes.get(nm) || []
                if (!seen.some((x) => x.id === t.id)) seen.push(t)
                armTypes.set(nm, seen)
            }
        }
        props = [...byName.values()]
    }
    // Two ways a multi-arm field CANNOT be unioned. Both take the same exit — a bucketed `review`
    // placeholder — because the alternative is arm 1's type, i.e. the confident-but-wrong mapping this
    // whole gather exists to avoid. Returns the reason (for the field's note) or null. (#167)
    //   ① FUNCTION arms. TS resolves a call on a union of signatures by INTERSECTING its parameters, so
    //      unioning `(d: Date) => void` with `(d: Date[]) => void` and `(r: DateRange) => void`
    //      (react-day-picker's per-mode `onSelect`) yields a first param of `Date & Date[] & DateRange`,
    //      which classified into a confident-looking `{from?, to?}` callback NO arm accepts.
    //   ② `getUnionType` missing. It is a checker INTERNAL, absent from the public `TypeChecker` typings
    //      and so a realistic casualty of the #162 API port. Falling back to arm 1 there would silently
    //      restore the pre-#167 fake on exactly the fields most likely to be wrong, with no marker — so
    //      an unavailable internal flags the field instead.
    const armClash = (nm) => {
        const list = armTypes.get(nm)
        if (!list || list.length < 2) return null
        if (list.some((x) => x.getCallSignatures && x.getCallSignatures().length))
            return 'a function union intersects its parameters, so no single ReScript type is faithful'
        if (typeof checker.getUnionType !== 'function')
            return 'the arm types could not be unioned here, and one arm\'s type would be wrong for the others'
        return null
    }
    const armUnion = (nm) => {
        const list = armTypes.get(nm)
        return (list && list.length > 1 && !armClash(nm)) ? checker.getUnionType(list) : null
    }
    /** The clashing arms' TS text — `text` (not `note`) is what `looseMark` renders on a record FIELD. */
    const armText = (nm) => (armTypes.get(nm) || []).map((x) => checker.typeToString(x)).join(' | ')
    const hasHtml = props.some(isInherited)
    // A FIRST-PARTY field whose name collides with a DOM attr (`id`, `size`, `shape`, …) can't
    // co-exist with the all-or-nothing `...JsxDOM.domProps` spread (ReScript rejects an explicit
    // field that overlaps a spread), and JsxDOM.domProps — unlike the component path's narrowable
    // HtmlAttrs variants — can't omit it. Previously such own fields were SILENTLY DROPPED
    // (AvatarData lost required `id`/`size`/`shape`). The named first-party fields matter more
    // than the generic inherited-attr bag, so on collision we keep ALL own fields and drop the
    // spread (the inherited HTML attrs go with it). (#63 C3)
    const ownCollides = hasHtml && props.some((p) => !isInherited(p) && DOM_PROPS_FIELDS.has(p.getName()))
    // A HYBRID container-extender — `interface X extends Array<T> { …own }` (or ReadonlyArray/Map/Set)
    // — keeps a record for its OWN fields (#109.2 only flattens PURE array-extenders). But its
    // prototype methods (`length`/`push`/…) are lib-inherited, so `hasHtml` misfires and would emit a
    // nonsensical `...JsxDOM.domProps` — it's not a DOM element. The prototype members are already
    // dropped as fields (isInherited), so we just suppress the spurious spread. Same guard Map/Set get
    // before recordNode (#68); Array-extending hybrids just didn't have it. (#144)
    const containerBase = type.isClassOrInterface?.() &&
        (checker.getBaseTypes?.(type) || []).some((b) => isBuiltinContainer(b, checker))
    const spread = (hasHtml && !ownCollides && !containerBase) ? 'JsxDOM.domProps' : undefined

    // Record fields must not mint implicit component type variables for `any` — a SHARED
    // record can't be component-generic, so `any` stays a flagged defect there. (#31)
    const prevInRecord = ctx.inRecordField
    ctx.inRecordField = true
    const fields = props
        // Keep every FIRST-PARTY field (with its real type); drop genuinely inherited (@types/
        // lib.dom) HTML attrs — they're covered by the domProps spread, or intentionally gone
        // with it on collision. (#63 C3)
        .filter((p) => !isInherited(p))
        // NB: `key`/`ref` are React-reserved only on a COMPONENT's top-level props (filtered in
        // buildComponentIR). A nested DATA record (`{ key: string; color: string }[]`) uses `key`
        // as real payload, so it must NOT be stripped here (#63 C1).
        .map((p) => {
            const optional = (p.getFlags() & ts.SymbolFlags.Optional) !== 0
            // A multi-arm field is typed as the UNION of its arm types, never arm 1's alone (#167).
            const t = armUnion(p.getName()) || checker.getTypeOfSymbolAtLocation(p, ctx.decl)
            // Recover syntactic nullability — `data: DirectoryData[] | null` must stay
            // `Nullable.t<array<…>>`, not collapse to a required non-nullable array; a `| undefined`
            // makes the field optional. strictNullChecks is off, so it's gone from the resolved
            // type and read from the SYNTACTIC node — same as component props. Via the single
            // FIRST-PARTY property signature: a merged intersection field has both an own and an
            // external (`@types`/`@radix`/…) signature; the own one is authoritative. (#63 C5 / #65 B1)
            const propSigs = (p.declarations || []).filter((dd) => ts.isPropertySignature(dd) && dd.type)
            const ownSigs = propSigs.filter((dd) => !isVendorDecl(dd))
            const ownDecl = ownSigs.length === 1 ? ownSigs[0] : (propSigs.length === 1 ? propSigs[0] : null)
            const nb = ownDecl && ownDecl.type && syntacticNullability(ownDecl.type)
            // `text` carries the per-arm TS types into the emitted `// ⚠️ REVIEW — was \`…\`` comment
            // (record fields render via `looseMark`/`findLooseText`, which read `text`; `note` is the
            // component-props channel and would be silently dropped here). `note` is kept for the
            // report's cause line. (#167)
            const clash = armClash(p.getName())
            const fieldType = clash
                ? { kind: 'review', text: armText(p.getName()), note: `declared with a different type in each union arm — ${clash}` }
                : isHighchartsSeriesDataField(type, p.getName(), t, checker)
                ? { kind: 'array', of: highchartsSeriesDataNode(ctx) }
                : withPath(ctx, p.getName(), () => classifyOptionalField(t, ctx, p.getName(), depth + 1, nb, optional || armOnly.has(p.getName())))
            return {
                name: p.getName(),
                // `armOnly` — a field only some union arms declare; required WITHIN its arm, but
                // optional on the flattened record (see the union gather above, #167).
                optional: optional || armOnly.has(p.getName()) || !!(nb && (nb.hasUndef || nb.hasVoid)) || indexedAccessOptional(ownDecl && ownDecl.type, checker),
                // push the field name so a nested anonymous `{…}` is path-anchored (#90)
                type: applyNullable(fieldType, nb),
            }
        })
    // A record carrying a string INDEX SIGNATURE alongside named props (`CSSObject`:
    // `[key: string]: bool|number|string` + `backgroundColor?`/…) — the named fields stay a typed
    // record, and the index sig is preserved as a `@set_index` setter (`cssObjectHighchartsSet`)
    // so an un-named key (`zIndex`) is reachable at a FLAT runtime position. Pure index objects
    // (no named props) already map to `Dict.t` upstream, so only add this when named fields exist.
    // (#119)
    let indexValue
    const strIdx = fields.length ? checker.getIndexInfoOfType?.(type, ts.IndexKind.String) : null
    if (strIdx && strIdx.type) {
        const v = classify(strIdx.type, ctx, 'value', depth + 1)
        indexValue = irHasImperfection(v) ? { kind: 'raw', res: 'JSON.t' } : v
    }
    ctx.inRecordField = prevInRecord
    return { spread, fields, indexValue }
}
