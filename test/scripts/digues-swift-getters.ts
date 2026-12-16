// Locations of the original enum declarations in the hash-pinned Digues
// corpus. Resolve expectations from the Swift source independently of icj.
const folder = "Shared/ChatList/ChatFolder";
const transcription = "Shared/Settings/TranscriptionSettings";
const catalogue = "Digues/Chat/Attachments/AppCatalogue";
const cases = [
  [0x10004c934, catalogue, 10],
  [0x10004cf24, catalogue, 51],
  [0x10010a72c, "Digues/Chat/Attachments/PhotoMarkup", 5],
  [0x10032a080, "Digues/Chat/Stickers/StickerPanel", 4],
  [0x10059fbc8, "Digues/Design/Typography", 5],
  [0x10076f5f4, "Shared/App/DeepLink", 136],
  [0x1007e0c34, "Shared/Chat/ChatStore", 1311],
  [0x1007d5640, "Shared/Chat/ChatStore", 405],
  [0x1007f60f4, "Shared/Chat/InlineSearch", 6],
  [0x10083a7fc, "Shared/Chat/OpenAISpeechClient", 12],
  [0x100859924, "Shared/Chat/StickerPackInstall", 102],
  [0x1008844e0, folder, 5],
  [0x1008844d8, folder, 47],
  [0x1008844dc, folder, 109],
  [0x1008844e4, folder, 251],
  [0x10089e170, "Shared/ChatList/ChatListSearch", 226],
  [0x1008cd388, "Shared/Design/Theme", 5],
  [0x1008d4f00, "Shared/Info/PeerInfoStore", 6],
  [0x1008fca34, "Shared/Settings/AppearanceSettings", 150],
  [0x10090a588, "Shared/Settings/AppIconChoice", 4],
  [0x10090e5a8, "Shared/Settings/NightRule", 21],
  [0x100910584, "Shared/Settings/PowerSaving", 4],
  [0x10092829c, transcription, 21],
  [0x100927ee4, transcription, 11],
  [0x100928094, transcription, 16],
  [0x1009899fc, "Digues/Settings/ChatFolderEditorSheet", 17],
] as const;

