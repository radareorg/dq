# Swift getter comparison 9 – Digues and ADI

Compared r2dq `7553f2d` with the fixes through `501078f` using the local radare2
6.2.7 build. The checks run the recovered Swift with small stand-ins for the
application types. They use the existing ARM64 binaries and leave the
applications and their sources untouched.

## Digues

The [getter checker](../test/scripts/digues-swift-getters.ts) followed 100
associated type records to 45 addresses in each iOS binary. The same five
listings changed in both builds. The other 40 were byte-for-byte identical. The
table counts listings containing each pattern per build.

| Pattern        | Before | After |
| -------------- | -----: | ----: |
| `switch self`  |     23 |    25 |
| `-> Int32`     |     10 |     5 |
| `(x8).pointee` |      6 |     1 |

At `0x10076f5f4` and `0x10090a588` the witness loads a tag from `x20`, calls a
helper and writes `x0,x1` to the saved result pointer. The
[helper decoder](../src/semantics/SwiftEnumGetter.ts) reads one immutable byte
per reflected tag. Each byte counts instructions from the address loaded by
`adr`. Some entries reach a shared `ret` with one or both words of the default
String intact. All 11 `QRScan.CodingKeys` and 15 `AppIconChoice` results matched
the source, including `contact_id` and `Default`.

Three other witnesses forward `x20` unchanged. In these wrappers `afsj` reports
zero arguments. The first explicit read of `x0,x1` in `aeafj` comes from the
result store after the call. r2dq previously turned those reads into two extra
parameters and emitted the helper call twice.

| Owner                 | Witness       | Getter        |
| --------------------- | ------------- | ------------- |
| `AppPickerTab.Choice` | `0x100054994` | `0x100054904` |
| `HistoryItem`         | `0x1007f1228` | `0x1007f0fb8` |
| `ComposerSuggestion`  | `0x1007f6554` | `0x1007f6174` |

With matching getter symbols the recovered witness returns `value.id`. In the
stripped image it calls the helper by address with the receiver. The checker
counts one evaluation per wrapper using stand-in getters. This checks forwarding
only. The helpers' payload switches and String interpolation still need
independent checks.

## ADI

The macOS comparison used the Release and Debug executables under
`.build/out/Products` in the ADI checkout at `3f8a601`. I compared 27
`Identifiable.id` and `RawRepresentable.rawValue` witnesses in each build with
`bin.relocs.apply=true`. Six Release listings and eight Debug listings changed.

- Release now recovers eight String enum switches, up from seven. `Subview`
  branches on the tag before two separate select trees. The high arm keeps the
  original tag numbers. A shifted add in the low arm constructs the suffix of
  `"ADI View-A"`.
- Debug now recovers all eight switches, up from zero. The
  [literal decoder](../src/semantics/SwiftLiteralGetter.ts) follows each
  comparison and the final unmatched tag to a literal block. It verifies the
  ASCII bytes, Swift initializer import and both stack slots through the shared
  return.
- The Release getters for `FunctionInfo`, `BasicBlock` and `Instruction` return
  `self.address` as `UInt64`. `DebugValue` and `TypeTarget` return `self.name`
  as a String. The [field check](../src/semantics/SwiftWitnessGetter.ts)
  requires a single owner and a matching type and offset. The Debug versions
  copy the aggregate before calling the getter and remain outside this check.

## Repeat the checks

Use the [original Digues binaries](swift-digues.md) and matching sources. For
ADI, the [checker](../test/scripts/check-swift-adi.ts) looks up witness
addresses with `nm` and `swift demangle` on each run. Its optional last argument
overrides the executable path.

```sh
make
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/compare-swift-digues.ts --getters "$symbolized" "$stripped"
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/check-swift-adi.ts ../ADI Release
deno run --allow-read --allow-write --allow-run=r2,nm,swift \
  test/scripts/check-swift-adi.ts ../ADI Debug
```

Each Digues build passed 125 enum cases, 21 copies, three address conversions
and three forwarding checks. Both ADI builds passed 46 enum cases against
Swift's synthesized raw values. Release passed 15 additional field checks,
including `UInt64.max` and non-ASCII Strings.

## Next comparisons

`PeerInfoScreen.Confirmation` is the last Digues listing in this sample with
`(x8).pointee`. Check the full payload copy and its ownership calls. ADI's
`DockPanel.id` still emits `return 0`. Its cases carry nested enum values.
Establish how the payloads and tag fit into a byte before treating the copy as
`Self`.
