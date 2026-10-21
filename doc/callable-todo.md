# Callable recovery TODO

Recover calls through callable values using shared call facts and expression
callees. Keep source-language syntax separate from ABI-specific evidence. Do not
infer a closure, discard a hidden argument, or invent captures from an indirect
branch alone.

## Milestones

- [x] Inspect failed CI and reproduce failures; repair incorrect logic without
      weakening checks or marking new regressions broken.
- [x] Study Swift thick functions, Objective-C blocks, Vala delegates, C++
      callable objects/function pointers, and Hermes JavaScript calls; record
      their code, context, receiver, argument, and return conventions.
- [x] Extend the shared callable contract and rendering/traversal support.
      Preserve explicit user arguments, result types, side effects, and receiver
      binding. Keep unresolved calls in their lower-level form.
- [x] Add a documented `pdqe.lift.callables` switch with conservative recovery
      enabled by default; verify disabled behavior and config discovery.
- [x] Add evidence-driven native adapters and recover Swift
      `applyClosure(value, transform)` as `transform(value)`.
- [x] Add native Objective-C, Vala, and C++ regression fixtures plus Hermes
      JavaScript callback/closure tests. Cover multiple ABI/register layouts,
      context identity, overwritten state, ambiguity, and absent metadata.
- [ ] Add a Vala renderer (`pdqe.lang=vala`) using the shared callable facts and
      r2's GLib/GObject type metadata; details below.
- [ ] Review independently, run builds and the entire suite, fix regressions,
      and verify CI results against the tested commit where available.

Commit each validated implementation milestone and update this checklist with
the commit, evidence, tests, and any remaining limitations. Existing committed
test binaries must remain unchanged; compile only new fixtures or temporary
reproduction programs.

## Starting evidence

- HEAD: `26d94e4`; the latest inspected CI run is
  [39570721777](https://github.com/radareorg/ralift/actions/runs/39570721777)
  for `607d90d` and failed. Inspect its logs before attributing the cause.
- The previous local run passed 75 unit files and 92 integration contracts, with
  six unresolved integration failures: `cplusplus-exceptions`, `globals`,
  `hello-param`, `int64`, `jni-mixed-args`, and `swift-passwordcheck`.
- Swift fixture `applyClosure` currently emits `(*x1)()` with an `Int32` result;
  source expects `transform(value)` returning `Int`. Assembly moves the closure
  context from `x2` to Swift's `x20`, then calls code in `x1`.
- `CallExpr.callee` and JavaScript receiver handling already exist for Hermes.
  Reuse those facilities instead of adding a Swift-only call representation.

## Validation record

- Plan committed as `d1e194f` before implementation.
- Swift recovery is `fe7df49`; native adapters are `d9445a1`, with exact DWARF
  address links and compiled native wrapper tests in `ac1e9e0`. Native sample
  sources and debug metadata are `521abae`. Recovered C, C++, Objective-C and
  Vala callback wrappers compiled with warnings treated as errors and executed
  successfully.
- Real Hermes bytecode contracts and required CI plugin installation are
  `e332f76`; five real-bytecode tests pass with matching plugins. Missing local
  plugins are explicit skips; CI verifies both required plugins are loaded.
- Control-flow follow-ups are `9acc692`, `f163f99` and `dfb9064`. Scalar FP
  support for new multi-effect radare2 ESIL is `cd34062`, with its compile
  correction in `3a5e9c5`. The build, floating-point integration test, and all
  87 unit files pass after this checkpoint.
- The newer hosted run
  [39593580802](https://github.com/radareorg/ralift/actions/runs/39593580802)
  for `9acc692` also executed no steps: both jobs report the same account
  payment/spending-limit block. Local Linux validation uses radare2 git
  `805fc5e0d2`; Ubuntu x64 passes all 86 unit files at `ac1e9e0`, with its full
  integration run still in progress under CPU emulation.
- Shared callable support committed as `e81e64a`; initial regression repairs as
  `06a26e0`. Exact typedef lookup is `2e4b9e7`, Hermes fixtures and executable
  receiver checks are `9ee167d`, and self-contained DWARF fixtures are
  `4ddf317`.
- CI now builds radare2 `master` on both platforms (`0c9447e`), with a minimum
  version of 6.2.4. New DWARF tests require the fixes in git; a release version
  satisfying that minimum does not imply every new metadata capability exists.
- Backward-branch liveness repair is `af7934f`; late switch-case arguments are
  retained through shared call tails. Focused regressions and independent review
  pass.
- Shared callable foundation: 33 focused checks pass. Compound C callees and
  JavaScript constructor factories were compiled/executed to check precedence,
  receiver binding, and evaluation count. The build passes, and independent
  review found no remaining blocker in this milestone.
- Regression repair: all six original integration failures now pass. A fresh
  macOS run passes all 78 unit files and 98 integration contracts, with zero
  unexpected failures; two existing expected failures and one platform skip
  remain unchanged. Review added integer-bank/type guards to memory-update
  folding so global writes are preserved without changing floating-point or
  register-alias behavior.
- CI diagnosis: both jobs in run `39570721777` have no executed steps. Their
  check-run annotations report failed account payments or an insufficient
  spending limit. No test regression can be inferred from this run; hosted CI
  requires that account issue to be cleared. Local regression repair and
  macOS/Linux validation continue independently.

## Vala renderer milestone

Requested follow-up work for clean recovery of GNOME applications:

Current task: **active** — establish a conservative Vala rendering and semantic
recovery baseline before extending the broader GNOME binding model.

1. Inspect compiler-generated string comparisons and method metadata, including
   the supplied `/tmp/markdown-test` binary without rebuilding it.
2. Register `pdqe.lang=vala` and implement ordinary typed Vala output using the
   shared AST. Preserve explicit C/runtime calls when source evidence is absent.
3. Recover `g_strcmp0(a, b) == 0` / `!= 0` as nullable string
   equality/inequality while preserving operand evaluation count and order.
   Retain ordering uses.
4. Recover receiver syntax only for exact instance-method/type binding facts,
   with negative tests for static calls and ambiguous pointer parameters.
5. Compile new Vala fixtures only, add portable semantic/backend regressions and
   native integration contracts, compile recovered Vala where supported, and
   obtain independent review before the implementation checkpoint.

- Register a Vala backend and configuration entry; reuse shared AST/codegen
  facilities for ordinary expressions, control flow, and callable invocations.
- Recover GLib scalar, string, collection, namespace, and GObject class types
  from r2 metadata, with explicit pointer/C fallbacks for unknown types.
- Import genuine GIR/VAPI binding facts for delegate targets, destroy notifiers,
  callback scope, array lengths, and ownership. Match exact C symbols and
  parameter positions; preserve fractional CCode argument positions and reject
  ambiguous associations instead of inferring them from parameter names.
- Use class hierarchy and method facts to recover instance calls, constructors,
  interfaces, and GObject casts without guessing ownership or dispatch.
- Lift properties, signals, delegates, and GLib.Error conventions only when
  signatures, descriptors, and argument roles prove the source operation.
- Respect reference ownership, floating references, nullable values, arrays and
  their lengths, delegate targets/destroy notifiers, and weak references.
  Preserve cleanup and runtime operations when their effect is uncertain.
- Add source-to-native GNOME/GLib samples, portable unit tests, negative cases,
  and Vala compilation checks for recovered syntax. Validate on the supported CI
  platforms without replacing existing fixtures.
