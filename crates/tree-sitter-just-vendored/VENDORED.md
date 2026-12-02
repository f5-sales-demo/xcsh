# tree-sitter-just compatibility patch

Source: crates.io tree-sitter-just 0.2.0 (archive SHA-256 bd46794f2c270f43d73b2f2c8c256992471f3493c903604da0886df984771920).

Only the tree-sitter dependency contract is updated to the workspace runtime. Grammar source and bindings remain the released upstream version. Retain while the upstream stable grammar requires the older runtime; remove this patch after a compatible upstream release passes parser qualification.
