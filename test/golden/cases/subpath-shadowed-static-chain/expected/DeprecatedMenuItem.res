type props = {
  d?: string,
}

@module("demo/zz")
external make: React.component<props> = "DeprecatedMenuItem"

// Compound statics — zero-cost aliases; use <DeprecatedMenuItem.Icon />
module Icon = DeprecatedMenuItemIcon
