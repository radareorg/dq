# TypeScript Radare2/ESIL Decompiler — Design & Architecture

A fully-featured, extensible decompiler plugin for Radare2 built in TypeScript.  It leverages Radare2’s ESIL intermediate language, lifts it into a rich IR, structures control flow, infers types, and emits high-level pseudocode (C by default) — while allowing plug-ins for new languages, analyses, or optimizations.

---

## Table of Contents

1. [Requirements](#requirements)  
2. [High-Level Architecture](#high-level-architecture)  
3. [Directory Layout](#directory-layout)  
4. [Core Components](#core-components)  
   - [Plugin Interface (`main.ts`)](#plugin-interface-maints)  
   - [Radare2 Integration (`src/r2`)](#radare2-integration-srr2)  
   - [Intermediate Representation (`src/ir`)](#intermediate-representation-srcir)  
   - [High-Level AST (`src/ast`)](#high-level-ast-srcast)  
   - [Analysis & Structuring (`src/analysis`)](#analysis--structuring-srcanalysis)  
   - [Optimization Passes (`src/passes`)](#optimization-passes-srcpasses)  
   - [Code Generation (`src/codegen`)](#code-generation-srccodegen)  
   - [Radare2 Exporter (`src/export`)](#radare2-exporter-srcexport)  
   - [Utilities (`src/utils`)](#utilities-srcutils)  
5. [Extension & Plugin Model](#extension--plugin-model)  
   - [Adding a New Backend (Language)](#adding-a-new-backend-language)  
   - [Adding an Analysis/Optimization Pass](#adding-an-analysisoptimization-pass)  
6. [Usage & Commands](#usage--commands)  
7. [Conclusion](#conclusion)  

---

## Requirements

1. **Architecture-agnostic** via ESIL → support any CPU Radare2 already supports.  
2. **Structured output**: `if`/`else`, `while`/`for`, `switch` instead of raw jumps.  
3. **Type recovery**: infer integers, pointers, arrays, and structs → annotated pseudocode.  
4. **Pluggable backends**: generate C by default; allow other languages (Rust, Python…).  
5. **Round-trip integration**: export names/types/comments back into Radare2 (`afn`, `afvt`, `CCu`).  
6. **Extensible analysis pipeline**: support additional passes (constant propagation, dead code elimination…).  
7. **Interactive plugin**: invoked via `pdc` command in Radare2 shell.  

---

## High-Level Architecture

```text
┌─────────────┐     ESIL      ┌───────────┐     IR      ┌────────────┐   AST & CFG   ┌───────────┐    Typed AST    ┌────────────┐    C Code     ┌───────────┐
│ Radare2     │ ─────────────>│ EsilParser│ ──────────> │ IR Layer   │ ───────────> │ Structurer│ ─────────────>│ TypeProp   │ ───────────────>│ CGenerator│
│ (r2pipe)    │                └───────────┘            └────────────┘              └───────────┘                └────────────┘                 └───────────┘
│             │                                                                                                                         ↑
│             │                                                                                                                         │
│             │                                                                                                                ┌────────┴────────┐
│             │                                                                                                                │ R2Exporter      │
│             │                                                                                                                └─────────────────┘
└─────────────┘

All components communicate via in-memory data structures (IR and AST nodes), facilitating an end-to-end flow from raw disassembly to high-level pseudocode.


Core Components

Plugin Interface (main.ts)
	•	Registers as a Radare2 core plugin under name mydecomp.
	•	Defines pdc [path|address] command → invokes runDecompiler().
	•	Orchestrates pipeline:
	1.	Open target binary.
	2.	Analyze (aaa).
	3.	Build IR (IRBuilder).
	4.	Structure into AST (Structurer).
	5.	Type-propagate (TypePropagator).
	6.	Generate code (CCodeGenerator by default).
	7.	Export metadata (R2Exporter).

Radare2 Integration (src/r2)
	•	Radare2Interface: abstracts commands like aflj, agfj, drpj, afvj, izj, CCj.
	•	Radare2Client: wrapper around r2pipe, implements Radare2Interface.
	•	RegisterProfile: parses drpj JSON into RegisterInfo entries (name, size, role, offset, aliases).
	•	esil.ts: full ESIL → expression tree parser mirroring radare2’s esil_ops.c.

Intermediate Representation (src/ir)
	•	IRTypes.ts: shared enums & type descriptors (endianness, operators, type system with primitives, pointers, arrays, structs, enums, functions).
	•	IR.ts: core IR classes:
	•	IRExpression subclasses: ConstantExpression, RegisterExpression, BinaryOpExpression, etc.
	•	IRInstruction: holds opcode, operands, optional expr: IRExpression, annotation.
	•	IRBasicBlock & IRFunction: store CFG nodes/edges, locals, args, types.
	•	Visitor & serializer utilities.

High-Level AST (src/ast)

Defines structured code nodes:
	•	ProgramNode, FunctionNode (with FunctionType signature)
	•	BlockNode, VariableDeclNode, ReturnNode, BreakNode, ContinueNode, ExprStmtNode, AssignmentNode
	•	IfNode, LoopNode (while/do-while/for), SwitchNode & SwitchCase
	•	ExprNode subclasses: ConstExpr, VarRefExpr, MemberAccessExpr, ArrayAccessExpr, UnaryExpr, BinaryExpr, CallExpr, CastExpr
	•	Visitor pattern for traversal and transformations.

Analysis & Structuring (src/analysis)
	1.	DisassemblyParser: parses pdrj JSON → IRInstruction (maps mnemonics → IROpcode, tokens → IRRegister/IRConstant).
	2.	IRBuilder:
	•	Loads register profile.
	•	Fetches aflj (functions) & agfj (CFG).
	•	Builds IRFunction & IRBasicBlock structures.
	•	Parses ESIL (esil.parse) into IRInstruction.expr.
	•	Attaches comments and variable metadata (afvj).
	3.	Structurer:
	•	Walks each IRFunction’s blocks in address order.
	•	Maps IRInstruction → AST statements (returns, assignments, calls, expressions).
	•	Maps IRExpression → corresponding ExprNode types.
	•	Produces a flat FunctionNode body; future work: detect nested loops, if/else, switch.
	4.	TypePropagator:
	•	Initializes variable types from signature & locals.
	•	Infers types for constants, variables, memory/array access, unary/binary ops, calls, casts.
	•	Propagates types into AST nodes.
	•	Unifies return types from ReturnNodes.
	•	Annotates typeInfo on every AST node.

Optimization Passes (src/passes)
	•	OptimizationPass interface: name: string, apply(fn: IRFunction): void.
	•	ConstPropPass:
	•	Constant Folding: reduce BinaryOpExpression / UnaryOpExpression on constants.
	•	Constant Propagation: track single-register assignments (r = CONST) and replace later register uses with the constant.
	•	Fixed-point iteration until no further changes.

You can add passes like Dead-Code Elimination, Common Subexpression Elimination, or SSA-based optimizations by implementing OptimizationPass and registering them in your pipeline.

Code Generation (src/codegen)
	•	CodeGenerator interface with:
	•	configure(config: CodeGenConfig): optional formatting parameters.
	•	generateProgram(program: ProgramNode): for multi-function outputs.
	•	generateFunction(fn: FunctionNode): mandatory.
	•	Optional generateBlock, generateStatement, generateExpression for fine-grained control.
	•	CCodeGenerator: default C-style backend, implements full generateStatement/generateExpression logic:
	•	Indentation, braces, semicolons.
	•	Handles all AST node kinds: declarations, returns, if/else, loops, switch/case, expressions, casts.
	•	Respects operator precedence and parentheses.

Future backends (e.g. Rust, Python, Go) simply implement CodeGenerator, reusing the same AST.

Radare2 Exporter (src/export)
	•	R2Exporter:
	1.	Rename function (afn).
	2.	Set signature (afs).
	3.	Rename & retype locals/args (afvn, afvt).
	4.	Inject comments (CCu) for any annotation on AST nodes.
	•	Traverses AST to collect VariableDeclNodes and annotation fields, generating the appropriate Radare2 commands.

Utilities (src/utils)
	•	Logger: simple console logger with timestamp, level (INFO/WARN/ERROR), and scope prefix.

⸻

Extension & Plugin Model

1. Adding a New Backend (Language)
	1.	Implement src/codegen/<Lang>CodeGenerator.ts:
	•	Import the AST node types.
	•	Implement generateFunction(fn: FunctionNode): string.
	•	Optionally implement configure, generateBlock, generateStatement, generateExpression for full control.
	2.	Register in main.ts:

```ts
import { RustCodeGenerator } from './codegen/RustCodeGenerator';
// In runDecompiler:
const gen = new RustCodeGenerator();
const code = gen.generateFunction(astFn);
```

	3.	Invoke via command alias:

```ts
if (cmd.startsWith('pdrust')) { use RustCodeGenerator; }
```


2. Adding an Analysis/Optimization Pass
1.	Implement the OptimizationPass interface:

```ts
export class DeadCodeElimPass implements OptimizationPass {
  name = 'DeadCodeElim';
  apply(fn: IRFunction) { /* remove unreachable instructions */ }
}
```

	2.	Inject into the pipeline after IR build, before structuring:

    ```ts
    const passes: OptimizationPass[] = [
  new ConstPropPass(),
  new DeadCodeElimPass(),
];
for (const pass of passes) {
  pass.apply(irFn);
}
```

3.	Observe improved AST/codes output.

Usage & Commands
	1.	Build & bundle plugin (e.g. with Rollup or tsc).
	2.	Copy compiled JS into Radare2’s plugin folder or load manually:

    Conclusion

This TypeScript-based decompiler leverages Radare2’s ESIL to support any architecture, lifts that into a rich IR, structures control flow, infers types, and emits clean, annotated pseudocode.  Its modular design — from IRBuilder to TypePropagator, from codegen plugins to optimization passes — allows you to extend and customize every stage:
	•	New languages: write a CodeGenerator.
	•	New analyses: implement an OptimizationPass.
	•	Enhanced structuring: refine Structurer to detect more patterns.
	•	User interaction: add new plugin commands in main.ts.

Copy-paste this document as your reference for both implementing and extending the decompiler. Enjoy building powerful reverse-engineering workflows with TypeScript and Radare2!
