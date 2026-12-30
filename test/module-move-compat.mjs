// Cycle-forced module moves stay backward compatible (#190, Blocker 2).
//
// An SCC merge (#35) FORCES two home modules into one when a dependency cycle forms — a circular
// module dependency is otherwise uncompilable in ReScript. The qualified module is public API, so the
// old home must keep resolving. This drives the real CLI across generations of one output dir:
//   - a cycle moves LeftTypes/RightTypes into a merged module;
//   - each prior home is re-emitted as a compatibility file re-exporting the moved types;
//   - the merged home is pinned by the manifest lock (no further churn once formed);
//   - `formerModules` is recorded so the compat files persist, and the output compiles.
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

const root = mkdtempSync(join(tmpdir(), 'bindgen-module-move-'))
const pkg = join(root, 'pkg')
const out = join(root, 'out')
const manifestPath = join(out, '.bindgen-manifest.json')
mkdirSync(join(pkg, 'components', 'left'), { recursive: true })
mkdirSync(join(pkg, 'components', 'right'), { recursive: true })

// Two types in distinct `components/<x>/` dirs get distinct home modules (LeftTypes / RightTypes).
// `cycle` toggles whether Right refers back to Left (the SCC edge). `leftLocalDep` makes Left
// additionally reference a NEW type declared in the LEFT home — so after a move, that home is live
// AND depended on by the merged module (the compat-re-export-cycle hazard).
// `third` (for #220) adds a Mid type in its OWN home that mutually cycles with Left, so on a warm run
// where Left/Right are already merged+locked into one home, the SCC grows to {mergedHome, MidTypes} and
// the largest member is the LOCKED merged home itself — the exact double-suffix trigger.
function writeSources({ cycle, leftLocalDep = false, third = false, tokens = null, revived = false }) {
    const leftImports = leftLocalDep ? [`export interface NewThing { v: number }`] : [`import { Right } from '../right/types'`]
    const leftFields = ['name: string', leftLocalDep ? 'n?: NewThing' : 'r?: Right']
    // #241: a string-literal union declared in the LEFT home — it moves with Left on the merge, and its
    // constructors must stay reachable through the former home.
    leftImports.push(`export type LeftSize = 'sm' | 'md'`); leftFields.push('size?: LeftSize')
    leftImports.push(`export interface LeftPayload { payload: boolean }`, `export type LeftValue = string | LeftPayload`); leftFields.push('value?: LeftValue')
    leftImports.push(`export type LeftChoice = { 'kind){{': 'a'; value: string } | { 'kind){{': 'b'; count: number }`); leftFields.push('choice?: LeftChoice')
    if (third) { leftImports.push(`import { Mid } from '../mid/types'`); leftFields.push('m?: Mid') }
    if (revived) leftImports.push(`export interface Fresh { name: number; own: boolean }`, `export type FreshChoice = { kind: 'a'; n: number } | { kind: 'c'; title: string }`)
    // #232/blend 0.0.39-beta.5: anonymous member types under Left. `tokens: 'shifted'` inserts a sibling BEFORE
    // `header`, shifting its `members[N]` identity key (blend added `section.separator` before `section.header`).
    if (tokens) leftFields.push(`tokens?: { ${tokens === 'shifted' ? 'separator?: { height: string; offset: string }; ' : ''}header: { color: string; weight: string }; list: { gap: string } }`)
    writeFileSync(join(pkg, 'components', 'left', 'types.d.ts'),
        leftImports.join('\n') + `\nexport interface Left { ${leftFields.join('; ')} }\n`)
    writeFileSync(join(pkg, 'components', 'right', 'types.d.ts'),
        cycle
            ? `import { Left } from '../left/types'\nexport interface Right { name: string; l?: Left }\n`
            : `export interface Right { name: string }\n`)
    if (third) {
        mkdirSync(join(pkg, 'components', 'mid'), { recursive: true })
        writeFileSync(join(pkg, 'components', 'mid', 'types.d.ts'),
            `import { Left } from '../left/types'\nexport interface Mid { name: string; l?: Left }\n`)
    }
    writeFileSync(join(pkg, 'index.d.ts'),
        `import { Left } from './components/left/types'\nimport { Right } from './components/right/types'\n` +
        (third ? `import { Mid } from './components/mid/types'\n` : '') +
        (revived ? `import { Fresh, FreshChoice } from './components/left/types'\n` : '') +
        `type JsxElement = { __brand: 'element' }\n` +
        `export declare const View: (props: { left?: Left; right?: Right${third ? '; mid?: Mid' : ''}${revived ? '; fresh?: Fresh; freshChoice?: FreshChoice' : ''} }) => JsxElement\n`)
}

