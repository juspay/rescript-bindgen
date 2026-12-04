type props = {
  gap?: float,
}

@module("demo/menu/item")
external make: React.component<props> = "Group"

// Compound statics — zero-cost aliases; use <Group.Item />
module Item = GroupItem
