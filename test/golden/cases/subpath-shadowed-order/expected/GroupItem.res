type props = {
  grouped: string,
}

@module("demo/menu/item") @scope("Group")
external make: React.component<props> = "Item"
