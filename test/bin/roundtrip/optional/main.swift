#if ORIGINAL
@_silgen_name("$s6Shapes6sharedySdSi_S2dtF")
func shared(_ flag: Int, _ a: Double, _ b: Double) -> Double
@_silgen_name("$s6Shapes6mergedyAA4PairVSgSi_S2dtF")
func merged(_ flag: Int, _ a: Double, _ b: Double) -> Pair?
#endif

@frozen public struct Pair {
    public let first: Double
    public let second: Double

    public init(first: Double, second: Double) {
        self.first = first
        self.second = second
    }
}

print(fixedPair() as Any, negativeZero()?.0.bitPattern as Any)
for flag in [-1, 0, 1, 2] {
    for (a, b) in [(0.0, 0.0), (3.5, -12.25), (-7.75, 4.0)] {
        let p = makePair(flag, a, b)
        print(flip(flag, a, b) as Any)
        print(p?.first as Any, p?.second as Any, readPair(p))
        print(whole(flag, a, b), route(flag, a, b), readPair(either(flag, a, b)))
        print(shared(flag, a, b), readPair(merged(flag, a, b)))
        print(pass(p), readPair(forwarded(flag, a, b)))
    }
}
