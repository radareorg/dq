import { functionAttributes } from "../src/analysis/FunctionAttributes.ts";
import { buildFunctionFacts } from "../src/analysis/FunctionFacts.ts";
import { cloneAst } from "../src/ast/HighLevelAST.ts";
import {
  JSONCodeGenerator,
  SExpressionCodeGenerator,
} from "../src/codegen/StructuredCodeGenerator.ts";
import { Decompiler } from "../src/engine/Decompiler.ts";
import { MetadataContext } from "../src/r2/MetadataContext.ts";
import { Radare2Client } from "../src/r2/Radare2Client.ts";
import { Logger } from "../src/utils/Logger.ts";

Logger.setLevel("error");
function assert(name: string, okay: boolean): void {
  if (!okay) throw Error(name);
  console.log(`PASS ${name}`);
}

const all = functionAttributes("NIPVTLSCDKQERM");
assert(
  "all fourteen letters are decoded",
  Object.entries(all).every(([key, value]) => key === "raw" || value === true),
);
for (const raw of ["", "nipvtlscdkqerm", undefined, null, {}, 123]) {
  assert(
    "empty, lowercase and malformed attrs do not enable attributes",
    Object.entries(functionAttributes(raw)).every(([key, value]) =>
      key === "raw" || value === false
    ),
  );
}
assert(
  "unknown letters remain available without implying known flags",
  functionAttributes("Z").raw === "Z" && !functionAttributes("Z").inline,
);

let attrs = "IE";
const commands: string[] = [];
const client = new Radare2Client(
  new MetadataContext({
    fload: () => "",
    cmd(command: string) {
      commands.push(command);
      if (command === "aflj" || command.startsWith("afij @")) {
        return JSON.stringify([{
          name: "sample",
          addr: 0x1000,
          size: 4,
          calltype: "arm64",
          attrs,
          origin: "rt",
          module: "dart:core",
          object: "List",
        }]);
      }
      if (command === "ij") return '{"bin":{"lang":""}}';
      if (command.startsWith("afsj @")) return '{"ret":"void","args":[]}';
      if (command.startsWith("agfj @")) {
        return JSON.stringify([{
          blocks: [{
            addr: 0x1000,
            size: 4,
            ops: [{
              addr: 0x1000,
              size: 4,
              type: "ret",
              opcode: "ret",
              esil: "",
            }],
          }],
        }]);
      }
      if (command === "drpj") {
        return JSON.stringify({
          alias_info: [{ role_str: "R0", reg: "x0" }],
          reg_info: [{ name: "x0", size: 64, offset: 0, type_str: "gpr" }],
        });
      }
      return command.startsWith("k ") ? "" : "[]";
    },
  }),
);
assert(
  "afij and aflj use attrs rather than a legacy inline boolean",
  client.getFunctionAt(0x1000)?.attributes?.inline === true &&
    client.getFunctions()[0].attributes?.inline === true,
);
for (let i = 0; i < 100; i++) client.getFunctionAt(0x1000);
assert(
  "repeated attribute lookups reuse the metadata query",
  commands.filter((c) => c.startsWith("afij @")).length === 1 &&
    !commands.some((c) => c.startsWith("afia")),
);
attrs = "NLSCDKQERM";
client.invalidateMetadata();
const refreshed = client.getFunctionAt(0x1000)!.attributes!;
assert(
  "attribute mutations refresh positive and negative flags",
  !refreshed.inline && refreshed.naked && refreshed.noreturn,
);
const result = new Decompiler(client, "json").decompileAt(0x1000);
assert(
  "only recognized origins reach analysis and structured output",
  !functionAttributes("", "arbitrary").origin &&
    !functionAttributes("", "unk").origin &&
    buildFunctionFacts(result.ir).attributes.origin === "rt" &&
    JSON.parse(new JSONCodeGenerator().generateFunction(result.ast)).root
        .attributes.origin === "rt",
);
assert(
  "declaring module and type survive analysis independently of origin",
  client.getFunctions()[0].attributes?.module === "dart:core" &&
    buildFunctionFacts(result.ir).attributes.object === "List" &&
    cloneAst(result.ast).attributes.module === "dart:core" &&
    functionAttributes("", "unk", "Demo.dll").module === "Demo.dll" &&
    !functionAttributes("", "app", {}, 1).object,
);
assert(
  "attributes reach IR, function facts and AST",
  result.ir.attributes.raw === attrs &&
    buildFunctionFacts(result.ir).attributes.raw === attrs &&
    result.ast.attributes.raw === attrs,
);
assert(
  "cloning and structured output retain attributes",
  cloneAst(result.ast).attributes.raw === attrs &&
    JSON.parse(new JSONCodeGenerator().generateFunction(result.ast)).root
        .attributes
        .naked === true &&
    new SExpressionCodeGenerator().generateFunction(result.ast).includes(
      "(naked #t)",
    ),
);
