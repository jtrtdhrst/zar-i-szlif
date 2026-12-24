// Product MCP brand and Google scopes.
//
// The shared Google handler keeps the legacy panel defaults for rollback, but
// the product Worker must show Żar i Szlif and request identity only — no
// Google Drive/Calendar access for a knowledge-only login.
export const PRODUCT_SERVER_INFO = {
  name: "Żar i Szlif",
  description: "Serwer MCP Żar i Szlif. Logowanie przez konto Google — używane wyłącznie do identyfikacji użytkownika.",
};

export const PRODUCT_GOOGLE_SCOPES = ["openid", "email", "profile"];
