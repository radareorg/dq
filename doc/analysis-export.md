# Returning analysis metadata to radare2

## Inspect and replay one function

After analyzing the function, run the following in radare2.

```text
pdq* main
pdq* main > main-analysis.r2
```

`pdq*` decompiles the selected function and prints r2 commands without
applying them. Omit the target for the current function. The script covers
analysis metadata associated with that function. It uses absolute addresses
and register indices from the current target profile.

Inspect the commands before applying them in a fresh session with the same
binary, load address, architecture, bits and register profile. Analyze the
function there first. Replay may define types, variables and hints again,
so use live export instead when you need to preserve existing annotations.

```text
af @ main
. main-analysis.r2
pdq main
```

The script assumes the same loader symbols and base types. It includes
referenced enums, structs and unions whose field sizes and offsets can
be reproduced, including explicit padding and arrays of records. Supply
external typedefs and unsupported declarations separately. This is a function-level export.
Use r2 projects to save the complete session.

## Fill missing facts in the current session

Run `pdq** main` to preview pending analysis commands without writing them.
Lines beginning with `# conflict` identify incompatible evidence that live
export skips. The preview excludes ordinary signature and comment writes.

To fill gaps for one function, enable safe export for one decompilation,
then switch it off and inspect the result.

```text
pdq** main
pdqe.export=safe
pdq main
pdqe.export=false
pdq** main
pdq main
```

In the [quick start](../README.md#quick-start) example, the first preview
can propose a frame size of eight bytes and a return value of zero. After
export, look for those hints in `ahj`. Use `avgj`, `tlj` and `afvxj @ main`
to inspect globals, type links and variable accesses.

Ordinary export defaults to `false`. Use `preview` to print the same proposals
as `pdq**` in place of source, or `safe` to apply missing analysis facts
without renaming functions or replacing signatures, local types or comments.
Only `force` (legacy `true`) requests these metadata replacements.
`pdqe.export.analysis=true` adds gap filling to forced export.
Scripts opt into metadata export separately.

While the same binary remains loaded, the typed client remembers the names,
signatures and local types it wrote. A fresh matching host value is marked
as inferred. A matching exported prototype alone cannot establish exact
arity. Independent source metadata still takes precedence. These records
are local to the metadata context and do not persist across restarts.

| Input | Commands | Evidence for live export |
| --- | --- | --- |
| Globals and type links | `avg`, `tl` | An anonymous typed object or consistent fixed-width access to writable data. Use a matching symbol or a generated name such as `global_1000`. |
| Records and enums | `td` | An explicit argument type tag and observed accesses or comparisons. Preserve existing definitions. |
| Function metadata | `afc`, `afia+` | A supported calling convention or missing attributes, including recovered no-return and forwarding facts. |
| Arguments and references | `afvb`, `afvs`, `afvr` and their `g` and `s` forms | Known argument storage, matching stack operands or register reads while the entry value survives on every path. |
| Hints | `ahie`, `ahr`, `ahF` | Enum comparison, a single-block constant return confirmed by the return register, or entry stack allocation matching r2's frame size. |
| Cross-references | `axC`, `axd` | A register call resolved to a known function entry or an absolute data access to an identified object. |

For example, if `arg1` has type `struct Pair *`, four-byte accesses at
offsets zero and eight can produce `field_0`, four bytes of padding and
`field_8`. A second decompilation can then show `arg1->field_8`.
Overlapping accesses alone cannot establish a union. A tagged union needs
two distinct widths at offset zero. Comparing an `enum Color` argument
with 2 can produce `Color_2`. These generated names describe observations.
The original names, trailing fields and unobserved enum values remain unknown.

A named global created by `avg` already installs its type link on current
r2. A plain `tl` link can exist without a global flag. For example, a link
to `Point` at `0x100` allows a four-byte load at `0x104` to be rendered as
`global_100.y` when `y` is the four-byte field at offset four. Live export
can add the missing `global_100` declaration. An existing name takes priority.

## Supplying facts from a script

Enable `pdqe.export.analysis=true` before invoking a [script](scripting.md).
For example, if the frame size is known independently, an IR hook can supply it.

```js
pdq.exportMetadata = true;
pdq.on("ir", ({ ir }) => {
  const first = ir.basicBlocks.get(ir.addr)?.instructions[0];
  if (first) first.analysisHint = { ...first.analysisHint, stackframe: 32 };
});
```

The other hint fields are `ret`, `enum` and the zero-based numeric operand
index `nword`. Supply variable names in the instruction's `variableAccess`
read and write lists. A fixed absolute memory reference can carry a
`symbol` and `typeInfo` with the exact access width. An unnamed aggregate
can supply a type link. Conflicting widths and unsupported spellings are
skipped. A rendered expression alone cannot establish a machine address.

Run `deno run -A test/scripts/check-analysis-export.ts` after `make` to
check replay and writeback in disposable r2 sessions.
