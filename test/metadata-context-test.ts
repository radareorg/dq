import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import type { R2Pipe } from "../src/r2pipe.ts";
import { Decompiler } from "../src/engine/Decompiler.ts";
import { ArchModel } from "../src/arch/ArchUtils.ts";
import { R2Exporter } from "../src/export/r2export.ts";
import { typeInfoFromCType } from "../src/types/CTypeParser.ts";
import { Logger } from "../src/utils/Logger.ts";
import { ScriptSession } from "../src/api/Script.ts";

Logger.setLevel("error");

function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(`FAIL ${name}`);
  console.log(`PASS ${name}`);
}

function session(label: string, wordBits: number) {
  const commands: string[] = [];
  const state = {
    wordBits,
    name: "sample",
    knownName: "",
    variables: [{ name: "value", type: "SessionWord", kind: "local" }],
    signatureMissing: false,
    cpp: false,
    runtimeAvailable: false,
    analyzed: true,
    objects: '[{"addr":0}]',
  };
  const pipe = {
    fload: (_path: string) => label,
    cmd(command: string): string {
      commands.push(command);
      const address = Number(command.match(/@ (0x[0-9a-f]+)/)?.[1]);
      switch (command) {
        case "ij":
          return JSON.stringify({ bin: { lang: "", bits: 64, arch: "arm" } });
        case "drpj":
          return JSON.stringify({
            alias_info: [
              { role_str: "A0", reg: "x0" },
              { role_str: "R0", reg: "x0" },
              { role_str: "SP", reg: "sp" },
            ],
            reg_info: [
              { name: "x0", size: 64, offset: 0, type_str: "gpr" },
              { name: "x1", size: 64, offset: 64, type_str: "gpr" },
              { name: "sp", size: 64, offset: 128, type_str: "gpr" },
            ],
          });
        case "tj":
          return JSON.stringify({
            types: [{ type: "SessionWord", size: state.wordBits }],
          });
        case "tsj":
          return JSON.stringify([{
            name: "Pair",
            fields: [{ name: "second", type: "int", offset: 4, size: 4 }],
          }]);
        case "tej":
          return JSON.stringify({ Choice: { first: 0 } });
        case "izj":
          return JSON.stringify([
            { vaddr: 0x5000, size: 3, string: "one" },
            { vaddr: 0x5000, size: 6, string: "second" },
          ]);
        case "CCj":
          return JSON.stringify([{ addr: 0x1000, comment: label }]);
        case "iwj":
          return JSON.stringify([{
            index: 0,
            source: 0x1000,
            from: 0x1000,
            to: 0x1004,
            handler: 0x2000,
          }]);
        case "icj":
          return JSON.stringify(
            state.cpp ? [{ classname: "Widget", lang: "c++" }] : [],
          );
        case "aclj":
          return JSON.stringify(
            state.runtimeAvailable ? [{ name: "Widget" }] : [],
          );
        case "avrr":
          state.runtimeAvailable = true;
          state.wordBits = 40;
          return "";
        case "obj;e io.va;e bin.demangle;izc":
          return state.objects;
        case "aflc":
          return state.analyzed ? "2" : "0";
        case "aaa":
          state.analyzed = true;
          state.wordBits = 80;
          return "";
        case "aflj":
          return JSON.stringify([0x1000, 0x2000].map((addr) => ({
            name: state.name,
            addr,
            size: 4,
          })));
        case "k anal/types/*":
          return "";
        case "?v $$":
          return label === "A" ? "4096" : "8192";
        case "fail-after-edit":
          state.wordBits = 96;
          throw Error("host failure after editing metadata");
        case "renderer-edit":
          state.wordBits = 112;
          return "";
      }
      if (command.startsWith("afsj ")) {
        return JSON.stringify(
          state.signatureMissing ? {} : {
            name: state.name,
            ret: "SessionWord",
            args: [],
          },
        );
      }
      if (command.startsWith("afij @ ")) {
        return JSON.stringify(
          [0x1000, 0x2000].filter((entry) =>
            address >= entry && address < entry + 4
          ).map((addr) => ({ name: state.name, addr, size: 4 })),
        );
      }
      if (command.startsWith("aft ")) {
        state.signatureMissing = false;
        state.wordBits = 24;
        return "";
      }
      if (command.startsWith("afvj ")) {
        return JSON.stringify(address === 0x1000 ? state.variables : []);
      }
      if (command.startsWith("afcrj ")) return '{"ret":"x0","args":[]}';
      if (command.startsWith("aeafj ")) return '{"I":[]}';
      if (command.startsWith("agfj ")) {
        return JSON.stringify([{
          blocks: [{
            addr: address,
            size: 4,
            ops: [{
              addr: address,
              size: 4,
              opcode: "ret",
              type: "ret",
              esil: "",
            }],
          }],
        }]);
      }
      if (command.startsWith("fdj ") && state.knownName) {
        return JSON.stringify({ addr: address, name: state.knownName });
      }
      if (command.startsWith("afn ")) {
        state.name = command.split(" ")[1];
        state.knownName = state.name;
        return "";
      }
      return "[]";
    },
  } as unknown as R2Pipe;
  return {
    state,
    pipe,
    commands,
    context: new MetadataContext(pipe),
    count: (command: string) =>
      commands.filter((value) => value === command).length,
  };
}

