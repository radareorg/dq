import { typeInfoFromCType } from "../types/CTypeParser.ts";
import { TypeInfo } from "../ir/IR.ts";

// Only prototypes with stable register-slot layouts are listed here. Database
// display formats (i/p/z/x) do not prove C widths, signedness or pointee types.
const PARAMETERS: Record<string, readonly string[]> = {
  exit: ["int"],
  exit_group: ["int"],
  socket: ["int", "int", "int"],
  connect: ["int", "const struct sockaddr *", "int"],
  bind: ["int", "const struct sockaddr *", "int"],
  listen: ["int", "int"],
  accept: ["int", "struct sockaddr *", "int *"],
  accept4: ["int", "struct sockaddr *", "int *", "int"],
  execve: ["const char *", "const char **", "const char **"],
  close: ["unsigned int"],
  dup2: ["unsigned int", "unsigned int"],
};

// Linux include/uapi/linux/net.h selectors and net/socket.c argument counts.
const SOCKETCALLS: readonly (readonly [string, number])[] = [
  ["socket", 3],
  ["bind", 3],
  ["connect", 3],
  ["listen", 2],
  ["accept", 3],
  ["getsockname", 3],
  ["getpeername", 3],
  ["socketpair", 4],
  ["send", 4],
  ["recv", 4],
  ["sendto", 6],
  ["recvfrom", 6],
  ["shutdown", 2],
  ["setsockopt", 5],
  ["getsockopt", 5],
  ["sendmsg", 3],
  ["recvmsg", 3],
  ["accept4", 4],
  ["recvmmsg", 5],
  ["sendmmsg", 4],
];

export function linuxSocketcall(
  selector: number,
): readonly [string, number] | undefined {
  return Number.isInteger(selector) && selector >= 1
    ? SOCKETCALLS[selector - 1]
    : undefined;
}

export function linuxSyscallParameterTypes(
  name: string,
  count: number,
  bits: number,
): TypeInfo[] | undefined {
  const parameters = Object.prototype.hasOwnProperty.call(PARAMETERS, name)
    ? PARAMETERS[name]
    : undefined;
  if (parameters?.length !== count) return undefined;
  return parameters.map((name) => {
    const type = typeInfoFromCType(name)!;
    if (type.isPointer) type.size = bits;
    return type;
  });
}
