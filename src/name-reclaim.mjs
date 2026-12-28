// #222 — decide whether a live entry pushed to a counter-suffixed public name (`<base>N`) because a
// TOMBSTONE holds the clean `<base>` may RECLAIM `<base>`.
//
// #190 reserves a removed identity's name forever with an inactive tombstone, so an old annotation can
// never silently re-bind to a DIFFERENT type. But when the tombstone and a live newcomer have the SAME
// ReScript shape, the reservation protects nothing and instead breaks every consumer of the clean name
// permanently (`CommonTypes.stringOrNumber` → `stringOrNumber2`, 1,239 refs in blend-rescript).
//
// Reclaim ONLY on a PROVEN structural match. The proof is the entire discriminator: proven-same → the
// live entry takes `<base>` and `<base>N` is kept as a transparent alias (both names denote one identity,
// which is correct); proven-different (or unprovable) → keep `<base>N`, no alias (the tombstone denotes a
// genuinely-different, upstream-deleted type; aliasing would be the exact wrong-bind #190 prevents).
//
// Tombstones are NOT emitted, so the tombstone's proof body is recovered from the prior `.res` on disk
// (scanned before `--clean`) from a generation where the identity was still live. The live side is
// canonicalised from its IR. Both reduce to a small `{kind, members|fields}` shape with type references
// normalised to their counter-free base, so the whole rename cluster compares consistently.

// NOTE on referenced-type names: we compare them by EXACT name, never counter-stripped. Stripping a
// trailing counter off every ref (an earlier draft) conflated genuinely-different types whose leaves
// differ only by a digit — `vec2` vs `vec3`, `mat3` vs `mat4`, `int8`/`int16` — into a false match. It is
// also unnecessary: the tombstone's proof body is recovered from the generation where its base name was
// still LIVE, so its refs are the clean base names; and a live entry's IR `typeRef.to` is the
// extraction-time base, not the manifest-locked counter. So both sides already carry the clean base and
// exact comparison matches the real rename cluster while keeping `vec2`/`vec3` distinct.

/** Split a `<base>N` public name into `{ base, n }`, or null if it carries no counter. This is the
 *  entry's OWN allocFree-minted public name (the reclaim trigger), not a referenced type. */
export function splitCounter(name) {
    const m = /^(.*[A-Za-z_])(\d+)$/.exec(String(name || ''))
    return m ? { base: m[1], n: Number(m[2]) } : null
}

// ---- canonical type tokens -------------------------------------------------------------------------
// A field/member type reduces to a single comparable token. Refs carry only their counter-free leaf, so
// a cluster that renames together (`padding: …PaddingConfig2` vs `…PaddingConfig`) compares equal. A
// degraded placeholder (`string`/opaque emitted for an unresolved type) is tagged `flagged` so the ONE
// tolerated asymmetry — old placeholder → new structured — can be recognised without widening to "any
// degraded shape" (a `{...spread}` bag is degraded too but must NOT match a structured record; #144).

const SCALARS = new Set(['string', 'bool', 'unit', 'int', 'float'])

/** Drop a shared-types module qualifier (`CommonTypes.foo` → `foo`, `WebTypes.file` → `file`) so the
 *  disk's qualified ref aligns with the live IR's bare local ref, but KEEP a non-`*Types` qualifier
 *  (`React.element`, `Js.x`) so an external-module leaf can never be conflated with a package-local leaf
 *  of the same name. Any `<…>` type arguments are dropped (compared by base).
 *
 *  ASSUMPTION (bounded, not a structural guarantee): dropping the `*Types` qualifier means two same-leaf
 *  types in DIFFERENT shared modules (`CommonTypes.foo` vs `HighchartsSharedTypes.foo`) collapse to one
 *  token. This leans on public leaf names being unique across the `*Types` modules — the SAME uniqueness
 *  #221's disk-scan gate already assumes (blend: 3,684 distinct `*Types` leaves, 0 collisions). If a
 *  package ever reuses one leaf across two shared modules, a reclaim would additionally need the full-shape
 *  match + a same-module tombstone, so the residual is narrow — but it is a package property, unlike the
 *  `vec2`/`vec3` distinctness which is structural. */
