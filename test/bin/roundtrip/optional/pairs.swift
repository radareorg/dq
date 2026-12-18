@inline(never) public func makePair(_ flag: Int, _ a: Double, _ b: Double) -> Pair? {
    guard flag > 0 else { return nil }
    return Pair(first: a, second: b)
}

@inline(never) public func readPair(_ p: Pair?) -> Double {
    guard let p = p else { return -1 }
    return p.first - p.second
}

@inline(never) public func whole(_ flag: Int, _ a: Double, _ b: Double) -> Double {
    return readPair(makePair(flag, a, b))
}

@inline(never) public func route(_ flag: Int, _ a: Double, _ b: Double) -> Double {
    let v = flag != 0 ? makePair(flag, a, b) : nil
    return readPair(v)
}

@inline(never) public func either(_ flag: Int, _ a: Double, _ b: Double) -> Pair? {
    return flag != 0 ? makePair(flag, a, b) : nil
}

@inline(never) public func fixedPair() -> (Double, Double)? {
    (3.5, -12.25)
}

@inline(never) public func negativeZero() -> (Double, Double)? {
    (-0.0, 1.0)
}

@inline(never) public func flip(_ flag: Int, _ x: Double, _ y: Double) -> (Double, Double)? {
    flag != 0 ? (y, x) : (x, y)
}

@inline(never) public func pass(_ pair: Pair?) -> Double {
    readPair(pair)
}

@inline(never) public func forwarded(_ flag: Int, _ a: Double, _ b: Double) -> Pair? {
    makePair(flag, a, b)
}
