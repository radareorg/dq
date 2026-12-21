// Compile fresh inputs and exercise exactly the methods printed by pdql.
const language = Deno.args[0];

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
  const commands = [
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
 foreach(int n in new int[]{int.MinValue,-1,0,1,42,int.MaxValue}){
 var p=new Probe();
 p.Set(n);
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
async function dart() {
  const sdk = await Deno.realPath((await run("which", "dart")).trim());
  const runtime = sdk.slice(0, sdk.lastIndexOf("/") + 1) + "dartaotruntime";
  async function execute(name: string, methods: string) {
    const source = `${methods}
 void main(List<String> args) {
   for(final arg in args){
     final x=int.parse(arg);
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
 int twice(int x)=>x+x;
 @pragma("vm:never-inline")
 bool positive(int x)=>x>0;
 @pragma("vm:never-inline")
 int diff(int x,int y)=>x-y;
 `,
  );
  const methods = await recover("original.aot", ["twice", "positive", "diff"]);
  if (await execute("rebuilt", methods) !== expected) {
    throw Error("Dart output differs\n" + methods);
  }
}
try {
  if (language === "csharp") await csharp();
  else if (language === "dart") await dart();
  else throw Error("Unknown target");
  console.log("PASS " + language + " binary roundtrip");
} finally {
  await Deno.remove(dir, { recursive: true });
}
