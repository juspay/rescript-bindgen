// Main entry -> @module("demo").
type JsxElement = { __brand: 'element' }
export declare const Button: (props: { text: string }) => JsxElement
export declare const Item: (props: { label: string }) => JsxElement
// A component literally named `Types`: ./shared's different `Types` would qualify to `SharedTypes`,
// a generated shared-type module name -> reported skip, never a file overwrite.
export declare const Types: (props: { kind: string }) => JsxElement
export declare const NsRoot: (props: { open?: boolean }) => JsxElement
export * as NsItem from './nsparts'
export declare function Panel(id: number): number
