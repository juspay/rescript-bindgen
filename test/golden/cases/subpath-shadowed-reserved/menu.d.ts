// A different `Item` -> qualified `MenuItem` is the module the compound-statics pass gives this
// subpath's own `Menu.Item` -> the static wins `MenuItem` and this `Item` is reported. Its own static
// `Icon` (built as `MenuItemIcon` before the eviction) goes with it, so the REAL `Menu.Item.Icon`
// keeps `MenuItemIcon`, not `MenuItemIcon2`.
type JsxElement = { __brand: 'element' }
export declare const Item: ((props: { mine: string }) => JsxElement) & {
  Icon: (props: { mineIcon: string }) => JsxElement
}
export declare const Menu: ((props: { open?: boolean }) => JsxElement) & {
  Item: ((props: { st: string }) => JsxElement) & {
    Icon: (props: { realIcon: string }) => JsxElement
  }
}
