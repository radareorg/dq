var calls = [Int]()
@inline(never) public func f0(_ x: Int) -> Int {
    calls.append(0)
    return x &+ 11
}
@inline(never) public func f1(_ x: Int) -> Int {
    calls.append(1)
    return x &+ 12
}
@inline(never) public func f2(_ x: Int) -> Int {
    calls.append(2)
    return x &+ 13
}
@inline(never) public func f3(_ x: Int) -> Int {
    calls.append(3)
    return x &+ 14
}
@inline(never) public func f4(_ x: Int) -> Int {
    calls.append(4)
    return x &+ 15
}
@inline(never) public func f5(_ x: Int) -> Int {
    calls.append(5)
    return x &+ 16
}
@inline(never) public func f6(_ x: Int) -> Int {
    calls.append(6)
    return x &+ 17
}
@inline(never) public func f7(_ x: Int) -> Int {
    calls.append(7)
    return x &+ 18
}
@inline(never) public func f8(_ x: Int) -> Int {
    calls.append(8)
    return x &+ 19
}
@inline(never) public func f9(_ x: Int) -> Int {
    calls.append(9)
    return x &+ 20
}

let keys = Set([-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 40, 128, 200, 1000, 1024, 1030, 1100, 2000, 3000]
    .flatMap { [$0 - 1, $0, $0 + 1] } + [Int.min, Int.max])
for key in keys.sorted() {
    calls.removeAll()
    print(dense(key, -42), sparse(key, 17), calls)
}
