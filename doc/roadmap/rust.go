/*
Package roadmap documents the remaining work for Rust recompilation in r2dq.

# Checked slice products on ARM64

The optimized ARM64 leaf matcher recovers this three-block form from a linked signature.

	fn scaled(xs: &[u32], i: usize, k: u32) -> Option<u32> {
	    xs.get(i)?.checked_mul(k)
	}

Prove the unsigned bounds check before the element load, then the overflow
test and payload on the successful arm. Test an empty slice, the last element,
an index of usize::MAX, Some(0) and overflow. Preserve the difference between
get(i) and indexing that panics. Include a variant that records a side effect
between the two tests to guard against reordering.

# Reproduce the baseline

Run from the repository root on Darwin ARM64 with radare2, Deno and a Rust
compiler supporting edition 2024. The runtime suite also uses Darwin fixtures.

	make
	make -C test rust-runtime
	deno run --allow-read --allow-run test/harness/unit.ts rust-

The runner in test/scripts/check-rust.ts compiles test/fixtures/rust/values.rs
with debug information at opt-level 1 and 2. It resolves the helpers in each
build, captures pdql output with pdqe.lang=rust and pdqe.export=false, then
compiles those functions with the original driver. It compares stdout against
the native program. Other checks cover printing, formatting and loops.

To inspect one freshly compiled input, run the following after the suite.

	r2 -NN -e scr.color=0 -i r2dq.r2.js test/.out/rust-runtime/values_2
	aaa
	afij @ dbg.maybe
	tfj maybe
	agfj @ dbg.maybe
	pdqe.lang=rust
	pdqe.export=false
	pdql dbg.maybe dbg.over dbg.product dbg.first dbg.borrowed dbg.nonzero

src/semantics/RustLeaf.ts handles selected ARM64 leaf functions with an
address-linked signature and a complete instruction and control-flow match.
For checked arithmetic, returning the discriminant alone loses the payload.
For overflowing arithmetic, the wrapped result and overflow bit are both
observable. The suite also exercises saturating arithmetic, Option, Result,
slice length, first element and str emptiness. The borrowed helper checks
the load on the non-null path of Option<&i64>. The nonzero helper checks
the single-return representation of Option<NonZeroU32>. This measures individual
functions with a driver. A standalone crate still needs the work below.

# 1. Recover reliable source facts and calling conventions

  - radare2 follows DW_AT_abstract_origin and DW_AT_specification for Rust
    subprogram attributes, with concrete flags taking precedence. Extend
    this to inlined call sites, ranges and location lists. Resolve split
    debug files and relocated addresses. Compare afij, afsj, tfj, agfj
    and actual call sites.
  - Keep accessibility, linkage, declared inline, actual inlining, noreturn
    and DW_CC_nocall separate. Check the rust object in afij. External linkage
    alone cannot prove pub, pub(crate), pub(super), pub(in path), no_mangle,
    export_name or extern "C". Emit attributes and restricted visibility only
    with evidence. Preserve unknowns in diagnostics. Check private, exported,
    re-exported, generic, inlined, cold, unsafe and divergent functions.
  - Decode legacy and v0 symbols, crate disambiguators, impl paths, trait
    methods and shims. Use address and instance identity when symbols alias.
    Keep qualified names distinct across modules. Escape keywords and resolve
    identifiers that collide after sanitizing Unicode or generated names.
  - Model rustc's per-instance ABI separately from C and system ABIs. Cover
    zero-sized and uninhabited values, register pairs, stack arguments,
    vector and floating-point banks, hidden result pointers, wide pointers,
    variadics at FFI boundaries and optimized-away parameters. Test Rust and
    C wrappers on ARM64 and x86-64 before extending to 32-bit and big endian.

# 2. Reconstruct values before rendering expressions

  - Extend src/semantics/RustTypes.ts and radare2's DWARF reader for modules,
    structs, tuple structs, arrays, const generics, unions, repr(C), packed,
    transparent and explicitly aligned types. Use actual field offsets and
    variant layouts. Verify size and alignment before constructing a value.
  - Track variant parts, discriminant ranges, payload registers and niches
    across calls, spills and joins. Extend NonZero recovery to stored fields
    and narrower integers. Test nested options, null references,
    Result with different payload types and enums with sparse explicit tags.
    A zero word alone cannot identify a variant.
  - Generalize arithmetic recovery to data flow within larger functions.
    Distinguish checked, wrapping, saturating, overflowing and panicking
    operations. Cover shifts, casts, division, signed minima, 128-bit pairs,
    bit operations, float NaNs and signed zero. Compare debug and release
    overflow settings. Reject stale condition flags and overwritten payloads.
  - Separate char, UTF-8 str, bytes, slices, arrays, Vec and String. Recover
    length, capacity, subslices, indexing, ranges and bounds failures.
    Exercise empty inputs, embedded NUL, multibyte boundaries, invalid scalar
    values, surrogate code points, char::from_u32 and lossy conversions.
  - Follow the real formatting arguments and their adapters for Display,
    Debug, width, precision and escaped braces. Separate stdout, stderr,
    allocation and write errors. Keep unknown formatters explicit.

# 3. Preserve ownership, effects and control flow

  - Track moves, copies, partial initialization, borrowing, reborrowing,
    mutable projections and lifetimes. Avoid manufacturing references to
    packed or uninitialized storage. Distinguish raw pointers, MaybeUninit,
    ManuallyDrop and interior mutability. Require evidence for each unsafe
    operation, including alignment, aliasing and bounds assumptions.
  - Recover construction, allocation, growth and destruction of Box, Vec,
    String, Rc, Arc and weak references. Track drop flags, drop glue, cleanup
    paths and destruction order. Include custom Drop counters, early returns,
    failed construction, panic=abort and panic=unwind cases.
  - Structure match, guards, destructuring, if let, while let, let-else,
    labeled loops, break values, short-circuiting and early returns.
    Recover the question-mark operator only when the residual conversion,
    return and cleanup agree. Preserve explicit branches otherwise.
  - Trace iterator state, closure captures and Fn, FnMut and FnOnce call
    shims. Cover range adapters, zip, enumerate, map, filter, fold, collect,
    lazy effects and early termination. Compare call counts and order.
  - Identify monomorphizations, associated types, const parameters, trait
    bounds, vtables and dyn dispatch. Keep concrete specializations when the
    original generic constraints or impl cannot be established.
  - Rebuild async state machines from poll, saved fields and resume edges.
    Check Pending, Ready, wakeups, pinning and cancellation during await.
    Preserve synchronization, atomic orderings, thread-local state and
    externally visible FFI effects. Leave unresolved assembly explicit.

# 4. Require executable crates

  - Add Rust to test/scripts/check-roundtrip.ts and pdqe.recompile. Compile
    redirected pdq and pdql output unchanged, including the entry point,
    modules, imports, impls, globals, constants and reachable dependencies.
    Record the edition, features, target, external crates and linker inputs.
    Separate std, no_std, library, FFI and embedded builds.
  - Vary rustc versions, optimization levels 0 through 3 and size modes,
    LTO, debug information and stripping. Include ELF, Mach-O and PE. Use
    fresh output paths. Record which binaries were actually executed and
    which were only cross-compiled or rebuilt on another host.
  - Compare return values, mutations, stdout, stderr, exit status, panic
    behavior, drop traces and other effects. Generate boundary cases and
    minimize failing inputs. Run suitable unsafe examples under Miri.
    Keep compiler diagnostics, input flags, disassembly and output together.
  - Report standalone passes separately from driver-assisted passes, skipped
    targets and unsupported paths. Reject hidden stubs, unimplemented!(),
    invented defaults and unexplained raw addresses in a passing case.
    Machine code may erase macros, derives, lifetimes and visibility. Measure
    observable behavior and document which source details remain unknown.

See doc/roadmap/go.md for the corresponding Go plan.
*/
package roadmap
