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
