// A different `Button`. Its qualified name `DeprecatedButton` is exported by ./compat (a LATER subpath
// in key order) -> reserved up front, so this one is reported and ./compat keeps `DeprecatedButton`.
type JsxElement = { __brand: 'element' }
export declare const Button: (props: { old: string }) => JsxElement
