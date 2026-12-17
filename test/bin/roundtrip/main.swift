let input = Int(CommandLine.arguments[1])!
let flag = negative(input)
print(score(input), flag, greeting(flag), apply(input) { $0 &+ 1 })
