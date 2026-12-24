import {
  callbackCleanUrl,
  callbackMessage,
  completeGoogleCallback,
  parseGoogleCallback,
} from "./core.js";

const statusNode = document.getElementById("google-callback-status");
const linkNode = document.getElementById("google-callback-link");
const pageUrl = new URL(window.location.href);
const parsed = parseGoogleCallback(pageUrl);

function show(message) {
  if (statusNode) statusNode.textContent = message;
  if (linkNode) linkNode.hidden = false;
}

async function run() {
  if (parsed) {
    try {
      window.history.replaceState(null, "", callbackCleanUrl(pageUrl));
    } catch {
      // A failed URL cleanup never changes the server-side outcome.
    }
  }
  if (!parsed || parsed.kind !== "code") {
    show(callbackMessage(parsed));
    return;
  }
  show(callbackMessage(parsed));
  const result = await completeGoogleCallback({
    pageUrl,
    storage: window.localStorage,
    fetchImpl: window.fetch.bind(window),
  });
  if (result.ok) {
    show("Połączono z Google. Wracam do panelu…");
    window.location.replace("/");
    return;
  }
  show(result.message);
}

void run();
