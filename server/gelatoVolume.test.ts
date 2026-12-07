import { describe, expect, it } from "vitest";
import { gelatoLitersSchema } from "../shared/gelatoVolume";

describe("manual gelato volume", () => {
  it.each([
    ["12.5", "12.50"], ["3,25", "3.25"], ["0", "0.00"], ["0,01", "0.01"],
    ["000.9", "0.90"], ["99999999.99", "99999999.99"],
  ])("stores %s at the decimal precision of the database", (value, expected) => {
    expect(gelatoLitersSchema.parse(value)).toBe(expected);
  });

  it.each(["", " ", "-1", "1.234", "1e2", "1,234.56", "100000000", "NaN"])("rejects invalid input %j", value => {
    expect(gelatoLitersSchema.safeParse(value).success).toBe(false);
  });
});
