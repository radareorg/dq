@inline(never) public func dense(_ key: Int, _ value: Int) -> Int {
    switch key {
    case 0, 3: return f0(value)
    case 1: return f1(value)
    case 2: return f2(value)
    case 4: return f3(value)
    case 5: return f4(value)
    case 6: return f5(value)
    case 7: return f6(value)
    case 8: return f7(value)
    case 9: return f8(value)
    case 10: return f9(value)
    default: return -1
    }
}

@inline(never) public func sparse(_ key: Int, _ value: Int) -> Int {
    switch key {
    case 1, 200: return f0(value)
    case 5: return f1(value)
    case 40: return f2(value)
    case 128: return f3(value)
    case 1000: return f4(value)
    case 1024: return f5(value)
    case 1030: return f6(value)
    case 1100: return f7(value)
    case 2000: return f8(value)
    case 3000: return f9(value)
    default: return -1
    }
}

@inline(never) public func decide(_ mode: Mode, _ value: Int) -> Int {
    switch mode {
    case .start, .mirror: return f0(value)
    case .end: return f1(value)
    case .blue: return f2(value)
    case .green: return f3(value)
    case .red: return f4(value)
    case .extra: return f5(value)
    case .weekend: return f6(value)
    }
}

extension Mode {
    @inline(never) public func decide(_ value: Int) -> Int {
        switch self {
        case .start, .red: return f0(value)
        case .end: return f1(value)
        case .blue: return f2(value)
        case .green: return f3(value)
        case .mirror: return f4(value)
        case .extra: return f5(value)
        case .weekend: return f6(value)
        }
    }
}
