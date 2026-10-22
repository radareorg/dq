import { typeInfoFromCType } from "../types/CTypeParser.ts";
import {
  BinaryOpExpression,
  ConstantExpression,
  IRConstant,
  IRExpression,
  RegisterExpression,
  TypeInfo,
  UnaryOpExpression,
} from "../ir/IR.ts";
import { foldIntegerBinary, foldIntegerUnary } from "../ir/ConstantFolding.ts";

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

/** Resolve pure arithmetic without moving frozen machine-register reads in time. */
export function syscallConstant(
  expr: IRExpression,
  isZeroRegister: (name: string) => boolean,
): ConstantExpression | undefined {
  if (expr instanceof ConstantExpression) return expr;
  if (
    expr instanceof RegisterExpression && isZeroRegister(expr.register.name)
  ) return new ConstantExpression(new IRConstant(0, expr.register.size));
  if (expr instanceof BinaryOpExpression) {
    const left = syscallConstant(expr.left, isZeroRegister);
    if (!left) return undefined;
    const right = syscallConstant(expr.right, isZeroRegister);
    const value = right &&
      foldIntegerBinary(expr.op, left.constant, right.constant);
    return value ? new ConstantExpression(value) : undefined;
  }
  if (expr instanceof UnaryOpExpression) {
    const operand = syscallConstant(expr.operand, isZeroRegister);
    const value = operand && foldIntegerUnary(expr.op, operand.constant);
    return value ? new ConstantExpression(value) : undefined;
  }
  return undefined;
}
