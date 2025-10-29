# ESIL Parser Implementation

This document describes the implementation of the ESIL (Evaluable Strings
Intermediate Language) parser in the R~FLOW~~~~ decompiler.

## Overview

The ESIL parser is responsible for transforming radare2's ESIL strings into IR
(Intermediate Representation) expression trees. These expressions represent the
semantic effects of assembly instructions on CPU state (registers, memory,
flags) in a way that's easier to analyze and transform into higher-level
constructs.

## ESIL Syntax

ESIL uses a postfix (Reverse Polish) notation with comma-separated tokens:

```
"42,eax,=" → Push 42, push eax reference, perform assignment
```

This translates to `eax = 42` in a higher-level language.

## Parser Implementation

The parser is implemented in `src/r2/esil.ts` as the `EsilParser` class. It
processes ESIL strings in these steps:

1. Tokenize the ESIL string by splitting on commas
2. Process tokens sequentially, maintaining an expression stack
3. Build IR expressions based on operations and operands
4. Return the final expression from the stack

## Key Features

### Memory Operations

Memory operations in ESIL use the syntax `[n]` for loads and `=[n]` for stores,
where `n` is the byte size:

```
// Memory load: Read 4 bytes from address in rax
"rax,[4]"

// Memory store: Write value 42 to address rax
"42,rax,=[4]"
```

The parser creates proper `IRMemoryRef` objects that represent memory addressing
modes:

- Base register
- Index register with scale
- Constant offset
- Size (in bytes)

For complex address expressions, the parser analyzes the structure to create
accurate memory references.

### Control Flow

ESIL represents control flow with conditional blocks using the syntax `?{` and
`}`:

```
// if (zf) goto 0x1000
"zf,?{,0x1000,pc,=,}"
```

The parser handles these structures by:

1. Popping the condition expression
2. Parsing the block tokens recursively
3. Returning a structured representation of the conditional

Additionally, the parser can handle else blocks represented by `}{`:

```
// if (zf) then A else B
"zf,?{,A,}{,B,}"
```

### Goto Operations

ESIL uses `GOTO` operations for jumps. The parser properly processes these by:

1. Identifying the target address on the stack
2. Creating an appropriate representation that can be used by the structurer

## Expression Types

The parser builds a tree of IR expressions:

- `ConstantExpression`: Numeric literals
- `RegisterExpression`: Register references
- `MemoryExpression`: Memory load operations
- `UnaryOpExpression`: Single-operand operations (!, ~, -)
- `BinaryOpExpression`: Binary operations (+, -, *, /, &, |, etc.)
- `AssignExpression`: Assignment operations (=, +=, -=, etc.)

## Error Handling

The parser includes robust error handling for:

- Stack underflow conditions
- Missing operands for operations
- Unrecognized tokens
- Malformed conditional blocks

## Usage Example

```typescript
const parser = new EsilParser();
const esilString = "1,rax,+,[8],rcx,=";
const expr = parser.parse(esilString);
// expr represents: rcx = *((uint64_t*)(rax + 1))
```

## Integration with IR Builder

The ESIL parser is integrated with the `IRBuilder` which:

1. Fetches disassembly and ESIL from radare2
2. Parses the ESIL into IR expressions
3. Attaches those expressions to IR instructions
4. Performs post-processing to enhance the IR

## Debugging

To enable debug output from the ESIL parser, set the environment variable:

```
export REFLOW_DEBUG=1
```

This will show detailed information about the parsing process, helping to
diagnose issues.

## Future Improvements

Planned improvements to the ESIL parser:

1. Better handling of flag operations
2. Support for more architecture-specific ESIL idioms
3. Enhanced optimizations of the resulting IR
4. More precise type inference from ESIL expressions
