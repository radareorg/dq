import {
  instructionExprs,
  type IRFunction,
  memoryBitWidth,
  MemoryExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { typeShape } from "../types/CTypeParser.ts";

const identifier = /^[A-Za-z_]\w*$/;
const spelling = /^[A-Za-z_][\w ]*(?:\s*\*)*(?:\[\d+\])?$/;
const hex = (value: number) => "0x" + value.toString(16);

/** Replay is for a fresh analysis. Live export emits only missing facts. */
export function analysisCommands(
  host: Radare2Client,
  fn: IRFunction,
  replay: boolean,
): string[] {
  if (!isAddress(fn.addr)) return [];
  const definitions = new Set<string>();
  const commands = new Set<string>();
  const visited = new Set<string>();
  const links = host.getTypeLinks();
  const hints = host.getAnalysisHints();
  const addresses = new Set<number>();
  const widths = new Map<number, Set<number>>();
  function define(type: string) {
    if (!replay) return;
    const name = typeShape(type)?.catalogBase.replace(/^enum /, "");
    if (!name || !identifier.test(name) || visited.has(name)) return;
    visited.add(name);
    const fields = host.getStructLayouts().get(name);
    if (fields?.length) {
      const tag = fields[0].union ? "union" : "struct";
      let offset = 0;
      const declarations = [];
      for (const field of fields) {
        if (
          !identifier.test(field.name) || !spelling.test(field.type) ||
          field.offset !== offset || !field.size ||
          host.parseCType(field.type)?.size !== field.size * 8
        ) return;
        define(field.type);
        declarations.push(
          field.type.replace(/(\[\d+\])?$/, " " + field.name + "$1") + ";",
        );
        if (!fields[0].union) offset += field.size;
      }
      definitions.add(`"td ${tag} ${name} { ${declarations.join(" ")} };"`);
      return;
    }
    const members = host.getEnumsJson()?.[name];
    if (!members || typeof members !== "object") return;
    const items = Object.entries(members);
    if (
      items.length &&
      items.every(([key, v]) => identifier.test(key) && Number.isSafeInteger(v))
    ) {
      definitions.add(
        `"td enum ${name} { ${
          items.map(([k, v]) => k + "=" + v).join(", ")
        } };"`,
      );
    }
  }

  for (const block of fn.basicBlocks.values()) {
    for (const inst of block.instructions) {
      if (!isAddress(inst.addr)) {
        continue;
      }
      const hint = hints.get(inst.addr);
      if (replay && hint) {
        const at = " @ " + hex(inst.addr);
        if (
          hint.enum && identifier.test(hint.enum) && isAddress(hint.nword ?? 0)
        ) {
          define(hint.enum);
          commands.add("ahie " + hint.enum + " " + (hint.nword ?? 0) + at);
        }
        if (Number.isSafeInteger(hint.ret)) {
          commands.add("ahr " + hint.ret + at);
        }
        if (
          hint.stackframe !== undefined && isAddress(hint.stackframe)
        ) commands.add("ahF " + hint.stackframe + at);
      }
      if (inst.ptr !== undefined && isAddress(inst.ptr)) {
        addresses.add(inst.ptr);
      }
      for (const effect of instructionExprs(inst)) {
        walkIRExpression(effect, {
          visitExpression(node) {
            if (!(node instanceof MemoryExpression)) return;
            const mr = node.memref;
            if (
              mr.base || mr.index || mr.hardwareRegister ||
              mr.addressMask !== undefined || !isAddress(mr.offset)
            ) return;
            addresses.add(mr.offset);
            const sizes = widths.get(mr.offset) ?? new Set<number>();
            sizes.add(memoryBitWidth(mr) ?? 0);
            widths.set(mr.offset, sizes);
          },
        });
      }
    }
  }
  for (const addr of addresses) {
    const object = host.getGlobalContaining(addr);
    const base = object?.addr ?? addr;
    const global = host.getGlobalAt(base);
    const linked = links.get(base);
    if (object || linked) {
      if (
        replay && global && identifier.test(global.name) &&
        spelling.test(global.type)
      ) {
        define(global.type);
        commands.add(`avg ${global.type} ${global.name} @ ${hex(base)}`);
      }
      if (
        replay && linked && spelling.test(linked) && linked !== global?.type
      ) {
        define(linked);
        commands.add(`tl ${linked} = ${hex(base)}`);
      }
      if (!replay && object && !global && linked && spelling.test(linked)) {
        const flag = host.getFlagAt(base);
        if (!flag || flag.addr !== undefined && flag.addr !== base) {
          commands.add(
            `avg ${linked} global_${base.toString(16)} @ ${hex(base)}`,
          );
        }
      }
      continue;
    }
    const sizes = widths.get(base);
    if (sizes?.size !== 1) continue;
    const [bits] = sizes;
    if (![8, 16, 32, 64].includes(bits)) continue;
    const symbol = host.writableObjectName(base, bits / 8)?.replace(
      /^(?:obj|sym)\./,
      "",
    );
    if (!symbol || !identifier.test(symbol)) continue;
    const flag = host.getFlagAt(base);
    const type = `uint${bits}_t`;
    commands.add(
      flag?.name === symbol
        ? `tl ${type} = ${hex(base)}`
        : `avg ${type} ${symbol} @ ${hex(base)}`,
    );
  }
  return [...definitions, ...commands];
}
