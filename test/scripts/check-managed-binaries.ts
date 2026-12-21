// Compile fresh inputs and exercise exactly the methods printed by pdql.
const target = Deno.args[0];
const language = target === "flutter" ? "dart" : target;
const flutterPlugin = language === "dart" && Deno.env.get("R2FLUTTER_PLUGIN");

const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
const r2 = Deno.env.get("R2") ?? "r2";
const decode = new TextDecoder();
const dir = await Deno.makeTempDir();
async function run(command: string, ...args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    cwd: dir,
    env: command === "dart"
      ? { HOME: dir, DART_SUPPRESS_ANALYTICS: "true" }
      : undefined,
  }).output();
  if (!result.success) {
    throw Error(
      command + " failed\n" + decode.decode(result.stderr) +
        decode.decode(result.stdout),
    );
  }
  return decode.decode(result.stdout);
}
async function recover(binary: string, names: string[]) {
  const symbols: { name: string; vaddr: number }[] = JSON.parse(
    await run(r2, "-NNq", "-c", "isj", binary),
  );
  const addresses = names.map((name) => {
    const matches = symbols.filter((s) => s.name.split("(")[0] === name);
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].vaddr)) {
      throw Error("Expected one definition of " + name);
    }
    return "0x" + matches[0].vaddr.toString(16);
  });
  return recoverAt(binary, addresses);
}

async function recoverAt(binary: string, addresses: string[]) {
  const flutterPath = flutterPlugin && await Deno.realPath(flutterPlugin);
  if (flutterPath && !/^[\w./+-]+$/.test(flutterPath)) {
    throw Error("Expected a simple r2flutter plugin path");
  }
  const commands = [
    ...(flutterPath ? ["L " + flutterPath] : []),
    ...addresses.map((a) => "af @ " + a),
    "pdqe.lang=" + language + " > /dev/null",
    "pdqe.recompile=true > /dev/null",
    "pdql " + addresses.join(" "),
  ];
  return await run(
    r2,
    "-NNq",
    "-e",
    "scr.color=false",
    ...(/\.(so|dylib)$/.test(plugin) ? ["-c", "L " + plugin] : ["-i", plugin]),
    "-c",
    commands.join(";"),
    binary,
  );
}