{
  let reads = 0;
  let response: unknown = { alias_info: {}, reg_info: "missing" };
  const context = new MetadataContext({
    fload: () => "",
    cmd(command) {
      if (command !== "drpj") return "";
      reads++;
      return JSON.stringify(response);
    },
  });
  const first = new Radare2Client(context);
  const second = new Radare2Client(context);
  assert(
    "malformed register tables supply no roles",
    !first.getSyscallNumberRegister(),
  );
  response = {
    alias_info: [null, { role_str: "SN", reg: 4 }, {
      role_str: "SN",
      reg: "v0",
    }],
    reg_info: [null, { name: false }, { name: "v0", size: 32, offset: 0 }],
  };
  context.beginInvocation();
  const profile = first.getRegisterProfile();
  assert(
    "peers share validated rows until the next register snapshot",
    profile?.reg_info.length === 1 && profile.alias_info.length === 1 &&
      second.getRegisterProfile() === profile &&
      second.getSyscallNumberRegister() === "v0" &&
      second.createArchModel().registerBitWidth("v0") === 32 && reads === 2,
  );
  response = null;
  context.beginInvocation();
  assert(
    "missing register data clears cached roles",
    !first.getRegisterProfile() &&
      !first.getSyscallNumberRegister() && reads === 3,
  );
}

