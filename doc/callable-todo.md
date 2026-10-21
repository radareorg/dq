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
- [x] Add a Vala renderer (`pdqe.lang=vala`) using the shared callable facts and
      r2's GLib/GObject type metadata; details below.
- [x] Review independently, run builds and the entire suite, fix regressions,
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
- Conditional result recovery is `d7b2d8e`; nested call-result preservation is
  `adc83db`. Their focused suites pass 32 and 20 assertions respectively. The
  latter also compiles and executes an actual recovered Vala boolean method
  wrapper across null receiver, null string, matching, disabled and mismatch
  paths. Shared CFG diamond conditions in the supplied markdown binary exposed a
  separate stale-entry-register substitution, repaired in `00a2f9c` with nine
  public pipeline assertions. Strict main TypeScript checks pass after the
  expression override annotations in `5b836fc`.
- Subsequent full-suite testing exposed overly broad result anchoring and flag
  recovery. `5bab688` repairs reads before overwrites, native exception versus
  managed-register continuations, zero-edge materialization, target-sized return
  types, and CMP/CCMP preservation. Eight failing macOS contracts pass again;
  focused probes cover skipped writes, conditional calls and memory stores.
  Indirect entry arguments and shifted partial-register invalidation are covered
  by 20 public assertions in `03518f8`.
- Linux golden headers now retain the authoritative DWARF `int` spelling
  (`a508ced`); their function bodies are unchanged. Linux project compilation
  and all five real Hermes contracts pass with the x64 backend. A final full run
  uses x64 Deno/GCC and the same radare2 git revision compiled for native ARM
  execution, with matching Hermes plugins, to avoid CPU-emulation overhead.
- Final Linux validation at `ea3995e` passes all 92 unit files and 98
  integration contracts, with zero unexpected failures. Three existing expected
  failures and 17 platform skips remain; all five Hermes contracts execute and
  pass. This is the Linux x64 target matrix using x64 Deno/GCC and the native
  ARM radare2 backend described above, not a completed hosted x64 CI run.
- Final macOS validation at `ea3995e` passes all 92 unit files and 115
  integration contracts, including all five Hermes bytecode contracts and the
  `/bin/ls` stress test, with zero unexpected failures. Two existing expected
  failures remain; the address-specific `/bin/ls` comparator skips because the
  system binary hash differs. The Vala compiler/runtime target and strict main
  TypeScript check pass as well.
- Vala also honors the shared `humanize` option in `8ad70c5`, with unchanged
  default output. Five additional assertions cover both settings and keyword
  escaping (82 focused assertions total); all 92 unit files, the build, strict
  TypeScript checks and the Vala runtime target pass after this correction.
- The final Linux run exposed a stored AND-result branch that retained a raw
  zero flag and an unnecessary goto. `ea3995e` recovers Eq/Ne from the written
  register, with exact register-view/width checks and conditional-write
  barriers. Fourteen new public regressions cover clobbers, narrow aliases,
  memory inputs and discarded destinations. Independent review, all 92 unit
  files and all eight existing checks on the exact GCC fixture pass.
- The original four Linux failures also pass with the original x64 radare2
  backend after the repairs: `func-ptr`, `hello-param`, `hello-world`, and
  `ifelse`. Extra PE and syscall hello contracts pass in that isolated run too.