async function csharp() {
  async function execute(name: string, methods: string) {
    const source = `public class Probe {
 public int value;
${methods}
public static void Main(){
 System.Console.WriteLine(Read(null));
 System.Console.WriteLine(ReadIf(false,null));
 foreach(int n in new int[]{int.MinValue,-1,0,1,42,int.MaxValue}){
 var p=new Probe();
 p.Set(n);
 System.Console.WriteLine(ReadIf(true,p));
 System.Console.WriteLine("{0} {1} {2} {3} {4}",Twice(n),Positive(n),Diff(n,7),Read(p),p.Add(1));
 }
}}`;
    await Deno.writeTextFile(dir + "/" + name + ".cs", source);
    await run("mcs", "-optimize+", "-warnaserror", name + ".cs");
    return await run("mono", name + ".exe");
  }
  const expected = await execute(
    "original",
    `
 public static int Read(Probe p){return p==null?0:p.value;}
 public static int ReadIf(bool enabled,Probe p){return enabled?p.value:0;}
 public void Set(int n){value=n;}
 public int Add(int n){return value+n;}
 public static int Twice(int x){return x+x;}
 public static bool Positive(int x){return x>0;}
 public static int Diff(int x,int y){return x-y;}
 `,
  );
  const methods = await recover("original.exe", [
    "Probe.Set",
    "Probe.Add",
    "Probe.Read",
    "Probe.ReadIf",
    "Probe.Twice",
    "Probe.Positive",
    "Probe.Diff",
  ]);
  try {
    if (await execute("rebuilt", methods) !== expected) {
      throw Error("CLR output differs");
    }
  } catch (e) {
    console.error(methods);
    throw e;
  }
}
// The checked-in macOS hello.aot loads its constant inside print. Run
// the two recovered functions together, substituting only the VM console.
async function flutter() {
  const snapshot = Deno.env.get("DART_HELLO_AOT");
  if (!snapshot || !flutterPlugin) {
    throw Error(
      "Set R2FLUTTER_PLUGIN and DART_HELLO_AOT to r2flutter's plugin and macOS hello.aot",
    );
  }
  const methods = await recover(await Deno.realPath(snapshot), [
    "main",
    "print",
  ]);
  if (
    methods.includes("StackOverflow") ||
    methods.split("printToConsole(").length !== 2 ||
    !methods.includes("printToConsole('Hello, Dart!')")
  ) throw Error("Dart pool argument or stack guard lost\n" + methods);
  await Deno.writeTextFile(
    dir + "/hello.dart",
    `import 'dart:io';
void printToConsole(String message) => stdout.writeln(message);
${methods}`,
  );
  const result = await run("dart", "hello.dart");
  if (result !== "Hello, Dart!\n") {
    throw Error("Unexpected Dart output\n" + methods);
  }
  const bins = Deno.env.get("R2FLUTTER_BINS");
  if (!bins) return;
  const path = await Deno.realPath(flutterPlugin);
  for (
    const [sample, owner, field] of [["first", "_ExternalBuffer", "end"], [
      "w0rdle",
      "TextSpan",
      "onExit",
    ]]
  ) {
    const binary = await Deno.realPath(
      bins + "/android/" + sample + "/libapp.so",
    );
    const classes: {
      name: string;
      methods?: { name: string; entry: number }[];
    }[] = JSON.parse(
      await run(r2, "-NNq", "-c", "L " + path + ";r2flutter -q -j -c", binary),
    );
    const matches = classes.filter((c) => c.name.split("@")[0] === owner)
      .flatMap((c) => c.methods ?? []).filter((m) => m.name === "get:" + field);
    if (matches.length !== 1 || !Number.isSafeInteger(matches[0].entry)) {
      throw Error("Missing unique getter " + field);
    }
    const getter = await recoverAt(binary, [
      "0x" + matches[0].entry.toString(16),
    ]);
    if (!getter.includes("return receiver." + field + ";")) {
      throw Error("Missing Dart field\n" + getter);
    }
    const fn = /dynamic (\w+)\(/.exec(getter)?.[1];
    if (!fn) throw Error(getter);
    await Deno.writeTextFile(
      dir + "/getter.dart",
      `class ${owner} { final Object ${field}=Object(); }
${getter}
void main(){final x=${owner}(); if(!identical(${fn}(x), x.${field})) throw StateError('wrong field');}
`,
    );
    await run("dart", "getter.dart");
  }
}

async function dart() {
  const sdk = await Deno.realPath((await run("which", "dart")).trim());
  const runtime = sdk.slice(0, sdk.lastIndexOf("/") + 1) + "dartaotruntime";
  async function execute(name: string, methods: string) {
    const source = `${methods}
 void main(List<String> args) {
   for(final arg in args){
     final x=int.tryParse(arg);
     print([fallback(x),missing(x)]);
     if(x==null) continue;
     print([twice(x),positive(x),diff(x,args.length)]);
   }
 }`;
    await Deno.writeTextFile(dir + "/" + name + ".dart", source);
    await run(
      "dart",
      "compile",
      "aot-snapshot",
      name + ".dart",
      "-o",
      name + ".aot",
    );
    return await run(
      runtime,
      name + ".aot",
      "null",
      "-9223372036854775808",
      "-1",
      "0",
      "1",
      "42",
      "9223372036854775807",
    );
  }
  const expected = await execute(
    "original",
    `
 @pragma("vm:never-inline")
 int fallback(int? x)=>x??7;
 @pragma("vm:never-inline")
 bool missing(int? x)=>x==null;
 @pragma("vm:never-inline")
 int twice(int x)=>x+x;
 @pragma("vm:never-inline")
 bool positive(int x)=>x>0;
 @pragma("vm:never-inline")
 int diff(int x,int y)=>x-y;
 `,
  );
  const methods = await recover("original.aot", [
    "twice",
    "positive",
    "diff",
    "fallback",
    "missing",
  ]);
  if (await execute("rebuilt", methods) !== expected) {
    throw Error("Dart output differs\n" + methods);
  }
}

// Use the importer's own names and signatures. Import only the arithmetic
// overloads under test, avoiding full native analysis of a Unity project.
async function il2cpp() {
  const binary = await Deno.realPath(Deno.env.get("IL2CPP_BINARY") ?? "");
  const unity = await Deno.realPath(Deno.env.get("R2UNITY_PLUGIN") ?? "");
  if (!/^[\w./+-]+$/.test(unity)) {
    throw Error("Expected a simple r2unity plugin path");
  }
  const script = await run(
    r2,
    "-NNq",
    "-e",
    "scr.color=false",
    "-c",
    "L " + unity + ";r2unity-s*",
    binary,
  );
  const methods = new Map<string, string>();
  const imports: string[] = [];
  for (
    const m of script.matchAll(
      /^'@(0x[\da-f]+)'f (sym\.unity\.[\w.]+)\n'@\1'CCu (Method: \[[\w.]+\] public static UnityEngine\.Mathf\.(Min|Max|Clamp)\([\w:,]+\):(float|int))$/gm,
    )
  ) {
    const [, addr, flag, comment, name, type] = m;
    const args = (name === "Clamp" ? ["value", "min", "max"] : ["a", "b"]).map(
      (n) => type + ":" + n,
    );
    if (!comment.endsWith("(" + args.join(",") + "):" + type)) continue;
    if (methods.has(name + type)) {
      throw Error("Ambiguous Mathf method " + comment);
    }
    methods.set(name + type, addr);
    imports.push(
      "'@" + addr + "'f " + flag,
      "'@" + addr + "'CCu " + comment,
      "af @ " + addr,
    );
  }
  if (new Set(methods.values()).size !== 6) {
    throw Error("Expected six distinct Mathf overloads from r2unity-s*");
  }
  await Deno.writeTextFile(dir + "/methods.r2", imports.join("\n") + "\n");
  const source = await run(
    r2,
    "-NNq",
    "-e",
    "scr.color=false",
    ...(/\.(so|dylib)$/.test(plugin) ? ["-c", "L " + plugin] : ["-i", plugin]),
    "-c",
    ". methods.r2;pdqe.lang=csharp > /dev/null;pdqe.recompile=true > /dev/null;pdql " +
      [...methods.values()].join(" "),
    binary,
  );
  await Deno.writeTextFile(
    dir + "/Managed.cs",
    `using System;
class Managed {
${source}
static void Check(float actual,float expected){
 if(BitConverter.ToInt32(BitConverter.GetBytes(actual),0)!=BitConverter.ToInt32(BitConverter.GetBytes(expected),0))throw new Exception("float mismatch");
}
static void Main(){
 foreach(float a in new float[]{float.NaN,float.NegativeInfinity,-1,-0f,0f,1,float.PositiveInfinity})
 foreach(float b in new float[]{float.NaN,-1,-0f,0f,1}){
 Check(Min(a,b),a<b?a:b);
 Check(Max(a,b),a>b?a:b);
 Check(Clamp(a,b,0),a<b?b:a>0?0:a);
 }
 foreach(int a in new int[]{int.MinValue,-1,0,1,int.MaxValue})
 foreach(int b in new int[]{-1,0,1})
 if(Min(a,b)!=Math.Min(a,b)||Max(a,b)!=Math.Max(a,b)||Clamp(a,b,0)!=(a<b?b:a>0?0:a))throw new Exception("integer mismatch");
}
}`,
  );
  await run("mcs", "-warnaserror", "Managed.cs");
  await run("mono", "Managed.exe");
}

try {
  if (target === "flutter") await flutter();
  else if (language === "il2cpp") await il2cpp();
  else if (language === "csharp") await csharp();
  else if (language === "dart") await dart();
  else throw Error("Unknown target");
  console.log("PASS " + target + " binary roundtrip");
} finally {
  await Deno.remove(dir, { recursive: true });
}
