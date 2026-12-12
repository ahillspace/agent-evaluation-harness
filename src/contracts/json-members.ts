// Run on syntax-checked JSON before using the parsed value. A JSON.parse
// reviver sees only the last occurrence of each name, so inspect the source.
export function hasDuplicateJsonMembers(
  text: string,
  ignoredRootFields?: ReadonlySet<string>,
): boolean {
  const objects: Set<string>[] = [];
  let ignored = false;
  // Consume whole strings so braces and escaped quotes inside values are inert.
  const tokens = /[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu;
  for (const [token] of text.matchAll(tokens)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (objects.length === 1) ignored = ignoredRootFields?.has(key) ?? false;
      if (ignored) continue;
      const names = objects.at(-1)!;
      if (names.has(key)) return true;
      names.add(key);
    }
  }
  return false;
}
