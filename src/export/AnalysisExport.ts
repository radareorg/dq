import {
  instructionExprs,
  type IRFunction,
  memoryBitWidth,
  MemoryExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { functionArchitecture } from "../analysis/FunctionArchitecture.ts";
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
  const locals = variableCommands(host, fn, replay, define);
  const addresses = new Set<number>();
  const declarations = new Map<
    number,
    { name?: string; type: string } | null
  >();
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
      const current = hints.get(inst.addr);
      const hint = inst.analysisHint ?? current;
      if (hint) {
        const at = " @ " + hex(inst.addr);
        if (
          (replay || !current?.enum) && typeof hint.enum === "string" &&
          identifier.test(hint.enum) && isAddress(hint.nword ?? 0) &&
          (replay ||
            Object.prototype.hasOwnProperty.call(
              host.getEnumsJson() ?? {},
              hint.enum,
            ))
        ) {
          define(hint.enum);
          commands.add("ahie " + hint.enum + " " + (hint.nword ?? 0) + at);
        }
        if (
          (replay || current?.ret === undefined) &&
          Number.isSafeInteger(hint.ret)
        ) {
          commands.add("ahr " + hint.ret + at);
        }
        if (
          (replay || current?.stackframe === undefined) &&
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
            const bits = memoryBitWidth(mr) ?? 0;
            sizes.add(bits);
            const name = mr.symbol;
            const type = mr.typeInfo?.name;
            if (
              typeof type === "string" && spelling.test(type) &&
              (name
                ? typeof name === "string" && identifier.test(name)
                : host.getStructLayouts().has(
                  typeShape(type)?.catalogBase ?? "",
                )) &&
              bits &&
              mr.typeInfo?.size === bits && host.parseCType(type)?.size === bits
            ) {
              const old = declarations.get(mr.offset);
              declarations.set(
                mr.offset,
                old === undefined || old?.name === name && old?.type === type
                  ? { name, type }
                  : null,
              );
            }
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
    const declared = declarations.get(base);
    if (declared === null || !declared && ![8, 16, 32, 64].includes(bits)) {
      continue;
    }
    if (declared && !declared.name) {
      define(declared.type);
      commands.add(`tl ${declared.type} = ${hex(base)}`);
      continue;
    }
    const symbol = declared?.name ??
      host.writableObjectName(base, bits / 8)?.replace(
        /^(?:obj|sym)\./,
        "",
      );
    if (!symbol || !identifier.test(symbol)) continue;
    const flag = host.getFlagAt(base);
    const type = declared?.type ?? `uint${bits}_t`;
    define(type);
    commands.add(
      flag?.name === symbol
        ? `tl ${type} = ${hex(base)}`
        : `avg ${type} ${symbol} @ ${hex(base)}`,
    );
  }
  return [...definitions, ...locals, ...commands];
}

function variableCommands(
  host: Radare2Client,
  fn: IRFunction,
  replay: boolean,
  define: (type: string) => void,
): string[] {
  if (!fn.localVarFacts.length) return [];
  const arch = functionArchitecture(fn, host);
  const variables = host.getFunctionVars(fn.addr);
  const existing = host.getVariableAccesses(fn.addr);
  const commands = new Set<string>();
  const at = " @ " + hex(fn.addr);
  let indices: ReadonlyMap<string, number> | undefined;
  const bindings = new Map<string, { kind: string; index: number }>();
  for (const { name, storage } of fn.localVarFacts) {
    const variable = variables.find((v) => v.name === name);
    if (!variable || !identifier.test(name)) continue;
    const { ref, type } = variable;
    let kind: string, location: string, index: number | undefined;
    if (
      storage.kind === "register" && typeof ref === "string" &&
      ref === storage.register && identifier.test(ref)
    ) {
      kind = "r";
      location = ref;
      indices ??= host.registerIndices();
      index = indices.get(ref);
    } else if (
      storage.kind === "stack" && typeof ref === "object" &&
      ref?.offset === storage.offset &&
      ref.base && arch.sameRegister(ref.base, storage.base) &&
      Number.isSafeInteger(storage.offset)
    ) {
      kind = storage.baseRole === "frame" ? "b" : "s";
      location = String(storage.offset);
      index = storage.offset;
    } else continue;
    if (replay) {
      if (!type || !spelling.test(type)) continue;
      define(type);
      commands.add(`afv${kind} ${location} ${name} ${type}${at}`);
    }
    if (index !== undefined) bindings.set(name, { kind, index });
  }
  for (const block of fn.basicBlocks.values()) {
    for (const inst of block.instructions) {
      if (!isAddress(inst.addr)) {
        continue;
      }
      const prior = existing.get(inst.addr);
      const emit = (name: string, mode: "reads" | "writes") => {
        const binding = bindings.get(name);
        if (!binding || !replay && prior?.[mode].includes(name)) return;
        const { kind, index: idx } = binding;
        commands.add(
          `afv${kind}${mode === "reads" ? "g" : "s"} ${idx} ${
            hex(inst.addr)
          }${at}`,
        );
      };
      for (const mode of ["reads", "writes"] as const) {
        for (const name of inst.variableAccess?.[mode] ?? prior?.[mode] ?? []) {
          emit(name, mode);
        }
      }
      // Only the decoded instruction proves a site. Optimized expressions may
      // have moved a read or removed a store.
      if (inst.opType === "lea") continue;
      for (const operand of inst.opex?.operands ?? []) {
        if (
          operand.type !== "mem" || !operand.base ||
          operand.index !== undefined || operand.segment ||
          operand.writeback || !operand.rw || ![1, 2, 3].includes(operand.rw)
        ) continue;
        const matches = fn.localVarFacts.filter(({ storage }) =>
          storage.kind === "stack" &&
          arch.sameRegister(storage.base, operand.base) &&
          storage.offset === (operand.disp ?? 0) &&
          storage.width === Number(operand.size) * 8
        );
        if (matches.length !== 1) continue;
        if (operand.rw & 1) emit(matches[0].name, "reads");
        if (operand.rw & 2) emit(matches[0].name, "writes");
      }
    }
  }
  return [...commands];
}
