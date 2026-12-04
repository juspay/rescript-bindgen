@module("demo") external format: (float, string) => string = "format"
@module("demo/deprecated/button") external getButtonTokens: (string) => string = "getButtonTokens"
@module("demo/lite") external liteFormat: (float) => string = "format"
