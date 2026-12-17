// The JS/TS template-string scanner: which templates count as GraphQL, and the line each is on
// (results point at `file:line`, so a wrong line sends people to the wrong query).
import { describe, expect, it } from "vitest";
import { snippetsIn, templateStrings } from "../src/sources.ts";

describe("templateStrings", () => {
  it("reports the line of each opening backtick", () => {
    const source = ["`a`", "", "const q = gql`", "  query { shop { name } }", "`;", "x(`b`)"].join("\n");
    expect(templateStrings(source).map((t) => [t.line, t.body.trim()])).toEqual([
      [1, "a"],
      [3, "query { shop { name } }"],
      [6, "b"],
    ]);
  });

  it("gives a template nested inside ${...} its own line", () => {
    const source = ["const Q = gql`", "  query { ...F }", "  ${gql`", "    fragment F on Shop { name }", "  `}", "`;"].join("\n");
    const found = templateStrings(source);
    expect(found.map((t) => t.line)).toEqual([1, 3]);
    expect(found[0]!.hadPlaceholders).toBe(true);
    expect(found[1]!.body).toContain("fragment F on Shop");
  });

  it("counts lines the same with Windows line endings", () => {
    const source = "// one\r\n// two\r\nconst q = gql`{ shop { name } }`;\r\n";
    expect(templateStrings(source).map((t) => t.line)).toEqual([3]);
  });

  it("stays fast on a large file with many templates", () => {
    const chunk = "const x = 1;\n".repeat(20) + "const Q = gql`query { shop { name } }`;\n";
    const source = chunk.repeat(2000);
    const start = performance.now();
    const found = templateStrings(source);
    expect(found).toHaveLength(2000);
    expect(found.at(-1)!.line).toBe(2000 * 21);
    // Was quadratic (about 1 s here); now linear. The bound is loose so slow CI machines pass.
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("snippetsIn", () => {
  it("keeps tagged templates and #graphql templates, and drops ordinary ones", () => {
    const source = [
      "const a = `hello ${name}`;",
      "const b = gql`{ shop { name } }`;",
      "admin.graphql(`#graphql",
      "  query Home { shop { id } }`);",
      "const c = `#graphqlish not a marker`;",
    ].join("\n");
    expect(snippetsIn("app/route.tsx", source).map((s) => s.label)).toEqual(["app/route.tsx:2", "app/route.tsx:3"]);
  });

  it("reads a .graphql file whole, and ignores other extensions", () => {
    expect(snippetsIn("q.graphql", "{ shop { name } }")).toEqual([
      { label: "q.graphql", text: "{ shop { name } }", hadPlaceholders: false },
    ]);
    expect(snippetsIn("notes.md", "const b = gql`{ shop { name } }`;")).toEqual([]);
  });
});
