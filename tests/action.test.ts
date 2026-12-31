// action.yml can only run on GitHub, but its safety rule can be checked here: inputs reach the
// shell script as environment variables only, never pasted into it.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const lines = readFileSync("action.yml", "utf8").split("\n");

describe("action.yml", () => {
  it("uses ${{ }} expressions only as environment values", () => {
    const expressions = lines.filter((l) => !l.trim().startsWith("#") && l.includes("${{"));
    expect(expressions.length).toBeGreaterThan(0);
    for (const l of expressions) expect(l).toMatch(/^\s+QPC_[A-Z]+: \$\{\{ (inputs\.\w+|github\.action_path\/bin\/qpc\.mjs|github\.action_path)[^}]* \}\}/);
  });

  it("passes every input through an environment variable", () => {
    const names = [...readFileSync("action.yml", "utf8").matchAll(/^ {2}(\w+):\n {4}description:/gm)].map((m) => m[1]);
    expect(names).toEqual(["paths", "max", "schema", "format"]);
    for (const name of names) expect(lines.some((l) => l.includes(`\${{ inputs.${name} }}`))).toBe(true);
  });
});
