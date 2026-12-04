type props = {
  label: string,
}

@module("demo/tab")
external make: React.component<props> = "Tab"

// Compound statics — zero-cost aliases; use <Tab.Panel />
module Panel = TabPanel
