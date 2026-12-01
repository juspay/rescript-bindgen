// ./deprecated/button -> the OLD (v1) Button under the same name. Binds as `DeprecatedButton`
// (the `button` segment IS the export name, so it is dropped from the prefix) with
// @module("demo/deprecated/button") and JS name "Button".
type JsxElement = { __brand: 'element' }
export declare enum ButtonType { PRIMARY = 'primary', SECONDARY = 'secondary' }
export declare const Button: (props: { text: string; buttonType?: ButtonType; leadingIcon?: JsxElement; fullWidth?: boolean }) => JsxElement
// Non-colliding v1 helper: binds under its own name, no qualification.
export declare function getButtonTokens(theme: string): string
