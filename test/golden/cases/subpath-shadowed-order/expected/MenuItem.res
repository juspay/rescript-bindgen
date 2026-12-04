type props = {
  staticItem: string,
}

@module("demo/menu") @scope("Menu")
external make: React.component<props> = "Item"
