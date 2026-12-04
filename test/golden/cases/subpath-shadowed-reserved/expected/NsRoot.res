type props = {
  @as("open") open_?: bool,
}

@module("demo") @scope("NsItem")
external make: React.component<props> = "Root"
