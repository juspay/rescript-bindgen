// ./deprecated/button-group -> `ButtonGroup` collides with nothing (binds bare), and it RE-EXPORTS
// the v1 Button: the same symbol already bound as `DeprecatedButton`, so no second binding.
type JsxElement = { __brand: 'element' }
export { Button } from './button'
export declare const ButtonGroup: (props: { stacked?: boolean }) => JsxElement
