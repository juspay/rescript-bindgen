type props = {
  compat: string,
}

@module("demo/compat")
external make: React.component<props> = "DeprecatedButton"
