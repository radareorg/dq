# Callable DWARF regression fixtures

Self-contained Mach-O objects built with Apple Clang 21.0.0, not linked
binaries:

```sh
clang -std=c99 -gdwarf-4 -g -O0 -fno-eliminate-unused-debug-types \
  -c callable-dwarf.c -o callable-dwarf-darwin-arm64
clang++ -std=c++17 -gdwarf-4 -g -fno-eliminate-unused-debug-types \
  -c callable-dwarf.cpp -o callable-dwarf-cpp-darwin-arm64
```

Objects carry their own DWARF and need no dSYM sidecar. Copies in the sibling
radare2 testbins repository back its `formats/dwarf-callable-types` tests. The C
fixture covers repeated parameter types, nested callback parameters, double
pointers, true varargs, known zero arguments, unknown old-style C arguments, and
an attribute-less void pointer. The C++ fixture distinguishes valid
ellipsis-only callbacks from known zero arguments even when DW_AT_prototyped is
absent.

Function-returning-function-pointer declarators (`Factory`), including qualified
and array wrappers, are conservatively omitted instead of importing malformed C
types. Supporting those nested return declarators needs a proper declarator
model; it is not silently claimed by this change.
