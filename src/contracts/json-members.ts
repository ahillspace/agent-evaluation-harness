// Run on syntax-checked JSON before using the parsed value. A JSON.parse
// reviver sees only the last occurrence of each name, so inspect the source.
export function* duplicateJsonPaths(
  text: string,
): Generator<(string | number)[]> {
  const objects: Set<string>[] = [];
  const path: (string | number)[] = [];
  // Consume whole strings so punctuation inside values is inert.
  const tokens = /[{}[\],]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu;
  for (const [token] of text.matchAll(tokens)) {
    if (token === "{") {
      objects.push(new Set());
      path.push("");
    } else if (token === "[") path.push(0);
    else if (token === "}" || token === "]") {
      if (token === "}") objects.pop();
      path.pop();
    } else if (token === ",") {
      const index = path.at(-1);
      if (typeof index === "number") path[path.length - 1] = index + 1;
    } else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      path[path.length - 1] = key;
      const names = objects.at(-1)!;
      if (names.has(key)) yield [...path];
      names.add(key);
    }
  }
}

// Provider packet checks classify conflicts by member names only.
export function* duplicateJsonMembers(text: string): Generator<string[]> {
  for (const path of duplicateJsonPaths(text))
    yield path.filter((part) => typeof part === "string");
}

export function hasDuplicateJsonMembers(text: string): boolean {
  return !duplicateJsonPaths(text).next().done;
}
