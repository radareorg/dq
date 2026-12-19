# ESIL lifting roadmap

The 15 instructions at `0x7b8` in family `0x17` revision `08101004` now
decompile with both local branches, all five transfers to ROM and the eight-byte
load. Only `0xbf0` and `0xc08` produce unknown effects. r2ucode marks these two
micro-ops as unmodeled, so the decompiler reports their IDs and raw words and
stops propagating state across them.

A ROM transfer ends the taken path through the patch. Its destination is a
microaddress in a separate address space. The decompiler follows the plugin's
sequential execution model. It retains the sequence word's `immediate` metadata
and makes no inference about hardware scheduling.

## Results

| Family and revision         | Modeled instructions lifted | ROM exits and completions | Unmodeled barriers |
| --------------------------- | --------------------------: | ------------------------: | -----------------: |
| Zen `0x17` / `08101004`     |                  255 of 255 |                        33 |                 65 |
| Pre-Zen `0x0f` / `02000008` |                    38 of 38 |                         4 |                 26 |

[The local audit](../../test/scripts/check-amducode.ts) checks every modeled
lift against the register writes in `aoj`, verifies each unmodeled diagnostic
and steps the examples below. [The fixture](../../test/amducode-test.ts) checks
the optimized IR and C output without local firmware.

[The operator inventory](../../test/esil-inventory-test.ts) covers the 166 stock
names in radare2 6.2.7. Its 152 dispatch probes check that the parser accepts a
representative expression for each operator. The nine operators `TRAP`, `$`,
`()`, `$ds`, `$jt`, `$js`, `SETD`, `SETJT` and `SETJTS` need instruction or VM
context. The unsupported commands `BITS`, `STACK`, `TODO`, `r=` and `#!` produce
explicit unknown effects. The audit lists any additional architecture operators
separately.

Dynamic, backward and nested `GOTO` remain opaque. Splitting a packed load into
two stack words requires known byte order. A direct load or store through a
verified 128-bit register preserves the whole memory access.

## Baseline

The example reproduces with r2dq `a2aacc0`, r2ucode `b458862` and radare2 6.2.7
(`95aae51c80`). The table covers [EsilParser.liftAll](../../src/r2/esil.ts) on
every slot and sequence word in two patches, using each `drpj` profile. The
failure columns group modeled instructions by their first rejected token.

| Family and revision         | Slots and words | Plugin unmodeled | Parser accepted | `BREAK` | Address error | Mixed value and effect |
| --------------------------- | --------------: | ---------------: | --------------: | ------: | ------------: | ---------------------: |
| Zen `0x17` / `08101004`     |             320 |               65 |             194 |      33 |            25 |                      3 |
| Pre-Zen `0x0f` / `02000008` |              64 |               26 |              34 |       4 |             0 |                      0 |

**An accepted lift can still change the result.** At Zen `0x590`, `POPCNT`
becomes a register. At pre-Zen `0x48` the same mistake leaves an extra value on
the stack and truncates the subtraction to its low byte. The parser also
discards one-bit writes needed by later instructions, including `ucf` at `0x7c0`
and `uzf` at `0x7dc`.

Use `libr/esil/esil_ops.c` and `libr/esil/esil.c` in the radare2 checkout as the
execution reference. The AMD plugin emits ordinary ESIL in
`amd/esil_amducode.inc.c`. Its `amd/arch_amducode.c` supplies the register
profile, branch targets, modeling status and operand details. Names such as
`msr1`, `rom` and `done` are registers. Text such as `quad[60].op[2]` belongs to
the pseudo disassembly. Keep AMD conventions in a small instruction adapter
under [src/semantics](../../src/semantics/).

## 1. Capture the evidence and fix sparse CFG metadata

- [x] Add a self-contained TypeScript fixture with the seven `agfj` blocks,
      their ESIL, the relevant `drpj` entries and matching `aoj` records.
      Include pre-Zen parity and Zen completion, rotate and segmented store
      cases. Keep the external plugin and firmware optional for CI.
- [x] Extend [RadareInterface.ts](../../src/r2/RadareInterface.ts) with the
      architecture identity and optional decoded fields used below. Preserve
      `opex.modeled`, `external`, `microaddr`, `raw`, `immediate`, memory
      `segment`, instruction ID and register accesses. Keep raw words as hex
      strings. Respect explicit false and zero values.
- [x] Fix `enrichOpsWithStructuredOperands` in
      [Radare2Client.ts](../../src/r2/Radare2Client.ts). The original 15 + 32
      linear read ends at `0x904`, missing `0xbf0` through `0xc10`. Fetch
      uncovered contiguous runs in bounded batches. Reuse the address, size and
      byte checks in `mergeStructuredOp`. Preserve the single read for
      contiguous functions. Test missing and conflicting metadata with
      [the client tests](../../test/radare2-client-delay-test.ts).

## 2. Fix silent stack and flag errors