function normRef(qualified) {
    const parts = String(qualified).replace(/<.*$/, '').split('.')
    const leaf = parts.pop()
    const mod = parts.pop()
    return (mod && !/Types$/.test(mod) ? mod + '.' : '') + leaf
}

/** Canonicalise a live IR type node → token string. `flagged`-ness is reported separately by the caller
 *  (an opaque/review/unknown field IS the flagged placeholder). Unknown kinds → `?`, which the predicate
 *  treats as UNPROVABLE and refuses (never a match — not even `?`==`?`, nor `array<?>`==`array<?>`). */
const wrapIR = (name, of, shared) => { const c = canonTypeIR(of, shared); return c === '?' ? '?' : name + '<' + c + '>' }
export function canonTypeIR(t, shared) {
    if (!t || typeof t !== 'object') return '?'
    switch (t.kind) {
        case 'string': case 'unit': return t.kind
        // Leaf kinds whose emit (emit.mjs renderType) is ONE fixed spelling canonicalise through the disk
        // parser's own `canonTypeText` on that spelling, so both sides agree by construction. extract emits
        // `boolean` (never `bool`) — keying on `bool` made every record with a boolean field `?` and so
        // unreclaimable (#232: blend's `stepperV2Step` refused on `disabled`/`isExpanded`/`icon`).
        case 'boolean': return canonTypeText('bool')
        case 'reactElement': return canonTypeText('React.element')
        case 'style': return canonTypeText('JsxDOM.style')
        case 'date': return canonTypeText('Date.t')
        case 'domElement': return canonTypeText('Dom.element')
        // verbatim ReScript text: exactly what emit writes, so the same parser applies (a non-identifier
        // spelling — a poly-variant, a function type — still canonicalises to `?` and refuses).
        case 'raw': case 'event': return canonTypeText(t.res)
        // TS `number` renders as `int` OR `float` by a name heuristic; the live IR node here may not carry
        // that choice, so canonicalise both to `num` (the disk's rendered `int`/`float` maps to `num` too).
        // The heuristic is deterministic per field name, so a same-named field resolves identically across
        // versions — this masks nothing real, it just avoids a spurious int/float false-refusal.
        case 'number': return 'num'
        // `t.to` is the target's name when the ref was built; an anonymous target (`__type7`) is renamed later, so
        // read the entry's current name through its key.
        case 'typeRef': if (t.key && shared?.byKey?.get(t.key)?.name) return 'ref:' + normRef(shared.byKey.get(t.key).name)
            return 'ref:' + normRef(t.to || (t.key || '').split(/[|:]/).pop() || '?')
        case 'classRef': return 'ref:' + normRef((t.home ? t.home + '.' : '') + (t.to || '?'))
        // A wrapper around an UNPROVABLE inner type is itself unprovable: propagate `?` up so the
        // top-level `?` block refuses (else `array<?>`==`array<?>` would match two different inner types).
        case 'array': return wrapIR('array', t.of, shared)
        case 'option': return wrapIR('option', t.of, shared)
        case 'nullable': return wrapIR('null', t.of, shared)
        case 'dict': return wrapIR('dict', t.of, shared)
        case 'promise': return wrapIR('promise', t.of, shared)
        // opaque / review / unknown / any all EMIT the `string` placeholder — the degraded shape.
        case 'opaque': case 'review': case 'unknown': case 'any': return 'placeholder'
        default: return '?'
    }
}

/** Is a live IR field/member type a degraded placeholder (emits bare `string` with a review/loose/broken
 *  flag)? These are the ONLY old-side shapes the improvement carve-out tolerates. */