function run(shape) {
    writeSources(shape)
    const args = [CLI, '--dir', pkg, '--out', out, '--from', 'demo', '--no-install']
    if (shape.clean) args.push('--clean') // #221: exercises the scan-BEFORE-clean ordering
    if (shape.extra) args.push(...shape.extra)
    const r = spawnSync('node', args, { encoding: 'utf-8' })
    if (r.status !== 0) throw new Error(`CLI failed (exit ${r.status}):\n${r.stderr}`)
    return { manifest: JSON.parse(readFileSync(manifestPath, 'utf-8')), stderr: r.stderr }
}

function assert(ok, message) {
    if (!ok) throw new Error(message)
    console.log(`✓ ${message}`)
}

const rowOf = (m, sourceName) => {
    const found = Object.values(m.publicTypes).find((v) => v.name === sourceName)
    if (!found) throw new Error(`no row named ${sourceName}`)
    return found
}

function compileOut(label, consumer, runtimeCheck) {
    if (!CAN_COMPILE) { console.log(`• compile skipped (${label}): test/sandbox deps not installed`); return }
    const src = join(SANDBOX, 'src')
    for (const f of existsSync(src) ? readdirSync(src) : []) if (/\.res(\.mjs)?$/.test(f)) rmSync(join(src, f))
    if (!existsSync(src)) mkdirSync(src, { recursive: true })
    for (const f of readdirSync(out)) if (f.endsWith('.res')) writeFileSync(join(src, f), readFileSync(join(out, f)))
    if (consumer) writeFileSync(join(src, 'Consumer241.res'), consumer)
    const r = spawnSync(join(SANDBOX, 'node_modules', '.bin', 'rescript'), ['build'], { cwd: SANDBOX, encoding: 'utf-8' })
    const runtime = r.status === 0 && runtimeCheck ? spawnSync('node', ['--input-type=module', '-e', runtimeCheck], { cwd: SANDBOX, encoding: 'utf-8' }) : null
    for (const f of readdirSync(src)) if (/\.res(\.mjs)?$/.test(f)) rmSync(join(src, f))
    assert(r.status === 0, `output compiles after ${label}\n${r.status !== 0 ? (r.stdout || '') + (r.stderr || '') : ''}`)
    if (runtime) assert(runtime.status === 0, `runtime values preserved after ${label}\n${runtime.status !== 0 ? (runtime.stdout || '') + (runtime.stderr || '') : ''}`)
}

