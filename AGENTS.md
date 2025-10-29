# Agent Commands

- Format code: `make fmt`
- Compile and test syntax: `make`
- Run tests: `make test`

## Project Description

Reflow is a decompiler project that translates binary code into high-level
representations using ESIL (Evaluable Strings Intermediate Language). It
includes analysis, IR building, optimization passes, and code generation for
languages like C and Python.

## Source Locations

- **Main source code**: `src/` - Contains analysis, architecture utilities, AST,
  codegen, IR, passes, radare2 integration, types, and utilities.
- **Tests**: `test/` - Includes test binaries and TypeScript test files.
- **Documentation**: `doc/` - Design documents, ESIL examples, and parser info.
- **Build configuration**: `Makefile`, `tsconfig.json` - Build and TypeScript
  config.

## Development Tips

- Use TypeScript for all new code; follow existing patterns in `src/`.
- Run `make fmt` before commits to ensure consistent formatting.
- Never recompile the binaries from the testsuite, and if you do to confirm a
  theory do not overwrite the existing ones
- Test changes with `make test` to avoid regressions.
- Use `src/utils/Logger.ts` for logging.
- Integrate with radare2 via `src/r2/` modules.
- For binary analysis, refer to test binaries in `test/bin/`.