export function isPlaceholderIR(t) {
    return !!t && typeof t === 'object' && (t.kind === 'opaque' || t.kind === 'review' || t.kind === 'unknown' || t.kind === 'any')
}

// ---- disk-body parser ------------------------------------------------------------------------------
// Parse a top-level `type <name> = …` body recovered from a prior `.res` into the same canonical shape.
// Handles the two forms a reclaimable shared type takes: an `@unboxed`/tagged variant and a record.
// Anything else (or a parse failure) → null, which the caller treats as "unprovable" → refuse.

/** A degraded placeholder on the DISK side is the literal `string` carrying a flag comment (`⚪`/`🔍`/
 *  `BROKEN`/`loose`/`review`) OR an opaque emitted as `string`. A `{...spread}` bag is degraded too but
 *  is NOT this — it parses as a record and is compared by field-set, so it can't sneak through here. */
const FLAG_RE = /(⚪|🔍|🛑|\bloose\b|\breview\b|\bbroken\b)/i

function canonTypeText(raw) {
    let s = String(raw || '').trim().replace(/\s+/g, '')
    // peel simple wrappers
    const wrap = (re, name) => { const m = re.exec(s); if (m) { s = m[1]; return name } return null }
    let w
    if ((w = wrap(/^option<(.+)>$/, 'option')) || (w = wrap(/^array<(.+)>$/, 'array')) ||
        (w = wrap(/^Js\.null<(.+)>$/, 'null')) || (w = wrap(/^Nullable\.t<(.+)>$/, 'null')) ||
        (w = wrap(/^dict<(.+)>$/, 'dict')) || (w = wrap(/^Js\.Dict\.t<(.+)>$/, 'dict')) ||
        (w = wrap(/^Dict\.t<(.+)>$/, 'dict')) || (w = wrap(/^promise<(.+)>$/, 'promise'))) {
        // A wrapper around an unprovable inner type is itself unprovable (mirrors canonTypeIR/wrapIR).
        const inner = canonTypeText(s)
        return inner === '?' ? '?' : w + '<' + inner + '>'
    }
    if (s === 'int' || s === 'float') return 'num' // see canonTypeIR('number') — int/float unified
    if (SCALARS.has(s)) return s
    // qualified or bare ref → base leaf, keeping a non-`*Types` qualifier (see normRef). The counter is
    // NOT stripped — see the note by splitCounter.
    const ref = normRef(s)
    if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(ref)) return 'ref:' + ref
    return '?'
}

/** Parse a recovered `type <name> = …` body → `{ kind:'variant'|'record', members?|fields? }` or null.
 *  `body` is the full declaration text (head + RHS, possibly multi-line). Real emit writes a flagged
 *  field's marker as a `// …` comment AFTER the comma, one field per LINE, so records are parsed
 *  line-by-line: capture each line's flag first, then strip the comment before splitting. */
