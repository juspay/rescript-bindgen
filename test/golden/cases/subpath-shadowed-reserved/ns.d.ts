// A different `Item` -> qualified `NsItem` is the main entry's namespace alias -> reported skip.
type JsxElement = { __brand: 'element' }
export declare const Item: (props: { nsLabel: string }) => JsxElement
