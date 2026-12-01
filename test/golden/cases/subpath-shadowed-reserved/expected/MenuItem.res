type props = {
  st: string,
}

@module("demo/menu") @scope("Menu")
external make: React.component<props> = "Item"

// Compound statics — zero-cost aliases; use <MenuItem.Icon />
module Icon = MenuItemIcon
