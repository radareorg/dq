@frozen public enum Event {
    case amount(Int)
    case point(x: Int, y: Int)
    case id(code: Int)
}
@frozen public enum Choice { case pair(Int, Int), key(Int) }
@frozen public enum Unit { case value(Int), other(Int) }
@frozen public enum Box { case value(Int), missing }
@frozen public enum Nested { case some(Int?), other(Int) }
@frozen public enum Wrap { case some(Unit), other(Int) }
@frozen public enum Action { case change(values: (Int, Int)), other(Int) }

var calls = [Int]()
@inline(never) public func add(_ x: Int) -> Int {
    calls.append(contentsOf: [1, x])
    return x &+ 17
}
@inline(never) public func subtract(_ x: Int, from y: Int) -> Int {
    calls.append(contentsOf: [2, x, y])
    return y &- x
}
@inline(never) public func scale(_ x: Int) -> Int {
    calls.append(contentsOf: [3, x])
    return x &* 7
}

@inline(never) public func first(_ n: Int) -> Bool {
    calls.append(4)
    return n > 10
}
@inline(never) public func second(_ n: Int) -> Bool {
    calls.append(5)
    return n > 0
}

for x in [Int.min, -2, -1, 0, 1, 2, 3, 4, 5, Int.max] {
    let y = x &+ 23
    calls.removeAll()
    print(event(.amount(x)), event(.point(x: x, y: y)), event(.id(code: x)))
    print(choose(.pair(x, y)), choose(.key(x)))
    print(guarded(.value(x)), guarded(.other(x)))
    print(bucket(.value(x)), bucket(.other(x)))
    print(single(.value(x)), single(.missing), opt(x), opt(nil))
    print(nested(.some(x)), nested(.some(nil)), nested(.other(x)))
    print(wrap(.some(.value(x))), wrap(.some(.other(x))), wrap(.other(x)))
    print(named(.change(values: (x, y))), named(.other(x)))
    print(pick(x), pick(nil))
    print(calls)
    print(score(.amount(x)), score(.point(x: x, y: y)), score(.id(code: x)))
    print(outer(.pair(x, y)), outer(.key(x)))
    print(mix(.pair(x, y)), mix(.pair(y, x)), mix(.pair(x, x)), mix(.key(x)))
    print(tagged(.value(x)), tagged(.other(x)))
}
