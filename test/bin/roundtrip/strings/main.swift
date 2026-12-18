#if !ORIGINAL
// The rebuilt extension supplies the initializer. This enum provides
// no RawRepresentable implementation that could mask a missing recovery.
enum Key { case start, stop, zero, accent, big, left, right }
#endif

var calls = 0
@inline(never) public func bucket(_ input: String) -> Int {
    calls += 1
    return input.utf8.reduce(0) { ($0 &* 33 &+ Int($1)) & 3 }
}

func describe(_ key: Key?) -> String {
    switch key {
    case .start: return "start"
    case .stop: return "stop"
    case .zero: return "zero"
    case .accent: return "accent"
    case .big: return "big"
    case .left: return "left"
    case .right: return "right"
    case nil: return "miss"
    }
}

for text in [
    "go", "quit", "", "café", "cafe\u{301}", "long enough to be out of line",
    "h", "l", "unknown", "foo", "bar", "abcdefgh1", "abcdefgh2", "abcdefgh3",
    "abcdefgh🌀abcde🐭", "abcdefgh🌀abcde🐹", "go\0", "Go", "default",
    "a", "e", "i", "b", // Two hits, a hash collision and a different bucket.
    "lime", "red", "cyan", "gold", "yellow", "silver", "ink", "Ink",
] {
    // Reconstruct from bytes to exercise equivalent strings in other storage.
    for input in [text, String(decoding: Array(text.utf8), as: UTF8.self)] {
        calls = 0
        let result = checked(input)
        print(describe(Key(rawValue: input)), describe(parse(input)), describe(color(input)), rank(input),
              lookup(input), tiny(input), collide(input), word(input), result, calls)
    }
}
