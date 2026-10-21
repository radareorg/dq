// New fixtures for ABI facts investigated through frida-swift-bridge.
// Build independently; do not rebuild the existing Swift fixtures.

@inline(never) public func unicodeLiteral() -> String {
    // The four-byte scalar crosses the first/second machine-word boundary.
    return "1234567🌍"
}

@inline(never) public func unicodeChoice(_ value: Int) -> String {
    return value == 0 ? "mañana" : "東京🌙"
}

@frozen public struct BridgePoint {
    public var x: Int32
    public var y: Int32
    public init(x: Int32, y: Int32) { self.x = x; self.y = y }
}

@inline(never) public func pointSum(_ point: BridgePoint) -> Int32 {
    return point.x &+ point.y
}

@inline(never) public func optionalIncrement(_ value: Int?) -> Int? {
    return value.map { $0 &+ 1 }
}

@inline(never) public func applyClosure(_ value: Int, _ transform: (Int) -> Int) -> Int {
    return transform(value)
}

public protocol BridgeNamed {
    var bridgeName: String { get }
}

public struct BridgeName: BridgeNamed {
    public var bridgeName: String
    public init(_ name: String) { bridgeName = name }
}

@inline(never) public func protocolName(_ value: any BridgeNamed) -> String {
    return value.bridgeName
}

// Kept as a distinct follow-up shape: tst/csel condition provenance currently
// does not combine both returned words, unlike the Int cmp/csel function.
@inline(never) public func unicodeBoolChoice(_ flag: Bool) -> String {
    return flag ? "mañana" : "東京🌙"
}

public struct BridgeBox<Value> {
    public var value: Value
    public var tag: UInt8
    public init(value: Value, tag: UInt8) { self.value = value; self.tag = tag }
}

@inline(never) public func optionalBox(_ value: BridgeBox<Int>?) -> Int {
    return value?.value ?? 0
}
