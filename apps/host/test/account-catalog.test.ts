import { expect, it } from "vitest";
import { advertisesModels, parseAccountModels, parseNativeModels } from "../src/account-catalog.js";

it("keeps provider-qualified OpenCode IDs and rejects mixed diagnostics", () => {
  expect(parseNativeModels("opencode", "one/family~fast\ntwo/family~fast").choices).toHaveLength(2);
  for (const output of ["", "one/model\none/model", "warning\ntwo/model"])
    expect(() => parseNativeModels("opencode", output)).toThrow();
});

it("checks Command Code interactive totals and excludes decision-only models", () => {
  const output =
    "Available models · 2 models\nVendor\nalpha  First\nbeta  Second\nPass the full id with --model\njudge  Headless";
  expect(parseNativeModels("command-code", output).choices.map((c) => c.value)).toEqual([
    "alpha",
    "beta",
  ]);
  for (const invalid of [
    output.replace("2 models", "3 models"),
    output.replace("beta", "alpha"),
    output.replace("Pass", "Use"),
  ])
    expect(() => parseNativeModels("command-code", invalid)).toThrow();
});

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
