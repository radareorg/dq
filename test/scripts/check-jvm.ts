// Consume fresh DEX integration outputs from the JVM runtime targets.
const dir = ".out/jvm";
await Deno.mkdir(dir, { recursive: true });
async function run(command: string, ...args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    cwd: dir,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!result.success) throw Error(command + " failed");
}
async function method(name: string) {
  const source = await Deno.readTextFile(".out/" + name + ".out");
  return source.replace(/^lang = \w+\s*/, "");
}
if (Deno.args.includes("java")) {
  await Deno.writeTextFile(
    dir + "/Division.java",
    `
class Division {
  int clicks;
  void click() { clicks++; }
  static class android { static class util { static class Log {
    static int errors;
    static int e(String tag, String message, Throwable ex) {
      if (!(ex instanceof ArithmeticException)) throw new AssertionError(ex);
      return ++errors;
    }
  }}}
  ${await method("java-try-finally")}
  public static void main(String[] args) {
    Division d = new Division();
    if (d.safeDiv(-17, 4) != -4 || d.clicks != 1 || android.util.Log.errors != 0 ||
        d.safeDiv(1, 0) != 0 || d.clicks != 2 || android.util.Log.errors != 1)
      throw new AssertionError();
  }
}
`,
  );
  await run("javac", "Division.java");
  await run("java", "Division");
  console.log("PASS Java division, handler binding and finally");
}
if (Deno.args.includes("kotlin")) {
  await Deno.writeTextFile(
    dir + "/Recovered.kt",
    `
class Point(val x: Int, val y: Int) {
  ${await method("kotlin-data-class-equals")}
}
object Log {
  var errors = 0
  fun e(tag: String, message: String, ex: Throwable): Int {
    check(ex is ArithmeticException)
    return ++errors
  }
}
var clicks = 0
fun click() { clicks++ }
${await method("kotlin-try-finally")}
fun main() {
  val p = Point(1,2)
  check(p.equals(p) && p == Point(1,2))
  check(p != Point(2,2) && p != Point(1,3) && !p.equals(null) && !p.equals("x"))
  check(safeDiv(-17,4) == -4 && clicks == 1 && Log.errors == 0)
  check(safeDiv(1,0) == 0 && clicks == 2 && Log.errors == 1)
}
`,
  );
  await run("kotlinc", "Recovered.kt", "-d", "recovered.jar");
  await run("kotlin", "-classpath", "recovered.jar", "RecoveredKt");
  console.log(
    "PASS Kotlin reference and field equality, exception and finally",
  );
}
