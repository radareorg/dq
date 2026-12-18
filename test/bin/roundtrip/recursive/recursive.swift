@inline(never) public func evaluate(_ t: Tree) -> Int {
    switch t {
    case let .leaf(n): return n
    case let .difference(l, r): return evaluate(l) &- evaluate(r)
    case let .scaled(k, x): return k &* evaluate(x)
    }
}
@inline(never) public func solve(_ t: Expr) -> Int {
    switch t {
    case let .leaf(n): return n
    case let .difference(l, r): return solve(l) &- solve(r)
    case let .scaled(k, x): return k &* solve(x)
    }
}
@inline(never) public func logged(_ t: Tree) -> Int {
    switch t {
    case let .leaf(n): return observe(n)
    case let .difference(l, r): return logged(l) &- logged(r)
    case let .scaled(k, x): return k &* logged(x)
    }
}
@inline(never) public func visit(_ t: Tree) -> Int {
    switch t {
    case let .leaf(n): return observe(n)
    case let .difference(l, r): return subtract(visit(l), visit(r))
    case let .scaled(k, x): return multiply(k, visit(x))
    }
}
@inline(never) public func fold(_ t: Node) -> Int {
    switch t {
    case let .leaf(n): return observe(n)
    case let .triple(a, b, c): return combine(fold(a), fold(b), fold(c))
    }
}
@inline(never) public func total(_ t: Calc) -> Int {
    switch t {
    case let .leaf(n): return n
    case let .minus(l, r): return total(l) &- total(r)
    }
}
@inline(never) public func diff(_ t: Term) -> Int {
    switch t {
    case let .leaf(n): return n
    case let .minus(l, r): return diff(l) &- diff(r)
    }
}
@inline(never) public func sumOf(_ t: Multi) -> Int {
    switch t {
    case let .leaf(n): return n
    case let .minus(l, r): return sumOf(l) &- sumOf(r)
    case let .times(child, k): return sumOf(child) &* k
    case let .plus(l, r): return sumOf(l) &+ sumOf(r)
    }
}
@inline(never) public func valueOf(_ input: Mixed) -> Int {
    switch input {
    case let .number(n): return n
    case let .pair(a, b): return a &- b
    case .empty: return -5
    case .done: return 44
    case .failed: return 77
    }
}
@inline(never) public func single(_ input: Single) -> Int {
    switch input {
    case let .number(n): return n
    case .empty: return -5
    case .done: return 44
    case .failed: return 77
    }
}
@inline(never) public func mixed(_ input: Mixed) -> Int {
    switch input {
    case let .number(n): return observe(n)
    case let .pair(a, b): return subtract(b, a)
    case .empty: return idle()
    case .done: return finished()
    case .failed: return failure()
    }
}
