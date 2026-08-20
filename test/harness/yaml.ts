// Minimal YAML subset parser for reflow test specs.
// Supports: comments, nested maps (2-space indent), lists ("- item" and
// "- key: value" map entries), inline lists [a, b], quoted strings, numbers,
// booleans and plain scalars. Errors loudly on anything else so specs stay
// simple and unambiguous. No external dependencies so tests run offline.

export type YamlValue =
  | string
  | number
  | boolean
  | YamlValue[]
  | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
  lineNo: number;
}

export function parseYaml(source: string): YamlValue {
  const lines: Line[] = [];
  source.split("\n").forEach((raw, idx) => {
    const noComment = stripComment(raw);
    if (noComment.trim() === "") return;
    const indent = noComment.length - noComment.trimStart().length;
    if (indent % 2 !== 0) {
      throw new Error(`yaml:${idx + 1}: indentation must be 2 spaces`);
    }
    lines.push({ indent, text: noComment.trim(), lineNo: idx + 1 });
  });
  const joined = joinFlowContinuations(lines);
  const [value, next] = parseBlock(joined, 0, 0);
  if (next !== joined.length) {
    throw new Error(`yaml:${joined[next].lineNo}: unexpected content`);
  }
  return value;
}

// Net open braces/brackets outside quotes: >0 means a flow map/list spills
// onto the following line(s). Escaped brackets (`\[`, `\{` in unquoted regex
// patterns) are not flow indicators and are ignored.
function flowDepth(text: string): number {
  let depth = 0, inSingle = false, inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && text[i - 1] !== "\\") {
      if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") depth--;
    }
  }
  return depth;
}

// A fmt tool may wrap flow maps/lists (`count: {\n matches: ...\n}`) across
// several lines; the block parser is line-oriented, so merge continuations
// back into their opening line before parsing.
function joinFlowContinuations(lines: Line[]): Line[] {
  const out: Line[] = [];
  for (let i = 0; i < lines.length; i++) {
    let { indent, text, lineNo } = lines[i];
    while (flowDepth(text) > 0 && i + 1 < lines.length) {
      text += " " + lines[++i].text;
    }
    out.push({ indent, text, lineNo });
  }
  return out;
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseBlock(
  lines: Line[],
  start: number,
  indent: number,
): [YamlValue, number] {
  if (start >= lines.length) return [{}, start];
  if (lines[start].text.startsWith("- ") || lines[start].text === "-") {
    return parseList(lines, start, indent);
  }
  return parseMap(lines, start, indent);
}

function parseMap(
  lines: Line[],
  start: number,
  indent: number,
): [YamlValue, number] {
  const map: { [key: string]: YamlValue } = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new Error(`yaml:${line.lineNo}: unexpected indent`);
    }
    if (line.text.startsWith("- ")) break;
    const m = line.text.match(/^([^:]+):(.*)$/);
    if (!m) throw new Error(`yaml:${line.lineNo}: expected "key: value"`);
    const key = m[1].trim();
    const rest = m[2].trim();
    if (rest === "") {
      // nested block (map or list) on following, deeper-indented lines
      if (i + 1 < lines.length && lines[i + 1].indent > indent) {
        const [value, next] = parseBlock(lines, i + 1, lines[i + 1].indent);
        map[key] = value;
        i = next;
      } else {
        map[key] = "";
        i++;
      }
    } else {
      map[key] = parseScalar(rest, line.lineNo);
      i++;
    }
  }
  return [map, i];
}

function parseList(
  lines: Line[],
  start: number,
  indent: number,
): [YamlValue, number] {
  const list: YamlValue[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (
      line.indent !== indent ||
      !(line.text.startsWith("- ") || line.text === "-")
    ) {
      if (line.indent >= indent && list.length > 0 && line.indent > indent) {
        throw new Error(`yaml:${line.lineNo}: unexpected indent in list`);
      }
      break;
    }
    const item = line.text === "-" ? "" : line.text.slice(2).trim();
    if (item === "") {
      const [value, next] = parseBlock(lines, i + 1, lines[i + 1]?.indent ?? 0);
      list.push(value);
      i = next;
    } else if (/^[^:'"[{]*:(\s|$)/.test(item)) {
      // "- key: value" starts an inline map item; deeper lines extend it
      const itemIndent = indent + 2;
      const synthetic: Line = {
        indent: itemIndent,
        text: item,
        lineNo: line.lineNo,
      };
      const rest: Line[] = [synthetic];
      let j = i + 1;
      while (j < lines.length && lines[j].indent >= itemIndent) {
        if (lines[j].indent === indent) break;
        rest.push(lines[j]);
        j++;
      }
      const [value] = parseMap(rest, 0, itemIndent);
      list.push(value);
      i = j;
    } else {
      list.push(parseScalar(item, line.lineNo));
      i++;
    }
  }
  return [list, i];
}

function parseScalar(text: string, lineNo: number): YamlValue {
  if (text.startsWith("{")) {
    if (!text.endsWith("}")) {
      throw new Error(`yaml:${lineNo}: unterminated inline map`);
    }
    const inner = text.slice(1, -1).trim();
    const map: { [key: string]: YamlValue } = {};
    if (inner === "") return map;
    for (const part of splitInline(inner, lineNo)) {
      if (part.trim() === "") continue; // tolerate trailing commas
      const m = part.match(/^([^:]+):(.*)$/);
      if (!m) {
        throw new Error(`yaml:${lineNo}: expected "key: value" in inline map`);
      }
      map[m[1].trim()] = parseScalar(m[2].trim(), lineNo);
    }
    return map;
  }
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) {
      throw new Error(`yaml:${lineNo}: unterminated inline list`);
    }
    const inner = text.slice(1, -1).trim();
    if (inner === "") return [];
    return splitInline(inner, lineNo).map((part) => parseScalar(part, lineNo));
  }
  if (
    (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
    (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
  ) {
    return text.slice(1, -1);
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (/^-?\d+$/.test(text)) return parseInt(text, 10);
  return text;
}

function splitInline(inner: string, lineNo: number): string[] {
  const parts: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (const ch of inner) {
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === "," && !inSingle && !inDouble) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (inSingle || inDouble) {
    throw new Error(`yaml:${lineNo}: unterminated quote in inline list`);
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}
