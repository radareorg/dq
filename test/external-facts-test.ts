import { ArchModel } from "../src/arch/ArchUtils.ts";
import { readFactDocument } from "../src/r2/FactDocument.ts";
import { sampleText } from "../src/analysis/ExternalFacts.ts";
import { testClient } from "./harness/client.ts";
import { analysisOptions } from "../src/utils/Config.ts";

function check(ok: unknown, name: string) {
  if (!ok) throw Error(name);
}
const profile = {
  reg_info: [{ name: "x0", size: 64, offset: 0, type: 0, type_str: "gpr" }],
};
const arch = ArchModel.fromRegisterProfile(profile);
const image = {
  file: "app",
  base: 4096,
  bits: 64,
  cpu: "arm64e",
  mapped: (a: number) => a >= 4096 && a < 8192,
};
const entry = {
  kind: "register",
  register: "x0",
  bits: 64,
  function: 4096,
  scope: "entry",
  strength: "assumption",
  source: "hint",
  value: "0x1000",
};
const pointer = {
  ...entry,
  strength: "observation",
  source: "r2frida",
  session: "stop",
  base: "0x4000",
  value: "0xabcd000000004010",
  addressBits: 48,
};
const doc = (...facts: unknown[]) =>
  JSON.stringify({ version: 1, module: "app", facts });
const read = (...facts: unknown[]) =>
  readFactDocument(doc(...facts), arch, image);
const facts = read(entry, pointer, {
  ...pointer,
  source: "debugger",
  base: "0x5000",
  value: "0x5020",
  addressBits: undefined,
});
check(
  facts.entries.length === 1 && facts.samples?.length === 2 &&
    !facts.errors.length,
  "separate assumptions and observations",
);
check(
  sampleText(facts.samples![0]) ===
      "0xabcd000000004010 -> 0x1010 (r2frida/stop)" &&
    facts.samples![1].value === 0x1020n,
  "raw and rebased samples",
);
for (
  const invalid of [
    null,
    { ...entry, register: "bogus" },
    { ...entry, bits: 128 },
    { ...entry, value: 1e20 },
    { ...entry, source: "debugger" },
    { ...entry, scope: "before" },
    { ...entry, range: 1 },
    { ...pointer, module: "other" },
    { ...pointer, value: 0x7000 },
    { ...pointer, addressBits: undefined },
  ]
) {
  const bad = read(invalid);
  check(
    !bad.entries.length && !bad.samples?.length && bad.errors.length === 1,
    "invalid row " + JSON.stringify(invalid),
  );
}
check(
  readFactDocument("{", arch, image).errors.length &&
    readFactDocument(doc(pointer), arch, { ...image, file: "other" }).errors
      .length,
  "bad JSON or module",
);
check(
  readFactDocument(doc(pointer), arch, { ...image, cpu: "arm64" }).errors
    .length,
  "no implicit PAC stripping",
);
const client = testClient({ getRegisterProfile: () => profile });
let reads = 0;
client.readTextFile = () => {
  reads++;
  return doc(entry);
};
client.context.pipe.cmd = (cmd: string) =>
  cmd === "ij"
    ? JSON.stringify({ core: { file: "app" }, bin: { baddr: 4096, bits: 64 } })
    : "[]";
const options = { ...analysisOptions(), facts: "capture.json" };
client.beginInvocation(options);
check(
  client.getExternalFacts().entries.length === 1 &&
    client.getExternalFacts().entries.length === 1 && reads === 1,
  "one document per invocation",
);
client.beginInvocation(options);
client.getExternalFacts();
check(reads === 2, "refresh captures");
