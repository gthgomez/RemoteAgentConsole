import { expect, it } from "vitest";
import { advertisesModels, parseAccountModels } from "../src/account-catalog.js";

it("requires an explicit model listing command", () => {
  expect(
    advertisesModels("Commands:\r\n  models    List available models\r\n  usage    Usage"),
  ).toBe(true);
  expect(advertisesModels("  --model   Select one of the models")).toBe(false);
  expect(advertisesModels("")).toBe(false);
});

it("groups only matching native effort variants and preserves unknown names", () => {
  const result = parseAccountModels(
    "new-high\tNew (High)\r\nnew-low\tNew (Low)\r\nother-low\tNew\n",
  );
  expect(result.choices).toEqual([
    { value: "new", label: "New" },
    { value: "other-low", label: "New" },
  ]);
});

it("rejects partial, empty or ambiguous account catalogs", () => {
  for (const text of ["", "x\tX\nwarning", "x\tOne\nx\tTwo", "x\tX\u001b", "x\tX\tY"]) {
    expect(() => parseAccountModels(text)).toThrow();
  }
});
