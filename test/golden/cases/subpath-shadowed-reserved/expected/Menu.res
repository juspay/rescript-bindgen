type props = {
  @as("open") open_?: bool,
}

@module("demo/menu")
external make: React.component<props> = "Menu"

// Compound statics — zero-cost aliases; use <Menu.Item />
module Item = MenuItem
