# Go recompilation roadmap

The ARM64 matcher now recovers a string-counting range loop with an
optional lookup returning the value and presence bit. The next step is
matching those operations inside larger functions while retaining other
effects. The current proof covers the complete control-flow graph.

A successful round trip means the emitted package builds and behaves like the
input for the tested cases. Source spelling, comments and optimized-away
declarations may be unrecoverable. Track functions that need a driver or
handwritten type declarations separately from standalone packages.

## Reproduce the baseline

Run from the repository root with radare2, Go and Deno installed.

```sh
make test-roundtrip ROUNDTRIP=go
make -C test go-runtime
```

[The round-trip runner](../../test/scripts/check-roundtrip.ts) builds fresh Go
inputs. It runs `i:go apply`, analyzes the selected functions, disables
signature export and captures `pdq` or `pdql` with `pdqe.lang=go` and
`pdqe.recompile=true`. Inspect `test/.out/roundtrip/go-channels.go`. The runner
vets the generated source and rebuilds it with `-gcflags='-N -l'` and with
default optimizations. Those two builds exercise the **output** compiler.
Varying optimization of the **input** remains a separate test.

- The [channel and map helpers](../../test/bin/roundtrip/go/channels.go) cover
  directional channels, send, receive, comma-ok, close, length, capacity,
  single-case select with default, lookup, delete and clear. The
  [driver](../../test/bin/roundtrip/go/channels-main.go) distinguishes a closed
  channel from a default case, and a stored zero from an absent key.
- [GoBuiltins.ts](../../src/semantics/GoBuiltins.ts) currently proves complete
  small ARM64 and amd64 wrappers. It checks DWARF types, runtime identity,
  register moves, frame slots and exits. A string lookup also needs the length
  and a matching map descriptor. Arbitrary calls inside larger functions remain
  a separate problem.
- The [Go guide](../go.md) describes the other fixtures and ABI support. See the
  [Rust roadmap](rust.go) for the corresponding Rust checks.

## 1. Make runtime operations composable

- [ ] Track helper arguments, clobbers, result words and stack lifetimes in
      [GoABI.ts](../../src/semantics/GoABI.ts) and
      [GoRecovery.ts](../../src/semantics/GoRecovery.ts). Recognize operations
      within blocks, across joins and after inlining. Preserve unrelated stores,
      calls and panic edges. Reject mismatched keys, descriptors and spill
      slots.
- [x] Follow the returned `mapassign` pointer through a complete integer
      assignment or increment wrapper on ARM64 and amd64.
- [x] Recover an ARM64 range over a string slice with an integer map
      increment and an optional final comma-ok lookup.
- [ ] Extend map writes to other loops, struct fields and pointer-bearing values. Recover
      `make`, hints, `len`, lookup, delete, clear and iteration for generic and
      specialized helpers. Cover arrays, structs, interfaces and NaN keys.
- [ ] Recover two- and three-index slicing, append with and without allocation,
      variadic expansion, copy, clear and conversions between strings, bytes and
      runes. Test nil versus empty, overlapping backing arrays, spare capacity,
      invalid UTF-8 and bounds failures.
- [ ] Lift write barriers, zeroing, moves, allocation and escape-related copies
      only after proving the equivalent typed operation on every path. Preserve
      aliases, evaluation order, atomics and observable pointer identity.

## 2. Establish the signature and source types

- [ ] In radare2, expose Go-specific DWARF key, element, kind, runtime type,
      parameter direction and location ranges by address. Compare with
      [GoMetadata.ts](../../src/semantics/GoMetadata.ts), `i:go json`, `afsj`
      and `agfj` on compressed, split, relocated and stripped inputs. Keep
      missing facts unknown. A pclntab name alone cannot establish a signature.
- [ ] Extend ABIInternal to floating-point and complex registers, stack spills,
      arrays and mixed results. Handle ABI0 wrappers, assembly, cgo, hidden
      context and dictionary parameters separately. Test register exhaustion
      halfway through an aggregate, zero-size fields and padding.
- [ ] Emit named types, aliases, recursive structs, embedded fields, tags,
      method sets, receivers and variadic signatures. Infer interfaces from
      itabs and method slots. Cover boxing, typed nil, assertions with and
      without comma-ok, type switches, method expressions and error returns.
- [ ] Keep a concrete implementation when generic shapes share code. Rebuild
      type parameters, constraints and instantiations only with consistent
      dictionary and call-site evidence. Test two distinct types of equal size.

## 3. Preserve control flow and concurrency

- [ ] Recover range over arrays, slices, strings, maps, channels, integers and
      iterator functions. Test byte offsets for multi-byte runes, loop variable
      capture, early stop, labeled break and continue, switch fallthrough and
      short-circuit evaluation. Preserve integer widths, large shifts, signed
      division edge cases, floating-point comparisons and complex arithmetic.
- [ ] Rebuild closures, bound methods and goroutines from their environment and
      launch site. Check that receiver and argument side effects occur once
      before launch. Recover both open-coded and runtime defers, nested panic,
      recover, named result mutation and return order.
- [ ] Decode multi-case select tables and case permutations. Separate selection
      from receive status and evaluate send values on entry. Test blocking,
      closed sends, nil channels, timers and multiple ready cases. Use bounded
      synchronization and accept any permitted winner. Check for lost messages,
      duplicate receives and leaked goroutines.

## 4. Ship and measure whole packages

- [ ] Group functions by import path. Emit each dependency, global, constant,
      initializer, method and type once. Resolve collisions with package
      aliases, keywords and builtins. Generate minimal modules with correct init
      order, supported build constraints and explicit external dependencies.
- [ ] Add optimized, unoptimized, inlined, stripped and PIE inputs across Go
      versions, ELF and Mach-O on amd64 and ARM64, then PE and 32-bit targets.
      Keep compiler flags, symbol addresses, original source, recovered source
      and the first behavioral mismatch for every failure.
- [ ] Require `gofmt`, `go vet`, builds and differential execution. Compare
      stdout, stderr, status, panic kind, mutations and aliasing. Normalize only
      unordered observations such as map iteration. Run deterministic concurrent
      cases under the race detector where supported. Count manual stubs,
      unexplained runtime calls, skipped cases and timeouts separately.
