import { TypeInfo } from "../ir/IR.ts";

export interface SwiftCallableSignature {
  abi: "swift-thick";
  parameterTypes: TypeInfo[];
  resultType: TypeInfo;
}

export interface SwiftCallableType extends TypeInfo {
  callable: SwiftCallableSignature;
}

/**
 * Decode the synchronous, unowned scalar implementation-function types emitted
 * in Swift DWARF. Ownership, throwing/async, generics and unmodelled types stay
 * opaque. This is type evidence, not inference from an indirect instruction.
 */
export function swiftCallableType(
  name: string | undefined,
  pointerBits = 64,
): SwiftCallableType | undefined {
  if (pointerBits !== 32 && pointerBits !== 64) return undefined;
  const clean = name?.trim().replace(/^const\s+|\s+const$/g, "");
  const match = clean?.match(/^_?\$s(.*)Ig(y*)(d?)_D$/);
  if (!match) return undefined;
  const scalar = (token: string): TypeInfo | undefined => {
    const scalars: Record<string, [string, number]> = {
      Si: ["Int", pointerBits],
      Su: ["UInt", pointerBits],
      Sb: ["Bool", 8],
      Sd: ["Double", 64],
      Sf: ["Float", 32],
      SS: ["String", 128],
    };
    const type = scalars[token];
    return type ? new TypeInfo(type[0], type[1]) : undefined;
  };
  const types: TypeInfo[] = [];
  let tail = match[1];
  while (tail) {
    const token = tail.match(/^S(\d*)([iubdfS])/);
    if (!token) return undefined;
    const count = token[1] ? Number(token[1]) : 1;
    if (!Number.isSafeInteger(count) || count < 1 || count > 16) {
      return undefined;
    }
    const type = scalar(`S${token[2]}`);
    if (!type) return undefined;
    types.push(...Array.from({ length: count }, () => type));
    tail = tail.slice(token[0].length);
  }
  const count = match[2].length;
  if (types.length !== count + (match[3] ? 1 : 0)) return undefined;
  const resultType = match[3] ? types.pop()! : new TypeInfo("Void", 0);
  const type = new TypeInfo(
    `(${
      types.map((parameter) => parameter.name).join(", ")
    }) -> ${resultType.name}`,
    pointerBits * 2,
  ) as SwiftCallableType;
  type.callable = { abi: "swift-thick", parameterTypes: types, resultType };
  return type;
}
