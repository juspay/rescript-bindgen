// #222 integration — a live counter-suffixed type reclaims a structurally-identical tombstone's clean
// name. Drives the REAL CLI across generations of one out dir (like module-move-compat.mjs):
//   - cold gen emits `@unboxed type stringOrNumber = Str(string) | Num(float)` in CommonTypes;
//   - we craft a beta.3-style manifest (the live union renamed to `stringOrNumber2` + a `stringOrNumber`
//     tombstone squatting the clean base — exactly juspay/blend-rescript#151);
//   - a warm re-run RECLAIMS `stringOrNumber` (proof: the clean body still on disk), keeps `stringOrNumber2`
//     as a transparent alias, folds the tombstone into the live identity, is idempotent, and compiles;
//   - a REFUSE case (the tombstone's on-disk body is a genuinely DIFFERENT shape) keeps the suffix, emits
//     NO alias, and records the refusal — the #190 guarantee earning its keep.
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const CLI = join(REPO, 'src', 'cli.mjs')
const SANDBOX = join(REPO, 'test', 'sandbox')
const CAN_COMPILE = existsSync(join(SANDBOX, 'node_modules', 'rescript'))

const root = mkdtempSync(join(tmpdir(), 'bindgen-reclaim-'))
const assert = (ok, msg) => { if (!ok) throw new Error('FAIL: ' + msg); console.log('✓ ' + msg) }

// A package whose only shared type is the `string | number` union bindgen names `stringOrNumber`.
function scaffold(dir) {
    mkdirSync(join(dir, 'pkg'), { recursive: true })
    mkdirSync(join(dir, 'out'), { recursive: true })
    writeFileSync(join(dir, 'pkg', 'index.d.ts'),
        'export interface Box { size?: string | number }\n' +
        'export declare const View: (props: { box?: Box }) => { __brand: "el" }\n')
}
function gen(dir, extra = []) {
    const r = spawnSync('node', [CLI, '--dir', join(dir, 'pkg'), '--out', join(dir, 'out'), '--from', 'demo', '--no-install', ...extra], { encoding: 'utf-8' })
    if (r.status !== 0) throw new Error(`CLI failed (exit ${r.status}):\n${r.stderr}`)
    return r.stderr
}
const manifestOf = (dir) => JSON.parse(readFileSync(join(dir, 'out', '.bindgen-manifest.json'), 'utf-8'))
const commonRes = (dir) => readFileSync(join(dir, 'out', 'CommonTypes.res'), 'utf-8')
function compileOut(dir, label) {
    if (!CAN_COMPILE) { console.log(`• compile skipped (${label}): test/sandbox deps not installed`); return }
    const src = join(SANDBOX, 'src')
    for (const f of existsSync(src) ? readdirSync(src) : []) if (/\.res(\.mjs)?$/.test(f)) rmSync(join(src, f))
    if (!existsSync(src)) mkdirSync(src, { recursive: true })
    for (const f of readdirSync(join(dir, 'out'))) if (f.endsWith('.res')) writeFileSync(join(src, f), readFileSync(join(dir, 'out', f)))
    const r = spawnSync(join(SANDBOX, 'node_modules', '.bin', 'rescript'), ['build'], { cwd: SANDBOX, encoding: 'utf-8' })
    for (const f of readdirSync(src)) if (/\.res(\.mjs)?$/.test(f)) rmSync(join(src, f))
    assert(r.status === 0, `output compiles after ${label}\n${r.status !== 0 ? (r.stdout || '') + (r.stderr || '') : ''}`)
}
// Craft the beta.3-style tombstone squat: rename the live `stringOrNumber` row to `stringOrNumber2` and
// add an inactive `stringOrNumber` tombstone (a different, dead id) holding the clean base.
function squat(dir) {
    const p = join(dir, 'out', '.bindgen-manifest.json')
    const m = JSON.parse(readFileSync(p, 'utf-8'))
    for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2'
    m.publicTypes['scope:demo|lib.es5.d.ts|named:DEAD_GHOST'] = { kind: 'unboxed', module: 'CommonTypes', name: 'stringOrNumber', aliases: [], active: false }
    writeFileSync(p, JSON.stringify(m, null, 2) + '\n')
}

