# Objective-C block fixture

New fixture produced on macOS arm64 with Apple Clang 21.0.0. Only this
directory's new binary was compiled; existing test binaries were left intact.

```sh
clang -O1 -g -fblocks -dynamiclib -Wl,-undefined,dynamic_lookup \
  callable-objc.m -o callable-objc-darwin-arm64.dylib
```

The dSYM sidecar contains the source signature and Clang's anonymous
block-header DWARF. `apply_block` loads the invoke pointer at offset 16, retains
the block in x0, and passes its user argument in x1. `captured_block` creates a
real capturing stack block. Its capture fields are deliberately not synthesized
by the adapter.

Old radare2 versions that omit callable parameter types retain the explicit
machine invocation. Portable tests exercise both 32-bit (invoke offset 12) and
64-bit (offset 16) layouts, and reject unknown types and changed context/code.
