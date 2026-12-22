# tree-sitter-just compatibility patch

Source: crates.io tree-sitter-just 0.2.0 (archive SHA-256 bd46794f2c270f43d73b2f2c8c256992471f3493c903604da0886df984771920).

The tree-sitter dependency contract targets the workspace runtime. The scanner also omits a redundant unsigned lower-bound comparison, uses count-first `calloc` arguments, and documents the existing newline fallthrough. The released grammar and bindings are unchanged. Retire these patches when an upstream release passes parser qualification.
