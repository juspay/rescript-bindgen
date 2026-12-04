// React types fallback (blend 0.0.39-beta.5). A component package typed through `React.*` binds ZERO
// components when `react` has no declarations in the consumer's tree: every `React.ForwardRefExoticComponent`
// widens to `any`, so `--clean` deleted every binding and the run still "passed" (0/0 usable, 0 broken).
// blend 0.0.39-beta.5 dropped `@types/styled-components` — blend-rescript's only (transitive) route to
// @types/react — so a plain version bump hit exactly this. bindgen now falls back to its own pinned
// @types/react, only when the package imports `react` and it does not resolve to declarations.
// Drives the real CLI on a package in a temp dir (no ancestor node_modules, so nothing resolves by accident).
import { spawnSync } from 'child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(dirname(HERE), 'src', 'cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'bindgen-react-fallback-'))
const assert = (ok, msg) => { if (!ok) throw new Error('FAIL: ' + msg); console.log('✓ ' + msg) }
const NOTE = /"react" has no type declarations reachable from the package — using bindgen's bundled @types\/react@/

function scaffold(dir, dts) {
    mkdirSync(join(dir, 'pkg'), { recursive: true })
    writeFileSync(join(dir, 'pkg', 'index.d.ts'), dts)
}
function gen(dir) {
    const r = spawnSync('node', [CLI, '--dir', join(dir, 'pkg'), '--out', join(dir, 'out'), '--from', 'demo', '--no-install'], { encoding: 'utf-8' })
    if (r.status !== 0) throw new Error(`CLI failed (exit ${r.status}):\n${r.stderr}`)
    return r.stderr || ''
}
const REACT_PKG =
    "import * as React from 'react'\n" +
    'export interface ButtonProps { label: string; size?: "sm" | "md" }\n' +
    'export declare const Button: React.ForwardRefExoticComponent<ButtonProps & React.RefAttributes<HTMLButtonElement>>\n'

try {
    // 1. No React types anywhere in the package's tree → fallback, the component binds with its props.
    const A = join(root, 'missing'); scaffold(A, REACT_PKG)
    const errA = gen(A)
    assert(NOTE.test(errA), 'missing React types: the bundled-@types/react fallback is announced on stderr')
    const btn = join(A, 'out', 'Button.res')
    assert(existsSync(btn), 'missing React types: the forwardRef component is still emitted')
    const src = readFileSync(btn, 'utf-8')
    const types = readFileSync(join(A, 'out', 'PkgTypes.res'), 'utf-8')
    assert(/\.\.\.PkgTypes\.buttonProps/.test(src) && /ref\?: React\.ref</.test(src) && /label: string/.test(types) && /size\?: /.test(types),
        'missing React types: its props are extracted (label, size, ref)')

    // 2. The package's own tree carries React types → they win; no fallback, no note.
    const B = join(root, 'present'); scaffold(B, REACT_PKG)
    const tr = join(B, 'pkg', 'node_modules', '@types', 'react')
    mkdirSync(tr, { recursive: true })
    writeFileSync(join(tr, 'package.json'), JSON.stringify({ name: '@types/react', version: '0.0.0-stub', types: 'index.d.ts' }))
    writeFileSync(join(tr, 'index.d.ts'),
        'export interface RefAttributes<T> { ref?: { current: T | null } }\n' +
        'export interface ForwardRefExoticComponent<P> { (props: P): any }\n')
    const errB = gen(B)
    assert(!NOTE.test(errB), 'React types present in the consumer tree: no fallback (the consumer pin wins)')
    assert(/\.\.\.PkgTypes\.buttonProps/.test(readFileSync(join(B, 'out', 'Button.res'), 'utf-8')), 'React types present: the component binds as before')

    // 2b. blend-rescript's real shape: the `react` RUNTIME is installed (JS only, no `types`) beside the
    //     package in a consumer node_modules, bound via `--node-modules --no-install`. allowJs resolves
    //     `react` to index.js — not declarations — so the fallback must still fire.
    const J = join(root, 'jsonly')
    const nm = join(J, 'node_modules')
    mkdirSync(join(nm, 'demo-ui'), { recursive: true })
    mkdirSync(join(nm, 'react'), { recursive: true })
    writeFileSync(join(nm, 'react', 'package.json'), JSON.stringify({ name: 'react', version: '19.0.0', main: 'index.js' }))
    writeFileSync(join(nm, 'react', 'index.js'), 'module.exports = {}\n')
    writeFileSync(join(nm, 'demo-ui', 'package.json'), JSON.stringify({ name: 'demo-ui', version: '1.0.0', types: 'index.d.ts' }))
    writeFileSync(join(nm, 'demo-ui', 'index.d.ts'), REACT_PKG)
    const rJ = spawnSync('node', [CLI, '--pkg', 'demo-ui', '--node-modules', nm, '--no-install', '--out', join(J, 'out')], { cwd: J, encoding: 'utf-8' })
    assert(rJ.status === 0 && NOTE.test(rJ.stderr || ''), 'react installed as JS without types (--node-modules): the fallback fires')
    assert(/\.\.\.\w+Types\.buttonProps/.test(readFileSync(join(J, 'out', 'Button.res'), 'utf-8')), 'react installed as JS without types: the component binds with its props')

    // 3. A package that never imports react is untouched.
    const C = join(root, 'noreact')
    scaffold(C, 'export interface Box { size?: string }\nexport declare const View: (props: { box?: Box }) => { __brand: "el" }\n')
    assert(!NOTE.test(gen(C)), 'a package that does not import react: no fallback')

    console.log('\n✅ React types fallback invariants hold')
} finally {
    rmSync(root, { recursive: true, force: true })
}
