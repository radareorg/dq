@inline(never) public func triple(of value: Int) -> Int {
    value &* 3
}

@inline(never) public func score(_ value: Int) -> Int {
    triple(of: value) &+ 7
}

@inline(never) public func negative(_ value: Int) -> Bool {
    value < 0
}

@inline(never) public func greeting(_ flag: Bool) -> String {
    flag ? "mañana" : "東京🌙"
}

@inline(never) public func apply(_ value: Int, _ transform: (Int) -> Int) -> Int {
    transform(value)
}
