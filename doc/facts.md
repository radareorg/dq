# External facts

Set `pdqe.analysis.facts=/path/to/facts.json` before `pdq`. Clear it with
`pdqe.analysis.facts=`. The client reads the document once per invocation,
alongside `anal.gp`, `anal.gp2`, `anal.gpseed` and `anal.roregs`. A new
invocation picks up edits. With the path empty there is no file lookup.

## Version 1

Export debugger, r2frida, trace or ESIL samples into this JSON format.
The reader does not connect to a running process. This example assumes a
64-bit image named `/tmp/app` with static base `0x1000`. The two observed
calls are executions of the same instruction. The first target maps to
`0x1200` because its offset from the runtime base is `0x200`.

```json
{
  "version": 1,
  "module": "/tmp/app",
  "facts": [
    { "kind": "register", "function": "0x1100", "scope": "entry",
      "strength": "assumption", "source": "hint",
      "register": "x20", "bits": 64, "value": "0x1800" },
    { "kind": "slot", "function": "0x1100", "scope": "entry",
      "strength": "observation", "source": "r2frida", "session": "run1",
      "index": 0, "bits": 64, "value": 7 },
    { "kind": "call", "function": "0x1100", "scope": "before", "at": "0x1110",
      "strength": "observation", "source": "trace", "session": "run1",
      "bits": 64, "base": "0x4000", "value": "0x4200" },
    { "kind": "call", "function": "0x1100", "scope": "before", "at": "0x1110",
      "strength": "observation", "source": "trace", "session": "run2",
      "bits": 64, "base": "0x4000", "value": "0x4300" },
    { "kind": "switch", "function": "0x1100", "scope": "before", "at": "0x1118",
      "strength": "observation", "source": "trace", "case": 2,
      "bits": 64, "value": "0x1140" },
    { "kind": "memory", "function": "0x1100", "scope": "before", "at": "0x1120",
      "strength": "observation", "source": "debugger", "session": "stop3",
      "bits": 64, "value": "0x1800", "name": "message", "bytes": "486900" }
  ]
}
```

Use the exact `ij.core.file` spelling for `module`. Confirm that the capture
came from the same build. Path matching cannot distinguish builds at the
same path. The file describes one open image. A different module on a row
invalidates that row. Invalid JSON, version or module rejects the document.
Other bad records produce numbered diagnostics while valid siblings survive.

Use static addresses for `function` and `at`. Use unsigned decimal or hex
strings for exact values, especially above JavaScript's safe integer range.
Safe JSON integers also work. Give each sample its own row. Valid sources
are `hint`, `debugger`, `r2frida`, `trace` and `esil`. Session and object
names accept 1–80 ASCII letters, digits, underscores, dots, colons or hyphens.

| Kind | Scope and storage | Effect |
| --- | --- | --- |
| `register` | `register` names a profile register. Use `entry`, `return`, or `before` / `after` with `at`. | Only a full-width `hint` at entry may be an assumption. Observations show the sampled low bits. Incoming constant snapshots can flag contradictions at `before`. |
| `slot` | Zero-based `index` into the function convention's argument registers at `entry` or result registers at `return`. | Unresolved and oversized slots produce a diagnostic. |
| `call`, `switch` | `before` at the call or switch address. Use the destination for `value` and an optional integer `case` for a switch. | Matching AST sites carry `observedTargets`. Contradictory targets stay in notes. Calls remain indirect and other cases stay reachable. |
| `memory` | `before` at an access. Supply a unique `session` for the stop, `name`, start address in `value` and 1–4096 bytes as contiguous hex in address order. | A pointer into the range can name the object in a note. A register sample must match the site and session. Dumps never supply load values. |

For a captured image pointer, supply the runtime module `base` on that row.
The adapter subtracts it from the pointer and adds `ij.bin.baddr`. On
`arm64e` only, set `addressBits` to the known number of low address bits
(32–56) to remove authentication bits before rebasing. The raw sample stays
visible. Rebasing requires a mapped section. Without `base`, values are
literal scalars or addresses already in the analysis address space. Targets
must be mapped in either case. For targets and memory, `bits` is the image
pointer width. The byte string determines the memory extent.

## What can change the output

An assumption can affect every downstream use of a folded read. Function
headers and structured `factNotes` identify assumptions used. An overlapping
write, clobber or unknown effect ends availability. At a join every incoming
path must still carry the entry value. Conflicting hints or a contradiction
with hardware zero suppress the disputed substitution.

Observations only annotate. They never enter constant propagation or establish
a complete set of branch destinations. Read-only image bytes retain their
existing folding rules. See the [register tests](../test/fixed-register-test.ts)
and [capture tests](../test/external-facts-test.ts).
