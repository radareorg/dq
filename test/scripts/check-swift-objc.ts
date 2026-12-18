// Compile fresh synthetic fixtures. Never overwrite a test-suite binary.
if (Deno.build.os !== "darwin" || Deno.build.arch !== "aarch64") {
  throw Error("The Objective-C runtime check requires Darwin ARM64");
}
const tmp = Deno.makeTempDirSync({ prefix: "r2dq-objc-" });
const plugin = Deno.env.get("PLUGIN") ??
  new URL("../../r2dq.r2.js", import.meta.url).pathname;
const swift = Deno.env.get("SWIFTC") ?? "swiftc";
const options = ["-module-name", "Cases", "-module-cache-path", tmp + "/cache"];
function run(exe: string, ...args: string[]) {
  const result = new Deno.Command(exe, { cwd: tmp, args }).outputSync();
  const output = new TextDecoder().decode(result.stdout);
  if (!result.success) {
    throw Error(
      exe + " failed\n" + output + new TextDecoder().decode(result.stderr),
    );
  }
  return output;
}
function addresses(binary: string) {
  const symbols = new Map<string, string>();
  for (const line of run("nm", "-n", binary).split("\n")) {
    const match = /^([\da-f]+) [tT] (.+)$/i.exec(line);
    if (match) symbols.set(match[2], "0x" + match[1]);
  }
  return (name: string) => {
    const address = symbols.get(name);
    if (!address) throw Error("Missing " + name);
    return address;
  };
}
function decompile(file: string, cmd: string, relocs = true) {
  return run(
    Deno.env.get("R2") ?? "r2",
    "-NN",
    "-e",
    "scr.color=0",
    "-e",
    "bin.relocs.apply=" + relocs,
    "-i",
    plugin,
    "-qc",
    "aaa;pdqe.lang=swift;pdqe.recompile=true;" + cmd,
    file,
  );
}
function expect(output: string, ...patterns: RegExp[]) {
  for (const p of patterns) {
    if (!p.test(output)) throw Error("Expected " + p + "\n" + output);
  }
}
try {
  Deno.writeTextFileSync(
    tmp + "/Calls.m",
    `
#import <Foundation/Foundation.h>
#import <objc/message.h>
@interface Probe : NSObject
-(double)blend:(long)a scale:(double)b with:(id)c weight:(float)d;
-(float)flip:(float)a;
-(void)erase;
@end
@implementation Probe
-(double)blend:(long)a scale:(double)b with:(id)c weight:(float)d { return a*b+d; }
-(float)flip:(float)a { return -a; }
-(void)erase {}
@end
@interface Child:Probe
@end
@implementation Child
-(instancetype)init { return [super init]; }
@end
double blendIt(Probe *p,id tag){return [p blend:7 scale:2.5 with:tag weight:1.25f];}
double blendClassic(Probe *p,id tag){
  return ((double(*)(id,SEL,long,double,id,float))objc_msgSend)(
      p,@selector(blend:scale:with:weight:),7,2.5,tag,1.25f);
}
float flipIt(Probe *p){return [p flip:2.5f];}
float shifted(Probe *p){return [p flip:2.5f]+1.0f;}
void eraseIt(Probe *p){[p erase];}
`,
  );
  for (const tail of [false, true]) {
    run(
      "clang",
      "-dynamiclib",
      "-O2",
      ...(tail ? [] : ["-fno-optimize-sibling-calls"]),
      "-framework",
      "Foundation",
      "Calls.m",
      "-o",
      "calls.dylib",
    );
    const addr = addresses("calls.dylib");
    run("strip", "-x", "-o", "stripped.dylib", "calls.dylib");
    for (const relocs of [false, true]) {
      for (const name of ["_blendIt", "_blendClassic"]) {
        const code = decompile(
          "stripped.dylib",
          "s " + addr(name) + ";pdq",
          relocs,
        );
        expect(
          code,
          /-> Double/,
          /return \w+\.blend\(7, scale: 2\.5, with: \w+, weight: 1\.25\)/,
        );
      }
      const code = decompile(
        "stripped.dylib",
        "s " + addr("-[Child init]") + ";pdq;s " + addr("_eraseIt") +
          ";pdq;s " + addr("_flipIt") + ";pdq;pdq;pdqe.lang=objc;pdq",
        relocs,
      );
      expect(
        code,
        /return super\.init\(\)/,
        /\.erase\(\)/,
        /return \[\w+ flip:2\.5f\]/,
      );
      if (code.match(/return \w+\.flip\(2\.5\)/g)?.length !== 2) {
        throw Error(code);
      }
      const shifted = decompile(
        "stripped.dylib",
        "s " + addr("_shifted") + ";pdq",
        relocs,
      );
      expect(shifted, /-> Float/, /\.flip\(2\.5\)/, /\+ 1\)/);
      if (
        shifted.match(/\.flip\(/g)?.length !== 1 ||
        /v0l|bits_to_float/.test(shifted)
      ) throw Error(shifted);
    }
    console.log(
      "PASS stripped " + (tail ? "tail branches" : "calls") +
        " with and without applied relocations",
    );
  }
  const fixture = `
import Foundation
public class Meter:NSObject {
  public var count = 5
  @inline(never) @objc public func fold(_ a:Int, with b:Int)->Int { return a &+ b &+ count }
  @inline(never) @objc public func ratio(_ a:Double, weight b:Int)->Double { return a * Double(b &+ count) }
  @inline(never) @objc public func number()->Int { return count }
}
`;
  Deno.writeTextFileSync(tmp + "/Meter.swift", fixture);
  run(
    swift,
    ...options,
    "-emit-library",
    "-O",
    "Meter.swift",
    "-o",
    "meter.dylib",
  );
  const addr = addresses("meter.dylib");
  const bridges = [
    "4fold_4withS2i_SitFTo",
    "5ratio_6weightS2d_SitFTo",
    "6numberSiyFTo",
  ].map(
    (m) => addr("_$s5Cases5MeterC" + m),
  );
  run("strip", "-x", "-o", "local-stripped.dylib", "meter.dylib");
  for (const binary of ["meter.dylib", "local-stripped.dylib"]) {
    const output = decompile(binary, "pdql " + bridges.join(" "));
    const recovered = output.slice(output.indexOf("import Foundation"));
    expect(
      recovered,
      /return receiver\.fold\(arg1, with: arg2\)/,
      /return receiver\.ratio\(arg1, weight: arg2\)/,
      /return receiver\.number\(\)/,
    );
    Deno.writeTextFileSync(
      tmp + "/main.swift",
      fixture + recovered + `
let meter = Meter()
for n in [-21, 0, 5, 147] {
    meter.count = n
    precondition(objc_number(meter) == n)
    for i in [Int.min, -3, 0, 7, Int.max] {
        precondition(objc_fold(meter, i, with: 3) == meter.fold(i, with: 3))
        precondition(objc_ratio(meter, -2.5, weight: i) == meter.ratio(-2.5, weight: i))
    }
}
`,
    );
    run(swift, ...options, "main.swift", "-o", "recovered");
    run(tmp + "/recovered");
    console.log("PASS recompiled " + binary + " bridges against Swift source");
  }
} finally {
  Deno.removeSync(tmp, { recursive: true });
}
