// test/r2export-test.ts
// The r2 exporter must emit a valid C signature to `afs`: Swift entity names
// carry dots and Swift/display type names (Void/String/int128_t) are not C
// types, both of which made r2's type parser warn.

import { R2Exporter } from "../src/export/r2export.ts";
import {
  BlockNode,
  FunctionNode,
  VariableDeclNode,
} from "../src/ast/HighLevelAST.ts";
import { TypeInfo } from "../src/ir/IR.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Logger } from "../src/utils/Logger.ts";
import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";

Logger.setLevel("error");

function assert(name: string, ok: boolean): void {
  if (!ok) throw new Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

const cmds: string[] = [];
const r2: any = {
  cmd(c: string): string {
    cmds.push(c);
    return c.startsWith("afvj") ? "{}" : "";
  },
};

const fn = new FunctionNode(
  [0x100001b34, 0x100001c94],
  "PasswordCheck.ContentView.body.closure00",
  {
    name: "PasswordCheck.ContentView.body.closure00",
    returnType: { name: "Void" } as any,
    parameters: [
      { name: "arg1", type: { name: "int64_t" } as any },
      { name: "s", type: { name: "String" } as any },
      { name: "flag", type: { name: "Bool" } as any },
      { name: "buf", type: { name: "int128_t" } as any },
    ],
  } as any,
  new BlockNode([0x100001b34, 0x100001c94], []),
);

new R2Exporter(r2).exportFunction(fn);
const countBeforeTuple = cmds.length;
const bridge = new FunctionNode(fn.addrRange, "objc_fold", {
  ...fn.signature,
  parameters: [
    { name: "receiver", storage: "x0", type: new TypeInfo("Cases.Meter", 0) },
    { name: "arg1", storage: "x2", type: new TypeInfo("Int", 0) },
  ],
}, new BlockNode(fn.addrRange));
bridge.objcBridgeSelector = "fold:";
new R2Exporter(r2).exportFunction(bridge);
assert(
  "a Swift bridge keeps the hidden selector slot in r2",
  cmds.length === countBeforeTuple,
);
new R2Exporter(r2).exportFunction(
  new FunctionNode(fn.addrRange, "sharedGetter", {
    ...fn.signature,
    indirectResultStorage: "x8",
    returnType: new TypeInfo("UUID", 0),
    parameters: [{
      name: "value",
      storage: "x20",
      type: new TypeInfo("UnsafePointer<UUID>", 64),
    }],
  }, new BlockNode(fn.addrRange)),
);
assert(
  "an indirect Swift return cannot replace the machine signature of a forwarding target",
  cmds.length === countBeforeTuple,
);
for (const attributes of ["K", "Q"]) {
  const custom = new FunctionNode(
    fn.addrRange,
    "custom",
    fn.signature,
    new BlockNode(fn.addrRange),
  );
  custom.attributes = functionAttributes(attributes);
  new R2Exporter(r2).exportFunction(custom);
}
assert(
  "custom machine frames are not overwritten by inferred C signatures",
  cmds.length === countBeforeTuple,
);
new R2Exporter(r2).exportFunction(
  new FunctionNode(fn.addrRange, "go.pair", {
    ...fn.signature,
    returnTypes: [TypeInfo.integer(64) as any, TypeInfo.integer(64) as any],
  }, new BlockNode(fn.addrRange)),
);
assert(
  "source multiple results are not exported as an incomplete C prototype",
  cmds.length === countBeforeTuple,
);
const afs = cmds.find((c) => c.startsWith("afs ")) ?? "";
const afn = cmds.find((c) => c.startsWith("afn ")) ?? "";

assert("afs command was emitted", afs.length > 0);
assert(
  "signature address is a seek modifier, never part of the C return type",
  /^afs void /.test(afs) && afs.endsWith(" @ 0x100001b34"),
);
assert(
  "afn renames to a C identifier (dots break r2's func.<name> type keys)",
  afn.includes("PasswordCheck_ContentView_body_closure00") &&
    !afn.includes("PasswordCheck.ContentView"),
);
assert(
  "dotted Swift name is sanitized to a C identifier",
  afs.includes("PasswordCheck_ContentView_body_closure00") &&
    !afs.includes("PasswordCheck.ContentView"),
);
assert("Void return maps to C void", /\bvoid\s+PasswordCheck/.test(afs));
assert("String param maps to char *", afs.includes("char * s"));
assert("Bool param maps to bool", afs.includes("bool flag"));
assert("int64_t passes through", afs.includes("int64_t arg1"));
assert(
  "non-C int128_t becomes void *",
  afs.includes("void * buf"),
);

const hostCommands: string[] = [];
const state = {
  name: "old",
  signature: { ret: "void", args: [] as { name: string; type: string }[] },
  variableType: "int32_t",
  comment: "",
  failWrite: false,
  occupiedName: "",
};
const host = {
  cmd(command: string): string {
    hostCommands.push(command);
    if (command.startsWith("afij ") && !command.startsWith("afij @ ")) {
      const name = command.slice(5);
      // Unknown names can still return the function containing address zero.
      return JSON.stringify([
        { addr: 0, name: "function_at_zero", size: 4 },
        ...(name === state.occupiedName
          ? [{ addr: 0x2000, name, size: 4 }]
          : []),
        ...(name === state.name ? [{ addr: 0x1000, name, size: 4 }] : []),
      ]);
    }
    if (command === "ij") return '{"bin":{"lang":""}}';
    if (command === "drpj") return '{"reg_info":[]}';
    if (command === "isj") return '[{"name":"_$sOriginal","vaddr":4096}]';
    if (command.startsWith("afij @ ")) {
      const address = Number(command.split("@ ")[1]);
      return JSON.stringify(
        address === 0x1000
          ? [{ addr: address, name: state.name, size: 4 }]
          : address === 0x2000 && state.occupiedName
          ? [{ addr: address, name: state.occupiedName, size: 4 }]
          : [],
      );
    }
    if (command.startsWith("afsj @ ")) {
      return JSON.stringify({ name: state.name, ...state.signature });
    }
    if (command.startsWith("afvj @ ")) {
      return JSON.stringify({
        bp: [{ name: "value", type: state.variableType }],
      });
    }
    if (command === "CCj") {
      return JSON.stringify(
        state.comment ? [{ addr: 0x1000, comment: state.comment }] : [],
      );
    }
    if (command === "CC. @ 0x1000") {
      return state.comment ? state.comment + "\n" : "";
    }
    if (command.startsWith("fdj @ ")) {
      return JSON.stringify({ addr: 0x1000, name: state.name });
    }
    if (command === "tfj") {
      return JSON.stringify([
        { name: state.name, ...state.signature },
        { name: "unrelated", ret: "bool", args: [] },
      ]);
    }
    let changed = false;
    if (command.startsWith("afn ")) {
      state.name = command.split(" ")[1];
      changed = true;
    } else if (command.startsWith("afs ")) {
      const match = command.match(/^afs (.+) (\w+)\((.*)\) @ 0x1000$/);
      if (!match) throw Error(`invalid signature command: ${command}`);
      state.name = match[2];
      state.signature = {
        ret: match[1],
        args: match[3]
          ? match[3].split(", ").map((argument) => {
            const space = argument.lastIndexOf(" ");
            return {
              name: argument.slice(space + 1),
              type: argument.slice(0, space),
            };
          })
          : [],
      };
      changed = true;
    } else if (command.startsWith("afvt ")) {
      state.variableType = command.slice("afvt value ".length).split(" @ ")[0];
      changed = true;
    } else if (command.startsWith("CCu ")) {
      state.comment = new TextDecoder().decode(
        Uint8Array.from(
          atob(command.slice("CCu base64:".length, command.lastIndexOf(" @ "))),
          (char) => char.charCodeAt(0),
        ),
      );
      changed = true;
    }
    if (changed && state.failWrite) {
      throw Error("host edited metadata before failing");
    }
    return "[]";
  },
} as R2Pipe;
const context = new MetadataContext(host);
const client = new Radare2Client(context);
const peer = new Radare2Client(context);
const exported = new FunctionNode(
  [0x1000, 0x1004],
  "updated",
  {
    name: "updated",
    returnType: TypeInfo.integer(64),
    parameters: [{ name: "p", type: new TypeInfo("char *", 64, true) }],
  } as any,
  new BlockNode([0x1000, 0x1004], [
    new VariableDeclNode([0x1000, 0x1004], "value", TypeInfo.integer(64)),
  ]),
);
exported.annotation = "export note";
const writes = () =>
  hostCommands.filter((command) => /^(?:afn|afs|afvt|CCu) /.test(command));
client.getRegisterProfile();
client.getBinLang();
client.getMangledName(0x1000);
peer.getFunctionType("old");
peer.getFunctionVars(0x1000);
peer.getNameAt(0x1000);
peer.getCommentMap();
new R2Exporter(client).exportFunction(exported);
const typeTableReads = () =>
  hostCommands.filter((command) => command === "tfj").length;
assert(
  "looking up an unrelated prototype after export reuses the type index",
  peer.getFunctionType("unrelated")?.ret === "bool" && typeTableReads() === 1,
);
assert(
  "typed export writes actual changes using valid C signature syntax",
  writes().length === 4 && state.signature.ret === "int64_t" &&
    state.name === "updated" &&
    state.variableType === "int64_t" && state.comment === "export note",
);
assert(
  "export changes refresh derived names, signatures, variables, comments and types for peers",
  peer.getNameAt(0x1000) === "updated" &&
    peer.getFunctionSignature(0x1000)?.ret === "int64_t" &&
    peer.getFunctionVars(0x1000)[0].type === "int64_t" &&
    peer.getCommentMap().get(0x1000) === "export note" &&
    peer.getFunctionType("updated")?.ret === "int64_t" &&
    typeTableReads() === 2,
);
peer.getRegisterProfile();
peer.getBinLang();
assert(
  "known metadata edits preserve binary, symbol and register table snapshots",
  hostCommands.filter((command) => command === "drpj").length === 1 &&
    hostCommands.filter((command) => command === "ij").length === 1 &&
    peer.getMangledName(0x1000) === "_$sOriginal" &&
    hostCommands.filter((command) => command === "isj").length === 1,
);
assert(
  "host echo keeps export provenance",
  peer.getFunctionSignature(0x1000)?.reflowInferredSignature === true &&
    !peer.getFunctionSignature(0x1000)?.reflowExactSignature &&
    peer.getFunctionAt(0x1000)?.reflowInferredName === true &&
    peer.getFunctionVars(0x1000)[0].reflowInferredType === true,
);
const written = writes().length;
new R2Exporter(peer).exportFunction(exported);
assert(
  "repeating an unchanged export emits no metadata writes",
  writes().length === written,
);
client.setFunctionSignature(0x1000, {
  name: "updated",
  ret: "int64_t",
  args: [{ name: "p", type: "char*" }],
});
assert(
  "pointer whitespace differences do not trigger signature writes",
  writes().length === written,
);
client.cmd("unknown-host-operation");
peer.getRegisterProfile();
assert(
  "unknown raw commands still invalidate binary metadata",
  hostCommands.filter((command) => command === "drpj").length === 2,
);
peer.getNameAt(0x1000);
state.failWrite = true;
try {
  client.setFunctionName(0x1000, "changed_before_failure");
} catch { /* Host edits must remain observable. */ }
assert(
  "failed typed writes invalidate shared analysis snapshots",
  peer.getNameAt(0x1000) === "changed_before_failure",
);
peer.getRegisterProfile();
assert(
  "failed typed writes cannot discard unrelated register metadata",
  hostCommands.filter((command) => command === "drpj").length === 2,
);
state.failWrite = false;
state.signature.ret = "void";
client.invalidateMetadata();
client.getFunctionSignature = () => ({
  name: state.name,
  ret: "int64_t",
  args: [],
});
client.setFunctionSignature(0x1000, {
  name: state.name,
  ret: "int64_t",
  args: [],
});
assert(
  "signature comparison uses host facts rather than inferred display overlays",
  state.signature.ret === "int64_t",
);
state.occupiedName = "shared_display_name";
exported.name = state.occupiedName;
new R2Exporter(client).exportFunction(exported);
assert(
  "colliding export names get an address suffix and matching prototype",
  state.name === "shared_display_name_1000" &&
    state.signature.ret === "int64_t",
);
const collisionWrites = writes().length;
new R2Exporter(peer).exportFunction(exported);
assert(
  "the same colliding display name settles without further writes",
  writes().length === collisionWrites,
);
const unicodeComment = '注釈 "quoted"; @ 0x2000\nnext line 🦀';
client.setComment(0x1000, unicodeComment);
assert(
  "comment transport preserves UTF-8 and command punctuation verbatim",
  state.comment === unicodeComment,
);
const commentWrites = writes().length;
peer.setComment(0x1000, unicodeComment);
peer.setComment(0x1000, "next line");
assert(
  "unchanged comments and existing substrings follow CCu no-op semantics",
  writes().length === commentWrites,
);
context.beginInvocation();
assert(
  "same binary retains write receipts",
  peer.getFunctionSignature(0x1000)?.reflowInferredSignature === true,
);
state.name = "user_name";
state.variableType = "char *";
state.signature.ret = "double";
context.beginInvocation();
assert(
  "user edits supersede inferred facts",
  !peer.getFunctionAt(0x1000)?.reflowInferredName &&
    !peer.getFunctionSignature(0x1000)?.reflowInferredSignature &&
    !peer.getFunctionVars(0x1000)[0].reflowInferredType,
);
console.log("r2export: all assertions passed");
