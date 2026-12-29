import test from "node:test";
import assert from "node:assert/strict";
import { completeGoogleCallback } from "../panel/public/integrations/google/callback/core.js";
import { SUPABASE_SESSION_KEY } from "../panel/public/auth/session.js";

const callbackUrl = "https://panel.example/callback?code=abcdefgh12345678&state=abcdefghijklmnopqrstuvwxyz";
const storage = {
  getItem: function (key) {
    if (key !== SUPABASE_SESSION_KEY) return null;
    return JSON.stringify({ access_token: "supabase-token", expires_at: 4102444800, user: { id: "user-1" } });
  },
};
const cases = [
  [400, "invalid_request", "Kod połączenia z Google wygasł lub jest nieprawidłowy. Spróbuj ponownie z panelu."],
  [401, "auth_expired", "Sesja Supabase wygasła. Zaloguj się i rozpocznij połączenie ponownie z panelu."],
  [409, "google_reconnect_required", "Nie udało się dokończyć połączenia z Google. Spróbuj ponownie z panelu."],
  [503, "google_upstream_error", "Usługa Google jest chwilowo niedostępna. Spróbuj ponownie z panelu."],
];
test("callback HTTP errors preserve mapped and fallback responses", async function (t) {
  for (const item of cases) {
    const status = item[0];
    const code = item[1];
    const message = item[2];
    await t.test(String(status), async function () {
      const result = await completeGoogleCallback({
        pageUrl: callbackUrl,
        storage: storage,
        fetchImpl: async function () { return { ok: false, status: status }; },
      });
      assert.deepEqual(result, { ok: false, code: code, message: message });
    });
  }
});
