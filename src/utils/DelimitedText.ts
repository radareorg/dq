/** Split on a delimiter only when outside nested brackets. */
export function splitTopLevel(
  text: string,
  delimiter = ",",
): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if ("<([{".includes(char)) depth++;
    else if (">)]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (char === delimiter && depth === 0) {
      result.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}
