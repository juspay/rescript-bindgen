// A different uppercase FUNCTION `Panel` -> qualified `TabPanel` is `Tab.Panel`'s module name -> the
// static keeps `TabPanel` (not `TabPanel2`) and the function is reported, not emitted.
type JsxElement = { __brand: 'element' }
export declare function Panel(id: string): string
export declare const Tab: ((props: { label: string }) => JsxElement) & {
  Panel: (props: { body: string }) => JsxElement
}
