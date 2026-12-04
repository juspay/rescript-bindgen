// ⚠️ `DeprecatedCard` is a DEFAULT export — bound as `= "default"`. If the package does `module.exports = DeprecatedCard` (CJS), this may need a hand-adjustment; verify the import at runtime.
type props = {
  compat: string,
}

@module("demo/compat")
external make: React.component<props> = "default"
