// Run on syntax-checked JSON before using the parsed value. A JSON.parse
// reviver sees only the last occurrence of each name, so inspect the source.
export function assertUniqueJsonMembers(text: string): void {
  const objects: Set<string>[] = [];
  // Consume whole strings so braces and escaped quotes inside values are inert.
  const tokens = /[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/gu;
  for (const [token] of text.matchAll(tokens)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1)) as string;
      const names = objects.at(-1)!;
      if (names.has(key)) throw new SyntaxError("Duplicate JSON member name.");
      names.add(key);
    }
  }
}
