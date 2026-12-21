@inline(never) public func event(_ input: Event) -> Int {
    switch input {
    case .amount(let x): return add(x)
    case let .point(x, y): return subtract(y, from: x)
    case let .id(code): return scale(code)
    }
}

@inline(never) public func choose(_ input: Choice) -> Int {
    if case let .pair(x, y) = input { return subtract(x, from: y) }
    return -1
}

@inline(never) public func guarded(_ input: Unit) -> Int {
    switch input {
    case let .value(x) where x > 0: return add(x)
    case let .value(x): return scale(x)
    case let .other(x): return subtract(x, from: x)
    }
}

@inline(never) public func bucket(_ input: Unit) -> Int {
    switch input {
    case let .value(x) where x >= 4: return add(x)
    case let .value(x) where x >= 2: return scale(x)
    case let .value(x): return subtract(x, from: x)
    case let .other(x): return add(x)
    }
}

@inline(never) public func single(_ input: Box) -> Int {
    switch input {
    case let .value(x): return add(x)
    case .missing: return -1
    }
}

@inline(never) public func opt(_ input: Int?) -> Int {
    if case let .some(x) = input { return add(x) }
    return -2
}

@inline(never) public func nested(_ input: Nested) -> Int {
    switch input {
    case .some(.some(let x)): return add(x)
    case .some(.none): return -11
    case let .other(x): return scale(x)
    }
}

@inline(never) public func wrap(_ input: Wrap) -> Int {
    switch input {
    case .some(.value(let x)): return add(x)
    case .some(.other(let x)): return scale(x)
    case let .other(x): return subtract(x, from: x)
    }
}

@inline(never) public func score(_ input: Event) -> Int {
    switch input {
    case let .point(x, y): return x &- y
    case let .amount(x): return x &+ 3
    case let .id(x): return x ^ 42
    }
}

@inline(never) public func outer(_ input: Choice) -> Int {
    if case let .pair(x, y) = input { return y &- x }
    return -1
}

@inline(never) public func mix(_ input: Choice) -> Int {
    switch input {
    case let .pair(x, y) where x > y: return x &- y
    case let .pair(x, y): return y &- x
    case let .key(x): return x
    }
}

@inline(never) public func tagged(_ input: Unit) -> Int {
    switch input {
    case let .value(x): return x &+ 3
    case let .other(x): return x &- 2
    }
}

@inline(never) public func named(_ input: Action) -> Int {
    switch input {
    case let .change(values: (x, y)): return subtract(y, from: x)
    case let .other(x): return add(x)
    }
}

@inline(never) public func pick(_ input: Int?) -> Int {
    switch input {
    case let .some(n) where first(n): return 1
    case let .some(n) where second(n): return 2
    case let .some(n): return n
    case .none: return -1
    }
}
