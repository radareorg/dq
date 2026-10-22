# Render a JSON call report

The TypeScript source is [call-report.ts](call-report.ts). The Makefile compiles
it with `r2frida-compile -B iife -S -T full` before running it:

```sh
make -C examples/scripts call-report
```

This runs the committed `exit(-1)` fixture with a custom renderer. The result
contains the function name/address, each recovered call's target/address and
argument count, and coverage diagnostics:

```json
{
  "function": "dbg.main",
  "address": "0x10014d0",
  "calls": [
    { "target": "exit", "address": "0x10014d9", "argumentCount": 1 }
  ],
  "diagnostics": []
}
```

To capture a report for another function without source highlighting:

```text
s main
pdq. examples/scripts/call-report.js
```

`pdq.setRenderer` replaces output for this invocation while retaining the
configured language's recovery and typing. `format: "json"` bypasses coloring,
source wrappers and inline diagnostic comments, so the document stays parseable.
Indirect callees are labeled `indirect`; this script does not resolve them or
perform interprocedural analysis. Addresses and names depend on the binary.

The report does not export names or types back into radare2. The next ordinary
`pdq` uses its normal renderer and export configuration.
