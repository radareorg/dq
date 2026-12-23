# r2dq documentation

Start with the [first decompilation](../README.md#quick-start). Run shell
examples from the repository root unless a guide says otherwise.

## Using r2dq

| Task | Guide |
| --- | --- |
| Install or change builds | [Standard plugin, hybrid and native CFabric builds](build.md) |
| Decompile functions | [Commands and settings](commands.md) · [Output languages](commands.md#output-languages) · [Diagnostics](commands.md#reading-incomplete-output) |
| Supply metadata | [Function attributes](function-attributes.md) · [Register hints and trace observations](facts.md) |
| Return findings to radare2 | [Preview, apply and replay analysis](analysis-export.md) |
| Rebuild a program | [Recompilation](recompile.md) · [Round-trip tests](../test/README.md#recompilation-roundtrips) |
| Verify behavior | [Solver setup and commands](contracts.md) · [First contract](contracts.md#check-an-increment) · [Supported checks](verification-plan.md) · [Examples](../examples/contracts/) |
| Automate decompilation | [JSON and S-expression trees](structured-output.md) · [TypeScript API and JavaScript hooks](scripting.md) · [Example scripts](../examples/scripts/) |

## Languages and targets

- [Input architectures](architecture.md#inputs-and-architectures), [firmware and device registers](firmware.md) and [Amiga Hunk](amiga.md)
- [C++ methods, templates and exceptions](cplusplus.md)
- [Swift on ARM64](swift.md), [Objective-C messages](swift.md#objective-c-calls-in-swift) and [Swift case studies](swift-digues.md)
- [Native Go binaries](go.md) and [Rust recovery and runtime checks](roadmap/rust.go)
- [Kotlin and Dalvik bytecode](kotlin.md) and [Vala bindings](vala.md)

## How it works

- [Architecture diagrams](architecture.md) follow a function from radare2 to the output renderer.
- [ESIL overview](esil.md), [assembly to C examples](esil-examples.md), [parser](esil-parser.md) and [parser changes](esil-parser-improvements.md)
- [Callable ABIs](callable-abis.md), [system calls](syscalls.md) and [delay slots](delay-slots.md)
- [Integer semantics](integer-semantics.md), [immediates](immediates.md) and [V850 correctness](v850-correctness.md)
- [Test suite](../test/README.md), [CFabric tests](build.md#native-tests) and [verification coverage](contracts.md#measure-verification-coverage)

Roadmaps cover [C++](roadmap/cplusplus.md), [Go](roadmap/go.md),
[Rust](roadmap/rust.go), [Swift](roadmap/swift.md) and [ESIL](roadmap/esil.md).
