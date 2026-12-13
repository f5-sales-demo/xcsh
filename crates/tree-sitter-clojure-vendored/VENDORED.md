# tree-sitter-clojure compatibility patch

Source: crates.io tree-sitter-clojure 0.1.0 (archive SHA-256 4004884cc509449a1d78fa3e1f02b4e953d0a8065984445304795e72e885338c).

Only the tree-sitter dependency contract is updated to the workspace runtime. Grammar source and bindings remain the released upstream version. Retain while the upstream stable grammar requires the older runtime; remove this patch after a compatible upstream release passes parser qualification.
