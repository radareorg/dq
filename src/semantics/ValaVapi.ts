import type { ValaBindings, ValaMethodBinding } from "./ValaBindings.ts";

interface SourceMethod {
  native: string;
  ownerCType: string;
  owner: string;
  member: string;
  parameters: string[];
  result: string;
}
interface Scope {
  source: string;
  cprefix: string;
  lower: string;
  ownerCType?: string;
}
const name = /^[A-Za-z_]\w*$/;
const snake = (value: string) =>
  value.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
const canonical = (type: string) =>
  type.replace(/^int32(?=\??$)/, "int").replace(/^uint32(?=\??$)/, "uint");

/** A bounded declaration subset, not an approximate Vala program parser.
 * Bodies, properties, static/generic/async methods and ABI-changing attributes
 * never supply an instance binding. Unknown declarations are skipped whole.
 */
export function proveValaBindings(
  gir: ValaBindings,
  source: string,
): ValaBindings {
  const empty: ValaBindings = { methods: new Map(), objectTypes: new Map() };
  if (source.length > 16_000_000) return empty;
  let conditional = 0, preprocessorValid = true;
  source = source.split("\n").map((line) => {
    const directive = /^\s*#(if|ifdef|ifndef|elif|else|endif)\b/.exec(line);
    if (directive) {
      if (["if", "ifdef", "ifndef"].includes(directive[1])) conditional++;
      else if (directive[1] === "endif") conditional--;
      if (conditional < 0) preprocessorValid = false;
      return ["if", "ifdef", "ifndef"].includes(directive[1]) &&
          conditional === 1
        ? ";"
        : "";
    }
    return conditional ? "" : line;
  }).join("\n");
  if (conditional !== 0 || !preprocessorValid) return empty;
  const tokens = source.match(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|[A-Za-z_]\w*|[^\s]/g,
  )?.filter((token) => !token.startsWith("/*") && !token.startsWith("//")) ??
    [];
  if (
    tokens.length > 1_000_000 ||
    tokens.some((token, index) =>
      token === '"' || token === "/" && tokens[index + 1] === "*"
    )
  ) return empty;
  let at = 0, valid = true;
  const methods = new Map<string, SourceMethod>();
  const ambiguous = new Set<string>();
  const objects = new Map<string, string>();
  const ambiguousObjects = new Set<string>();
  const putObject = (native: string, source: string) => {
    if (objects.has(native) || ambiguousObjects.has(native)) {
      objects.delete(native);
      ambiguousObjects.add(native);
    } else objects.set(native, source);
  };
  const attributes = (): { code: Record<string, string>; unsafe: boolean } => {
    const code: Record<string, string> = {};
    let unsafe = false;
    while (tokens[at] === "[") {
      at++;
      let depth = 1;
      const values: string[] = [];
      while (at < tokens.length && depth) {
        const token = tokens[at++];
        if (token === "[") depth++;
        if (token === "]") depth--;
        if (depth) values.push(token);
      }
      if (depth) {
        valid = false;
        break;
      }
      if (values[0] !== "CCode") {
        if (!["Version", "Deprecated"].includes(values[0])) unsafe = true;
        continue;
      }
      if (values[1] !== "(" || values[values.length - 1] !== ")") {
        unsafe = true;
        continue;
      }
      let index = 2;
      while (index < values.length - 1) {
        const key = values[index++];
        if (values[index++] !== "=" || !key) {
          unsafe = true;
          break;
        }
        const value = values[index++];
        if (value?.startsWith('"') && /^"[^"\\]*"$/.test(value)) {
          code[key] = value.slice(1, -1);
        } else if (value === "true" || value === "false") code[key] = value;
        else unsafe = true;
        if (index < values.length - 1 && values[index++] !== ",") {
          unsafe = true;
          break;
        }
      }
    }
    return { code, unsafe };
  };
  const simpleType = (values: string[]): string | undefined => {
    if (values[0] === "unowned") values = values.slice(1);
    const text = values.join("");
    return /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*\??$/.test(text) ? text : undefined;
  };
  const scope = (parent: Scope, depth: number): void => {
    if (depth > 64) {
      valid = false;
      return;
    }
    while (at < tokens.length && tokens[at] !== "}") {
      const attrs = attributes();
      const head: string[] = [];
      while (at < tokens.length && !["{", ";", "}"].includes(tokens[at])) {
        head.push(tokens[at++]);
      }
      const end = tokens[at++];
      if (end === "}") {
        valid = false;
        return;
      }
      const ns = head.indexOf("namespace"), cls = head.indexOf("class");
      if (end === "{" && (ns >= 0 || cls >= 0)) {
        const isClass = cls >= 0,
          index = isClass ? cls : ns,
          local = head[index + 1];
        if (
          !name.test(local ?? "") || head[index + 2] === "<" || attrs.unsafe ||
          isClass && !head.includes("public")
        ) {
          let braces = 1;
          while (at < tokens.length && braces) {
            const token = tokens[at++];
            if (token === "{") braces++;
            if (token === "}") braces--;
          }
          if (braces) {
            valid = false;
            return;
          }
          if (tokens[at] === ";") at++;
          continue;
        }
        const qualified = parent.source ? parent.source + "." + local : local;
        const native = attrs.code.cname ?? parent.cprefix + local;
        const next: Scope = {
          source: qualified,
          cprefix: attrs.code.cprefix ?? native,
          lower: attrs.code.lower_case_cprefix ??
            parent.lower + snake(local) + "_",
          ownerCType: isClass ? native : undefined,
        };
        if (!isClass) {
          next.cprefix = attrs.code.cprefix ?? parent.cprefix + local;
          next.lower = attrs.code.lower_case_cprefix ??
            parent.lower + snake(local) + "_";
        } else if (name.test(native)) putObject(native + "*", qualified);
        scope(next, depth + 1);
        if (tokens[at++] !== "}") {
          valid = false;
          return;
        }
        if (tokens[at] === ";") at++;
        continue;
      }
      if (end === "{") {
        let braces = 1;
        while (at < tokens.length && braces) {
          const token = tokens[at++];
          if (token === "{") braces++;
          if (token === "}") braces--;
        }
        if (braces) {
          valid = false;
          return;
        }
        if (tokens[at] === ";") at++;
        continue;
      }
      if (end !== ";") {
        valid = false;
        return;
      }
      if (
        !parent.ownerCType || attrs.unsafe || !head.includes("public") ||
        head.some((token) =>
          [
            "static",
            "async",
            "signal",
            "delegate",
            "throws",
            "<",
            ">",
            "[",
            "#",
          ].includes(token)
        )
      ) continue;
      if (
        Object.keys(attrs.code).some((key) =>
          !["cname", "cheader_filename"].includes(key)
        )
      ) continue;
      const open = head.indexOf("(");
      if (open < 2 || head[head.length - 1] !== ")") continue;
      let member = head[open - 1];
      if (head[open - 2] === "@") member = head[open - 1];
      if (!name.test(member)) continue;
      const prefix = head.slice(0, open - 1);
      if (prefix[prefix.length - 1] === "@") prefix.pop();
      const result = simpleType(
        prefix.filter((token) =>
          !["public", "virtual", "abstract", "override", "extern"].includes(
            token,
          )
        ),
      );
      if (!result) continue;
      const args = head.slice(open + 1, -1);
      const chunks: string[][] = [];
      let current: string[] = [];
      for (const token of args) {
        if (token === ",") {
          chunks.push(current);
          current = [];
        } else current.push(token);
      }
      if (current.length) chunks.push(current);
      const parameters = chunks.map((chunk) => {
        const equals = chunk.indexOf("=");
        if (equals >= 0) chunk = chunk.slice(0, equals);
        if (chunk[chunk.length - 2] === "@") chunk.splice(chunk.length - 2, 1);
        return name.test(chunk[chunk.length - 1] ?? "")
          ? simpleType(chunk.slice(0, -1))
          : undefined;
      });
      if (parameters.some((type) => !type)) continue;
      const native = attrs.code.cname ?? parent.lower + member;
      if (!name.test(native)) continue;
      if (methods.has(native) || ambiguous.has(native)) {
        methods.delete(native);
        ambiguous.add(native);
        continue;
      }
      methods.set(native, {
        native,
        ownerCType: parent.ownerCType,
        owner: parent.source,
        member,
        parameters: parameters as string[],
        result,
      });
    }
  };
  scope({ source: "", cprefix: "", lower: "" }, 0);
  if (!valid || at !== tokens.length) return empty;
  const objectTypes = new Map<string, string>();
  for (const [native, source] of objects) {
    if (gir.objectTypes.has(native)) objectTypes.set(native, source);
  }
  const proven = new Map<string, ValaMethodBinding>();
  for (const [symbol, binding] of gir.methods) {
    const method = methods.get(symbol);
    if (
      !method || method.ownerCType !== binding.ownerCType ||
      objectTypes.get(binding.ownerCType + "*") !== method.owner ||
      method.parameters.length !== binding.parameters.length ||
      canonical(method.result) !== canonical(binding.returnType)
    ) continue;
    if (
      binding.parameters.some((parameter, index) =>
        canonical(parameter.type) !== canonical(method.parameters[index])
      )
    ) continue;
    proven.set(symbol, {
      ...binding,
      owner: method.owner,
      member: method.member,
      returnType: method.result,
      parameters: binding.parameters.map((parameter, index) => ({
        ...parameter,
        type: method.parameters[index],
      })),
    });
  }
  return { methods: proven, objectTypes };
}
