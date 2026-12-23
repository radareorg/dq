# Swift and Objective-C on ARM64

After analyzing the binary in radare2, set `pdqe.lang=swift` and run
`pdq` at a function. Use `pdqa` to inspect the instructions behind the
result and `pdqj` to collect [diagnostics](commands.md#reading-incomplete-output).

- [Values and optionals](#swift-values-on-arm64)
- [Throwing functions](#swift-errors-on-arm64)
- [Async entries and resumes](#swift-async-entries-and-resumes)
- [Stripped binaries, protocol witnesses and virtual calls](#stripped-swift-metadata)
- [Switches, enums and string dispatch](#swift-switches)
- [Objective-C messages and wrappers](#objective-c-calls-in-swift)

## Swift values on ARM64

With `pdqe.lang=swift`, r2dq can follow a tuple or struct through a
direct return, a call and a shared continuation. For example, an optional
pair of `Double` values uses `x0` and `x1` for the two bit patterns and
the low byte of `x2` for the tag. A zero pair is distinct from `nil`.
When two paths feed one consumer, look for a single typed variable
assigned in both arms and passed to the consumer after the branch.

Recovery uses Swift symbols, struct field offsets and the register lists
in `afcrj`. It covers up to four direct pieces, including the optional
tag, with 64-bit integer and `Double` fields. Ambiguous symbols, missing
fields and register clobbers can prevent recovery. Check the incoming
paths at any `incomplete Swift value` diagnostic.

On Apple silicon, `make test-roundtrip ROUNDTRIP=swift` compiles the
[synthetic pair examples](../test/bin/roundtrip/optional), decompiles them
with `pdql` and compares the rebuilt programs at `-Onone` and `-O` with
the original.

## Swift errors on ARM64

With `pdqe.lang=swift`, an unambiguous synchronous Swift symbol can supply
`throws` or a nominal error type such as `throws(Failure)`. The Swift calling
convention identifies `x21` as a separate error result. Each throwing call
defines a new value there. For example, when the first failure skips the
second call and both failures reach the return, r2dq can emit

```swift
func twice(_ arg1: Int) throws -> Int {
    return try checked(try checked(arg1))
}
```

Recovery checks the complete wrapper, including register saves, the
success and failure edges and the return. A handled error can become
`do`/`catch` or `try?`. A cleanup that runs on both paths and preserves
the result and error can become `defer`. For a small typed error enum,
the low byte of `x0` on failure can select a case of `switch error`.
On success the same register holds the full integer result.

These rewrites cover direct calls between free functions in the same
module with up to eight `Int` inputs. Supported wrappers return `Int`,
`Int?` or `Void`. A known throwing call whose error path remains unresolved
gets a diagnostic with the call address. Check the branch and register
writes there before relying on the output.

## Swift async entries and resumes

Swift symbols can distinguish an `async` entry from its await and suspend
resumes. A resume keeps its own address and register inputs. In particular,
`x20` can carry a child's error, so the entry's `self` binding does not
carry over.

For a nonthrowing `Int` leaf, r2dq recognizes a parent return through the
pointer loaded from `[x22 + 8]`. The result can be the input or a wrapping
addition or subtraction. A leaf can complete without an `await`.
An `unresolved Swift async continuation` diagnostic marks a transfer whose
destination still needs analysis. This includes executor hops and calls
where the child's success and error paths have yet to be joined.

## Stripped Swift metadata

On ARM64 Mach-O, set `pdqe.lang=swift` and inspect `icj` alongside `pdq`.
Recent radare2 builds follow direct and indirect type descriptors in
`__swift5_types` and expose the following layout information.

| Evidence | Meaning |
|---|---|
| `fields[].offset` | Byte offset in a fixed struct. Zero is a known offset. A missing key leaves the position unknown. |
| `methods[].swiftSlot` | Word index from the class metadata address point. A load at `0x50` selects slot 10 on ARM64. |
| `methods[].swiftRelativeSlot` | Word index from the start of the declaring class's own members. The runtime supplies this base when a superclass is resilient. Index zero is valid. |
| `methods[].swiftOverride` | Class that originally declared the overridden slot. The enclosing class supplies this implementation. |

For local protocols, r2dq joins the requirement records to the witness
table and checks the pointer back to the conformance. Slot zero holds
that pointer. All requirements count toward the slot number, including
associated types. A stripped getter can produce output like this.

```swift
// Witness for Cases.Packet : Cases.Score [slot 1, instance getter]
func func_100000b8c(_ value: Cases.Packet) -> Int {
    return value.count
}
```

The field name comes from a unique struct layout and a matching integer
load from `x20`. The requirement name may still be unknown. Shared
implementations keep their aliases. A conditional conformance alone
cannot establish a concrete signature.

For imported protocols, r2dq matches `__swift5_assocty` records by type
descriptor, protocol and associated name. This distinguishes, for example,
`Collection.Index` from `IteratorProtocol.Element`. When the implementation
copies an optional integer field into the result at `x8`, both the payload
and its tag must reach the right offsets. A verified copy can become

```swift
// Witness for Cases.Stream : Swift.IteratorProtocol.next
func func_100000fa8(_ value: Cases.Stream) -> Int16? {
    return value.item
}
```

This case requires the entire body to be a copy. An iterator that updates
its state keeps that logic. Array and optional String copies also require
the matching retain call. Nested generic types and conflicting substitutions
remain unresolved.

When Swift symbols identify the receiver and method, a single-call
wrapper can become `obj.value(n)`. This preserves subclass dispatch.
For a relative slot, the wrapper must add the offset loaded from that
class's metadata bounds before reading the method pointer. A stripped
method can retain a label such as `Vtable Cases.Child[relative 1] overrides
Cases.Base` even when its source name is unavailable.
An override that branches directly to its immediate superclass can
become `super.value(n &+ 1)`. These forms currently cover 64-bit integer
arguments and results. Missing types, conflicting slots and incomplete
register transfers leave the lower-level call or branch visible.

## Swift switches

With `pdqe.lang=swift`, r2dq follows the control-flow graph from each
known case and default. Cases that share an entry use a single label
list such as `case 0, 3:`.
When only some cases reach a block, its calls and stores can appear in
each of those cases. A shared continuation runs once after the switch.
Inside a loop, `break loop_1000` exits the loop starting at address
`0x1000`. A plain `break` in a case ends just that switch.

On ARM64, r2dq checks byte and signed 32-bit offset tables against the
index bounds, address calculation and branch destinations. It can also
recover sparse switches from signed comparisons of one unchanged 64-bit
register when all unmatched values reach the same default.

For a plain enum parameter, a qualified Swift symbol and a unique case
layout can turn a numeric dispatch or a tree of comparisons into named
cases. Tags follow declaration order even when the source assigns different
raw values. For example, the [synthetic dispatch tests](../test/bin/roundtrip/dispatch)
group `.start` and `.mirror` at tags 0 and 3 with raw values 31 and 24.
This recovery covers a single plain enum with 3 to 64 cases in a free
function whose other parameters are 64-bit integers.

For associated values, r2dq checks the Swift field records and follows
the tag and payload registers separately on each path. A failed `where`
guard tries the next pattern for that case. The [payload examples](../test/bin/roundtrip/payload)
exercise `if case`, labeled fields, tuples, nested patterns, `Int?` and
conditional selects. Run `make test-roundtrip ROUNDTRIP=swift` on Apple
silicon to compare the results and ordered calls at `-Onone` and `-O`.

This pass handles free functions taking one enum or optional and returning
`Int`. It supports up to three direct `Int` payload words, one level of
two-way nesting, and arms that return a value or tail-call a known helper.
A label around a tuple preserves its grouping.
Without that label, one tuple and multiple associated values can have
identical metadata. r2dq prints separate bindings, which can produce a
Swift compiler warning for a single tuple.

When several empty cases share a tag, the unused payload can distinguish
them. r2dq follows comparisons of those words or checks the index and
bounds of a read-only result table. If the second discriminator is missing,
look for `unknown Swift empty-case discriminator` in the output.

The [recursive examples](../test/bin/roundtrip/recursive) cover both a fully
indirect enum and an enum with an inline `Int` leaf. r2dq checks the type
records, tag extraction and box offsets together. A child passed in two
registers needs its own payload word and tag byte. Each child call runs
once in machine order, even when a subtraction uses the results in reverse.
A loop that accumulates a wrapping product can become a recursive `&*`
expression. Recompiling that expression without optimization can use more
stack on deep trees.

This recovery covers two to four cases with an `Int`, a child of the same
enum type, two children, or an `Int` and a child. Incomplete projections,
conflicting layouts and unsupported effects keep the original control flow.

For [string switches](../test/bin/roundtrip/strings), r2dq can follow a
read-only array of `StaticString` values through `_findStringSwitchCase`.
It checks the unsigned index bound before reading an integer result table
or naming a plain enum case. A recovered `init?(rawValue:)` returns `nil`
only when the miss selects the optional's spare tag. If the result cannot
be verified, look for `incomplete Swift string dispatch` in `pdqj`.

Swift can also compare both words of a string and call its Unicode equality
helper when either word differs. r2dq checks both paths against the same
literal. A leading hash check remains visible, including the result for a
different bucket. Two keys in the same bucket still need an equality test.

These patterns cover optimized ARM64 functions taking one `String` and
returning an `Int` or an optional plain enum, plus verified raw-value
initializers. They require Swift symbols and a complete instruction sequence.
The current limits are 64 table entries or 32 equality tests and 512
instructions per function.

An unresolved dispatch can coexist with recovered switches in the same
function. If the default is missing or the case targets disagree with
the graph, look for `__reflow_control_indirect_jump` and its target labels.

## Objective-C calls in Swift

On ARM64, `pdqe.lang=swift` and `pdqe.lang=objc` share message recovery.
For a stripped Mach-O file, use a radare2 build that names
`__objc_stubs` entries as `objc_msgSend$<selector>`. The stub supplies
the selector in `x1`. A classic send loads it from a selector reference.

When local compact method lists agree on a type encoding, r2dq tracks
the receiver in `x0`, integer and pointer arguments from `x2`, and
floating-point arguments from `s0` or `d0`. For example, the same send
can appear in either language.

```swift
receiver.blend(7, scale: 2.5, with: arg1, weight: 1.25)
```

```objc
[receiver blend:7 scale:2.5 with:arg1 weight:1.25f]
```

For `objc_msgSendSuper2`, r2dq checks the stack record against the
enclosing method's receiver and class. A Swift metadata accessor must
identify that class uniquely. An unverified record, a conflicting encoding
or an incomplete argument list leaves the runtime call visible. Without
a local encoding, ordinary sends still use selector arity and the available
register values. That alone cannot establish a floating-point signature.

The Swift renderer also recognizes a narrow form of `@objc` wrapper that
retains the receiver, calls a named Swift instance method and releases
the same receiver. It checks the argument moves, `x20` and the return
register before emitting a separate `objc_` function. These wrappers
currently support 64-bit integers and `Double`. Aggregate and stack
arguments, indirect metadata accessors and general bridging conversions
remain outside this recovery.

On Apple silicon, run `make && make -C test swift-objc-runtime` to check
[synthetic calls and wrappers](../test/scripts/check-swift-objc.ts).