- [x] Dispatch stock operators before identifier matching in
      [esil.ts](../../src/r2/esil.ts). Implement unary 64-bit `POPCNT` and
      width-aware `width,value,CLZ` as pure integer operations with exact
      folding and renderer support. Test zero, all ones, bit 63, narrow masks
      and underflow. Preserve custom register names. An unsupported known
      operator must cause an explicit incomplete lift.
- [x] Keep recorded effects separate from stack values. Audit every operand pop,
      including compound assignments, sign extension and flag helpers. Preserve
      lazy register reads, `NUM` snapshots and evaluated values across writes.
      Test `DUP`, `SWAP`, `POP`, `&=` and `:=` with an earlier assignment on the
      stack. Weak assignment leaves ESIL's internal flag state intact.
- [x] Separate flag retention from ARM32-specific flag arithmetic in
      [IRBuilder.ts](../../src/analysis/IRBuilder.ts) and the parser. Keep
      `ucf/uzf`, `cf/zf`, `sf/of/pf` and special predicates distinct. Classify
      `done` as completion state. Preserve each read's actual reaching
      definition, including entry flags and unknowns after a barrier. Fold to
      comparisons only with proven width and operands.
- [x] Use register overlap facts to avoid redundant `esil_value_*` copies when a
      flag write cannot affect a pending value. Keep snapshots for actual or
      uncertain aliases. Check
      [pending values](../../test/esil-pending-values-test.ts) and
      [reaching definitions](../../test/reaching-defs-test.ts).

## 3. Preserve instruction-local control and mixed branches

- [x] Model `BREAK` as ending evaluation of this ESIL string on the current
      path. Retain prior effects. At `?{` merge only continuing stack and parser
      states. Guard the suffix on the continuing path, even when a nested arm
      breaks. Test `1,a,=,BREAK,2,b,=`, one arm breaking, both breaking, and
      reuse of the parser on the next instruction. Check VM control tokens only
      on reachable paths.
- [x] Support arms that both return a value and write a flag. Bind the merged
      value through a temporary assigned on each continuing arm, capturing the
      result before any write that changes its inputs. Evaluate the predicate
      once. Reject incompatible stack depths and retain the
      [opaque effect contract](../../test/lossless-lifting-test.ts). Zen
      `rcr.Cd` at `0x410`, `0x484` and `0x928` reads old carry, writes new carry
      only for nonzero counts, and uses the selected result after the
      conditional.
- [x] Compare existing `ASR`, `~`, shifts and `L*` against radare2. Cover counts
      0, 1, 31, 32, 63 and 64. `L*` pushes the unsigned 128-bit product's high
      64 bits then low 64 bits even with narrow inputs. `L*,POP` must retain the
      high half.

## 4. Distinguish external transfers, completion and traps

- [x] Gate the AMD adapter on the active architecture. Match decoded control
      type, ESIL effects and target metadata before generic jump and return
      fallbacks. Handle `ucjmp` in
      [DisassemblyParser.ts](../../src/analysis/DisassemblyParser.ts) and
      [CFGNormalizer.ts](../../src/analysis/CFGNormalizer.ts). Keep `pc` writes
      on local CFG edges. At `0x7b8`, `val=0x1fdf` maps to `jump=0x7dc`. Pre-Zen
      `0x58` displays `0xc588` but puts `0x70e` in `rom`. Never infer a local
      edge from a ROM number.
- [x] For validated external transfers, represent the `rom` write and exit as a
      terminating [SystemEffectExpression](../../src/ir/IR.ts) carrying the
      microaddress. Wrap it in the original condition for `ucjmp` and preserve
      the fallthrough edge. Model `1,done,=,BREAK` on `sw_complete` as
      completion without a fabricated ABI result. Preserve sequence timing
      metadata and limit recovery to the plugin's sequential model. A generic
      `BREAK` alone supplies no machine transfer. Test mismatched targets,
      missing evidence and unrelated architectures that use registers named
      `rom` or `done`.
- [x] Decode `code,type,TRAP` in instruction context. A modeled AMD `crash` with
      `0,10,TRAP` halts. For `modeled=false` and type 1, preserve a visible
      state barrier with instruction address, ID and raw word. The plugin lacks
      semantics for that instruction. Keep subsequent blocks and prevent stale
      register or memory propagation. Leave ambiguous traps opaque. Retain MIPS
      delay-slot, Dalvik throw, syscall and firmware behavior.
- [x] Verify [InstructionMapper](../../src/structurer/InstructionMapper.ts),
      [ExprMapper](../../src/structurer/ExprMapper.ts) and
      [residual diagnostics](../../src/engine/Decompiler.ts). A known ROM exit
      must occur once, without an extra indirect jump or unknown target. Keep
      genuinely unknown transfers visible. Preserve writes observable by ROM or
      unmodeled operations through optimization, including when radare2 reports
      `attrs=PK`.

