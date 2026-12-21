import { snapshotBefore } from "../passes/DefinitionState.ts";
import { writableAttributes } from "../analysis/FunctionAttributes.ts";
import { recoverAnalysis } from "./RecoveredAnalysis.ts";
import { localVarFactFromR2 } from "../analysis/FunctionFacts.ts";
import type { Decompilation } from "../engine/Decompiler.ts";
import { recordFields } from "../codegen/CStructDeclarations.ts";
import {
  ConstantExpression,
  instructionExprs,
  memoryBitWidth,
  MemoryExpression,
  walkIRExpression,
} from "../ir/IR.ts";
import { isAddress } from "../r2/AddressRange.ts";
import { functionArchitecture } from "../analysis/FunctionArchitecture.ts";
import { typeShape } from "../types/CTypeParser.ts";

const identifier = /^[A-Za-z_]\w*$/;
const spelling = /^[A-Za-z_][\w ]*(?:\s*\*)*(?:\[\d+\])?$/;
const hex = (value: number) => "0x" + value.toString(16);

/** Replay is for a fresh analysis. Live export emits only missing facts. */
export function analysisCommands(
  result: Decompilation,
  mode: "replay" | "preview" | "apply",
): string[] {
  const { r2: host, ir: fn, ast, snapshots } = result;
  const replay = mode === "replay";
  if (!isAddress(fn.addr)) return [];
  const definitions = new Set<string>();
  const commands = new Set<string>();
  const conflict = (reason: string, addr: number) => {
    if (mode === "preview") {
      commands.add("# conflict at " + hex(addr) + ": " + reason);
    }
  };
  const refs = host.functionReferences(fn.addr);
  const reference = (from: number, to: number, call: boolean) => {
    if (!isAddress(to)) return;
    if (!replay && refs.some((r) => r.at === from && r.ref === to)) return;
    if (
      call &&
      refs.some((r) => r.at === from && r.type === "CALL" && r.ref !== to)
    ) return conflict("different call target", from);
    commands.add((call ? "axC " : "axd ") + hex(to) + " " + hex(from));
  };
  const arch = functionArchitecture(fn, host);
  const visited = new Set<string>();
  const links = host.getTypeLinks();
  const hints = host.getAnalysisHints();
  const info = host.getFunctionAt(fn.addr);
  const convention = ast.callingConvention?.name ?? fn.callingConvention?.name;
  const abi: string[] = [];
  if (info?.addr === fn.addr) {
    if (
      convention && convention !== "unknown" &&
      (replay || convention !== info.callconv) &&
      host.hasCallingConvention(convention)
    ) {
      if (!replay && info.callconv !== "unknown") {
        conflict("different calling convention", fn.addr);
      } else abi.push(`afc ${convention} @ ${hex(fn.addr)}`);
    }
    const flags = writableAttributes(
      ast.attributes.raw + fn.attributes.raw +
        (fn.summary?.doesNotReturn ? "N" : "") +
        (fn.summary?.forwardTarget ? "T" : ""),
    );
    const missing = [...flags].filter((letter) =>
      replay || !info.attributes?.raw.includes(letter)
    ).join("");
    if (missing) abi.push(`afia+ ${missing} @ ${hex(fn.addr)}`);
  }
  const recovered = recoverAnalysis(result, arch, conflict);
  for (const name of [...recovered.layouts.keys(), ...recovered.enums.keys()]) {
    define(name);
  }
  const locals = variableCommands(
    result,
    replay,
    define,
    conflict,
    recovered,
  );
  interface Storage {
    sites: Set<number>;
    bits?: number;
    declaration?: { name?: string; type: string };
  }
  const storage = new Map<number, Storage>();
  function at(addr: number) {
    let entry = storage.get(addr);
    if (!entry) storage.set(addr, entry = { sites: new Set() });
    return entry;
  }
  function define(type: string) {
    const name = typeShape(type)?.catalogBase.replace(/^enum /, "");
    if (!name || !identifier.test(name) || visited.has(name)) return;
    visited.add(name);
    const fields = recovered.layouts.get(name) ??
      (replay ? host.getStructLayouts().get(name) : undefined);
    if (fields?.length) {
      const tag = fields[0].union ? "union" : "struct";
      const declarations = recordFields(
        fields,
        host.getStructLayouts(),
        (child) => {
          define(child);
          return true;
        },
      );
      if (declarations) {
        definitions.add(
          `"td ${tag} ${name} { ${
            declarations.map((s) => s.trim()).join(" ")
          } };"`,
        );
      }
      return;
    }
    const members = recovered.enums.get(name) ??
      (replay ? host.getEnumsJson()?.[name] : undefined);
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
      if (inst.isCall() && inst.jump === undefined) {
        const operand = inst.opex?.operands?.[0];
        const reg = operand?.type === "reg" && typeof operand.value === "string"
          ? operand.value
          : undefined;
        const def = reg &&
          snapshotBefore(snapshots, inst)?.regs.get(
            arch.canonicalRegister(reg) ?? reg,
          );
        const target = def instanceof ConstantExpression
          ? Number(def.constant.value)
          : inst.callTargetAddr;
        if (
          target !== undefined && isAddress(target) &&
          host.getFunctionAt(target)?.addr === target
        ) reference(inst.addr, target, true);
      }
      const current = hints.get(inst.addr);
      const inferred = recovered.hints.get(inst.addr);
      const hint = inferred
        ? { ...inferred, ...inst.analysisHint }
        : inst.analysisHint ?? current;
      if (hint) {
        for (const key of ["enum", "ret", "stackframe"] as const) {
          if (
            current?.[key] !== undefined && hint[key] !== undefined &&
            (current[key] !== hint[key] ||
              inferred?.[key] !== undefined && current[key] !== inferred[key])
          ) conflict("different " + key + " hint", inst.addr);
        }
        const at = " @ " + hex(inst.addr);
        if (
          (replay || !current?.enum) && typeof hint.enum === "string" &&
          identifier.test(hint.enum) && isAddress(hint.nword ?? 0) &&
          (replay || recovered.enums.has(hint.enum) ||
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
        at(inst.ptr);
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
            const entry = at(mr.offset);
            entry.sites.add(inst.addr);
            const bits = memoryBitWidth(mr) ?? 0;
            entry.bits = (entry.bits ?? bits) === bits ? bits : 0;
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
              const old = entry.declaration;
              if (old && (old.name !== name || old.type !== type)) {
                entry.bits = 0;
              } else entry.declaration = { name, type };
            }
          },
        });
      }
    }
  }
  const ordered = [...storage].sort(([a], [b]) => a - b);
  let end = -1;
  for (
    const [i, [addr, { bits, sites, declaration: declared }]] of ordered
      .entries()
  ) {
    const object = host.getGlobalContaining(addr);
    const base = object?.addr ?? addr;
    const global = host.getGlobalAt(base);
    const linked = links.get(base);
    const dataRefs = () => sites.forEach((at) => reference(at, addr, false));
    if (object || linked) {
      dataRefs();
      if (
        declared &&
        (declared.type !== (global?.type ?? linked) ||
          global && declared.name && global.name !== declared.name)
      ) conflict("existing global declaration", addr);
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
    if (bits === undefined) continue;
    const overlap = addr < end;
    end = Math.max(end, addr + bits / 8);
    if (
      !bits || overlap || (ordered[i + 1]?.[0] ?? Infinity) < end ||
      host.getGlobalContaining(addr + bits / 8 - 1)
    ) {
      conflict("inconsistent storage", base);
      continue;
    }
    if (!declared && ![8, 16, 32, 64].includes(bits)) continue;
    if (declared && !declared.name) {
      dataRefs();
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
    dataRefs();
    const flag = host.getFlagAt(base);
    const type = declared?.type ?? `uint${bits}_t`;
    define(type);
    commands.add(
      flag?.name === symbol
        ? `tl ${type} = ${hex(base)}`
        : `avg ${type} ${symbol} @ ${hex(base)}`,
    );
  }
  return [...definitions, ...abi, ...locals, ...commands];
}

function variableCommands(
  { r2: host, ir: fn, ast }: Decompilation,
  replay: boolean,
  define: (type: string) => void,
  conflict: (reason: string, addr: number) => void,
  { arch, liveAt }: ReturnType<typeof recoverAnalysis>,
): string[] {
  const variables = [...host.getFunctionVars(fn.addr)];
  const facts = [...fn.localVarFacts];
  const added = new Set<string>();
  if (
    !ast.receiver && !ast.signature.indirectResultStorage &&
    !ast.hasCustomFrame && !fn.callsPreserveRegisters
  ) {
    for (const { name, type, storage: ref } of ast.signature.parameters) {
      if (
        !ref || !identifier.test(name) || !spelling.test(type.name) ||
        typeof ref === "string" && !arch.isRegister(ref)
      ) continue;
      const same = variables.find((v) =>
        typeof ref === "string"
          ? typeof v.ref === "string" && arch.sameRegister(ref, v.ref)
          : typeof v.ref === "object" &&
            arch.sameRegister(ref.base, v.ref?.base) &&
            ref.offset === v.ref?.offset
      );
      if (same) continue;
      if (variables.some((v) => v.name === name)) {
        conflict("argument storage differs for " + name, fn.addr);
        continue;
      }
      const variable = { name, type: type.name, kind: "arg", ref };
      const fact = localVarFactFromR2(variable, host.getNamedTypeSizes(), arch);
      if (!fact || fact.storage.kind === "unknown") continue;
      variables.push(variable);
      facts.push(fact);
      added.add(name);
    }
  }
  if (!facts.length) return [];
  const existing = host.getVariableAccesses(fn.addr);
  const commands = new Set<string>();
  const at = " @ " + hex(fn.addr);
  let indices: ReadonlyMap<string, number> | undefined;
  const bindings = new Map<string, { kind: string; index: number }>();
  const registers = new Map<string, string>();
  for (const { name, storage } of facts) {
    const variable = variables.find((v) => v.name === name);
    if (!variable || !identifier.test(name)) continue;
    const { ref, type } = variable;
    let kind: string, location: string, index: number | undefined;
    if (
      storage.kind === "register" && typeof ref === "string" &&
      ref === storage.register && identifier.test(ref)
    ) {
      registers.set(ref, name);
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
    if (replay || added.has(name)) {
      if (!type || !spelling.test(type)) continue;
      define(type);
      commands.add(`afv${kind} ${location} ${name} ${type}${at}`);
    }
    if (index !== undefined) bindings.set(name, { kind, index });
  }
  for (const block of fn.basicBlocks.values()) {
    for (const inst of block.instructions) {
      if (!isAddress(inst.addr)) continue;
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
      for (const operand of inst.opex?.operands ?? []) {
        const live = liveAt.get(inst.addr);
        if (live) {
          for (const reg of live) {
            const name = registers.get(reg);
            if (!name) continue;
            if (
              operand.type === "reg" && typeof operand.value === "string" &&
              arch.sameRegister(reg, operand.value)
            ) {
              if ((operand.rw ?? 0) & 1) emit(name, "reads");
              if (operand.rw === 3) emit(name, "writes");
            } else if (
              operand.type === "mem" && (arch.sameRegister(reg, operand.base) ||
                typeof operand.index === "string" &&
                  arch.sameRegister(reg, operand.index))
            ) emit(name, "reads");
          }
        }
        if (inst.opType === "lea") continue;
        if (
          operand.type !== "mem" || !operand.base ||
          operand.index !== undefined || operand.segment ||
          operand.writeback || !operand.rw || ![1, 2, 3].includes(operand.rw)
        ) continue;
        const matches = facts.filter(({ storage }) =>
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
