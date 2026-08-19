class Counter {
    var count: Int = 0
    var name: String
    init(name: String) { self.name = name }
    func increment(by n: Int) -> Int {
        count += n
        return count
    }
}

struct Point {
    var x: Int32
    var y: Int32
    func norm1() -> Int32 { return (x < 0 ? -x : x) + (y < 0 ? -y : y) }
}

func classify(_ v: Int) -> String {
    switch v {
    case 0: return "zero"
    case 1...9: return "small"
    default: return "big"
    }
}

func applyTwice(_ v: Int, _ f: (Int) -> Int) -> Int {
    return f(f(v))
}

let c = Counter(name: "main")
_ = c.increment(by: CommandLine.arguments.count)
let p = Point(x: -3, y: 4)
print(classify(c.count), p.norm1(), applyTwice(5) { $0 * 2 + 1 })
