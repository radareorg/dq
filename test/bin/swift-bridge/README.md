# Swift bridge ABI samples

These are new fixtures for investigating the ABI described by
`third_party/frida-swift-bridge/src/abi/string.ts` and its metadata support.
Existing Swift fixtures are left intact.

The native small String representation stores up to 15 UTF-8 bytes across two
64-bit words. Its final byte holds the byte count in the low nibble and the
small representation flag (`0x20`). Native literal tags are `0xA0 | count` for
UTF-8 and `0xE0 | count` when known ASCII. A Unicode scalar can cross the word
boundary; decoding each word independently loses it.

`unicodeLiteral` returns `1234567🌍`, whose four-byte scalar crosses that
boundary. `unicodeChoice` returns `mañana` or `東京🌙` through paired `csel`
instructions. `unicodeBoolChoice` exercises the related `tst`/`csel` shape:
literal construction separates the test from both selects, and the first select
overwrites the original argument register. Three integration specs verify
decoded String returns, including both branches of the Bool select.

`applyClosure` provides typed thick-function ABI coverage: DWARF describes the
closure as `$sS2iIgyd_D`, while the code pointer and context arrive separately.
The context is copied into the Swift calling convention's self register before
the indirect call. Its integration contract requires `transform(value)` with an
`Int` result, preserving the closure's source signature instead of exposing
hidden code/context arguments. Unsupported callable signatures retain the
machine invocation.

The fixture also contains a fixed-layout `BridgePoint` (Int32 fields at byte
positions 0 and 4), a generic `BridgeBox`, an optional scalar and optional box,
a closure argument, and a protocol existential with a String getter. These
provide separate metadata and calling-convention shapes for later work.

The committed dylib was built on Darwin arm64 with Apple Swift 6.4 using:

```sh
swiftc -module-cache-path /tmp/ralift-swift-bridge-module-cache \
  -O -g -emit-library -module-name BridgeSamples bridge-samples.swift \
  -o bridge-samples-darwin-arm64.dylib
```

Run the integration contracts after building the plugin:

```sh
make -C test integration FILTER=swift-bridge-unicode
```

The specs seek DWARF function flags instead of fixed addresses so adding
follow-up functions does not require rewriting offsets.