export function parseResBody(body) {
    const text = String(body || '')
    const eq = text.indexOf('=')
    if (eq < 0) return null
    const head = text.slice(0, eq)
    const rhs = text.slice(eq + 1)
    const isVariantHead = /@unboxed|@tag\(/.test(head)

    // record: `{\n  a?: T,\n  b: string,  // ⚪ loose\n}` — take the balanced `{ … }`.
    const brace = rhs.trimStart().startsWith('{')
    if (brace && !isVariantHead) {
        const inner = braceInner(rhs)
        if (inner == null) return null
        return { kind: 'record', ...parseRecordFields(inner) }
    }
    // variant: `Str(string) | Num(float)` or `| @as(0) Left | @as("json") Json` — strip line comments
    // (per line) BEFORE splitting on `|`, so a trailing `// …` never glues onto the next arm.
    const code = stripLineComments(rhs).trim().replace(/^\|/, '')
    if (isVariantHead || /(^|\n|\s)\|/.test('\n' + code) || /\)\s*(\||$)/.test(code) || /\bStr?\(|@as\(/.test(code)) {
        const arms = splitTopLevel(code, '|').map(parseArm).filter(Boolean)
        if (arms.length) return { kind: 'variant', members: arms }
    }
    return null
}

/** Strip a `//` line comment, but NOT a `//` inside a string literal — `@as("http://x")` is real emit. */
function stripLineComment(line) {
    let inStr = false
    for (let i = 0; i < line.length; i++) {
        const c = line[i]
        if (c === '"' && line[i - 1] !== '\\') inStr = !inStr
        else if (!inStr && c === '/' && line[i + 1] === '/') return line.slice(0, i)
    }
    return line
}
/** Remove `//` line comments (string-aware, per line) and `/* … *​/` block comments. */
const stripLineComments = (s) => String(s).split('\n').map(stripLineComment).join('\n').replace(/\/\*[\s\S]*?\*\//g, '')

/** Content of the first balanced `{ … }` in `s`, or null if there's no `{`. Braces inside a `//` line
 *  comment or a string literal are IGNORED — a truncated `// ⚪ loose — was \`{…` preview (standard emit for
 *  a degraded record field) has unbalanced braces that would otherwise run the scan past the real closing
 *  `}` and swallow the following declarations. Returns the RAW inner (comments intact) so `parseRecordFields`
 *  can still read each field's flag. */
function braceInner(s) {
    const i = s.indexOf('{')
    if (i < 0) return null
    let depth = 0, inStr = false, inComment = false
    for (let j = i; j < s.length; j++) {
        const c = s[j]
        if (inComment) { if (c === '\n') inComment = false; continue }
        if (inStr) { if (c === '"' && s[j - 1] !== '\\') inStr = false; continue }
        if (c === '"') inStr = true
        else if (c === '/' && s[j + 1] === '/') inComment = true
        else if (c === '{') depth++
        else if (c === '}' && --depth === 0) return s.slice(i + 1, j)
    }
    return s.slice(i + 1)
}

/** Parse a record's inner text into `{ fields, spread }`, line-aware: each line's `// …` comment sets that
 *  line's fields' `flagged` bit, then is stripped; a `...Spread` line contributes to `spread` (so a
 *  `{ ...bag }` can never structurally equal a real field record). */
function parseRecordFields(inner) {
    const fields = [], spreads = []
    // `rescript format` puts a long field's `@as("…")` on its own line; keep it with the field it belongs to.
    for (const rawLine of String(inner).replace(/(@as\("(?:[^"\\]|\\.)*"\))[ \t]*\n\s*/g, '$1 ').split('\n')) {
        const flagged = FLAG_RE.test(rawLine)
        const codeLine = stripLineComment(rawLine).replace(/\/\*[\s\S]*?\*\//g, '')
        for (const seg of splitTopLevel(codeLine)) {
            const t = seg.trim().replace(/,\s*$/, '')
            if (!t) continue
            const sp = /^\.\.\.\s*([A-Za-z_][\w.]*)/.exec(t)
            if (sp) { spreads.push(sp[1].split('.').pop()); continue }
            const f = parseField(t, flagged)
            if (f) fields.push(f)
        }
    }
    return { fields, spread: spreads.sort().join('+') }
}

/** Split on a top-level separator (`,` for records, `|` for variants), respecting `<…>`/`(…)`/`{…}`. */
function splitTopLevel(s, sep = ',') {
    const out = []
    let depth = 0, cur = ''
    for (const ch of String(s)) {
        if (ch === '<' || ch === '(' || ch === '{' || ch === '[') depth++
        else if (ch === '>' || ch === ')' || ch === '}' || ch === ']') depth--
        if (ch === sep && depth <= 0) { out.push(cur); cur = '' } else cur += ch
    }
    if (cur.trim()) out.push(cur)
    return out
}

/** Parse one record field segment (comment already stripped; `flagged` passed in). */
function parseField(raw, flagged) {
    const s = String(raw).trim().replace(/,\s*$/, '')
    if (!s) return null
    // The live side carries the JS key, so a renamed field compares by its `@as` (`@as("&:hover") __hover`).
    const m = /^(?:@as\("((?:[^"\\]|\\.)*)"\)\s*)?([A-Za-z_][\w]*)(\?)?\s*:\s*(.+)$/.exec(s)
    if (!m) return null
    const field = { name: m[2], optional: !!m[3], type: canonTypeText(m[4]), flagged: !!flagged }
    if (m[1] === undefined) return field
    // An escape JSON doesn't know (`\x41`, never written by bindgen) leaves the key unknown: unprovable, not a crash.
    try { return { ...field, name: JSON.parse(`"${m[1]}"`) } } catch { return { ...field, type: '?' } }
}

function parseArm(raw) {
    const s = String(raw).trim() // comments are already string-aware-stripped by the caller
    if (!s) return null
    const asM = /@as\(([^)]*)\)/.exec(s)
    // Normalise the discriminant: strip surrounding quotes so a string `@as("json")` (disk) equals the
    // live IR's unquoted `json`; numeric `@as(0)` is unaffected. (Constructor identifiers are ignored.)
    const asVal = asM ? asM[1].trim().replace(/^["']|["']$/g, '') : undefined
    const rest = s.replace(/@as\([^)]*\)/, '').trim()
    const ctorM = /^([A-Za-z_][\w]*)\s*(?:\((.+)\))?$/.exec(rest)
    if (!ctorM) return null
    return { as: asVal, ctor: ctorM[1], type: ctorM[2] ? canonTypeText(ctorM[2]) : undefined }
}

// ---- the predicate ---------------------------------------------------------------------------------

/** Canonicalise a live IR entry → `{ kind, members?|fields? }`, mirroring `parseResBody`. */
export function canonLive(e, shared) {
    if (!e || typeof e !== 'object') return null
    if (e.kind === 'record') {
        return {
            kind: 'record',
            spread: '', // a live shared record we might reclaim is a real field record, not a `{...bag}`
            fields: (e.fields || []).map((f) => ({ name: f.name, optional: !!f.optional, type: canonTypeIR(f.type, shared), flagged: isPlaceholderIR(f.type) })),
        }
    }
    if (e.members) {
        return { kind: 'variant', members: e.members.map((m) => ({ as: m.as !== undefined ? String(m.as) : undefined, ctor: m.ctor, type: m.type ? canonTypeIR(m.type, shared) : undefined })) }
    }
    return null
}

/** Rewrite every `ref:<name>` token in a canonical shape through `canonRef`.
 *  #232: a live record's field can spell its target by its extraction-time name (`…PasswordToggleIconSize
 *  Config`, emitted this run as an additive alias) while the disk body spells the SAME live identity by the
 *  name it was LOCKED to last run (`…InputContainerFontSizeConfig`). The caller maps the live side's ref to
 *  its target's locked name — "the same identity", stronger than the raw name coincidence it is tried after;
 *  an unknown/ambiguous name is returned unchanged, so exact spelling is still required. */
export function rekeyRefs(shape, canonRef) {
    if (!shape || !canonRef) return shape
    const tok = (s) => (typeof s === 'string' ? s.replace(/ref:([A-Za-z_][\w.]*)/g, (_, n) => 'ref:' + canonRef(n)) : s)
    if (shape.fields) return { ...shape, fields: shape.fields.map((f) => ({ ...f, type: tok(f.type) })) }
    if (shape.members) return { ...shape, members: shape.members.map((m) => ({ ...m, type: tok(m.type) })) }
    return shape
}

/** Do a field's OLD (tombstone) and NEW (live) type match, allowing exactly the narrow improvement
 *  direction: old side is a flagged placeholder (`string` + ⚪/🔍/broken) AND new side is structured
 *  (a non-placeholder). NOTHING else is tolerated — a `{...spread}` bag on the old side parses as a
 *  record field-set, not a placeholder, so it never qualifies here. */
function typeMatches(oldF, newF) {
    // A `?` is an UNMODELLED type kind (callback, tuple, union, nested record, intersection, …). It is
    // UNPROVABLE, so it blocks the match — crucially even `?`==`?`, or two genuinely-different callback
    // types would silently reclaim (both canonicalise to `?`). This is the soundness line: refuse unless
    // we can positively model and equate both sides.
    if (oldF.type === '?' || newF.type === '?') return false
    if (oldF.type === newF.type) return true
    // Both sides degraded: each is emitted as `string`, so the ReScript type is the same.
    if (oldF.type === 'string' && oldF.flagged && newF.type === 'placeholder') return true
    // The ONLY tolerated asymmetry: old side was a flagged degraded placeholder (`string`+⚪/🔍/broken, or
    // an opaque), new side is now a structured type. A `string`/`placeholder` on the NEW side is not
    // "structured" and never satisfies it.
    const oldIsDegradedPlaceholder = oldF.type === 'placeholder' || (oldF.type === 'string' && oldF.flagged)
    const newIsStructured = newF.type !== 'placeholder' && newF.type !== 'string'
    return oldIsDegradedPlaceholder && newIsStructured
}

/** Is `live` the record `old` plus one or more OPTIONAL fields? Code written against `old` still compiles against
 *  it, but it is not a proof of identity: only for an identity already known to hold the same public position. */
export function extendsRecord(old, live) {
    if (!old || !live || old.kind !== 'record' || live.kind !== 'record') return false
    const known = new Set((old.fields || []).map((f) => f.name))
    const added = (live.fields || []).filter((f) => !known.has(f.name))
    return known.size > 0 && added.length > 0 && added.every((f) => f.optional) &&
        reclaimable(old, { ...live, fields: live.fields.filter((f) => known.has(f.name)) })
}

/**
 * Is `live` (canonicalised IR) a PROVEN structural match for `old` (parsed tombstone body)?
 * Records: same field-NAME set + optionality, each field's type matching by `typeMatches`, and NO spread
 * on either side. Variants: same `@as` payload multiset (constructor identifiers IGNORED — renamed on
 * purpose) and each arm's payload type matching. Any shape/kind/parse gap → false (refuse).
 */
export function reclaimable(old, live) {
    if (!old || !live || old.kind !== live.kind) return false
    if (old.kind === 'record') {
        if ((old.spread || '') !== (live.spread || '')) return false // a `{...bag}` never matches a real record
        const byName = (fs) => new Map(fs.map((f) => [f.name + (f.optional ? '?' : ''), f]))
        const om = byName(old.fields || []), lm = byName(live.fields || [])
        if (om.size !== lm.size) return false
        for (const [k, of] of om) { const lf = lm.get(k); if (!lf || !typeMatches(of, lf)) return false }
        return true
    }
    if (old.kind === 'variant') {
        // An unmodelled arm payload (`?`) is unprovable → refuse the whole variant (same reason as the
        // record `?` block: two different `?` payloads must not silently equate).
        if ([...(old.members || []), ...(live.members || [])].some((a) => a.type === '?')) return false
        // DELIBERATE: the improvement carve-out (`typeMatches`, old degraded-placeholder → new structured)
        // is RECORD-ONLY. Arm payloads are compared by exact `@as`+type equality below, so a variant whose
        // arm was a flagged `string` and is now structured FALSE-REFUSES. That's the safe direction (keep
        // the suffix), and none of the real cases need it (payload-free discriminants, or a refuse anyway).
        const key = (arms) => arms.map((a) => (a.as !== undefined ? '@as(' + a.as + ')' : '') + (a.type || '')).sort()
        const ok = key(old.members || []), lk = key(live.members || [])
        if (ok.length !== lk.length) return false
        return ok.every((x, i) => x === lk[i])
    }
    return false
}
