type JsxElement = { __brand: 'element' }
export declare const Menu: ((props: { open?: boolean }) => JsxElement) & {
  Item: (props: { staticItem: string }) => JsxElement
}