try {
    // ---- RECLAIM ----------------------------------------------------------------------------------
    const A = join(root, 'reclaim'); scaffold(A)
    gen(A)                                                   // cold: clean `stringOrNumber` on disk + manifest
    assert(/@unboxed type stringOrNumber = Str\(string\) \| Num\(float\)/.test(commonRes(A)), 'cold gen emits the clean stringOrNumber union')
    squat(A)                                                // simulate the beta.3 tombstone squat
    const err = gen(A, ['--json-summary', join(A, 'out', 'sum.json')]) // warm: the reclaim must fire
    assert(/reclaimed 1 clean type name/.test(err), 'warm run reports the reclaim on stderr')
    const res = commonRes(A)
    assert(/@unboxed type stringOrNumber = Str\(string\) \| Num\(float\)/.test(res), 'the clean base name is reclaimed (stringOrNumber, no suffix)')
    assert(/type stringOrNumber2 = stringOrNumber\b/.test(res), 'the shipped suffixed name survives as a transparent alias (stringOrNumber2 = stringOrNumber)')
    const live = Object.values(manifestOf(A).publicTypes).find((r) => r.name === 'stringOrNumber' && r.active)
    assert(live && live.aliases.includes('stringOrNumber2'), 'the live row owns the clean name and records the suffixed alias')
    const tomb = manifestOf(A).publicTypes['scope:demo|lib.es5.d.ts|named:DEAD_GHOST']
    assert(tomb && tomb.active === false, 'the matched tombstone stays an inert active:false row (the live entry now owns the name, so it never re-squats)')
    const sum = JSON.parse(readFileSync(join(A, 'out', 'sum.json'), 'utf-8'))
    assert(sum.nameReclaims && sum.nameReclaims.reclaimed.length === 1 && sum.nameReclaims.refused.length === 0, 'json-summary records reclaimed=1, refused=0')
    compileOut(A, 'reclaim')

    // Idempotent: the live row now owns the clean base (no counter), so a re-run neither re-reclaims nor churns.
    const snap = readFileSync(join(A, 'out', '.bindgen-manifest.json'), 'utf-8')
    const err2 = gen(A)
    assert(!/reclaimed \d+ clean type name/.test(err2), 'a second run does NOT re-fire the reclaim (idempotent trigger)')
    assert(readFileSync(join(A, 'out', '.bindgen-manifest.json'), 'utf-8') === snap, 'manifest is byte-identical on the idempotent re-run')

    // ---- REFUSE (genuinely different type reused the base) -----------------------------------------
    const B = join(root, 'refuse'); scaffold(B)
    gen(B)
    // Make the on-disk `stringOrNumber` body a DIFFERENT shape than the live union, then squat.
    const bp = join(B, 'out', 'CommonTypes.res')
    writeFileSync(bp, readFileSync(bp, 'utf-8').replace('Num(float)', 'Bool(bool)'))
    squat(B)
    const errB = gen(B, ['--json-summary', join(B, 'out', 'sum.json')])
    assert(/kept 'stringOrNumber2' suffixed/.test(errB), 'a shape mismatch keeps the suffix and says why on stderr')
    const resB = commonRes(B)
    assert(/type stringOrNumber2 =/.test(resB) && !/type stringOrNumber = stringOrNumber2/.test(resB), 'refused: the suffix is kept and NO forwarding alias is emitted (the #190 guarantee)')
    assert(Object.values(manifestOf(B).publicTypes).some((r) => r.name === 'stringOrNumber2' && r.active), 'refused: the live row keeps the suffixed name')
    const sumB = JSON.parse(readFileSync(join(B, 'out', 'sum.json'), 'utf-8'))
    assert(sumB.nameReclaims && sumB.nameReclaims.refused.length === 1 && sumB.nameReclaims.reclaimed.length === 0, 'json-summary records refused=1, reclaimed=0')
    compileOut(B, 'refuse')

    // ---- NEW-IDENTITY reclaim (no shipped counter to alias) ---------------------------------------
    // A brand-new identity whose clean name is squatted ONLY by a matching tombstone reclaims it directly,
    // rather than taking a `stringOrNumber2` suffix. Here the manifest has ONLY the tombstone (no live row
    // for the union yet), so the union is a NEW identity this run.
    const C = join(root, 'newid'); scaffold(C)
    gen(C)                                                   // clean body on disk
    {
        const p = join(C, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const [id, r] of Object.entries(m.publicTypes)) if (r.name === 'stringOrNumber') { r.active = false; delete m.publicTypes[id]; m.publicTypes['scope:demo|lib.es5.d.ts|named:DEAD'] = { ...r, active: false } }
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')  // only a tombstone holds `stringOrNumber`
    }
    const errC = gen(C, ['--json-summary', join(C, 'out', 'sum.json')])
    assert(/reclaimed 1 clean type name/.test(errC), 'a NEW identity reclaims a matching tombstone base (no suffix)')
    assert(/@unboxed type stringOrNumber = /.test(commonRes(C)) && !/stringOrNumber2/.test(commonRes(C)),
        'the new identity takes the clean base directly (no stringOrNumber2 minted)')

    // ---- THE REAL BLEND SHAPE: a DISTINCT tombstone identity in a DIFFERENT module, same scope, no
    //      formerModules (nothing moved — the tombstone is a different source anchor that minted the same
    //      leaf name and then retired). The trigger is scope-wide by name, NOT same-module or home-lineage
    //      (both fired 0/8 on blend because these are distinct identities, formerModules null). --------------
    const R = join(root, 'distinct-diff-module'); scaffold(R)
    gen(R)                                                   // clean `stringOrNumber` body on disk (CommonTypes)
    {
        const p = join(R, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2' // no formerModules — nothing moved
        m.publicTypes['scope:demo|old.d.ts|path:Other.thing|members[2]'] = { kind: 'unboxed', module: 'ChartsSharedTypes', name: 'stringOrNumber', aliases: [], active: false }
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')  // a DIFFERENT identity, DIFFERENT module, same scope, no lineage link
    }
    const errR = gen(R, ['--json-summary', join(R, 'out', 'sum.json')])
    assert(/reclaimed 1 clean type name/.test(errR), 'a distinct tombstone identity in a DIFFERENT module (same scope, no lineage link) triggers the reclaim (the real blend shape)')
    assert(/@unboxed type stringOrNumber = /.test(commonRes(R)) && /type stringOrNumber2 = stringOrNumber\b/.test(commonRes(R)),
        'real blend shape: clean name reclaimed + suffixed alias kept')
    compileOut(R, 'real blend shape reclaim')
    const snapR = readFileSync(join(R, 'out', '.bindgen-manifest.json'), 'utf-8')
    const errR2 = gen(R)
    assert(!/reclaimed \d+ clean type name/.test(errR2) && readFileSync(join(R, 'out', '.bindgen-manifest.json'), 'utf-8') === snapR,
        'the cross-module reclaim is idempotent — a second run neither re-fires nor churns')

    // ---- #238: a reclaim that RE-HOMES the type must keep the former MODULE path resolving ----------------
    // #232 proved a reclaim-triggering move that keeps the SAME home module (PkgTypes/CommonTypes) preserves the
    // clean NAME. When the move ALSO changes the home module, the reclaim restored the name but the old
    // `FormerHome.<name>` MODULE path was silently dropped with NO compat re-export — and `removedPublicPaths`
    // never saw it (nothing was cycle-skipped). Real case: blend 0.0.39-beta.4 re-homed
    // `chartsBlendChartPropsConstructorType` ChartsSharedTypes → ChartsTypes (BlendChart.constructorType),
    // breaking every `ChartsSharedTypes.*` / `HighchartsSharedTypes.*` consumer. Model it: the reclaimed type's
    // tombstone records its prior home (ChartsSharedTypes) AND a deeper former home (HighchartsSharedTypes); the
    // live identity now homes to CommonTypes. The tombstone's homes must be carried onto the live identity so
    // the #190 machinery re-exports both old paths. (The tombstone home differs from the live home, unlike R.)
    const F = join(root, 'rehome-238'); scaffold(F)
    gen(F)                                                   // clean `stringOrNumber` union on disk in CommonTypes
    {
        const p = join(F, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2'
        m.publicTypes['scope:demo|charts.d.ts|path:Chart.props.tone|members[1]'] =
            { kind: 'unboxed', module: 'ChartsSharedTypes', name: 'stringOrNumber', aliases: [], active: false, formerModules: ['HighchartsSharedTypes'] }
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')  // the type's PRIOR home (+ a deeper former home), now retired
    }
    const sumF = join(F, 'out', 'sum.json')
    const errF = gen(F, ['--json-summary', sumF])
    assert(/reclaimed 1 clean type name/.test(errF), '#238: the re-homed type reclaims its clean name (stringOrNumber)')
    const liveF = Object.values(manifestOf(F).publicTypes).find((r) => r.name === 'stringOrNumber' && r.active)
    assert(liveF.module === 'CommonTypes', '#238: the reclaimed type homes to CommonTypes (its new home)')
    assert((liveF.formerModules || []).includes('ChartsSharedTypes') && (liveF.formerModules || []).includes('HighchartsSharedTypes'),
        '#238: the move records the tombstone home AND its deeper former home in the manifest (persists next run)')
    const csRes = join(F, 'out', 'ChartsSharedTypes.res'), hsRes = join(F, 'out', 'HighchartsSharedTypes.res')
    assert(existsSync(csRes) && readFileSync(csRes, 'utf-8').includes('type stringOrNumber = CommonTypes.stringOrNumber'),
        '#238: the former home re-exports the moved type — ChartsSharedTypes.stringOrNumber keeps resolving (THE FIX; pre-fix this file/line was absent)')
    assert(existsSync(hsRes) && readFileSync(hsRes, 'utf-8').includes('type stringOrNumber = CommonTypes.stringOrNumber'),
        '#238: the deeper former home also re-exports it — HighchartsSharedTypes.stringOrNumber keeps resolving')
    const sF = JSON.parse(readFileSync(sumF, 'utf-8'))
    assert(Array.isArray(sF.removedPublicPaths) && sF.removedPublicPaths.length === 0,
        '#238: no public path is dropped — removedPublicPaths stays empty (the old paths are aliased, not lost)')
    compileOut(F, '#238 reclaim-driven module move keeps former-home paths')
    const snapF = readFileSync(join(F, 'out', '.bindgen-manifest.json'), 'utf-8')
    const errF2 = gen(F)
    assert(readFileSync(join(F, 'out', '.bindgen-manifest.json'), 'utf-8') === snapF && !/reclaimed \d+ clean type name/.test(errF2),
        '#238: idempotent — the lock pins the new home + former-home re-exports (no re-reclaim, no churn)')

    // ---- #238 NEGATIVE (the soundness gate): the former home held a DIFFERENT type under the same leaf, so
    //      its old path must NOT be re-pointed at the reclaimed type (the #190 wrong-bind). The reclaim proof
    //      matches `e` against the FIRST-sorted on-disk body for the leaf (`CommonTypes` < `ZzTypes`), i.e.
    //      `e`'s OWN body — NOT `ZzTypes`'s divergent one — so the name still reclaims; but the module re-export
    //      is gated on `ZzTypes`'s own prior shape, which diverges, so it is dropped and RECORDED (gateable),
    //      never silently re-pointed.
    const G = join(root, 'rehome-divergent-238'); scaffold(G)
    gen(G)                                                   // clean `stringOrNumber = Str|Num` in CommonTypes on disk
    {
        const p = join(G, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2'
        m.publicTypes['scope:demo|charts.d.ts|path:Chart.props.tone|members[1]'] =
            { kind: 'unboxed', module: 'ZzTypes', name: 'stringOrNumber', aliases: [], active: false }
        m.files = [...new Set([...(m.files || []), 'ZzTypes.res'])]           // so the disk scan reads ZzTypes.res
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')
        // ZzTypes's OWN prior body is a GENUINELY DIFFERENT type under the same leaf (sorts AFTER CommonTypes).
        writeFileSync(join(G, 'out', 'ZzTypes.res'), 'type stringOrNumber = Foo(int) | Bar(bool)\n')
    }
    const sumG = join(G, 'out', 'sum.json')
    const errG = gen(G, ['--json-summary', sumG])
    assert(/reclaimed 1 clean type name/.test(errG), '#238 negative: the clean NAME still reclaims (proof matched the leaf, as before)')
    assert(/reclaim-move former-home re-export\(s\) refused/.test(errG) && /#238/.test(errG),
        '#238 negative: the refusal is reported on stderr with the RIGHT reason (not the module-cycle message)')
    assert(!existsSync(join(G, 'out', 'ZzTypes.res')),
        '#238 negative: NO compat re-export is written at the divergent former home — ZzTypes.stringOrNumber is NOT re-pointed at the Str|Num type (the #190 wrong-bind is refused)')
    const liveG = Object.values(manifestOf(G).publicTypes).find((r) => r.name === 'stringOrNumber' && r.active)
    assert(!(liveG.formerModules || []).includes('ZzTypes'), '#238 negative: the divergent former home is NOT recorded as a former module')
    const sG = JSON.parse(readFileSync(sumG, 'utf-8'))
    assert(sG.removedPublicPaths.includes('ZzTypes.stringOrNumber'),
        '#238 negative: the dropped path is RECORDED in removedPublicPaths (gateable — not a silent loss)')
    compileOut(G, '#238 negative divergent former home')

    // ---- NEGATIVE 1: a CROSS-SCOPE tombstone is NOT reclaimed (a different package's name never collides) -
    const X = join(root, 'crossscope'); scaffold(X)
    gen(X)
    {
        const p = join(X, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2'
        m.publicTypes['scope:OTHERPKG|z.d.ts|named:FOREIGN'] = { kind: 'unboxed', module: 'CommonTypes', name: 'stringOrNumber', aliases: [], active: false }
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')  // tombstone in a DIFFERENT scope
    }
    const errX = gen(X, ['--json-summary', join(X, 'out', 'sum.json')])
    assert(!/reclaimed \d+ clean type name/.test(errX), 'a tombstone in a DIFFERENT scope is NOT reclaimed (reservation is per-scope)')

    // ---- NEGATIVE 2 (the crucial safety guard): a base a LIVE identity legitimately holds is NEVER stolen -
    const L = join(root, 'liveheld'); scaffold(L)
    gen(L)
    {
        const p = join(L, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'stringOrNumber') r.name = 'stringOrNumber2'
        // BOTH an inactive tombstone AND a LIVE row hold `stringOrNumber` — the live one owns it, and it sits
        // in a DIFFERENT module (PkgTypes) to prove the guard is scope-wide, not module-scoped. "Live" means an
        // entry of THIS run carries the id (#232): the real `Box` record is locked to the name, not a
        // hand-written `active:true` row nothing emits (that one is dead this run — a same-run tombstone).
        m.publicTypes['scope:demo|index.d.ts|named:Box'].name = 'stringOrNumber'
        m.publicTypes['scope:demo|q.d.ts|named:DEAD_TOO'] = { kind: 'unboxed', module: 'CommonTypes', name: 'stringOrNumber', aliases: [], active: false }
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')
    }
    const errL = gen(L, ['--json-summary', join(L, 'out', 'sum.json')])
    assert(!/reclaimed \d+ clean type name/.test(errL), 'a clean name a LIVE identity holds (even in another module) is NEVER reclaimed (the suffix is correct)')
    assert(/@unboxed type stringOrNumber2 = /.test(commonRes(L)), 'live-held: the union keeps its stringOrNumber2 suffix')
    compileOut(L, 'live-held guard')

    // ---- PARSER (blend #4): a truncated `{` in a `⚪ loose` comment on an EARLIER decl must not swallow
    //      the `stringOrNumber` decl that follows it in the same *Types.res (→ "no prior on-disk body"). ----
    const P = join(root, 'poison'); scaffold(P)
    gen(P)
    {
        const cp = join(P, 'out', 'CommonTypes.res')
        const poison = 'type poisonRecord = {\n  item: string, // ⚪ loose — was `{ gap: number; color: { active: int\n}\n'
        writeFileSync(cp, poison + readFileSync(cp, 'utf-8')) // a loose-brace-comment record BEFORE stringOrNumber
        squat(P)
    }
    const errP = gen(P, ['--json-summary', join(P, 'out', 'sum.json')])
    assert(/reclaimed 1 clean type name/.test(errP), 'a truncated `{` in a loose-field comment does NOT swallow the following decl — stringOrNumber is still indexed and reclaimed (blend #4)')

    // ---- #232: SAME-RUN declaration move. The old identity is still `active:true` in the prior manifest but
    //      nothing in THIS run claims its id — it dies the same run the new identity is born. Liveness must be
    //      judged by the current run, else the newcomer is suffixed and (next run, old body gone) never heals.
    const stepper = (dir, files) => { for (const [f, src] of Object.entries(files)) writeFileSync(join(dir, 'pkg', f), src) }
    const STEP_V1 = {
        'stepper.types.d.ts': 'export type StepStatus = "done" | "pending"\n' +
            'export interface Step { id: string; title: string; status?: StepStatus }\n' +
            'export interface StepperProps { steps: Step[]; onClick?: (s: Step) => void }\n',
        'index.d.ts': "export * from './stepper.types'\nimport { StepperProps } from './stepper.types'\n" +
            'export declare const Stepper: (props: StepperProps) => { __brand: "el" }\n',
    }
    const stepV2 = (stepBody) => ({ // Step/StepStatus MOVE to a base file; still re-exported (public API unchanged)
        'stepper.base.types.d.ts': 'export type StepStatus = "done" | "pending"\n' + `export interface Step { ${stepBody} }\n`,
        'stepper.types.d.ts': "import { Step } from './stepper.base.types'\nexport * from './stepper.base.types'\n" +
            'export interface StepperProps { steps: Step[]; onClick?: (s: Step) => void }\n',
    })
    const setup = (dir) => { mkdirSync(join(dir, 'pkg'), { recursive: true }); mkdirSync(join(dir, 'out'), { recursive: true }) }
    const pkgRes = (dir) => readFileSync(join(dir, 'out', 'PkgTypes.res'), 'utf-8')

    const M = join(root, 'same-run-move'); setup(M)
    stepper(M, STEP_V1); gen(M)
    stepper(M, stepV2('id: string; title: string; status?: StepStatus'))
    const errM = gen(M, ['--json-summary', join(M, 'out', 'sum.json')])
    assert(/reclaimed 2 clean type name/.test(errM), '#232: a same-run file move reclaims both clean names (step, stepStatus)')
    assert(/^type step = \{/m.test(pkgRes(M)) && /^type stepStatus =/m.test(pkgRes(M)) && !/step2|stepStatus2/.test(pkgRes(M)),
        '#232: the moved types keep their clean public names — no …2 minted')
    {
        const rows = manifestOf(M).publicTypes
        assert(rows['scope:demo|stepper.base.types.d.ts|named:Step']?.name === 'step' && rows['scope:demo|stepper.base.types.d.ts|named:Step'].active,
            '#232: the new (moved) identity owns the clean name in the manifest')
        assert(rows['scope:demo|stepper.types.d.ts|named:Step']?.active === false, '#232: the old identity is retired to an inert tombstone')
    }
    compileOut(M, '#232 same-run move')
    const snapM = readFileSync(join(M, 'out', '.bindgen-manifest.json'), 'utf-8')
    assert(!/reclaimed \d+ clean type name/.test(gen(M)) && readFileSync(join(M, 'out', '.bindgen-manifest.json'), 'utf-8') === snapM,
        '#232: the move reclaim is idempotent — a re-run neither re-fires nor churns')

    // Same move, but the type ALREADY has a former home whose compat re-export sorts before the real module
    // (blend 0.0.39: `ContextSharedTypes.x = HighchartsSharedSharedTypes.x`). The compatibility type equation delegates shape to its canonical definition, so it
    // must not be taken as the prior body: that refused the proof and minted `step2` (~650 names in blend).
    const AS = join(root, 'alias-shadow'); setup(AS)
    stepper(AS, STEP_V1); gen(AS)
    {
        const p = join(AS, 'out', '.bindgen-manifest.json'); const m = JSON.parse(readFileSync(p, 'utf-8'))
        for (const r of Object.values(m.publicTypes)) if (r.name === 'step' || r.name === 'stepStatus') r.formerModules = ['AaTypes']
        writeFileSync(p, JSON.stringify(m, null, 2) + '\n')
    }
    gen(AS)
    const aaRes = () => readFileSync(join(AS, 'out', 'AaTypes.res'), 'utf-8')
    assert(/^type step = PkgTypes\.step = \{\.\.\.PkgTypes\.step\}$/m.test(aaRes()), 'alias-shadow: setup has a former home that sorts before the real one')
    stepper(AS, stepV2('id: string; title: string; status?: StepStatus'))
    gen(AS, ['--json-summary', join(AS, 'out', 'sum.json')])
    assert(/^type step = \{/m.test(pkgRes(AS)) && !/step2|stepStatus2/.test(pkgRes(AS)), 'alias-shadow: a moved type keeps its clean name when a former home aliases it')
    assert(/^type step = PkgTypes\.step = \{\.\.\.PkgTypes\.step\}$/m.test(aaRes()) && /^type stepStatus = PkgTypes\.stepStatus/m.test(aaRes()), 'alias-shadow: the former-home paths still resolve after the move')
    assert(JSON.parse(readFileSync(join(AS, 'out', 'sum.json'), 'utf-8')).nameReclaims.refused.length === 0, 'alias-shadow: no reclaim is refused')
    compileOut(AS, 'alias-shadow move')

    // A moved anonymous record with JS keys that ReScript must rename (`&:hover`, `2xl`, `switch`) is the same
    // shape: the proof compares the `@as` key, not the ReScript label.
    const cfg = (inner) => `export type Config = { inner: { ${inner} } }\n`
    const useCfg = (from) => `import { Config } from '${from}'\nexport declare const View: (props: { config?: Config }) => { __brand: "el" }\n`
    const PM = join(root, 'path-move'); setup(PM)
    const keys = "'&:hover': { color: string }; '2xl'?: string; switch: string; TopContainer: string"
    stepper(PM, { 'a.d.ts': cfg(keys), 'index.d.ts': useCfg('./a') }); gen(PM)
    const names = () => Object.values(manifestOf(PM).publicTypes).filter((r) => r.active).map((r) => r.module + '.' + r.name).sort().join()
    const before = names()
    assert(/@as\("&:hover"\)/.test(pkgRes(PM)), 'path-move: setup emits a renamed field')
    rmSync(join(PM, 'pkg', 'a.d.ts')); stepper(PM, { 'b.d.ts': cfg(keys), 'index.d.ts': useCfg('./b') }); gen(PM)
    assert(names() === before, 'path-move: every public name is unchanged after the file move')
    compileOut(PM, 'path identity file move')

    // Moved AND gained an optional field (blend's `componentTokens` + `DRAWERV2`): additive, keeps the name. The
    // field with a long key also covers `@as` on its own line once the output is formatted.
    const PA = join(root, 'path-move-additive'); setup(PA)
    stepper(PA, { 'a.d.ts': cfg("'no-container': string; gap: string"), 'index.d.ts': useCfg('./a') }); gen(PA)
    const addName = Object.values(manifestOf(PA).publicTypes).find((r) => /inner/i.test(r.name)).name
    writeFileSync(join(PA, 'out', 'PkgTypes.res'), pkgRes(PA).replace('@as("no-container") ', '@as("no-container")\n  '))
    rmSync(join(PA, 'pkg', 'a.d.ts')); stepper(PA, { 'b.d.ts': cfg("'no-container': string; gap: string; extra?: string"), 'index.d.ts': useCfg('./b') }); gen(PA)
    assert(new RegExp(`^type ${addName} = \\{`, 'm').test(pkgRes(PA)) && /extra\?: string/.test(pkgRes(PA)), 'path-move: a moved path that only gained an optional field keeps its name')
    compileOut(PA, 'additive path move')
    // … but a new REQUIRED field breaks existing constructors, so it is not additive.
    rmSync(join(PA, 'pkg', 'b.d.ts')); stepper(PA, { 'c.d.ts': cfg("'no-container': string; gap: string; extra?: string; must: string"), 'index.d.ts': useCfg('./c') }); gen(PA)
    assert(!new RegExp(`^type ${addName} = \\{`, 'm').test(pkgRes(PA)), 'path-move: a new required field still takes a new name')

    // The same position with a shape that positively differs is a different type: suffixed and reported.
    const PC = join(root, 'path-move-changed'); setup(PC)
    stepper(PC, { 'a.d.ts': cfg('x: string; label: string'), 'index.d.ts': useCfg('./a') }); gen(PC)
    const innerName = Object.values(manifestOf(PC).publicTypes).find((r) => /inner/i.test(r.name)).name
    rmSync(join(PC, 'pkg', 'a.d.ts')); stepper(PC, { 'b.d.ts': cfg('y: number; when: boolean'), 'index.d.ts': useCfg('./b') })
    gen(PC, ['--json-summary', join(PC, 'out', 'sum.json')])
    assert(!new RegExp(`^type ${innerName} =`, 'm').test(pkgRes(PC)), 'path-move: a moved path with a different shape does not take the old name')
    assert(JSON.parse(readFileSync(join(PC, 'out', 'sum.json'), 'utf-8')).nameReclaims.refused.some((r) => r.base === innerName), 'path-move: that refusal is reported')

    // A type deleted in an earlier run is not the same position coming back.
    const PG = join(root, 'path-gap'); setup(PG)
    const cb = (arg) => cfg(`run: (a: ${arg}, b: { x: number }) => string; gap: string`)
    stepper(PG, { 'a.d.ts': cb('string'), 'index.d.ts': useCfg('./a') }); gen(PG)
    const gapName = Object.values(manifestOf(PG).publicTypes).find((r) => /inner$|innerConfig$/i.test(r.name)).name
    rmSync(join(PG, 'pkg', 'a.d.ts')); stepper(PG, { 'index.d.ts': 'export declare const View: (props: { other?: string }) => { __brand: "el" }\n' }); gen(PG)
    stepper(PG, { 'b.d.ts': cb('number'), 'index.d.ts': useCfg('./b') }); gen(PG)
    assert(!new RegExp(`^type ${gapName} =`, 'm').test(pkgRes(PG)), 'path-move: a type deleted in an earlier run does not pass its name to a different newcomer')

    // Anonymous member: inserting a sibling shifts `members[N]` in the identity key of `inputContainer`'s type
    // AND of its nested `fontSize` type, which the new `passwordToggle.iconSize` (same shape, encountered first)
    // now dedups with under a NEW extraction name. Same file, same path → LINEAGE adoption keeps every old name
    // (no proof needed: the same declaration), the newcomer's name becomes an additive alias.
    const N = join(root, 'members-shift'); setup(N)
    const tokens = (extra) => `export type TokensType = { ${extra}inputContainer: { fontSize: { sm: string; md: string }; gap: string } }\n` +
        'export declare const Input: (props: { tokens?: TokensType }) => { __brand: "el" }\n'
    stepper(N, { 'index.d.ts': tokens('') }); gen(N)
    assert(/^type pkgTokensTypeInputContainerConfig = \{/m.test(pkgRes(N)) && /^type pkgTokensTypeInputContainerFontSizeConfig = \{/m.test(pkgRes(N)),
        'cold gen names the anonymous member types cleanly')
    stepper(N, { 'index.d.ts': tokens('passwordToggle: { iconSize: { sm: string; md: string } }; ') })
    gen(N)
    const resN = pkgRes(N)
    assert(/^type pkgTokensTypeInputContainerConfig = \{/m.test(resN) && !/InputContainerConfig2/.test(resN),
        '#232: the shifted anonymous member type keeps its clean name — no …Config2')
    assert(/^type pkgTokensTypeInputContainerFontSizeConfig = \{/m.test(resN) && /fontSize: pkgTokensTypeInputContainerFontSizeConfig,/.test(resN),
        '#232: its nested member (re-identified + renamed by a same-shape newcomer) keeps its old name too')
    assert(/^type pkgTokensTypePasswordToggleIconSizeConfig = pkgTokensTypeInputContainerFontSizeConfig$/m.test(resN),
        '#232: the newcomer\'s generated name is a transparent alias of the kept name')
    compileOut(N, '#232 members[N] shift')
    const snapN = readFileSync(join(N, 'out', '.bindgen-manifest.json'), 'utf-8'); gen(N)
    assert(readFileSync(join(N, 'out', '.bindgen-manifest.json'), 'utf-8') === snapN, '#232: lineage adoption is idempotent')

    // Proof gap (a): a moved record with `bool` + `React.element` fields. extract emits `boolean`/`reactElement`,
    // which the proof canonicalised to `?` (unprovable) — so it ALWAYS refused (blend's `stepperV2Step`).
    const E = join(root, 'move-bool-element'); setup(E)
    stepper(E, {
        'stepper.types.d.ts': 'export type ReactElement = { __brand: "element" }\n' +
            'export interface Step { id: string; disabled?: boolean; icon?: ReactElement }\nexport interface StepperProps { steps: Step[] }\n',
        'index.d.ts': "export * from './stepper.types'\nimport { StepperProps, ReactElement } from './stepper.types'\n" +
            'export declare const Stepper: (props: StepperProps) => ReactElement\n',
    }); gen(E)
    assert(/disabled\?: bool,/.test(pkgRes(E)) && /icon\?: React\.element,/.test(pkgRes(E)), 'cold gen emits the bool + React.element fields')
    stepper(E, {
        'stepper.base.types.d.ts': 'export type ReactElement = { __brand: "element" }\nexport interface Step { id: string; disabled?: boolean; icon?: ReactElement }\n',
        'stepper.types.d.ts': "import { Step } from './stepper.base.types'\nexport * from './stepper.base.types'\nexport interface StepperProps { steps: Step[] }\n",
    })
    gen(E)
    assert(/^type step = \{/m.test(pkgRes(E)) && !/step2/.test(pkgRes(E)), '#232 (a): a moved record with bool + React.element fields keeps its clean name')
    compileOut(E, '#232 bool/element move')

    // Proof gap (b) + nested cascade: `Step` moves file, so its anonymous `size` member is re-identified AND
    // renamed (a same-shape newcomer `Aaa.dims` is now encountered first). The member adopts its old name on a
    // structural proof; `step`'s own proof then needs its `size` ref spelled by that LOCKED name.
    const C2 = join(root, 'move-cascade'); setup(C2)
    stepper(C2, {
        'stepper.types.d.ts': 'export interface Step { id: string; size?: { sm: string; md: string } }\n',
        'index.d.ts': "export * from './stepper.types'\nimport { Step } from './stepper.types'\n" +
            'export declare const Stepper: (props: { steps: Step[] }) => { __brand: "el" }\n',
    }); gen(C2)
    assert(/size\?: pkgStepSizeConfig,/.test(pkgRes(C2)), 'cold gen names the nested member pkgStepSizeConfig')
    stepper(C2, {
        'stepper.base.types.d.ts': 'export interface Step { id: string; size?: { sm: string; md: string } }\n',
        'stepper.types.d.ts': "export * from './stepper.base.types'\n",
        'index.d.ts': "export * from './stepper.types'\nimport { Step } from './stepper.types'\n" +
            'export declare const Aaa: (props: { dims?: { sm: string; md: string } }) => { __brand: "el" }\n' +
            'export declare const Stepper: (props: { steps: Step[] }) => { __brand: "el" }\n',
    })
    const errC2 = gen(C2)
    const resC2 = pkgRes(C2)
    assert(/reclaimed 2 clean type name/.test(errC2), '#232 (b): the nested member and its parent both reclaim, reported on stderr')
    assert(/^type pkgStepSizeConfig = \{/m.test(resC2) && /^type pkgAaaPropsDimsConfig = pkgStepSizeConfig$/m.test(resC2),
        '#232 (b): the re-identified nested member keeps its old name; the newcomer name is an alias')
    assert(/^type step = \{/m.test(resC2) && !/step2/.test(resC2), '#232 (b): the moved parent proves via the locked ref spelling and keeps `step`')
    compileOut(C2, '#232 nested cascade')
    const snapC2 = readFileSync(join(C2, 'out', '.bindgen-manifest.json'), 'utf-8')
    assert(!/reclaimed \d+ clean type name/.test(gen(C2)) && readFileSync(join(C2, 'out', '.bindgen-manifest.json'), 'utf-8') === snapC2,
        '#232 (b): the cascade is idempotent')

    // NEGATIVE: the moved type ALSO changed shape — a genuinely different type, so the #190 guarantee holds:
    // it takes the suffix with NO alias, while its unchanged moved sibling still reclaims.
    const D = join(root, 'move-and-change'); setup(D)
    stepper(D, STEP_V1); gen(D)
    stepper(D, stepV2('id: string; title: string; status?: StepStatus; description?: string'))
    const errD = gen(D)
    assert(/kept 'step2' suffixed/.test(errD), '#232 negative: a moved type whose shape changed keeps the suffix and says why')
    assert(/^type step2 = \{/m.test(pkgRes(D)) && !/^type step = /m.test(pkgRes(D)), '#232 negative: no forwarding alias re-points `step` at the changed type')
    assert(/^type stepStatus =/m.test(pkgRes(D)), '#232 negative: the unchanged moved sibling (stepStatus) still reclaims its clean name')
    compileOut(D, '#232 move + shape change')

    // ---- visibility: --json-summary always carries nameReclaims, even when nothing was considered ---------
    const V = join(root, 'visible'); scaffold(V)
    gen(V, ['--json-summary', join(V, 'out', 'sum.json')])   // cold, no tombstone → nothing considered
    const vs = JSON.parse(readFileSync(join(V, 'out', 'sum.json'), 'utf-8'))
    assert(vs.nameReclaims && Array.isArray(vs.nameReclaims.reclaimed) && Array.isArray(vs.nameReclaims.refused) && vs.nameReclaims.reclaimed.length === 0,
        'nameReclaims is ALWAYS present (even empty) so a run is never indistinguishable from "feature absent"')

    console.log('\n✅ #222 tombstone-name-reclaim invariants hold')
} finally {
    rmSync(root, { recursive: true, force: true })
}