const a = session("A", 32);
const client = new Radare2Client(a.context);
const peer = new Radare2Client(a.context);
const left = ArchModel.fromRadare2(client);
const right = ArchModel.fromRadare2(peer);
left.applyCallingConvention(["x1"], "x0");
assert(
  "clients share a register snapshot without sharing mutable architecture models",
  a.count("drpj") === 1 && left.getArgumentRegisters()[0] === "x1" &&
    right.getArgumentRegisters()[0] === "x0",
);
client.getFunctionVars(0x1000);
peer.getFunctionVars(0x1000);
client.getFunctionVars(0x2000);
peer.getFunctionVars(0x2000);
assert(
  "function-variable metadata and empty answers are fetched once per interval",
  a.count("afvj @ 0x1000") === 1 && a.count("afvj @ 0x2000") === 1,
);
assert(
  "indexed strings retain distinct byte lengths at the same address",
  client.getStringAt(0x5000, 3)?.string === "one" &&
    peer.getStringAt(0x5000, 6)?.string === "second" &&
    peer.getStringAt(0x5000)?.string === "one" && a.count("izj") === 1,
);
assert(
  "comments and parsed struct layouts are shared with their owning context",
  client.getCommentMap() === peer.getCommentMap() &&
    peer.getCommentMap().get(0x1000) === "A" && a.count("CCj") === 1 &&
    client.getStructLayouts() === peer.getStructLayouts() &&
    peer.getStructLayouts().get("Pair")?.[0].offset === 4,
);
client.getExceptionHandlers(0x1000).pop();
assert(
  "exception ownership indexes return independent arrays",
  peer.getExceptionHandlers(0x1000).length === 1 &&
    peer.getExceptionHandlers(0x2000).length === 0 && a.count("iwj") === 1,
);
assert(
  "named type sizes and pointees come from session tables",
  peer.parseCType("SessionWord *")?.underlyingType?.size === 32 &&
    client.parseCType("Pair")?.size === 64 &&
    client.parseCType("enum Choice")?.size === 32 && a.count("tsj") === 1,
);
client.getFlagAt(0x1000);
peer.getFlagAt(0x1000);
client.getSwiftSelfRegister();
peer.getSwiftSelfRegister();
client.readPointerTable(0x5000, 8, 2);
peer.readPointerTable(0x5000, 8, 2);
peer.parseCType("SessionWord");
peer.getFunctionVars(0x1000);
assert(
  "typed metadata and memory reads do not invalidate unrelated cached facts",
  a.count("fdj @ 0x1000") === 1 && a.count("k anal/cc/cc.swift.self") === 1 &&
    a.count("tj") === 1 && a.count("afvj @ 0x1000") === 1 &&
    a.count("pv8j 2 @ 0x5000") === 2,
);

const layouts = peer.getStructLayouts();
client.setComment(0x1000, "typed edit");
assert(
  "typed exports keep unrelated type tables warm for other clients",
  peer.parseCType("SessionWord")?.size === 32 &&
    peer.getStructLayouts() === layouts &&
    peer.getEnumNameForValue(0) === "Choice::first" &&
    a.count("tj") === 1 && a.count("tsj") === 1 && a.count("tej") === 1,
);

const b = session("B", 64);
const other = new Radare2Client(b.context);
Object.assign(globalThis, { r2: b.pipe });
assert(
  "interleaved sessions and global pipe replacement cannot leak facts or commands",
  other.parseCType("SessionWord")?.size === 64 &&
    client.parseCType("SessionWord")?.size === 32 &&
    typeInfoFromCType("SessionWord")?.size === 0 &&
    client.getCurrentOffset() === 0x1000 &&
    other.getCurrentOffset() === 0x2000 &&
    client.readTextFile("example.txt") === "A",
);
assert("negative exact names are cached", client.getNameAt(0x1000) === null);
a.state.knownName = "sym.renamed";
a.state.wordBits = 16;
a.state.variables = [];
peer.cmd("metadata-edited");
assert(
  "raw client commands invalidate positive, negative and derived facts for all peers",
  client.getNameAt(0x1000) === "sym.renamed" &&
    client.getFunctionVars(0x1000).length === 0 &&
    client.parseCType("SessionWord")?.size === 16 &&
    client.getStructLayouts() !== layouts &&
    a.count("tsj") === 2 && a.count("tej") === 2 &&
    other.parseCType("SessionWord")?.size === 64 && b.count("tj") === 1,
);
try {
  client.cmd("fail-after-edit");
} catch { /* A failing host command may already have changed metadata. */ }
assert(
  "failed raw commands also invalidate shared metadata",
  peer.parseCType("SessionWord")?.size === 96,
);

