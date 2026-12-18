#if !ORIGINAL
// The rebuilt extension supplies the initializer. This enum provides
// no RawRepresentable implementation that could mask a missing recovery.
enum Key { case start, stop, zero, accent, big, left, right }
#endif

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
] {
    // Reconstruct from bytes to exercise equivalent strings in other storage.
    for input in [text, String(decoding: Array(text.utf8), as: UTF8.self)] {
        print(describe(Key(rawValue: input)), describe(parse(input)), rank(input),
              lookup(input), tiny(input), collide(input), word(input))
    }
}