export async function checkGetters(
  label: string,
  bodies: Map<number, string>,
  dir: string,
) {
  const swift = ["import Foundation"];
  const checks: string[] = [];
  if (bodies.size !== 45) throw Error("Incomplete Digues getter sample");
  for (const [at, path, line] of cases) {
    const source = await Deno.readTextFile(
      new URL("../../test-digues/source/" + path + ".swift", import.meta.url),
    );
    const decl = source.split("\n").slice(line - 1).join("\n");
    const header = decl.match(
      /^[^\n]*?\benum (\w+): (String|CGFloat|Identifiable)[^{]*\{/,
    );
    if (!header) throw Error("Missing enum in " + path + " line " + line);
    const [, name, base] = header;
    const field = base === "Identifiable" ? "id" : "rawValue";
    const type = base === "CGFloat" ? base : "String";
    const members: string[] = [];
    const alias = "Enum_" + at.toString(16);
    for (const row of decl.slice(header[0].length).trimStart().split("\n")) {
      const items = row.trim().match(/^case ([^}]+)/);
      if (!items) break;
      for (const token of items[1].split(",")) {
        const part = token.trim().match(/^(\w+)(?: = ("\w+"|\d+))?$/);
        if (!part) throw Error(token);
        const key = part[1];
        const expected = field === "id"
          ? decl.match(new RegExp("case \\." + key + ': "(\\w+)"'))?.[1]
          : key;
        if (!expected) throw Error("Missing case " + key);
        members.push(key);
        checks.push(
          "precondition(" + alias + "." + key + "." + field + " == " +
            (part[2] ?? JSON.stringify(expected)) + ")",
        );
      }
    }
    const body = bodies.get(at) ?? "";
    const extension = body.match(/^extension (\w+(?:\.\w+)*) \{/m);
    if (
      !members.length || extension?.[1].split(".").at(-1) !== name ||
      !body.includes("var " + field + ": " + type + " {")
    ) throw Error("Wrong getter " + name + "\n" + body);
    // Stand in for the app's nested types. Keep the emitted declaration,
    // case labels, literals and return expressions intact.
    swift.push(
      "enum " + alias + " { case " + members.join(", ") + " }",
      body.replace(extension[0], "extension " + alias + " {"),
    );
  }
  const enumChecks = checks.length;
  for (
    const [at, type, values] of [
      [0x10004dbdc, "String", ['""', '"αβγ"', '"more than fifteen bytes"']],
      [0x1007eff04, "String", ['"id"', '"a longer identifier"']],
      [0x100005ac8, "Int", ["Int.min", "0", "Int.max"]],
      [0x100825e18, "UInt16", ["0", "32768", "65535"]],
      [0x10061ce34, "UInt8", ["0", "1", "2"]],
    ] as const
  ) {
    const body = bodies.get(at);
    if (!body) throw Error("missing " + at);
    swift.push(body);
    for (const value of values) {
      const call = "func_" + at.toString(16) + "($0)";
      checks.push(
        "withUnsafePointer(to: " + type + "(" + value + ")) { precondition(" +
          call + " == " + value + ") }",
      );
    }
  }
  swift.push(bodies.get(0x10032a0e4) ?? "");
  for (const tag of ["gifs", "stickers", "emoji"]) {
    const value = "Enum_10032a080." + tag;
    checks.push("precondition(func_10032a0e4(" + value + ") == " + value + ")");
  }
  for (const at of [0x100072c94, 0x10043f3d4]) {
    swift.push(bodies.get(at) ?? "");
    for (
      const uuid of [
        "00000000-0000-0000-0000-000000000000",
        "01234567-89AB-CDEF-1234-56789ABCDEF0",
      ]
    ) {
      const expected = 'UUID(uuidString:"' + uuid + '")!';
      checks.push(
        "withUnsafePointer(to: " + expected + ") { precondition(func_" +
          at.toString(16) + "($0) == " + expected + ") }",
      );
    }
  }
  const copies = checks.length - enumChecks;
  const saved = bodies.get(0x10077226c) ?? "";
  if (
    !saved.includes("extension Digues.ICloudProfile.Saved") ||
    saved.match(/\.lowercased\(/g)?.length !== 1
  ) throw Error("Lost address conversion");
  swift.push(
    "struct Saved { let address: String }",
    saved.replace("Digues.ICloudProfile.Saved", "Saved"),
  );
  for (const address of ["", "A.Name@EXAMPLE.ORG", "İÖΣ"]) {
    const s = JSON.stringify(address);
    checks.push(
      "precondition(Saved(address: " + s + ").id == " + s + ".lowercased())",
    );
  }
  // Stand in for each concrete getter, including the anonymous helper
  // in the stripped image. Verify receiver forwarding and one evaluation.
  swift.push(
    "var calls = 0",
    "enum Digues { enum AppPickerTab { typealias Choice = Item }; typealias HistoryItem = Item; typealias ComposerSuggestion = Item }",
    "struct Item { let key: String; var id: String { calls += 1; return key } }",
  );
  for (
    const [at, target, owner] of [
      [0x100054994, 0x100054904, "AppPickerTab.Choice"],
      [0x1007f1228, 0x1007f0fb8, "HistoryItem"],
      [0x1007f6554, 0x1007f6174, "ComposerSuggestion"],
    ] as const
  ) {
    const body = bodies.get(at) ?? "";
    const helper = "func_" + target.toString(16);
    const expected = label === "stripped" ? helper + "(value)" : "value.id";
    if (
      !body.includes("(_ value: Digues." + owner + ") -> String") ||
      !body.includes("return " + expected)
    ) {
      throw Error("Lost getter forwarding for " + owner + "\n" + body);
    }
    swift.push(
      "func " + helper + "(_ value: Item) -> String { value.id }",
      body,
    );
    checks.push(
      "calls = 0\nprecondition(func_" + at.toString(16) + '(Item(key: "' +
        owner + '")) == "' + owner + '" && calls == 1)',
    );
  }
  const file = dir + "/" + label + "-getters.swift";
  await Deno.writeTextFile(file, [...swift, ...checks].join("\n"));
  const run = await new Deno.Command("swift", {
    args: ["-module-cache-path", dir + "/cache", file],
  }).output();
  if (!run.success) throw Error(new TextDecoder().decode(run.stderr));
  console.log(
    "PASS " + label + " Swift getters (" + enumChecks + " enum cases, " +
      copies + " copies, 3 address conversions, 3 forwarded getters)",
  );
}
