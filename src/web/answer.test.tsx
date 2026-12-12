import { json } from "./ui.js";
import { questionSchema } from "../contracts.js";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Answer } from "./answer.js";
import type { Json } from "../contracts.js";

describe("recorded answer presentation", () => {
  it("renders flat record arrays with their submitted keys and full raw JSON", () => {
    const value = [
      { country: "USA", number_of_invoices: 91 },
      { country: "Canada", number_of_invoices: null },
    ];
    const html = renderToStaticMarkup(<Answer value={value} />);
    expect(html).toContain('<th scope="col">country</th>');
    expect(html).toContain('<th scope="col">number_of_invoices</th>');
    expect(html).toContain("NULL");
    expect(html).toContain("2 recorded rows");
    expect(html).toContain("Recorded answer JSON");
    expect(html).not.toContain("billing_country");
    expect(value[1]?.number_of_invoices).toBeNull();
  });
  it("preserves JSON fallback for empty, nested, and heterogeneous arrays", () => {
    const cases: Json[] = [
      [],
      [{ value: { nested: 12 } }],
      [{ country: "USA" }, { count: 91 }],
      [{ country: "USA" }, "other"],
    ];
    for (const value of cases) {
      const html = renderToStaticMarkup(<Answer value={value} />);
      expect(html).not.toContain("<table");
      expect(html).toContain('class="json-view"');
    }
  });
  it("keeps a decimal string exact", () => {
    const html = renderToStaticMarkup(
      <Answer value={{ type: "numeric", value: "9007199254740993.125" }} />,
    );
    expect(html).toContain("9007199254740993.125");
  });
  it("shows contradictory fields in submitted wrappers", () => {
    const numeric = { type: "numeric", value: 42, answer: 51 };
    const empty = { type: "empty_table", rows: [{ id: "red" }] };
    const html = renderToStaticMarkup(<Answer value={numeric} />);
    expect(html).toContain("42");
    expect(html).toContain("51");
    expect(renderToStaticMarkup(<Answer value={empty} />)).toContain("red");
  });
  it("describes aliases only as reference metadata, never as accepted answers", () => {
    const value = { type: "string", value: "New York", aliases: ["NYC"] };
    const submitted = renderToStaticMarkup(<Answer value={value} />);
    const expected = renderToStaticMarkup(<Answer value={value} reference />);
    expect(submitted).toContain("NYC");
    expect(submitted).not.toMatch(/(accepted|declared) aliases/i);
    expect(expected).toContain("Declared aliases");
    expect(expected).toContain("NYC");
    expect(expected).not.toContain("Accepted aliases");
  });
  it("renders typed tables with their real columns and null values", () => {
    const html = renderToStaticMarkup(
      <Answer
        value={{
          type: "table",
          columns: [
            { name: "region", type: "string" },
            { name: "revenue", type: "decimal" },
          ],
          rows: [{ region: "West", revenue: null }],
        }}
      />,
    );
    expect(html).toContain('<th scope="col">region</th>');
    expect(html).toContain("West");
    expect(html).toContain("NULL");
  });
  it("distinguishes a recorded null answer from missing evidence", () => {
    expect(renderToStaticMarkup(<Answer value={null} />)).toContain("NULL");
    expect(renderToStaticMarkup(<Answer value={undefined} />)).toContain(
      "Not recorded",
    );
  });
});

it.each(["42", "true", "NULL", "", "  ", "line\nbreak", "Not recorded"])(
  "shows JSON text %j explicitly in answers and table cells",
  (text) => {
    const quoted = JSON.stringify(text).replaceAll('"', "&quot;");
    for (const reference of [true, false]) {
      expect(
        renderToStaticMarkup(<Answer value={text} reference={reference} />),
      ).toContain(quoted);
    }
    expect(renderToStaticMarkup(<Answer value={[{ cell: text }]} />)).toContain(
      `<td>${quoted}</td>`,
    );
  },
);

it("shows full JSON when declared table columns cannot represent every submitted row", () => {
  const values: {
    columns: { name: string }[];
    rows: Record<string, Json>[];
  }[] = [
    { columns: [{ name: "amount" }], rows: [{ amount: 2, other: "extra" }] },
    { columns: [{ name: "amount" }], rows: [{ amount: 2 }, {}] },
    { columns: [{ name: "constructor" }], rows: [{ other: "extra" }] },
    {
      columns: [{ name: "amount" }, { name: "amount" }],
      rows: [{ amount: 1 }],
    },
    { columns: [], rows: [{}] },
    { columns: [{ name: "" }], rows: [{ "": 1 }] },
  ];
  for (const fields of values) {
    const value = { type: "table", ...fields };
    const html = renderToStaticMarkup(<Answer value={value} />);
    expect(html).not.toContain("<table");
    expect(html).toContain('class="json-view"');
    expect(html).not.toContain("Not recorded");
    for (const row of fields.rows) {
      for (const cell of Object.values(row))
        expect(html).toContain(String(cell));
    }
  }
});

it("retains own cells named constructor in declared column order", () => {
  const value = {
    type: "table",
    columns: [{ name: "constructor" }, { name: "amount" }],
    rows: [{ amount: 7, constructor: 3 }],
  };
  const html = renderToStaticMarkup(<Answer value={value} />);
  expect(html).toContain("<td>3</td><td>7</td>");
});

it("keeps ordinary JSON readable and avoids indentation expansion for deep or large answers", () => {
  const small = { a: [1, "two"] };
  expect(json(small)).toBe(JSON.stringify(small, null, 2));
  let deep: Json = Array(2048).fill(0);
  for (let i = 0; i < 200; i++) deep = [deep];
  for (const value of [deep, ["x".repeat(66000)]]) {
    const { expected } = questionSchema.parse({
      id: "q",
      text: "Question",
      expected: value,
    });
    const displayed = json(expected);
    expect(displayed.length).toBe(JSON.stringify(expected).length);
    expect(JSON.parse(displayed)).toEqual(expected);
  }
});

it.each(["empty_table", "null_scalar", "unanswerable", "clarification"])(
  "shows authored explanations for %s alongside a reason when supplied",
  (type) => {
    const explanation = "No rows met the filter.";
    for (const reason of [undefined, "Outside date range", explanation]) {
      const value = { type, explanation, ...(reason ? { reason } : {}) };
      const html = renderToStaticMarkup(<Answer value={value} reference />);
      expect(html.split(explanation)).toHaveLength(2);
      if (reason) expect(html).toContain(reason);
      expect(renderToStaticMarkup(<Answer value={value} />)).toContain(
        'class="json-view"',
      );
    }
  },
);
