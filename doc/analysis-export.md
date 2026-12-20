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
referenced enums and simple structs and unions whose field sizes and
offsets can be reproduced. Supply external typedefs, padded records and
unsupported declarations separately. This is a function-level export.
Use r2 projects to save the complete session.

## Fill missing facts in the current session

```text
pdqe.export=true
pdqe.export.analysis=true
pdq main
avgj
tlj
afvxj @ main
ahj
```

Ordinary export defaults to on and writes the function name, C signature,
types of tracked locals and comments where supported. The analysis option
defaults to off. It adds a second step after rendering. Run `pdq` again to
see the effect of those writes. Set `pdqe.export.analysis=false` to stop
the additional writes, or `pdqe.export=false` to disable both for ordinary
decompilation. Scripts opt into metadata export separately.

| Input | Replay commands | Live analysis export |
| --- | --- | --- |
| Global declarations and type links | `avg`, `tl` | Preserve existing declarations and links. Name an anonymous typed object, or use a consistent full-width access to a sized writable loader object. |
| Structs, unions and enums | `td` | Use existing type definitions. Never guess a union layout from overlapping accesses. |
| Local variables and references | `afvb`, `afvs`, `afvr` and their `g` and `s` forms | Restore missing references to known variables. Infer stack reads and writes only for a unique matching base, offset, width and access direction. |
| Enum, return and frame hints | `ahie`, `ahr`, `ahF` | Fill absent hint fields supplied by IR. Keep existing hints at that address. |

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
