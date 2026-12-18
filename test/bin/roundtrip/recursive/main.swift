@frozen public indirect enum Tree {
    case leaf(Int)
    case difference(Tree, Tree)
    case scaled(Int, Tree)
}
@frozen public enum Expr {
    case leaf(Int)
    indirect case difference(Expr, Expr)
    indirect case scaled(Int, Expr)
}
@frozen public enum Mixed { case number(Int), pair(Int, Int), empty, done, failed }
@frozen public enum Single { case number(Int), empty, done, failed }
@frozen public indirect enum Calc { case leaf(Int), minus(Calc, Calc) }
@frozen public indirect enum Node { case leaf(Int), triple(Node, Node, Node) }
@frozen public enum Term {
    case leaf(Int)
    indirect case minus(Term, Term)
}
@frozen public indirect enum Multi {
    case leaf(Int)
    case minus(Multi, Multi)
    case times(Multi, Int)
    case plus(Multi, Multi)
}

var calls = [Int]()
@inline(never) public func observe(_ x: Int) -> Int {
    calls.append(contentsOf: [1, x])
    return x &+ 7
}
@inline(never) public func subtract(_ x: Int, _ y: Int) -> Int {
    calls.append(contentsOf: [2, x, y])
    return x &- y
}
@inline(never) public func multiply(_ x: Int, _ y: Int) -> Int {
    calls.append(contentsOf: [3, x, y])
    return x &* y
}
@inline(never) public func idle() -> Int { calls.append(4); return 33 }
@inline(never) public func combine(_ a: Int, _ b: Int, _ c: Int) -> Int {
    return (a &- b) &* c
}
@inline(never) public func finished() -> Int { calls.append(5); return 91 }
@inline(never) public func failure() -> Int { calls.append(6); return -1 }

for x in [Int.min, -2, -1, 0, 1, 2, Int.max] {
    let y = x &+ 23
    let tree = Tree.difference(.leaf(x), .scaled(-3, .leaf(y)))
    let expr = Expr.difference(.leaf(x), .scaled(-3, .leaf(y)))
    calls.removeAll()
    for t in [tree, .scaled(x, .scaled(y, tree)), .difference(tree, .leaf(y))] {
        print(evaluate(t), logged(t), visit(t))
    }
    print(solve(expr), solve(.scaled(x, .scaled(y, expr))), solve(.difference(expr, .leaf(y))))
    print(total(.minus(.leaf(x), .minus(.leaf(y), .leaf(x)))))
    let node = Node.triple(.leaf(x), .leaf(y), .leaf(-3))
    print(fold(node), fold(.triple(node, .leaf(4), node)))
    print(diff(.minus(.leaf(y), .minus(.leaf(x), .leaf(y)))))
    let m = Multi.times(.minus(.leaf(y), .leaf(x)), x)
    print(sumOf(.plus(.leaf(x), m)), sumOf(.minus(m, .leaf(y))))
    for m in [Mixed.number(x), .pair(x, y), .pair(y, x), .empty, .done, .failed] {
        print(valueOf(m), mixed(m))
    }
    print(single(.number(x)), single(.empty), single(.done), single(.failed))
    print(calls)
}