try {
    // 1. No cycle: two independent home modules.
    let m = run({ cycle: false }).manifest
    assert(rowOf(m, 'left').module === 'LeftTypes' && rowOf(m, 'right').module === 'RightTypes',
        'independent types get distinct home modules (LeftTypes, RightTypes)')
    assert(existsSync(join(out, 'LeftTypes.res')) && existsSync(join(out, 'RightTypes.res')),
        'both home modules are emitted')

    // Inject a historical leaf alias on `left`, so we can prove the former home re-exports EVERY
    // name (canonical + alias), not just the canonical. (P1b)
    for (const v of Object.values(m.publicTypes)) if (v.name === 'left') v.aliases = ['legacyLeft']
    writeFileSync(manifestPath, JSON.stringify(m, null, 2) + '\n')

    // 2. Cycle forms: the SCC merges the homes; each prior home survives as a compat re-export file.
    m = run({ cycle: true }).manifest
    const merged = rowOf(m, 'left').module
    assert(merged !== 'LeftTypes' && merged === rowOf(m, 'right').module,
        'a dependency cycle merges both homes into one module')
    assert(rowOf(m, 'left').formerModules.includes('LeftTypes') && rowOf(m, 'right').formerModules.includes('RightTypes'),
        'each identity records its former home in the manifest')
    assert(existsSync(join(out, 'LeftTypes.res')) && existsSync(join(out, 'RightTypes.res')),
        'the prior home files are NOT deleted — they survive as compatibility modules')
    assert(readFileSync(join(out, 'LeftTypes.res'), 'utf-8').includes(`type left = ${merged}.left`),
        'the former home re-exports the moved type (LeftTypes.left keeps resolving)')
    assert(readFileSync(join(out, 'LeftTypes.res'), 'utf-8').includes(`type legacyLeft = ${merged}.left = {...${merged}.left}`),
        'the former home also re-exports the historical alias (LeftTypes.legacyLeft keeps resolving)')
    assert(readFileSync(join(out, 'RightTypes.res'), 'utf-8').includes(`type right = ${merged}.right`),
        'the former home re-exports the moved type (RightTypes.right keeps resolving)')
    // #241: the moved enum is re-exported WITH its constructors, so `LeftTypes.Sm` and a consumer's own
    // type equation against the former home both still compile (an abstract alias allowed neither).
    assert(readFileSync(join(out, 'LeftTypes.res'), 'utf-8').includes(`type leftSize = ${merged}.leftSize =\n  | @as("sm") Sm\n  | @as("md") Md`),
        '#241: the former home re-exports a moved enum with its constructors')
    const former = readFileSync(join(out, 'LeftTypes.res'), 'utf-8')
    assert(former.includes(`type left = ${merged}.left = {...${merged}.left}`),
        '#241: the former home preserves a moved record’s field labels and type equation')
    assert(former.includes(`@unboxed type stringOrLeftPayload = ${merged}.stringOrLeftPayload = | ...${merged}.stringOrLeftPayload`),
        '#241: the former home preserves an unboxed variant’s constructors')
    assert(former.includes(`@tag("kind){{") type leftChoice = ${merged}.leftChoice = | ...${merged}.leftChoice`),
        '#241: the former home preserves a tagged variant’s constructors')
    compileOut('cycle forms', `let viaFormerHome = LeftTypes.Sm\nlet typed: ${merged}.leftSize = viaFormerHome\ntype mine = LeftTypes.leftSize = | @as("sm") Sm | @as("md") Md\nlet own: mine = typed\nlet oldRecord: ${merged}.left = {LeftTypes.name: "x"}\nlet oldValue: ${merged}.stringOrLeftPayload = LeftTypes.Str("x")\nlet oldChoice: ${merged}.leftChoice = LeftTypes.A({value: "x"})\ntype recordAgain = LeftTypes.left = {...LeftTypes.left}\nlet oldAlias: LeftTypes.legacyLeft = oldRecord\n`, `import assert from 'node:assert/strict'; import { oldRecord, oldValue, oldChoice } from './src/Consumer241.res.mjs'; assert.deepEqual(oldRecord, { name: 'x' }); assert.equal(oldValue, 'x'); assert.deepEqual(oldChoice, { 'kind){{': 'a', value: 'x' });`)

    // 3. Idempotent: a re-run with the cycle still present changes nothing.
    const snap = readFileSync(manifestPath, 'utf-8')
    m = run({ cycle: true }).manifest
    assert(readFileSync(manifestPath, 'utf-8') === snap, 'manifest is byte-identical on a cycle re-run')

    // 4. Cycle dissolves: the manifest lock pins the merged home (no churn back), and the prior-home
    //    compat files persist — every historical qualified path still resolves and compiles.
    m = run({ cycle: false }).manifest
    assert(rowOf(m, 'left').module === merged, 'the merged home is pinned by the lock even after the cycle dissolves (no re-churn)')
    assert(existsSync(join(out, 'LeftTypes.res')) && existsSync(join(out, 'RightTypes.res')),
        'former-home compatibility files persist after the cycle dissolves')
    compileOut('cycle dissolves')

    // 5. #235: a former home REVIVED by a brand-new type that the merged module references. Keeping the newcomer
    //    in the former home would make the merged module depend on it, so the former home's compat re-exports
    //    would close a cycle and ALL of them were skipped — every `LeftTypes.*` path removed on a purely additive
    //    upstream change (blend 0.0.39-beta.1: 28 `DateRangePickerTypes.*`). The newcomer has no shipped path, so
    //    it is homed into the merged module instead; the former home stays a pure compat file.
    const sum5 = join(root, 'sum5.json')
    const res = run({ cycle: false, leftLocalDep: true, extra: ['--json-summary', sum5] })
    assert(!/former-home compatibility re-export\(s\) skipped/.test(res.stderr), '#235: no former-home re-export is skipped')
    assert(/homed 1 new type\(s\) into \S+ instead of reviving former home LeftTypes/.test(res.stderr), '#235: the re-home is surfaced on stderr')
    assert(rowOf(res.manifest, 'newThing').module === merged, `#235: the newcomer is homed into the merged module (${merged})`)
    const leftFile = readFileSync(join(out, 'LeftTypes.res'), 'utf-8')
    assert(leftFile.includes(`type left = ${merged}.left`) && leftFile.includes(`type legacyLeft = ${merged}.left = {...${merged}.left}`) && !/type newThing = \{/.test(leftFile),
        '#235: the former home stays a pure compat file — LeftTypes.left / legacyLeft keep resolving')
    const s5 = JSON.parse(readFileSync(sum5, 'utf-8'))
    assert(Array.isArray(s5.removedPublicPaths) && s5.removedPublicPaths.length === 0 && s5.formerHomeRehomes.length === 1,
        '#235: json-summary records removedPublicPaths=[] and the re-home')
    compileOut('former home revived by a newcomer the merge references (#235)')
    const snap5 = readFileSync(manifestPath, 'utf-8')
    const res5b = run({ cycle: false, leftLocalDep: true })
    assert(readFileSync(manifestPath, 'utf-8') === snap5 && !/homed \d+ new type/.test(res5b.stderr),
        '#235: idempotent — next run the lock pins the newcomer in the merged module (no re-home, no churn)')

    // 6. Two former homes that re-export EACH OTHER must not close a cycle. The reachability guard
    //    folds each approved edge in, so the second (cycle-forming) re-export is skipped. (P1a sibling-edge)
    rmSync(out, { recursive: true, force: true })
    let mm = run({ cycle: false }).manifest
    for (const v of Object.values(mm.publicTypes)) {
        if (v.name === 'left') { v.module = 'RightTypes'; v.formerModules = ['LeftTypes'] }
        if (v.name === 'right') { v.module = 'LeftTypes'; v.formerModules = ['RightTypes'] }
    }
    writeFileSync(manifestPath, JSON.stringify(mm, null, 2) + '\n')
    const sum6 = join(root, 'sum6.json')
    const swap = run({ cycle: false, extra: ['--json-summary', sum6] })
    assert(/former-home compatibility re-export\(s\) skipped/.test(swap.stderr),
        'mutually cross-pointing former-home re-exports skip the cycle-forming one')
    // Residual (#235): SHIPPED types cause this cycle, so nothing may move — but the loss is never silent.
    const s6 = JSON.parse(readFileSync(sum6, 'utf-8'))
    assert(s6.removedPublicPaths.length > 0 && s6.removedPublicPaths.every((p) => swap.stderr.includes(`- ${p}`)),
        `#235: every removed path is listed on stderr and in json-summary removedPublicPaths (${s6.removedPublicPaths.join(', ')})`)
    compileOut('mutual cross-pointing former homes')

    // 7. #220: a #190-LOCKED merged home that becomes the LARGEST member of a GROWN SCC must KEEP its
    //    name, not compound to `…SharedSharedTypes` (the #35 `+SharedTypes` rule applied to an already-
    //    merged name). Fresh out dir: form + lock the Left/Right merge, then add a third home that cycles
    //    into it so the SCC grows with the locked merged home as its largest member.
    rmSync(out, { recursive: true, force: true })
    run({ cycle: true })                                   // form the merge
    const merged7 = rowOf(run({ cycle: true }).manifest, 'left').module // now locked
    assert(/SharedTypes$/.test(merged7) && !/SharedSharedTypes$/.test(merged7),
        `baseline merged home is a single-Shared name (${merged7})`)
    const grownM = run({ cycle: true, third: true }).manifest
    const grown = rowOf(grownM, 'left').module
    assert(grown === merged7,
        `locked merged home keeps its name when the SCC grows (stayed ${merged7})`)
    assert(!/SharedSharedTypes$/.test(grown),
        `merged home does not compound to a doubled …SharedSharedTypes (got ${grown})`)
    assert(rowOf(grownM, 'mid').module === grown,
        `the third (mid) type is homed into the same merged module (${grown})`)
    compileOut('SCC grows around a locked merged home (#220)')

    // 8. #221: a home move across a PRE-#190 boundary (previous manifest has no `publicTypes`) recovers
    //    the former home from the prior `.res` on disk — and does so UNDER `--clean`, which deletes that
    //    prior output first, so the scan MUST run before the clean. (blend-rescript's `generate:raw`
    //    always passes `--clean`.) The scan is scoped to `*Types.res` shared modules, so the per-component
    //    `View.res` `props` leaf is never a former-home candidate (no noise, no false shim).
    rmSync(out, { recursive: true, force: true })
    run({ cycle: false })                                  // beta.1-style: `left` in LeftTypes, `right` in RightTypes
    const legacy = JSON.parse(readFileSync(manifestPath, 'utf-8'))
    delete legacy.publicTypes; delete legacy.schemaVersion // simulate a legacy files-only (pre-#190) manifest
    writeFileSync(manifestPath, JSON.stringify(legacy, null, 2) + '\n')
    const boot = run({ cycle: true, clean: true })         // warm + --clean: both relocate to the merged home
    const mergedB = rowOf(boot.manifest, 'left').module
    assert(mergedB !== 'LeftTypes' && mergedB === rowOf(boot.manifest, 'right').module,
        'the shared types relocated to the merged home across the legacy boundary')
    assert((rowOf(boot.manifest, 'left').formerModules || []).includes('LeftTypes') &&
           (rowOf(boot.manifest, 'right').formerModules || []).includes('RightTypes'),
        'former homes recovered from prior .res (no manifest registry) and recorded in the manifest (#221)')
    assert(existsSync(join(out, 'LeftTypes.res')) &&
           readFileSync(join(out, 'LeftTypes.res'), 'utf-8').includes(`type left = ${mergedB}.left`),
        'the former home re-export is emitted under --clean (scan ran BEFORE the clean deleted LeftTypes.res)')
    assert(/recovered \d+ former home/.test(boot.stderr), 'the disk-recovered relocation is surfaced in the logs')
    compileOut('legacy bootstrap under --clean (#221)')
    // 9. #221 NEGATIVE — a RECORDED home is authoritative; the disk scan must NOT re-fire. The bootstrap
    //    (step 8) just wrote publicTypes+formerModules into the manifest, so the SAME relocation is now
    //    known from the registry. A second run must recover it from the manifest — NOT the disk — so it
    //    emits NO `recovered … from prior output` note, and is byte-identical. This pins the `priorHomes
    //    .size === 0` gate: a refactor moving that check after `priorHomes.delete(newModule)` (which empties
    //    the set for an already-recorded home) would silently turn every warm regen back into a disk
    //    re-scan/shim-emitter — this contrast (fires on the legacy manifest, SILENT on the recorded one)
    //    catches it. (blend-rescript scenario B; teammate-requested.)
    const snap2 = readFileSync(manifestPath, 'utf-8')
    const warm = run({ cycle: true, clean: true })
    assert(!/recovered \d+ former home/.test(warm.stderr),
        'a manifest that already records the home does NOT re-trigger the disk-scan bootstrap (#221 negative)')
    assert(readFileSync(manifestPath, 'utf-8') === snap2, 'idempotent after bootstrap — no churn on the next run (#221)')

    // 10. #232 lineage x #190 former homes (blend 0.0.39-beta.5 `DirectoryTypes.directoryDirectoryTokenType
    //     SectionHeaderConfig`): an anonymous member type that a cycle merge moved out of LeftTypes keeps its
    //     `LeftTypes.<name>` compat re-export when upstream inserts a sibling BEFORE it. The insert re-mints its
    //     identity (`members[N]` shifts); same-file lineage adopts the dead row's NAME and HOME — it must adopt
    //     the row's former homes too, or the compat re-export (and the public path) silently vanishes.
    rmSync(out, { recursive: true, force: true })
    run({ cycle: false, tokens: 'plain' })                    // the member types home in LeftTypes
    const t1 = run({ cycle: true, tokens: 'plain' }).manifest // the merge moves them; LeftTypes is a former home
    const header = Object.values(t1.publicTypes).find((v) => /Header/.test(v.name) && (v.formerModules || []).includes('LeftTypes'))
    const list = Object.values(t1.publicTypes).find((v) => /List/.test(v.name) && (v.formerModules || []).includes('LeftTypes'))
    assert(header && list, `baseline: anonymous member types moved by the merge record LeftTypes as a former home (${header?.name}, ${list?.name})`)
    const sum10 = join(root, 'sum10.json')
    const shifted = run({ cycle: true, tokens: 'shifted', clean: true, extra: ['--json-summary', sum10] })
    const left10 = readFileSync(join(out, 'LeftTypes.res'), 'utf-8')
    for (const r of [header, list]) {
        assert(left10.includes(`type ${r.name} = ${r.module}.${r.name}`),
            `#232: LeftTypes.${r.name} keeps its compat re-export after a sibling is inserted before it`)
        const live = Object.values(shifted.manifest.publicTypes).find((v) => v.active !== false && v.name === r.name)
        assert(live && (live.formerModules || []).includes('LeftTypes'),
            `#232: the re-minted identity of ${r.name} carries its former home forward in the manifest`)
    }
    const s10 = JSON.parse(readFileSync(sum10, 'utf-8'))
    assert(Array.isArray(s10.removedPublicPaths) && s10.removedPublicPaths.length === 0, '#232: json-summary removedPublicPaths is empty — no path dropped')
    compileOut('anonymous member shifted under a former home (#232)', `let keep = (h: LeftTypes.${header.name}) => h\n`)
    const snap10 = readFileSync(manifestPath, 'utf-8')
    run({ cycle: true, tokens: 'shifted', clean: true })
    assert(readFileSync(manifestPath, 'utf-8') === snap10, '#232: idempotent — the shifted run re-runs byte-identically')

    // #241: reviving an old home with independently referenced types must not hide their labels
    // or constructors behind a compatibility equation for a different identity.
    rmSync(out, { recursive: true, force: true })
    run({ cycle: false })
    const moved11 = run({ cycle: true }).manifest
    const merged11 = rowOf(moved11, 'left').module
    const revived11 = run({ cycle: true, revived: true }).manifest
    assert(rowOf(revived11, 'fresh').module === 'LeftTypes' && rowOf(revived11, 'freshChoice').module === 'LeftTypes',
        '#241: an independent new record and tagged variant revive the old home')
    const old11 = readFileSync(join(out, 'LeftTypes.res'), 'utf8')
    assert(old11.includes(`type left = ${merged11}.left\n`) && !old11.includes(`type left = ${merged11}.left =`),
        '#241: colliding record labels retain the old abstract alias')
    assert(old11.includes(`type leftChoice = ${merged11}.leftChoice\n`) && !old11.includes(`type leftChoice = ${merged11}.leftChoice =`),
        '#241: a colliding tagged constructor retains the old abstract alias')
    compileOut('live former home protects labels and constructors', `let live: LeftTypes.fresh = {LeftTypes.name: 1.0, own: true}\nlet choice: LeftTypes.freshChoice = LeftTypes.A({n: 2.0})\nlet old = (x: LeftTypes.left): ${merged11}.left => x\n`)

    // Two moved identities in distinct live homes may share one historical compatibility file.
    // Neither side may silently acquire an ambiguous record label or tagged-variant constructor.
    for (const row of Object.values(revived11.publicTypes)) {
        if (['left', 'right', 'leftChoice', 'freshChoice'].includes(row.name)) row.formerModules = [...(row.formerModules || []), 'ArchivedTypes']
    }
    writeFileSync(manifestPath, JSON.stringify(revived11, null, 2) + '\n')
    const archived = run({ cycle: true, revived: true }).manifest
    const archiveFile = readFileSync(join(out, 'ArchivedTypes.res'), 'utf8')
    for (const name of ['left', 'right', 'leftChoice', 'freshChoice']) {
        const home = rowOf(archived, name).module
        assert(archiveFile.includes(`type ${name} = ${home}.${name}\n`) && !archiveFile.includes(`type ${name} = ${home}.${name} =`),
            `#241: ambiguous archived ${name} remains an abstract alias`)
    }
    compileOut('standalone former home protects both conflicting identities', `let left = (x: ArchivedTypes.left): ${merged11}.left => x\nlet fresh = (x: ArchivedTypes.freshChoice): LeftTypes.freshChoice => x\n`)

    console.log('\n✅ cycle-forced module-move compatibility invariants hold')
} finally {
    rmSync(root, { recursive: true, force: true })
}
