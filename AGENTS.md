# Agent Commands

- Format code: `make fmt`
- Compile and test syntax: `make`
- Run tests: `make test`
- Test on real binary: `make test-ls` (decompiles /bin/ls main function)

## Commits

When creating git commits in this repository use the following rules:

- Use your local user name as author, commiter, co-author, collaborator and
  contributor
- Do not mention the llm model used, the co-authored signature neither Claude or
  Anthropic, ..

## Project Description

r2dq is a decompiler project that translates binary code into high-level
representations using ESIL (Evaluable Strings Intermediate Language). It
includes analysis, IR building, optimization passes, and code generation for
languages like C and Python.

## Architecture Overview

The decompilation pipeline flows as follows:

1. **Radare2Client** (`src/r2/Radare2Client.ts`) - Fetches CFG, instructions,
   variables, strings, and type info from radare2 via JSON commands (agfj, aflj,
   afvj, izj, etc.)

2. **IRBuilder** (`src/analysis/IRBuilder.ts`) - Builds IR from CFG. Parses ESIL
   via EsilParser to create IRExpressions. Creates IRFunction with IRBasicBlocks
   containing IRInstructions.

3. **Analysis Passes** (`src/passes/`) - Applied to IR:
   - `ReachingDefsPass` - Data flow analysis
   - `LoopRecoveryPass` - Detects natural loops via back-edges
   - `ConstPropPass` - Constant propagation
   - `MemoryLiftingPass` - Lifts memory to variables
   - `DeadCodeElimPass` - Dead code elimination

4. **Structurer** (`src/analysis/Structurer.ts`) - Converts IR to high-level
   AST. Maps IRExpressions to AST nodes. Synthesizes control flow (if/else,
   loops). **This is the most complex file** - contains many heuristics for
   pattern recognition.

5. **TypePropagator** (`src/analysis/TypePropagator.ts`) - Propagates types
   through AST.

6. **Code Generator** (`src/codegen/`) - Emits C or Python from AST.

DEX/Dalvik input takes extra steps: `src/semantics/Dalvik.ts` rebuilds IR for
the instructions ESIL cannot describe (wide pairs, references, strings),
`src/semantics/DalvikExceptions.ts` structures the try table into
try/catch/finally, and `src/semantics/Kotlin.ts` recovers kotlinc idioms for the
Kotlin renderer (`pdqe.lang=kotlin`). See `doc/kotlin.md`.

## Source Locations

- **Main source code**: `src/` - Contains analysis, architecture utilities, AST,
  codegen, IR, passes, radare2 integration, types, and utilities.
- **Tests**: `test/` - Includes test binaries and TypeScript test files.
- **Documentation**: `doc/` - Design documents, ESIL examples, and parser info.
- **Build configuration**: `Makefile`, `tsconfig.json` - Build and TypeScript
  config.

## Key Files to Know

- `src/main.ts` - Plugin entry point, orchestrates the pipeline
- `src/analysis/Structurer.ts` - **LARGEST FILE** (~3000 lines). Converts IR to
  AST. Contains many heuristics for detecting patterns like conditionals and
  loops. **When fixing control flow issues, start here.**
- `src/analysis/IRBuilder.ts` - Builds IR from radare2 CFG data
- `src/r2/Radare2Client.ts` - Interface to radare2 commands
- `src/ir/IR.ts` - Core IR types (IRFunction, IRBasicBlock, IRInstruction,
  IRExpression subclasses)
- `src/ast/HighLevelAST.ts` - AST node types (FunctionNode, IfNode, LoopNode,
  etc.)
- `src/arch/ArchUtils.ts` - Architecture-agnostic register/stack utilities

## Important Concepts

### Control Flow Detection

- CFG data comes from radare2's `agfj` command which provides basic blocks with
  `jump` and `fail` fields for branches
- Back-edges (where a block jumps to an earlier address) indicate loops
- The `LoopRecoveryPass` detects loops but **test binaries may be compiled with
  optimizations that unroll loops** - check with `r2 -c 'afb' binary` to see
  actual basic block structure

### Heuristics in Structurer

The Structurer contains many pattern-matching heuristics. **Key principle**:
heuristics should only trigger when the underlying code structure supports them.

Common pitfalls:

- **Conditional synthesis** (ternary, if/else) should only happen when there's
  actual conditional control flow (csel/cmov/cjmp instructions)
- **Check for `IROpcode.Cmov`, `IROpcode.CJmp`** or mnemonic patterns before
  synthesizing conditional constructs
- Don't assume patterns based on number of calls alone (e.g., "2 printf calls =
  if/else" is wrong without checking for branches)

### Register Value Tracking

When mapping registers to values (e.g., for conditional select):

- Scan backward through `this.currentInsts` to find prior assignments
- Look for `AssignExpression` where dst matches the register name
- Use the source of that assignment as the resolved value

### Swift on ARM64

- Compare [Digues](doc/swift-digues.md) source with fresh `pdq` output from
  matching symbolized and stripped builds. Set `pdqe.lang=swift` first.
- Check ADI's existing Release and Debug builds with
  `test/scripts/check-swift-adi.ts`. Resolve addresses from each binary.
- Check `agfj`, `afsj` and `aeafj` against the instructions. If radare2 invents
  an argument, fix it there.
- Trace integer and floating-point registers separately. Verify `x8` result
  stores and recheck the role of `x20` at each async resume.
- Keep both words of a Swift `String` together. Evaluate each call once.
- Several types can share one witness. Check all aliases before naming it.
  Forward arguments only through verified thunks.
- Run `make test FILTER=swift`. Test recovered Swift against the source on edge
  cases. Keep CI tests independent of local Digues and ADI files.

### Debugging Tips

- Set `REFLOW_DEBUG=debug` to enable verbose logging:
  `REFLOW_DEBUG=debug r2 -i r2dq.r2.js -c pdq binary`
- Check `this.currentInsts` in Structurer for flattened instruction list
- Log statements use `this.log.debug()`, `this.log.info()`, etc.

## Development Tips

- Use TypeScript for all new code; follow existing patterns in `src/`.
- Run `make fmt` before commits to ensure consistent formatting.
- Never recompile the binaries from the testsuite, and if you do to confirm a
  theory do not overwrite the existing ones
- Test changes with `make test` to avoid regressions.
- Use `src/utils/Logger.ts` for logging.
- Integrate with radare2 via `src/r2/` modules.
- For binary analysis, refer to test binaries in `test/bin/`.

## Testing

- `test/test-runner.ts` - Main test runner using Deno
- `test/test-framework.ts` - Test assertion framework
- Tests are defined with assertions for expected patterns in decompiled output
- Some tests are disabled in test-runner.ts (commented out) because loop
  recovery doesn't work for optimized binaries

## Common Issues and Solutions

### "Wrong string literal in output"

Check for hardcoded register-to-value mappings in Structurer. Values should be
resolved by tracing assignments, not hardcoded.

### "Spurious if/else or ternary"

Heuristics may trigger without proper guards. Add checks for actual conditional
control flow (`IROpcode.CJmp`, `IROpcode.Cmov`, or csel/cmov mnemonics) before
synthesizing conditionals.

### "Loop not detected"

Check if the binary was compiled with optimization. Use `r2 -c 'afb' binary` to
see basic block structure. If there's only one block, the loop was unrolled.

### "Wrong function arguments"

Argument recovery scans backward for assignments to argument registers (x0-x7 on
ARM64, rdi/rsi/rdx/rcx on x86-64). Check `getArgRegisters()` and
`recoverCallArgs()` in Structurer.
