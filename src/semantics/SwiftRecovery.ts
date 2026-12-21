import type { Snapshot } from "../passes/DefinitionState.ts";
import type { MultiRegisterReturnSemantics } from "../analysis/Structurer.ts";
import type { FunctionNode } from "../ast/HighLevelAST.ts";
import type { IRFunction } from "../ir/IR.ts";
import type { ArchModel } from "../arch/ArchUtils.ts";
import type { Radare2Client } from "../r2/Radare2Client.ts";
import { type PipelineHooks, rewrites } from "../engine/Hooks.ts";
import {
  combineSwiftSmallStringReturn,
  swiftABIReturnWordCount,
  swiftIndirectResultRegister,
} from "./SwiftABI.ts";
import {
  recoverSwiftDirectParameter,
  recoverSwiftOptionalResult,
  recoverSwiftParameters,
  reuseSwiftBranchCalls,
} from "./SwiftValues.ts";
import {
  recoverSwiftInitializer,
  recoverSwiftReceiver,
} from "./SwiftLayout.ts";
import { recoverSwiftBools } from "./SwiftBool.ts";
import { recoverSwiftCollections } from "./SwiftCollections.ts";
import { recoverSwiftObjCForwarder } from "./SwiftObjCForwarder.ts";
import {
  recoverSwiftSuperCall,
  recoverSwiftVTableCall,
} from "./SwiftVTable.ts";
import { recoverSwiftSuperInitializer } from "./SwiftInterop.ts";
import { recoverSwiftLiteralPrint } from "./SwiftPrint.ts";
import { recoverSwiftIndirectResult } from "./SwiftIndirectResult.ts";
import { swiftDirectValue } from "./SwiftDirect.ts";
import {
  bindSwiftTailOverloads,
  recoverSwiftDirectCalls,
} from "./SwiftDirectCalls.ts";
import { DisassemblyParser } from "../analysis/DisassemblyParser.ts";
import { recoverSwiftDirectResult } from "./SwiftDirectResults.ts";
import { recoverSwiftGetterPairs } from "./SwiftGetters.ts";
import {
  recoverSwiftSlotGetter,
  recoverSwiftWitnessGetter,
} from "./SwiftWitnessGetter.ts";
import { recoverSwiftEnums } from "./SwiftEnums.ts";
import { recoverSwiftEnumSwitch } from "./SwiftEnumSwitch.ts";
import { recoverSwiftErrors } from "./SwiftErrors.ts";
import { recoverSwiftAsyncReturn } from "./SwiftAsync.ts";
import { recoverSwiftPayloadSwitch } from "./SwiftPayloadSwitch.ts";
import { recoverSwiftStringSwitch } from "./SwiftStringSwitch.ts";
import { swiftSymbolInfo } from "./SwiftDemangler.ts";
import { TypeInfo } from "../ir/IR.ts";

export const swiftStringReturn: MultiRegisterReturnSemantics = {
  wordCount: (type, bits) =>
    type.name === "String" ? swiftABIReturnWordCount(type, bits) : undefined,
  combine: combineSwiftSmallStringReturn,
};

/** Preserve evidence before structuring, then apply it to the same function
 * on either side of the AST hook and type propagation. */
