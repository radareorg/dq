# Contract verification checklist

Each check covers the stated subset. Unsupported code must give INCONCLUSIVE.
See [contracts](contracts.md) for running the CLI, plugins and SMT replay.

- [x] Entry assumptions, returns, exit predicates and instruction assertions
- [x] Register influence, radius2 SAT models and SMT replay
- [x] JavaScript and full CFabric plugin commands
- [x] Memory and pointer contracts for aligned 64-bit cells
- [ ] Stack and callee-saved registers
- [ ] Loop invariants and termination
- [ ] Interprocedural contracts
- [ ] Shared integer semantics and a second architecture
- [ ] Automatic contract inference
- [ ] Decompiler equivalence

## Memory

In a 64-bit contract, declare `"memory":["x0","x1 + 8"]`. Each expression
is a byte address evaluated at entry. Declaring a cell assumes eight-byte
alignment and ordinary readable and writable data, separate from code.
Use `m0`, `m1`, etc. for contents and `in.m0` for the original value.
Equal addresses share initial contents and writes. The checker first
rules out any reachable access outside the declared cells. A satisfiable
coverage violation is inconclusive for all subsequent properties.
Supported operations are A64 unsigned-offset LDR and STR of X registers.
Independent-register checks with memory are unsupported.

For `str x1, [x0]` followed by RET, use
`{"bits":64,"memory":["x0"],"expects":["m0 == in.x1"]}`.
