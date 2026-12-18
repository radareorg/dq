@frozen public enum Key: String {
    case start = "go", stop = "quit", zero = "", accent = "café"
    case big = "long enough to be out of line", left = "h", right = "l"
}
@inline(never) public func lookup(_ input: String) -> Int {
    switch input {
    case "go": return 101
    case "quit": return 44
    case "": return -5
    case "café": return 52
    case "long enough to be out of line": return 83
    case "h": return 5
    case "l": return 9
    default: return -11
    }
}
@inline(never) public func parse(_ raw: String) -> Key? { Key(rawValue: raw) }
@inline(never) public func color(_ input: String) -> Key? {
    switch input {
    case "lime": return .left
    case "red": return .start
    case "cyan": return .accent
    case "gold": return .zero
    case "yellow": return .left
    case "silver": return .right
    case "ink": return .big
    default: return nil
    }
}

@inline(never) public func tiny(_ input: String) -> Int {
    switch input {
    case "foo": return 9
    case "bar": return 32
    default: return -4
    }
}
@inline(never) public func rank(_ raw: String) -> Int {
    switch Key(rawValue: raw) {
    case .zero: return -5
    case .right: return 44
    case .accent: return 78
    case .left: return 12
    case .start: return 34
    case .stop: return -2
    case .big: return 1
    case nil: return -100
    }
}
@inline(never) public func word(_ input: String) -> Int {
    switch input {
    case "abcdefgh🌀abcde🐭": return 7
    case "": return 1
    default: return 0
    }
}
@inline(never) public func collide(_ input: String) -> Int {
    switch input {
    case "abcdefgh1": return 37
    case "abcdefgh2": return 49
    default: return -9
    }
}
@inline(never) public func checked(_ input: String) -> Int {
    guard bucket(input) == 1 else { return -15 }
    switch input {
    case "a": return 101
    case "e": return 32
    default: return -4
    }
}
