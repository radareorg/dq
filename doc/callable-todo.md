# Callable recovery TODO

Recover calls through callable values using shared call facts and expression
callees. Keep source-language syntax separate from ABI-specific evidence. Do not
infer a closure, discard a hidden argument, or invent captures from an indirect
branch alone.

## Milestones

- [ ] Inspect failed CI and reproduce failures; repair incorrect logic without
      weakening checks or marking new regressions broken.
- [ ] Study Swift thick functions, Objective-C blocks, Vala delegates, C++
      callable objects/function pointers, and Hermes JavaScript calls; record
      their code, context, receiver, argument, and return conventions.
- [ ] Extend the shared callable contract and rendering/traversal support.
      Preserve explicit user arguments, result types, side effects, and receiver
      binding. Keep unresolved calls in their lower-level form.
- [ ] Add a documented `pdqe.lift.callables` switch with conservative recovery
      enabled by default; verify disabled behavior and config discovery.
- [ ] Add evidence-driven native adapters and recover Swift
      `applyClosure(value, transform)` as `transform(value)`.
- [ ] Add native Objective-C, Vala, and C++ regression fixtures plus Hermes
      JavaScript callback/closure tests. Cover multiple ABI/register layouts,
      context identity, overwritten state, ambiguity, and absent metadata.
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

- Plan recorded before implementation. Research and CI diagnosis are next.
