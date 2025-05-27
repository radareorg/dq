# TypeScript Radare2/ESIL Decompiler — Comprehensive Design

An end-to-end decompiler plugin for Radare2, written in TypeScript.  It lifts Radare2 ESIL to a rich IR, recovers control flow and types, and emits high-level pseudocode (C by default), while offering a modular architecture for plugins and new backends.

---

## Table of Contents

1. [Overview](#overview)
2. [Requirements](#requirements)
3. [High-Level Architecture](#high-level-architecture)
4. [Directory Layout](#directory-layout)
5. [Core Components](#core-components)
   - [Plugin Interface (`main.ts`)](#plugin-interface)
   - [Radare2 Integration (`src/r2`)](#radare2-integration)
   - [Intermediate Representation (`src/ir`)](#intermediate-representation)
   - [High-Level AST (`src/ast`)](#high-level-ast)
   - [Analysis & Structuring (`src/analysis`)](#analysis--structuring)
   - [Optimization Passes (`src/passes`)](#optimization-passes)
   - [Code Generation (`src/codegen`)](#code-generation)
   - [Radare2 Exporter (`src/export`)](#radare2-exporter)
   - [Utilities (`src/utils`)](#utilities)
6. [Extensibility & Plugins](#extensibility--plugins)
   - [Adding a New Codegen Backend](#adding-a-new-codegen-backend)
   - [Adding an Optimization Pass](#adding-an-optimization-pass)
7. [Usage](#usage)
8. [Conclusion](#conclusion)

---

## Overview

This decompiler transforms raw binary code into readable, typed pseudocode inside the Radare2 environment.  It:

- Uses Radare2’s **ESIL** as a universal IL for all architectures.  
- Builds a **CFG** and lifts ESIL to a structured **IR**.  
- Recovers high-level **AST** constructs (`if`/`else`, loops, switches).  
- Infers **types** (integers, pointers, arrays, structs, enums).  
- Emits **C** code via a pluggable backend (others supported).  
- **Exports** names/types/comments back to Radare2 (`afn`, `afvt`, `CCu`).

## Requirements

1. **Architecture-agnostic** via ESIL → supports any ISA in Radare2.  
2. **Structured control flow** (no raw jumps) in AST.  
3. **Type recovery** for variables, pointers, arrays, structs, enums.  
4. **Pluggable codegen**: C by default, but support for Rust, Python, etc.  
5. **Round-trip** export of metadata into Radare2.  
6. **Extensible pipeline**: allows adding analysis/optimization passes.  
7. **Interactive plugin**: installed in Radare2, invoked via `pdc` command.

## High-Level Architecture

```console
Radare2 (r2pipe)
    │
    ▼
  ESIL Parser         IRBuilder     Structurer     TypePropagator     CCodeGenerator
    │                   │              │                │                   │
    ▼                   ▼              ▼                ▼                   ▼
  ESIL Tokens ──> IR Expressions ─> IR CFG ─> Structured AST ─> Typed AST ─> C Code
    ▲                                                               └─> R2Exporter
    │
    └───────────────────────────────────────────────────────────────────────────────
```

All modules communicate via in-memory IR and AST data structures, enabling extensibility and reuse.

## Directory Layout

```
src/
├── main.ts                # Plugin entrypoint (pdc command)
├── r2/                    # Radare2 glue: r2pipe client, ESIL parser, register profiles
├── ir/                    # IRTypes & IR CFG/expressions
├── ast/                   # High-level AST node definitions
├── analysis/              # Disassembly → IRBuilder, Structurer, TypePropagator
├── passes/                # OptimizationPass interface + built-in passes (ConstProp)
├── codegen/               # CodeGenerator interface + C backend
├── export/                # R2Exporter: afn, afvt, afs, CCu
└── utils/                 # Logger, helpers
```

## Core Components

### Plugin Interface (`main.ts`)

- Registers plugin under name `mydecomp`.  
- Defines `pdc [path|addr]`.  
- Orchestrates: open binary → `aaa` → IR build → structuring → type propagation → codegen → export.

### Radare2 Integration (`src/r2`)

- **`Radare2Interface`**: abstract methods for `aflj`, `agfj`, `drpj`, `afvj`, `izj`, `CCj`.  
- **`Radare2Client`**: implements interface via r2pipe.  
- **`RegisterProfile`**: parses `drpj` JSON into register metadata.  
- **`esil.ts`**: full ESIL → expression tree parser matching `esil_ops.c` semantics.

### Intermediate Representation (`src/ir`)

- **`IRTypes.ts`**: enums for opcodes, operators, type descriptors (Primitive, Pointer, Array, Struct, Enum, Function).  
- **`IR.ts`**:
  - `IRExpression` subclasses: `ConstantExpression`, `RegisterExpression`, `BinaryOpExpression`, etc.  
  - `IRInstruction`: holds opcode, operands, optional `expr`, annotation.  
  - `IRBasicBlock` & `IRFunction`: store CFG, locals, args, entry/exit blocks.  
  - Visitor & Serializer helpers.

### High-Level AST (`src/ast`)

- Node hierarchy for statements (`IfNode`, `LoopNode`, `SwitchNode`, `AssignmentNode`, `ReturnNode`, etc.) and expressions (`ConstExpr`, `VarRefExpr`, `UnaryExpr`, `BinaryExpr`, `CallExpr`, `CastExpr`).  
- Each node carries an **address range**, **type descriptor**, and optional **annotation**.
- Visitor pattern for traversal.

### Analysis & Structuring (`src/analysis`)

1. **`DisassemblyParser`**: parse `pdrj` JSON → `IRInstruction` (mnemonic → `IROpcode`, operands → `IRRegister`/`IRConstant`).  
2. **`IRBuilder`**:
   - Loads register profile.  
   - Fetches functions & CFG (`aflj`, `agfj`).  
   - Builds `IRFunction` & `IRBasicBlock` structures.  
   - Parses ESIL → `IRInstruction.expr`.  
   - Attaches comments & variables (`afvj`, `izj`, `CCj`).  
3. **`Structurer`**:
   - Flattens IR into a `FunctionNode`: maps instructions → AST statements.  
   - Maps IR expressions → AST expressions.  
   - (Future) control-flow structuring for nested if/loops/switch.  
4. **`TypePropagator`**:
   - Seeds types from function signature & local declarations.  
   - Infers expression types (constants, var refs, memory, arrays, structs, ops, calls).  
   - Propagates types across assignments.  
   - Unifies return types from `ReturnNode`s.

### Optimization Passes (`src/passes`)

- **`OptimizationPass`**: interface with `name` & `apply(fn: IRFunction)`.  
- **`ConstPropPass`**: constant folding & propagation over the IR.

### Code Generation (`src/codegen`)

- **`CodeGenerator`**: interface with `configure`, `generateProgram`, `generateFunction`, `generateBlock`, `generateStatement`, `generateExpression`.  
- **`CCodeGenerator`**: implements full formatting of AST into C pseudocode (indentation, braces, semicolons, parentheses).

### Radare2 Exporter (`src/export`)

- **`R2Exporter`**:
  1. Rename function (`afn`).  
  2. Set signature (`afs`).  
  3. Rename & retype variables (`afvn`, `afvt`).  
  4. Inject comments (`CCu`) from AST annotations.

### Utilities (`src/utils`)

- **`Logger`**: timestamped, leveled console logging.

## Extensibility & Plugins

### Adding a New Codegen Backend

1. Create `src/codegen/MyLangCodeGenerator.ts` implementing `CodeGenerator`.  
2. Optionally override all methods for full control.  
3. Register in `main.ts` under new command (e.g. `pdmy`).

### Adding an Optimization Pass

1. Implement `OptimizationPass` in `src/passes`.  
2. Insert into pipeline in `runDecompiler()` before structuring or codegen:
   ```ts
   const passes: OptimizationPass[] = [ new ConstPropPass(), new MyPass() ];
   passes.forEach(p => p.apply(irFn));
   ```

## Usage

```sh
# in Radare2 shell:
[0x1000]> pdc          # decompile current function to C pseudocode
[0x1000]> pdc 0x100010  # decompile function at 0x100010
```

AST and types/comments are exported back to Radare2 for a seamless analysis experience.

## Conclusion

This decompiler leverages ESIL for universal architecture support, and a modular pipeline (IR → AST → types → codegen) for extensibility.  Add new backends, passes, or structuring algorithms easily within the TypeScript codebase.
