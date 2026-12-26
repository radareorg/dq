/** Quoted words use JSON escapes. Leave ordinary paths and arguments literal. */
function word(input: string): [string, string] {
  const match = input.match(/^(?:"(?:\\.|[^"\\])*"|[^\s"]+)(?=\s|$)/);
  if (!match) throw Error("Invalid pdq script argument or quoted path");
  const token = match[0];
  return [
    token.startsWith('"') ? JSON.parse(token) : token,
    input.slice(token.length).trimStart(),
  ];
}

export function parseScriptCommand(input: string) {
  let path: string, rest: string;
  if (input.startsWith('"')) {
    [path, rest] = word(input);
  } else {
    // Historically the entire unquoted line was the filename.
    const separator = input.search(/\s+--(?:\s|$)/);
    path = separator < 0 ? input : input.slice(0, separator);
    rest = input.slice(path.length).trimStart();
  }
  if (!path) throw Error("Expected a pdq script path");
  const args: string[] = [];
  if (rest) {
    if (!/^--(?:\s|$)/.test(rest)) {
      throw Error("Expected -- before script arguments");
    }
    rest = rest.slice(2).trimStart();
    while (rest) {
      const [value, tail] = word(rest);
      args.push(value);
      rest = tail;
    }
  }
  return { path, args };
}