export function prepareSwiftRecovery(
  irFn: IRFunction,
  r2Client: Radare2Client,
  arch: ArchModel,
  complete: boolean,
  hooks?: PipelineHooks,
  snapshots?: ReadonlyMap<number, Snapshot>,
) {
  const resultRegister = swiftIndirectResultRegister(arch);
  const swiftArm64 = resultRegister === "x8" && arch.stackSlotSize() === 8 &&
    r2Client.getByteOrder?.() !== "big";
  const untouched = complete && !rewrites(hooks, "ast") &&
    !rewrites(hooks, "ir");
  const pendingErrors = new Set<number>();
  const continuations = new Set<number>();
  for (const block of irFn.basicBlocks.values()) {
    if ((irFn.isAsync || irFn.swiftResume) && !block.successors.size) {
      const last = block.instructions.at(-1);
      if (
        last && /^(?:b|br|braa|brab|braaz|brabz)$/.test(last.mnemonic ?? "")
      ) continuations.add(last.addr);
    }
    for (const inst of block.instructions) {
      if (inst.swiftErrorResult) pendingErrors.add(inst.addr);
    }
  }
  const swift =
    resultRegister && !irFn.sharedSwiftMethod && !irFn.swiftResume &&
      r2Client.getFunctionSignature?.(irFn.addr)?.reflowExactSignature !== true
      ? swiftSymbolInfo(r2Client.getMangledName?.(irFn.addr))
      : undefined;
  const swiftFacts = swift ? r2Client.getClassFacts?.() ?? [] : [];
  const unique = swift &&
    (r2Client.getMangledNames?.(irFn.addr)?.length ?? 0) <= 1;
  const initializer = unique &&
    recoverSwiftInitializer(irFn, swift, swiftFacts);
  const direct = unique && r2Client.getByteOrder?.() !== "big" &&
    swift.kind === "function" && !swift.wrappers.length &&
    !swift.isAsync && !swift.throws;
  const layout = direct && swift.result
    ? swiftDirectValue(
      swift.result,
      swift.path[0],
      swiftFacts,
      irFn.callingConvention,
    )
    : undefined;
  const directResult = direct && (
    (layout &&
      recoverSwiftDirectResult(
        irFn,
        swift,
        layout,
        swiftArm64
          ? (addr) => {
            const parser = new DisassemblyParser(arch);
            return (r2Client.getOpsAt?.(addr, 24) ?? []).map((op) =>
              parser.parseOp(op)
            );
          }
          : undefined,
      )) ||
    recoverSwiftDirectCalls(irFn, swift, r2Client, swiftFacts, layout)
  );
  const optionalResult = !directResult && swift &&
    recoverSwiftOptionalResult(
      irFn,
      swift,
      swiftArm64 && untouched ? snapshots : undefined,
    );
  if (resultRegister) {
    for (const block of irFn.basicBlocks.values()) {
      recoverSwiftGetterPairs(
        block,
        (addr) => r2Client.getMangledName?.(addr),
        (slot) => r2Client.getRelocNameAt?.(slot),
      );
    }
  }
  // Capture the original tag comparisons before structuring introduces
  // temporaries for flags whose operands are overwritten before a select.
  const applyPayload = direct && resultRegister === "x8" && complete &&
    !rewrites(hooks, "ast") &&
    recoverSwiftPayloadSwitch(irFn, swift, r2Client, swiftFacts);
  const applyStrings = swift && swiftArm64 && untouched &&
    recoverSwiftStringSwitch(irFn, swift, r2Client, swiftFacts);
  const applyErrors = pendingErrors.size && swift && swiftArm64 && untouched &&
    recoverSwiftErrors(irFn, swift, swiftFacts, r2Client);

  let collections = false;
  function afterStructure(astFn: FunctionNode) {
    collections = swiftArm64 && recoverSwiftCollections(astFn, irFn, r2Client);
  }
  function afterTypes(astFn: FunctionNode) {
    reuseSwiftBranchCalls(astFn.body);
    if (direct && swiftArm64 && untouched) {
      bindSwiftTailOverloads(astFn.body, irFn, swift, r2Client);
    }
    if (swiftArm64 && !collections) {
      recoverSwiftLiteralPrint(astFn, irFn, r2Client);
    }
    const forwarder = swiftArm64 && untouched &&
      recoverSwiftObjCForwarder(astFn, irFn, r2Client);
    const slotGetter = !forwarder && swiftArm64 && untouched &&
      recoverSwiftSlotGetter(astFn, irFn, r2Client);
    const getter = !slotGetter && !forwarder && swiftArm64 &&
      recoverSwiftWitnessGetter(astFn, irFn, r2Client);
    if (getter) {
      astFn.signature.indirectResultStorage = resultRegister;
    } else if (applyStrings && swiftArm64) {
      applyStrings(astFn);
    } else if (applyPayload && swiftArm64) {
      applyPayload(astFn);
    } else if (swift && !forwarder) {
      const param = direct && !swift.owner && swift.params.length === 1
        ? swiftDirectValue(swift.params[0], swift.path[0], swiftFacts)
        : undefined;
      const forwarded = directResult &&
        irFn.entryBlock?.instructions[0]?.forwardsEntryArguments;
      if (!param || !recoverSwiftDirectParameter(astFn, param, forwarded)) {
        recoverSwiftParameters(astFn, swift);
      }
      recoverSwiftIndirectResult(astFn, swift.result, resultRegister!);
      recoverSwiftReceiver(astFn, swift, swiftFacts);
      if (direct && swiftArm64 && untouched) {
        if (swift.owner) {
          recoverSwiftSuperCall(astFn, irFn, swift, swiftFacts, r2Client);
        } else {
          recoverSwiftVTableCall(astFn, irFn, swift, swiftFacts, r2Client);
        }
      }
      if (
        swiftArm64 && swift.kind === "init" && untouched &&
        r2Client.getMangledNames?.(irFn.addr)?.length === 1
      ) {
        recoverSwiftSuperInitializer(astFn, swift);
      }
      if (!direct || !recoverSwiftEnumSwitch(astFn, swift, swiftFacts)) {
        recoverSwiftEnums(astFn, swift, swiftFacts);
      }
      recoverSwiftBools(astFn, swiftFacts);
      if (swiftArm64 && applyErrors) applyErrors(astFn);
      if (
        continuations.size && swiftArm64 && untouched &&
        recoverSwiftAsyncReturn(astFn, irFn, swift)
      ) continuations.clear();
      if (initializer) {
        astFn.signature.returnType = new TypeInfo(swift.result!, 0);
      }
      if (directResult && layout) {
        astFn.signature.returnType = new TypeInfo(
          layout.type,
          layout.fields.length * 64 + (layout.tag ? 8 : 0),
        );
      }
      if (optionalResult) {
        astFn.signature.returnType = new TypeInfo(swift.result!, 72);
      }
    } else if (!slotGetter && astFn.swiftWitnesses?.length) {
      // A requirement can establish Bool even when the implementation has
      // no symbol. It cannot supply the receiver layout or lowered parameters.
      recoverSwiftBools(astFn, swiftFacts);
    }
  }
  return { afterStructure, afterTypes, pendingErrors, continuations };
}
