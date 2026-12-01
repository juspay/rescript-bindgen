// Main entry -> @module("demo"). The root `Button` is the NEW (v2) implementation; the old one lives
// only under ./deprecated/button with the SAME export name (a different symbol).
type JsxElement = { __brand: 'element' }
export type ButtonV2Variant = 'primary' | 'secondary'
export declare const Button: (props: { text: string; variant?: ButtonV2Variant; leftSlot?: JsxElement }) => JsxElement
// A lowercase value also shadowed by a subpath (./lite).
export declare function format(value: number, locale: string): string
// `LegacyCard` is a real root export, so ./legacy/card's `Card` cannot take the qualified name
// `LegacyCard` -> it falls back to the reported `subpath-name-shadowed` skip.
export declare const Card: (props: { title: string }) => JsxElement
export declare const LegacyCard: (props: { heading: string }) => JsxElement
