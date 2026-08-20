# Reflow Code Smell Review

Scope: all TypeScript source under `src/` and the test infrastructure under
`test/`. Updated 2026-08-19 after the cleanup rounds; everything previously
listed here that is now fixed has been removed — see git history for the
resolved entries (ESIL lifter semantics, name/arch heuristics, opex operands,
type facts, arch mnemonic/register APIs, switch tables, csel/ccmp recovery, loop
structuring, goto elimination, per-function calling conventions, error
visibility, dead code). Suite state: 32 PASS / 0 FAIL / 0 XFAIL.

## Open findings

### 12r. arm64 jump-table fallback — opex-routed 2026-08-19

The `detectArm64*` fallbacks now read registers and shifts from opex operands
(text matching only when opex is absent) and selector recovery anchors on
`switchop.addr`. Remaining: delete the fallbacks once CI proves r2 always emits
`switchop` (NEXT.todo H1), and the x86 switch quality items noted in
switch-jmptab-x64.yaml (memory-token selector, rsp stores from tail-call
pushes).

### 17r. Remaining display-text parsing

- `LoopRecoveryPass.resolveAddressRegister` rebuilds x86 `lea`/memory operands
  from display text although the parser already produced an `IRMemoryRef` when
  opex was present.
- `InstructionMapper` recovers addresses from `fcn.`/`sub.` flag names by regex;
  benign, but `fdj` data could carry the address.

### 21r. Heuristics that want section evidence

- `MIN_MAPPED_ADDR` (ArchUtils) decides "constant vs address" by a fixed 0x10000
  bound; section/xref evidence would be honest.
- `ExprMapper.devirtualizeConstantTable` bounds the table by "the run of
  consecutive string pointers"; the real bound is the guard compare.

### 22r. Upstream r2 gaps reflow works around

- `agfj` ops lack `opex`/`mnemonic`/`cond`, forcing one extra `aoj` fetch per
  function (documented at enrichOpsWithStructuredOperands with the removal
  condition).
- `ccmp`/`ccmn` carry no structured condition code; ConditionRecovery reads it
  from the disasm text tail.
- CI's r2 6.2.0 lacks the switchop `daddr`/`dsize` fields and the arm64
  zero-extend ESIL (see NEXT.todo H1).

### 23r. Structurer state hygiene

`Structurer` still parks values in `(this as any)` property bags, and
InstructionMapper/ExprMapper/CallArgRecovery each run their own ad-hoc backward
scans over `currentInsts` instead of consuming FunctionFacts. The week's
subtlest bugs all lived in those scans. Tracked as NEXT.todo 24.

### 24r. Coverage gaps

No test programs exercise: structs beyond one field, unions, enums, arrays with
computed indices, floats, varargs, function pointers, 64-bit and signedness edge
cases. Passes with zero unit tests: ConstPropPass, DeadCodeElimPass,
MemoryLiftingPass, SwitchSynthesizer, CCodeGenerator, all of src/export/. The
Python backend is entirely untested (keep-and-test or delete — NEXT.todo 26).

### 25r. StackSlot frame-base identity

Slot identity strings ("fp"/"rbp" canonical bases) are centralized in ArchUtils
but static, not profile-derived; migrating the shared key format needs care.
Tracked as NEXT.todo 27.
