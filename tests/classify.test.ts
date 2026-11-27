import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.ts";
import { parseQuery } from "../src/parse.ts";

function firstField(query: string) {
  return parseQuery(query)[0]!.fields[0]!;
}

describe("classify", () => {
  it("a field with no selection set is a scalar", () => {
    expect(classify(firstField(`{ __typename }`))).toBe("scalar");
  });

  it("a field with first or last is a connection", () => {
    expect(classify(firstField(`{ products(first: 1) { nodes { id } } }`))).toBe("connection");
    expect(classify(firstField(`{ products(last: 1) { nodes { id } } }`))).toBe("connection");
  });

  it("a selection containing edges, nodes or pageInfo is a connection", () => {
    expect(classify(firstField(`{ products { edges { node { id } } } }`))).toBe("connection");
    expect(classify(firstField(`{ products { nodes { id } } }`))).toBe("connection");
    expect(classify(firstField(`{ products { pageInfo { hasNextPage } } }`))).toBe("connection");
  });

  it("anything else with a selection set is an object", () => {
    expect(classify(firstField(`{ shop { name } }`))).toBe("object");
  });
});
