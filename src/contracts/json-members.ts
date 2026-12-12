// Run on syntax-checked JSON before using the parsed value. A JSON.parse
// reviver sees only the last occurrence of each name, so inspect the source.
export function* duplicateJsonMembers(text: string): Generator<string[]> {
  const objects: Set<string>[] = [];
  const path: string[] = [];
  // Consume whole strings so braces and escaped quotes inside values are inert.
  // Only object member names contribute to the path, not array indices.
  const tokens = /[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu;
  for (const [token] of text.matchAll(tokens)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      path.length = objects.length - 1;
      path.push(key);
      const names = objects.at(-1)!;
      if (names.has(key)) yield [...path];
      names.add(key);
    }
  }
}

export function hasDuplicateJsonMembers(text: string): boolean {
  return !duplicateJsonMembers(text).next().done;
}
