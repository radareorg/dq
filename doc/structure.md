```
src/
├── main.ts                          # Plugin entrypoint / CLI
├── r2/
│   ├── Radare2Interface.ts         # r2pipe command definitions
│   ├── Radare2Client.ts            # r2pipe wrapper implementation
│   ├── RegisterProfile.ts          # Parses arpj register profiles
│   └── esil.ts                     # ESIL parser (from your existing esil.ts)
├── ir/
│   ├── IR.ts                        # IR data structures (Instruction, BasicBlock, Function)
│   └── IRTypes.ts                   # Shared enums/types (Opcode, OperandKind, etc.)
├── ast/
│   └── HighLevelAst.ts              # High-level AST node definitions
├── analysis/
│   ├── DisassemblyParser.ts         # Parses Radare2 disasm → IRInstruction
│   ├── ESILParser.ts                # ESIL → expression trees
│   ├── IRBuilder.ts                 # Builds the IR & CFG from r2 data
│   ├── Structurer.ts                # Converts IR/CFG → structured AST (if/loops/switch)
│   └── TypePropagator.ts            # Infers types (vars, pointers, arrays, structs)
├── codegen/
│   ├── codegen.ts                   # CodeGenerator interface
│   └── CCodeGenerator.ts            # Default C backend
├── export/
│   └── r2export.ts                  # Emits afvt/afvn/afs/afn/CCu scripts back to r2
├── passes/
│   ├── OptimizationPass.ts          # Pass plugin interface
│   └── ConstPropPass.ts             # Example constant-propagation pass
└── utils/
    └── Logger.ts                    # Logging utility
```
