import Darwin

@inline(never)
func checkPassword(_ password: String) -> Bool {
    let target: [UInt8] = [0x30, 0x71, 0x37, 0x32, 0x2f, 0x21, 0x3c, 0x68]
    let bytes = Array(password.utf8)
    guard bytes.count == target.count else { return false }

    for i in target.indices {
        let key = UInt8(0x42 + i)
        if bytes[i] ^ key != target[i] { return false }
    }
    return true
}

let password: String
switch CommandLine.arguments.count {
case 1:
    print("Password: ", terminator: "")
    fflush(nil)
    password = readLine() ?? ""
case 2:
    password = CommandLine.arguments[1]
default:
    print("Usage: crackme [password]")
    exit(2)
}

guard checkPassword(password) else {
    print("Invalid Password!")
    exit(1)
}
print("Password OK :)")
