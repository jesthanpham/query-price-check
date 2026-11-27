import { describe, expect, it } from "vitest";
import { fragmentsIn, parseQuery, type FieldNode } from "../src/parse.ts";

/** Finds a field by its response-key path, e.g. "products.edges.node". */
function at(fields: FieldNode[], dotted: string): FieldNode {
  const [head, ...rest] = dotted.split(".");
  const found = fields.find((f) => f.responseKey === head);
  if (!found) throw new Error(`no field ${head}`);
  return rest.length === 0 ? found : at(found.children, rest.join("."));
}

describe("parseQuery", () => {
  it("builds a tree with paths and arguments", () => {
    const [op] = parseQuery(`query Products { products(first: 5) { edges { node { title } } } }`);
    expect(op!.name).toBe("Products");
    const products = at(op!.fields, "products");
    expect(products.args).toEqual({ first: 5 });
    expect(at(op!.fields, "products.edges.node.title").path).toEqual([
      "products",
      "edges",
      "node",
      "title",
    ]);
  });

  it("keeps aliases as the response key and in the path", () => {
    const [op] = parseQuery(`{ a: product(id: "1") { id } b: product(id: "2") { id } }`);
    expect(op!.fields.map((f) => f.responseKey)).toEqual(["a", "b"]);
    expect(op!.fields.map((f) => f.name)).toEqual(["product", "product"]);
    expect(at(op!.fields, "b.id").path).toEqual(["b", "id"]);
  });

  it("inlines named fragments", () => {
    const [op] = parseQuery(`
      query { product(id: "1") { ...P } }
      fragment P on Product { title handle }
    `);
    expect(at(op!.fields, "product").children.map((c) => c.name)).toEqual(["title", "handle"]);
  });

  it("inlines nested fragments", () => {
    const [op] = parseQuery(`
      query { product(id: "1") { ...A } }
      fragment A on Product { title ...B }
      fragment B on Product { handle }
    `);
    expect(at(op!.fields, "product").children.map((c) => c.name)).toEqual(["title", "handle"]);
  });

  it("merges a field selected twice (directly and via a fragment)", () => {
    const [op] = parseQuery(`
      query { product(id: "1") { title featuredImage { url } ...P } }
      fragment P on Product { title featuredImage { altText } }
    `);
    const product = at(op!.fields, "product");
    expect(product.children.map((c) => c.name)).toEqual(["title", "featuredImage"]);
    expect(at(op!.fields, "product.featuredImage").children.map((c) => c.name)).toEqual([
      "url",
      "altText",
    ]);
  });

  it("keeps type conditions only when siblings use two or more types", () => {
    const [op] = parseQuery(`{
      node(id: "1") { id ... on Product { title } ... on Collection { handle } }
    }`);
    const node = at(op!.fields, "node");
    expect(node.children.map((c) => [c.name, c.onType])).toEqual([
      ["id", undefined],
      ["title", "Product"],
      ["handle", "Collection"],
    ]);
  });

  it("substitutes variables and declared defaults", () => {
    const [op] = parseQuery(
      `query ($n: Int = 10, $m: Int) { a: products(first: $n) { nodes { id } } b: orders(last: $m) { nodes { id } } }`,
      { m: 3 },
    );
    expect(at(op!.fields, "a").args).toEqual({ first: 10 });
    expect(at(op!.fields, "b").args).toEqual({ last: 3 });
  });

  it("marks a variable with no value as undefined", () => {
    const [op] = parseQuery(`query ($n: Int) { products(first: $n) { nodes { id } } }`);
    const products = at(op!.fields, "products");
    expect("first" in products.args).toBe(true);
    expect(products.args.first).toBeUndefined();
  });

  it("honors @skip and @include", () => {
    const [op] = parseQuery(
      `query ($yes: Boolean = true) { shop { name @skip(if: true) email @include(if: $yes) id @include(if: false) } }`,
    );
    expect(at(op!.fields, "shop").children.map((c) => c.name)).toEqual(["email"]);
  });

  it("returns one entry per operation", () => {
    const ops = parseQuery(`query A { shop { id } } query B { shop { name } }`);
    expect(ops.map((o) => o.name)).toEqual(["A", "B"]);
  });

  it("refuses mutations", () => {
    expect(() => parseQuery(`mutation { productDelete(input: {id: "1"}) { deletedProductId } }`)).toThrow(
      /Only queries/,
    );
  });

  it("reports unknown and self-referencing fragments", () => {
    expect(() => parseQuery(`{ shop { ...Missing } }`)).toThrow(/Unknown fragment/);
    expect(() => parseQuery(`{ shop { ...A } } fragment A on Shop { ...A }`)).toThrow(/itself/);
  });

  it("throws on syntax errors", () => {
    expect(() => parseQuery(`{ shop { `)).toThrow();
  });
});

describe("parseQuery options and validity", () => {
  it("refuses two fields with the same key but different arguments", () => {
    expect(() => parseQuery(`{ products(first: 1) { nodes { id } } products(first: 250) { nodes { id } } }`)).toThrow(
      /selected twice/,
    );
  });
  it("still merges the same field with the same arguments in any order", () => {
    const [op] = parseQuery(`{ a: products(first: 1, reverse: true) { nodes { id } } a: products(reverse: true, first: 1) { nodes { title } } }`);
    expect(op!.fields).toHaveLength(1);
  });
  it("useDefaults: false ignores declared variable defaults", () => {
    const q = `query ($n: Int = 10, $v: Boolean = false) { products(first: $n) { nodes { id } } shop @include(if: $v) { name } }`;
    const [withDefaults] = parseQuery(q);
    const [worst] = parseQuery(q, {}, { useDefaults: false });
    expect(withDefaults!.fields.map((f) => f.name)).toEqual(["products"]);
    expect(worst!.fields.map((f) => f.name)).toEqual(["products", "shop"]);
    expect(worst!.fields[0]!.args.first).toBeUndefined();
  });
  it("uses fragments shared from another file", () => {
    const shared = fragmentsIn(`fragment P on Product { title }`);
    const [op] = parseQuery(`{ product(id: "1") { ...P } }`, {}, { sharedFragments: shared });
    expect(op!.fields[0]!.children.map((c) => c.name)).toEqual(["title"]);
  });
  it("returns no operations for a fragments-only file", () => {
    expect(parseQuery(`fragment P on Product { title }`)).toEqual([]);
  });
});
