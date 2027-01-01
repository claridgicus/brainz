/** REST concept-list filter (GET /api/vaults/:id/concepts?type=…). */
import { describe, expect, it } from "vitest";
import { listQuerySchema } from "#lib/server/concept-list-query.ts";

describe("concepts list query filter", () => {
  it("accepts built-in and custom types (the vault's registry decides, not an enum)", () => {
    for (const type of ["concept", "epic", "risk-item"]) {
      expect(listQuerySchema.parse({ type }).type).toBe(type);
    }
    expect(listQuerySchema.safeParse({ type: "" }).success).toBe(false); // an empty filter must not mean "any"
  });
});
