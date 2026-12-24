import { describe, expect, it } from "vitest";
import { PRODUCT_GOOGLE_SCOPES, PRODUCT_SERVER_INFO } from "./product-auth.js";

describe("product auth branding and scopes", () => {
  it("declares the Żar i Szlif brand with identity-only Google scopes", () => {
    expect(PRODUCT_SERVER_INFO.name).toBe("Żar i Szlif");
    expect(PRODUCT_SERVER_INFO.description).toContain("Żar i Szlif");
    expect(PRODUCT_SERVER_INFO.description).not.toMatch(/Kompas/i);
    expect(PRODUCT_GOOGLE_SCOPES).toEqual(["openid", "email", "profile"]);
    expect(PRODUCT_GOOGLE_SCOPES.join(" ")).not.toMatch(/drive|calendar|tasks/i);
  });
});
