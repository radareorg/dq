import type { CodeGenerator } from "./codegen.ts";
import type { AstNode, FunctionNode } from "../ast/HighLevelAST.ts";

/** Expanded bodies retain their own instruction addresses. */
export function isFunctionAddress(fn: FunctionNode, addr: number): boolean {
  return [fn.addrRange, ...fn.inlineOrigins ?? []].some(([start, end]) =>
    addr >= start && addr < end
  );
}

/** Carry statement origins through nested rendering without guessing from text. */
export function generateLocatedFunction(
  generator: CodeGenerator,
  fn: FunctionNode,
): { code: string; addrs: Array<number | undefined> } {
  const own = Object.getOwnPropertyDescriptor(generator, "generateStatement");
  const render = generator.generateStatement;
  generator.generateStatement = function (
    node: AstNode,
    level: number,
  ): string {
    const text = render.call(this, node, level);
    const address = node.addrRange?.[0];
    return text && Number.isSafeInteger(address) && address >= 0
      ? `\x01${address.toString(16)}\x02${text}`
      : text;
  };
  let tagged: string;
  try {
    tagged = generator.generateFunction(fn);
  } finally {
    if (own) Object.defineProperty(generator, "generateStatement", own);
    else delete (generator as any).generateStatement;
  }
  const [start] = fn.addrRange;
  const lines = tagged.replace(/\n$/, "").split("\n");
  let sawStatement = false;
  const addrs = lines.map((line, index) => {
    const tags = [...line.matchAll(/\x01([0-9a-f]+)\x02/g)];
    if (tags.length) {
      sawStatement = true;
      const address = parseInt(tags.at(-1)![1], 16);
      return isFunctionAddress(fn, address) ? address : undefined;
    }
    return !sawStatement || index === lines.length - 1 ? start : undefined;
  });
  return {
    code:
      lines.map((line) => line.replace(/\x01[0-9a-f]+\x02/g, "")).join("\n") +
      "\n",
    addrs,
  };
}
