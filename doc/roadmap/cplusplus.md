# C++ decompilation roadmap

**Start with optimized throws.** A function that always throws can currently
appear to return. Fixing that also gives catch and cleanup recovery the right
control flow. The [C++ guide](../cplusplus.md) covers what works today and how
to run the existing tests. The items below are proposed work in priority order.

## 1. Recover throws across compiler-generated helpers

With Apple Clang 21 on Darwin ARM64 at `-O2`, the
[throw sample](../../test/bin/roundtrip/throws.cpp) reproduced a gap that the
current round-trip test avoids with `-mno-outline`. In `raise_double`, `pdq`
shows a store of `4615063718147915776`, a call to `OUTLINED_FUNCTION_0()` and a
return. The helper clears `x2` and branches to `__cxa_throw`. The caller
supplies the object in `x0` and the type information in `x1`. Together they
describe `throw 3.5`.

To reproduce from the repository root on Darwin ARM64, run

```sh
make
out=$(mktemp -d)
clang++ -std=c++17 -O2 -g test/bin/roundtrip/throws.cpp \
  test/bin/roundtrip/throws-main.cpp -o "$out/throws"
r2 -NN -e bin.relocs.apply=true -i r2dq.r2.js \
  -qc 'aaa;pdqe.lang=cpp;pdq dbg.raise_double__' "$out/throws"
```

- [ ] Add a normal `-O2` build beside the existing one in the
      [round-trip runner](../../test/scripts/check-roundtrip.ts). Check the
      actual helper instructions since its name and number vary by build.
- [ ] Track which arguments the helper forwards or sets, its side effects and
      whether it returns. Cover the separate allocation helper used by
      `raise_float`. Keep calls visible if the helper has unexplained effects.
- [ ] Replace the
      [unresolved throw fallback](../../src/codegen/CPlusPlusCodeGenerator.ts)
      that emits `throw 0`. Preserve the runtime call and report the missing
      evidence when the object or type cannot be recovered.

**Done when** the [driver](../../test/bin/roundtrip/throws-main.cpp) catches the
same types, values and messages in both builds. A negative test should change
the helper to overwrite the type argument and verify that r2dq withdraws the
inferred type.

## 2. Preserve object lifetimes through exceptions

The [ARM64 catch pass](../../src/semantics/CPlusPlusCatch.ts) handles one
protected call in an integer wrapper. Extend it in small steps.

- [ ] Give two calls different protected ranges and a shared handler. Make
      either call throw independently. Check which calls ran and how often.
- [ ] Construct two guards and record their destructors on return, throw and
      rethrow. Make the second constructor fail. Only the first guard should be
      destroyed on that path.
- [ ] Add nested catches, a derived exception caught by base reference and a
      handler that throws a new exception. Distinguish a bare rethrow from a
      copy that changes the dynamic type.

Compare the event sequence, the escaping exception type and the return value.
Keep explicit cleanup calls wherever the lifetime or destruction order is
uncertain. Use the same tests before lifting smart pointers and lock guards.

## 3. Recover optimized iostream operations

At `-O2` in the [stream sample](../../test/bin/roundtrip/streams.cpp), `emit`
recovers the first insertions but expands `std::endl` into locale, character and
flush operations. `format` exposes the formatting flag updates.

- [ ] Recognize newline widening, insertion and flushing on the same stream.
      Test a plain newline, an explicit flush and a custom locale separately.
- [ ] Recover `std::hex`, `std::oct` and `std::dec` when the field update
      preserves the other formatting flags. Test a following insertion to catch
      incorrectly restored state.
- [ ] Extend the [driver](../../test/bin/roundtrip/streams-main.cpp) with a
      stream buffer that counts flushes. Compare bytes, flush count, format
      flags and stream error state at `-O0` and `-O2`. Keep lengths on partial
      writes and strings containing embedded NULs.

## 4. Recover class declarations and dispatch

Build on the [interface](../../test/bin/cpp-interfaces/interfaces.hpp) and
[access control](../../test/bin/roundtrip/visibility.hpp) examples. Start with
declarations that can replace the matching headers in one rebuilt test.

- [ ] In radare2, check that DWARF declarations survive when pure virtual
      methods have no code address. Preserve overloads, access, qualifiers and
      the distinction between ordinary and virtual bases. Keep missing access
      information unknown in stripped builds.
- [ ] In r2dq, recover a minimal abstract base and derived class. Test two
      unrelated slot-zero methods, a diamond with a virtual base, a thunk that
      adjusts `this` and a covariant return that adjusts the result. Verify
      which subobject changed and which pointer was returned.
- [ ] Add successful and failed `dynamic_cast` cases for pointers and
      references. Check null results, `std::bad_cast` and dynamic `typeid`.

## 5. Extend templates, callables and platform coverage

- [ ] Instantiate the
      [same template](../../test/bin/cpp-templates/templates.cpp) with signed,
      unsigned and floating-point arguments. Exercise nested templates, non-type
      arguments and ref-qualified overloads. Check the chosen overload and
      return type for each concrete definition.
- [ ] Extend the [callable tests](../callable-abis.md#c-callables) with mutable
      lambdas, pointers to members and `std::function`. Count receiver and
      argument evaluations. Verify that invoking an empty `std::function` throws
      `std::bad_function_call`.
- [ ] Port each working case to Linux x86-64 with GCC and Clang. Compare
      libstdc++ and libc++ where available. Track MSVC RTTI, exception metadata
      and calling conventions separately with Windows fixtures.

## How to verify a change

1. Compile a fresh fixture with and without optimization. Resolve symbols for
   each build. Compare normal analysis, `bin.dbginfo=false` and a separately
   stripped copy to identify which evidence supports the result.
2. Compare instructions and `agfj` with `icj`, `isj`, `aclj` and `avrj`. Fix
   missing binary facts in radare2 with an `r2r` regression. If those facts are
   correct, trace them through r2dq's IR, AST and renderer.
3. Add a case where the rewrite must be rejected. Recompile the recovered
   functions with the same driver and compare observable behavior. Keep the
   [existing test commands](../cplusplus.md#reproduce-the-checks) passing.
