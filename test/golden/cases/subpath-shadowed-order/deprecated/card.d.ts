// A different `Card` -> qualified `DeprecatedCard`, which `./compat`'s DEFAULT export binds as
// (declaration name) -> reserved, so this one is reported and compat keeps `DeprecatedCard`.
type JsxElement = { __brand: 'element' }
export declare const Card: (props: { legacy: string }) => JsxElement