const engine = new Decompiler(client, "c");
const first = engine.decompileAt(0x1000);
a.state.wordBits = 48;
const second = engine.decompileAt(0x1000);
assert(
  "reused engines refresh after unobservable host edits between invocations",
  first.ir.returnType?.size === 96 && second.ir.returnType?.size === 48 &&
    first.ir.returnType?.size === 96,
);
a.commands.length = 0;
const selected = [...engine.decompileMany([0x1000, 0x2000])];
assert(
  "a multi-function invocation shares tables and reuses the loader ones of earlier invocations",
  selected.length === 2 && a.count("drpj") === 1 &&
    a.count("afvj @ 0x1000") === 1 && a.count("afvj @ 0x2000") === 1 &&
    a.count("tj") === 1 && a.count("tsj") === 1 && a.count("isj") === 0,
);
engine.decompileAt(0x1000, {
  ast: () => {
    a.state.wordBits = 72;
  },
});
assert(
  "extension hook boundaries refresh metadata after direct host edits",
  peer.parseCType("SessionWord")?.size === 72,
);
try {
  engine.decompileAt(0x1000, {
    ir: () => {
      a.state.wordBits = 104;
      throw Error("hook failed after a direct host edit");
    },
  });
} catch { /* Hook failure must not preserve the old snapshot. */ }
assert(
  "failing extension hooks do not leave stale metadata for other clients",
  peer.parseCType("SessionWord")?.size === 104,
);
const renderer = new ScriptSession(
  "metadata-renderer.js",
  `pdq.setRenderer(() => { pdq.r2.cmd("renderer-edit"); return "report"; });`,
  a.pipe,
);
assert(
  "custom renderer boundaries invalidate edits made directly through the host pipe",
  renderer.render(second)?.code === "report" &&
    peer.parseCType("SessionWord")?.size === 112,
);
const failingRenderer = new ScriptSession(
  "metadata-renderer-failure.js",
  `pdq.setRenderer(() => { pdq.r2.cmd("renderer-edit"); throw Error("broken"); });`,
  a.pipe,
);
a.state.wordBits = 120;
client.invalidateMetadata();
client.parseCType("SessionWord");
let rendererFailed = false;
try {
  failingRenderer.render(second);
} catch {
  rendererFailed = true;
}
assert(
  "failing custom renderers also discard metadata collected before their edits",
  rendererFailed && peer.parseCType("SessionWord")?.size === 112,
);
second.ast.name = "exported";
new R2Exporter(client).exportFunction(second.ast);
assert(
  "export mutations invalidate the same shared context",
  peer.getFunctionSignature(0x1000)?.name === a.state.name &&
    peer.getNameAt(0x1000) === a.state.name,
);

const fallback = session("fallback", 32);
const fallbackClient = new Radare2Client(fallback.context);
fallbackClient.parseCType("SessionWord");
fallback.state.signatureMissing = true;
fallbackClient.getFunctionSignature(0x1000);
fallbackClient.getFunctionSignature(0x1000);
assert(
  "missing signatures are cached without running inference or changing type snapshots",
  fallbackClient.parseCType("SessionWord")?.size === 32 &&
    fallback.count("aft @ 0x1000") === 0 &&
    fallback.count("afsj @ 0x1000") === 1,
);
fallbackClient.parseCType("SessionWord");
fallback.state.cpp = true;
fallbackClient.invalidateMetadata();
fallbackClient.parseCType("SessionWord");
fallbackClient.getClassFacts();
assert(
  "missing runtime class facts never trigger RTTI recovery",
  fallbackClient.parseCType("SessionWord")?.size === 32 &&
    fallback.count("avrr") === 0 && fallback.count("aclj") === 1,
);
const loader = session("loader", 32);
const loaderClient = new Radare2Client(loader.context);
loaderClient.getClassFacts();
loader.context.beginInvocation();
loaderClient.getClassFacts();
loader.context.beginInvocation();
loaderClient.getClassFacts();
// the first invocation has no stamp to compare with yet
const keptLoader = loader.count("icj") === 2 && loader.count("aclj") === 3;
loader.state.objects = '[{"addr":4096}]';
loader.context.beginInvocation();
loaderClient.getClassFacts();
assert(
  "loader tables survive invocations until the bin objects change",
  keptLoader && loader.count("icj") === 3,
);
fallback.state.analyzed = false;
fallback.state.cpp = false;
assert(
  "decompilation reads existing analysis without starting or modifying it",
  new Decompiler(fallbackClient, "c").decompileAt(0x1000).ir.returnType ===
      undefined && !fallback.state.analyzed && fallback.count("aaa") === 0,
);
