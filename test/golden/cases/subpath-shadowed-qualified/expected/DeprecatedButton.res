type props = {
  text: string,
  buttonType?: DeprecatedTypes.buttonType,
  leadingIcon?: DeprecatedTypes.jsxElementDeprecated,
  fullWidth?: bool,
}

@module("demo/deprecated/button")
external make: React.component<props> = "Button"