- The latest inspected hosted run
  [39618553988](https://github.com/radareorg/ralift/actions/runs/39618553988)
  for `8ad70c5` also started no steps: both jobs report the account
  payment/spending-limit block. This is separate from the local regression
  results and cannot be repaired in repository code.
- The newer hosted run
  [39593580802](https://github.com/radareorg/ralift/actions/runs/39593580802)
  for `9acc692` also executed no steps: both jobs report the same account
  payment/spending-limit block. Local Linux validation uses radare2 git
  `805fc5e0d2`; Ubuntu x64 passes all 86 unit files at `ac1e9e0`. Its completed
  integration run has 94 passes, four failures, three existing expected failures
  and 11 platform/plugin skips. The three DWARF `int` golden-header differences
  and the function-pointer argument mismatch are repaired in `a508ced` and
  `03518f8`; the final rerun is recorded above.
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

Initial implementation committed as `8854e9a`: Vala rendering, nullable string
equality, GLib scalar types and typed instance calls proven by GIR/VAPI pairs.
The 77 portable assertions and eight native Vala contracts pass; actual
recovered wrappers compile and execute. macOS CI installs valac and runs the
dedicated `vala-runtime` target. New fixtures target macOS 14; existing fixtures
were not rebuilt. See [Vala output](vala.md) for configuration and supported
binding facts.

Completed initial steps:

- [x] Inspect compiler-generated string comparisons and method metadata,
      including the supplied `/tmp/markdown-test` binary without rebuilding it.
- [x] Register `pdqe.lang=vala` and implement ordinary typed Vala output using
      the shared AST. Preserve explicit C/runtime calls when source evidence is
      absent.
- [x] Recover `g_strcmp0(a, b) == 0` / `!= 0` as nullable string
      equality/inequality while preserving operand evaluation count and order.
      Retain ordering uses.
- [x] Recover receiver syntax only for exact instance-method/type binding facts,
      with negative tests for static calls and ambiguous pointer parameters.
      Check GIR ABI facts against VAPI source bindings: installed GObject/Gio
      metadata demonstrates renamed methods (`g_object_notify` becomes
      `notify_property`), static source APIs and unavailable newer methods. GIR
      method names alone are insufficient evidence for Vala source syntax.
- [x] Compile new Vala fixtures only, add portable semantic/backend regressions
      and native integration contracts, compile recovered Vala where supported,
      and obtain independent review before the implementation checkpoint.

The optimized sibling-call fixture preserves an external tail-branch recovery
gap for follow-up; its ordinary-call counterpart and all initial contracts pass.
Ownership-changing operations, properties, signals, constructors and general
VAPI grammar remain explicit rather than receiving unproven source syntax.

The Linux function-pointer fixture intentionally calls `op(argc, 7)` twice. Its
first indirect call now keeps both arguments and executes once before `printf`.
The later call's explicit zero-extension remains until a native prototype proves
the source width. Follow up on the existing canary/return-path recovery and the
Darwin indirect-tail-call/stack-variadic representation; do not merge the two
legitimate source calls or drop the width operation by guesswork.

The supplied `/tmp/markdown-test` also preserves a preexisting CFG issue at
`test_strip_inline_markdown` (`0x100002ba4`): the equality path should jump
through `0x100002be0`/`0x100002be4` to `0x100002c0c`, skipping the assertion
call at `0x100002c08`. That assertion is still duplicated into both
reconstructed arms. The isolated `d7b2d8e` baseline reproduces it. Investigate
jump-chain/return-tail duplication in `IfElseSynthesizer`, and import verified
noreturn facts before structuring; do not invent an assertion result or infer
termination by name.

Remaining work extends this baseline to the broader GNOME binding model:

- [ ] Repair the existing markdown jump-chain/assertion CFG issue above.
- [ ] Recover external and indirect tail calls with argument/result provenance.
- [ ] Extend type recovery to GLib collections and additional GObject class
      layouts, with explicit pointer/C fallbacks for unknown types.
- [ ] Import genuine GIR/VAPI binding facts for delegate targets, destroy
      notifiers, callback scope, array lengths, and ownership. Match exact C
      symbols and parameter positions; preserve fractional CCode argument
      positions and reject ambiguous associations instead of inferring them from
      parameter names.
- [ ] Feed proven native prototypes and termination facts into analysis before
      IR building, so stripped GNOME binaries can recover arguments and CFG
      boundaries without relying on DWARF. Keep the source-name/type proof
      separate from these native ABI facts.
- [ ] Use class hierarchy and method facts to recover inherited calls,
      constructors, interfaces, and GObject casts without guessing ownership or
      dispatch.
- [ ] Lift properties, signals, delegates, and GLib.Error conventions only when
      signatures, descriptors, and argument roles prove the source operation.
- [ ] Respect reference ownership, floating references, nullable values, arrays
      and their lengths, delegate targets/destroy notifiers, and weak
      references. Preserve cleanup and runtime operations when their effect is
      uncertain.
- [ ] Extend GNOME/GLib samples and compilation checks for these additional
      operations, with portable negative cases. Validate on the supported CI
      platforms without replacing existing fixtures.
