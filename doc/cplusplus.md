# C++ decompilation

Select `pdqe.lang=cpp` before decompiling. Keep the executable and its
matching debug information together. On macOS, keep the matching dSYM next
to the executable.

## Reproduce the checks

Run these commands from the repository root.

```sh
make
make -C test show FILTER=cpp-
make -C test show FILTER=cplusplus
make -C test roundtrip ROUNDTRIP=cpp
```

The round-trip tests compile the sources, resolve overloaded functions by
mangled name, and run `pdql` on their addresses with `pdqe.recompile=true`.
They rebuild the generated definitions with the original declarations and
drivers, then compare exit status, stdout and stderr. Inspect the emitted
files in `test/.out/roundtrip/`. The examples below use Clang on Darwin ARM64.

To inspect the optimized interface wrapper after running the tests, use

```sh
r2 -NN -e bin.relocs.apply=true -i r2dq.r2.js \
  -qc 'aaa;pdqe.lang=cpp;pdq sym.fetch_Reader_const__int_' \
  test/.out/roundtrip/cpp-interfaces-O2-original
```

## Reading the result

| Sample | What to check |
| --- | --- |
| [Interfaces](../test/bin/cpp-interfaces/interfaces.cpp) | `send` calls `out.write(n)` through the secondary base. The optimized `fetch` ends in an indirect branch and returns `in->read(n)`. |
| [Visibility](../test/bin/roundtrip/visibility.cpp) | The private override calls `lab::Base::adjust(x)` directly. Calling `this->adjust(x)` would enter the override again. |
| [Templates](../test/bin/cpp-templates/templates.cpp) | The concrete `template <>` definition of `lab::apply<int>` returns `box(lab::twice<int>(x))`. The primary template declaration comes from the header. |
| [Streams](../test/bin/roundtrip/streams.cpp) | Inspect `out << "value=" << value << std::endl` and `in >> x >> y`. The driver exercises integer limits, failed reads, EOF and standard error. |
| [Catches](../test/bin/roundtrip/catches.cpp) | Compare normal returns, typed handlers, catch-all, propagation and bare rethrow. The driver counts calls to `risk` so repeated evaluation changes the result. |
| [Throws](../test/bin/roundtrip/throws.cpp) | The driver checks the caught type as well as the value. In particular, `throw 1` cannot replace `throw true`. It also checks the messages from two exception classes. |

Use `icj` and `isj` to inspect method attributes. With C++ DWARF,
radare2 can associate a declaration's access, static and virtual flags with
its linkage name. r2dq shows them in comments because those specifiers
belong in the class declaration. Disabling `bin.dbginfo` removes this source
of evidence. A local linker symbol alone says nothing about private access.

Use `aclj` and `avrj` to compare base offsets and vtable slots. Two
interfaces can both use slot zero for unrelated methods. An abstract base
can also have RTTI without an independently emitted vtable. When the slot
and receiver leave several possible method names, the indirect call stays
visible.

## Current limits

See the [C++ roadmap](roadmap/cplusplus.md) for prioritized fixes, sample
programs and the behavior each change should preserve.

- The examples recover concrete instantiations and need matching headers
  for recompilation. They do not reconstruct an entire class hierarchy or
  the original generic template body.
- The ARM64 catch pass handles a single protected call in an integer
  wrapper. It checks selector branches, spills, cleanup and returns. More
  complex handlers and arbitrary destructor side effects can retain runtime
  calls or low-level control flow. Compare with `pdqe.trycatch=false` to
  inspect the result without exception metadata.
- The throwing fixtures use `-mno-outline` to keep allocation and type
  setup in the same function. Shared outlined helpers can obscure that
  relationship. The stream fixture uses `-O0` for the original binary.
  At `-O2`, libc++ can inline locale operations for `std::endl` and bit
  operations for `std::hex` and `std::dec`. These can remain expanded.