## 5. Lift all terms of a memory address

- [x] Normalize additive address terms in `createMemoryReference`. The Zen
      sample has 18 failures with a repeated register and seven with three
      distinct registers. Fold the repeated term into a scaled index. For sums
      that exceed `IRMemoryRef` capacity, compute the exact address once in a
      pointer-width temporary at the access site. Preserve byte offsets, masks,
      signed indices, access width and store ordering.
- [x] Test loads and stores of 1, 2, 4 and 8 bytes. Include `0xc00`
      (`msr1 + 2 * reg1 + 0x281`), `0x3a4` (`vs + reg13 + reg1`) and `0xc24`
      (store). Ensure the segment is included exactly once. Check alias
      invalidation, address wraparound and access counts through
      [memory lifting](../../src/passes/MemoryLiftingPass.ts) and generated C.

## 6. Prevent gaps in stock ESIL coverage

- [x] Compare a versioned operator inventory against `r_esil_setup_ops` and live
      `ae???j`. Track tested, context-dependent and unsupported operations
      separately. Validate actual stack behavior against handlers. For example,
      `[16]` pushes two halves despite the reported single output. Keep
      architecture extensions separate.
- [x] Implement and test `=[*]`, packed accesses, `LOG2`, `LOG2P1`, `EXP2`,
      `EXP2M1` and `FSCALE`. Reserve `BITS`, `STACK` and `TODO` before
      identifier parsing. Keep VM configuration, host commands and delay state
      behind explicit adapters. Handle bounded forward `GOTO` using original
      word positions. Keep dynamic or cyclic cases opaque until they have proven
      semantics.

## Verification

These values came from stepping the local plugin with `aei`, `aeip`, `aer` and
`aes`. Compare lifted IR and rendered behavior against them.

| Start                  | Initial registers                  | Expected result                                                   |
| ---------------------- | ---------------------------------- | ----------------------------------------------------------------- |
| Zen `0x7c0`, two steps | `reg11=6`, `rom=0`                 | `reg0=0xffffffff`, `ucf=1`, `uzf=0`, `rom=0`, continue at `0x7d0` |
| Zen `0x7c0`, two steps | `reg11=7`                          | `reg0=0`, `ucf=0`, `uzf=1`, `rom=0xb8f`                           |
| Zen `0x7dc`, two steps | `reg9=0x100002011`                 | `reg0=0`, `uzf=1`, `pc=0xbf0`                                     |
| Zen `0xc00`            | `reg1=0x20`, `msr1=0x10`           | `reg8` equals the eight bytes at `0x2d1`                          |
| Zen `0x928`            | `reg8=2`, `ucf=1`, `reg1=0` or `1` | `(reg0, ucf)` is `(2, 1)` or `(0x80000001, 0)` respectively       |
| Zen `0x590`            | `reg8=0x10000000f`                 | `reg10=4`                                                         |
| Pre-Zen `0x48`         | `t56d=0x2000`                      | `t10d=0x1304`, `pf=sf=zf=0`                                       |

For `pdq` at `0x7b8`, assert conditional ROM exits at `0x7c8 → 0xb8f` and
`0xbf8 → 0x7bf`, unconditional exits at `0x7d8 → 0xaba`, `0x7fc → 0x7bf` and
`0xc10 → 0x92b`, and the two local branches to `0x7dc` and `0xbf0`. Keep only
the unmodeled effects at `0xbf0` (ID 863) and `0xc08` (ID 712). The load between
them must survive. Across both patches, target all 293 modeled instructions and
retain 91 explicit barriers.

Run the focused tests after each step.

```sh
deno run --allow-read --allow-run test/harness/unit.ts amducode esil lossless-lifting \
  mips-delay firmware-effects dalvik-throw radare2-client-delay
```

Then run `make`, `make test` and, with CFabric available,
`make test-cfabric-esil`. For the real-binary smoke test, use
`r2 -NN -i r2dq.r2.js -qc 'aaa;pdq' /bin/ls` to leave installed plugins
untouched.

## Verify against the local checkouts

Run from the r2dq root after building the bundle and the sibling plugin. Use the
local shared library extension on other platforms.

```sh
plugin=../r2ucode/amd/core_amducode.dylib
patches=../amd/amd-ucode-collection/patches
zen=$(echo "$patches"/family17*rev08101004*.bin)
triad=$(echo "$patches"/family0f*rev02000008*.bin)
r2 -NN -I "$plugin" -i r2dq.r2.js -e scr.color=0 -qc \
  's 0x7b8;af;pdq;agfj;aoj 5 @ 0xbf0' "$zen"
```

To run the checks above, use the same shell and paths.

```sh
deno run --allow-read --allow-run test/esil-inventory-test.ts \
  ../radare2/libr/esil/esil_ops.c
deno run --allow-read --allow-run test/scripts/check-amducode.ts \
  "$plugin" "$zen" "$triad"
```
