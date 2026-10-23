// Compile recovered BPF Rust and compare it with the supplied Rust sources.
const root = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
const out = `${root}/test/.out/bpf-runtime`;
const plugin = Deno.env.get("PLUGIN") || `${root}/reflow.r2.js`;
const r2 = Deno.env.get("R2") || "r2";
await Deno.mkdir(out, { recursive: true });
async function run(command: string[], timeout = 60_000): Promise<string> {
  const child = new Deno.Command(command[0], {
    args: command.slice(1),
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  try {
    const result = await child.output();
    const stdout = new TextDecoder().decode(result.stdout),
      stderr = new TextDecoder().decode(result.stderr);
    if (!result.success) {
      throw Error(`${command.join(" ")}\n${stdout}\n${stderr}`);
    }
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}
async function decompile(binary: string, target: string): Promise<string> {
  const output = await run([
    r2,
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-e",
    "bin.relocs.apply=true",
    "-i",
    plugin,
    "-c",
    "aaa",
    "-c",
    "pdqe.lang=rust",
    "-c",
    `pdq @ sym.${target}`,
    binary,
  ]);
  const source = output.slice(output.indexOf("fn ")).trim();
  if (
    !source.startsWith(`fn ${target}(`) ||
    /unimplemented!|unknown_effect|\bcarry\b/.test(source)
  ) throw Error(`Incomplete BPF source for ${target}:\n${output}`);
  return source;
}
const support = `
#[derive(Debug, PartialEq, Eq)]
enum Log { Text(Vec<u8>), Numbers([u64; 5]) }
static LOGS: std::sync::Mutex<Vec<Log>> = std::sync::Mutex::new(Vec::new());
#[no_mangle]
pub unsafe extern "C" fn sol_log_(pointer: *const u8, length: u64) {
    LOGS.lock().unwrap().push(Log::Text(core::slice::from_raw_parts(pointer, length as usize).to_vec()));
}
#[no_mangle]
pub extern "C" fn sol_log_64_(a: u64, b: u64, c: u64, d: u64, e: u64) {
    LOGS.lock().unwrap().push(Log::Numbers([a,b,c,d,e]));
}
fn capture(call: impl FnOnce() -> u64) -> (u64, Vec<Log>) {
    LOGS.lock().unwrap().clear();
    let status = call();
    (status, core::mem::take(&mut *LOGS.lock().unwrap()))
}
`;
for (const name of ["hello", "accounts", "compute", "fail", "loop"]) {
  const loop = name === "loop";
  const binary = loop
    ? `${root}/test/bin/bpf/rust-loop-bpf.o`
    : `${root}/test/solana/bin/${name}.o`;
  const original = loop
    ? `${root}/test/bin/bpf/loop.rs`
    : `${root}/test/solana/programs/${name}/src/lib.rs`;
  const sources = await Promise.all(
    (loop ? ["entrypoint", "run", "step"] : ["entrypoint"]).map((target) =>
      decompile(binary, target)
    ),
  );
  await Deno.writeTextFile(`${out}/${name}-recovered.rs`, sources.join("\n"));
  const noInput = /fn entrypoint\(\)/.test(sources[0]);
  const checks = loop
    ? `
    for value in [0, 1, 2, 5, 20, 64] {
        assert_eq!(recovered::run(value), original::run(value), "loop bound {value}");
    }
    for value in [0, 1, u64::MAX, 1 << 63, u64::MAX / 3 + 1] {
        assert_eq!(recovered::step(value), original::step(value), "step overflow {value}");
    }
  `
    : "";
  const source = `${support}
#[path = ${JSON.stringify(original)}] mod original;
mod recovered {
    use super::{sol_log_, sol_log_64_};
    ${sources.map((s) => s.replace(/^fn /, "pub fn ")).join("\n")}
}
fn main() {
    for count in ${
    loop
      ? "vec![0, 1, 2, 5, 20, 64]"
      : "vec![0, 1, 255, 256, 0x123456789abcdef0, 1 << 63, u64::MAX]"
  } {
        let mut buffer = [0u8; 9];
        buffer[1..].copy_from_slice(&count.to_le_bytes());
        let input = unsafe { buffer.as_mut_ptr().add(1) };
        let expected = capture(|| unsafe { original::entrypoint(input as _) });
        let actual = capture(|| recovered::entrypoint(${
    noInput ? "" : "input as _"
  }));
        assert_eq!(actual, expected, "input {count}");
    }
    assert_eq!(capture(|| recovered::entrypoint(${
    noInput ? "" : "core::ptr::null_mut()"
  })), capture(|| unsafe { original::entrypoint(core::ptr::null_mut()) }), "null input");
    ${checks}
}
`;
  const file = `${out}/${name}.rs`, executable = `${out}/${name}`;
  await Deno.writeTextFile(
    file,
    source.replace(
      "let mut buffer = [0u8; 9];",
      "let count: u64 = count;\n        let mut buffer = [0u8; 9];",
    ),
  );
  await run(["rustc", "--edition=2021", "-Awarnings", file, "-o", executable]);
  await run([executable]);
  console.log(
    `PASS BPF ${name}: recovered Rust compiles and matches source return values and logs`,
  );
}

const integerTargets = ["subtract", "negative", "signed_less", "narrow"];
const integerSources = await Promise.all(
  integerTargets.map((target) =>
    decompile(`${root}/test/bin/bpf/rust-integers-bpf.o`, target)
  ),
);
const integerProgram = `
#[path = ${JSON.stringify(`${root}/test/bin/bpf/integers.rs`)}] mod original;
mod recovered { ${
  integerSources.map((s) => s.replace(/^fn /, "pub fn ")).join("\n")
} }
fn main() {
    assert_eq!(recovered::negative(), original::negative());
    for value in [0u64, 1, 8, 9, 10, u32::MAX as u64, 1 << 32, 1 << 63, u64::MAX] {
        assert_eq!(recovered::subtract(value), original::subtract(value), "subtract {value}");
        assert_eq!(recovered::narrow(value), original::narrow(value), "narrow {value}");
        assert_eq!(recovered::signed_less(value), original::signed_less(value as i64), "signed {value}");
    }
}
`;
await Deno.writeTextFile(`${out}/integers.rs`, integerProgram);
await run([
  "rustc",
  "--edition=2021",
  "-Awarnings",
  `${out}/integers.rs`,
  "-o",
  `${out}/integers`,
]);
await run([`${out}/integers`]);
console.log(
  "PASS BPF integer boundaries: negative immediates, signed comparisons, overflow and ALU32 truncation",
);
