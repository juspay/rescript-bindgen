type props = {
  @as("open") open_?: bool,
}

@module("demo/accordion") @scope("Accordion")
external make: React.component<props> = "Root"
