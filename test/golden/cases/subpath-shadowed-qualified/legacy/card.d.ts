// ./legacy/card -> a different `Card`; its qualified name `LegacyCard` is already a root export,
// so it is REPORTED as subpath-name-shadowed (never overwrites an existing binding).
type JsxElement = { __brand: 'element' }
export declare const Card: (props: { legacyTitle: string }) => JsxElement
