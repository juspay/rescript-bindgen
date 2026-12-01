// A different `Item` -> qualified `MenuItem` (evicted later by `./menu`'s `Menu.Item`). `Group.Item`
// is `typeof Item`: it must bind its OWN scope-bound `GroupItem`, never alias `MenuItem`.
type JsxElement = { __brand: 'element' }
export declare const Item: (props: { grouped: string }) => JsxElement
export declare const Group: ((props: { gap?: number }) => JsxElement) & { Item: typeof Item }
