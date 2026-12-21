# C++ decompilation roadmap

See the [C++ guide](../cplusplus.md) for existing tests. The next priority is object lifetimes through exceptions.

## 1. Recover throws across compiler-generated helpers

The [throw sample](../../test/bin/roundtrip/throws.cpp) exercises Clang
ARM64 helpers that set one immediate and branch directly to the Itanium
runtime. Resolve these before argument recovery so the typeinfo survives.
The optimized raise_double now emits `throw 3.5`.

To reproduce from the repository root on Darwin ARM64, run

```sh
make
out=$(mktemp -d)
clang++ -std=c++17 -O2 -g test/bin/roundtrip/throws.cpp \
  test/bin/roundtrip/throws-main.cpp -o "$out/throws"
r2 -NN -e bin.relocs.apply=true -i r2dq.r2.js \
  -qc 'aaa;pdqe.lang=cpp;pdq dbg.raise_double__' "$out/throws"
```

The [round-trip runner](../../test/scripts/check-roundtrip.ts) includes
both normal and non-outlined optimized builds. The IR test rejects a helper
overwriting the type argument. Missing type evidence keeps the runtime call
with a diagnostic. More complex helper bodies remain explicit.

## 2. Preserve object lifetimes through exceptions

The [ARM64 catch pass](../../src/semantics/CPlusPlusCatch.ts) handles integer
wrappers with consecutive direct calls and a shared landing pad. A later
call may consume the previous result or reload an argument into x0.

- [x] Check adjacent protected ranges with the same handler in IR. Execute
      a shared-range sample where either call throws. Compare call order,
      arguments and results for nested and discarded first results.
- [x] [Two automatic guards](../../test/bin/roundtrip/guards.cpp) exercise
      normal return, a failed first or second constructor and a throwing
      protected call. Compare constructor, destructor and exception events.
- [ ] Extend guard cleanup to explicit catch and rethrow, including a
      destructor with its own exception region.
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
