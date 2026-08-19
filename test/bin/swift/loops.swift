import Foundation

func sumRange(_ n: Int) -> Int {
    var total = 0
    for i in 0..<n {
        total += i
    }
    return total
}

func sumArray(_ values: [Int]) -> Int {
    var total = 0
    for v in values where v > 0 {
        total += v
    }
    return total
}

func wordLengths(_ words: [String]) -> [String: Int] {
    var map: [String: Int] = [:]
    for w in words {
        map[w] = w.count
    }
    return map
}

func chained(_ s: String) -> Int {
    return s.uppercased().trimmingCharacters(in: .whitespaces).count
}

func guarded(_ v: Int?) -> Int {
    guard let v, v > 0 else { return -1 }
    return v * 2
}

let args = CommandLine.arguments
print(sumRange(args.count), sumArray([1, -2, 3]),
      wordLengths(args)["a"] ?? 0, chained(args[0]), guarded(args.count))
