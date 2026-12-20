import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../src/static-app-v2.js", import.meta.url), "utf8");
const registryRuntime = (await Promise.all([
  "../../../registry/kompas/ui/kompas-button.js",
  "../../../registry/kompas/components/brand-header.js",
  "../../../registry/kompas/blocks/stage-checklist.js",
  "../../../registry/kompas/shells/app-shell.js",
].map((path) => readFile(new URL(path, import.meta.url), "utf8")))).join("\n").replace(/^export /gm, "");

const DRAFT_KEY = "kompas-zbiorek-draft-v1";

function bootApp(draft) {
  const listeners = {};
  const root = { innerHTML: "" };
  const storage = new Map();
  if (draft !== undefined) storage.set(DRAFT_KEY, JSON.stringify(draft));
  const context = {
    URLSearchParams,
    Intl,
    Date,
    console,
    __SKILL_ICON_ASSETS__: {},
    location: { search: "", pathname: "/" },
    history: { replaceState() {} },
    window: { addEventListener() {} },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => { storage.set(key, String(value)); },
    },
    setTimeout() {},
    requestAnimationFrame() {},
    MutationObserver: class { observe() {} },
    document: {
      body: { append() {} },
      getElementById: (id) => (id === "root" ? root : { innerHTML: "" }),
      addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
  vm.runInNewContext(
    `${registryRuntime}\n${source}\nglobalThis.__app={S,render,syncExperimentToProblem,normalizeExperiments};`,
    context,
  );
  const fire = (type, event) => { for (const listener of listeners[type] || []) listener(event); };
  const savedDraft = () => JSON.parse(storage.get(DRAFT_KEY));
  return { app: context.__app, root, fire, savedDraft };
}

const fieldEvent = (field, value) => ({
  target: { dataset: { field }, value, matches: () => false, closest: () => null },
});

const actionEvent = (action) => ({
  target: {
    dataset: {},
    matches: () => false,
    closest: (selector) => (selector === "[data-action]" ? { dataset: { action } } : null),
  },
});

// A saved draft with the full shape saveDraft() persists, used for reload cases.
const baseDraft = () => bootApp().savedDraft();

// 1. Editing then clearing the observation must reach the legacy result used by the history action.
{
  const { app, fire } = bootApp();
  const { S } = app;
  S.problem.statement = "Problem";
  S.history = { rows: [] };
  S.activity.experimentResults = [{ observation: "Observed result" }];
  app.render();
  assert.equal(S.problem.result, "Observed result", "edit is synchronized to the legacy result");

  fire("input", fieldEvent("activity.experimentResults.0.observation", ""));
  assert.equal(S.activity.experimentResults[0].observation, "");
  app.render();
  assert.equal(S.problem.result, "", "an explicitly cleared observation clears the legacy result");

  fire("click", actionEvent("save-history"));
  assert.equal(S.history.rows.at(-1).result, "", "history stores the cleared observation, not a stale value");
}

// 2. Reloading a draft whose observation was cleared must not resurrect the old result.
{
  const draft = baseDraft();
  draft.activity.experimentResults = [{ observation: "" }];
  draft.problem.result = "Observed result";
  const { app } = bootApp(draft);
  assert.equal(app.S.problem.result, "", "cleared observation stays cleared after draft reload");
}

// 3. A genuinely old draft without an observation field keeps its legacy result.
{
  const draft = baseDraft();
  delete draft.activity.experimentResults;
  draft.problem.result = "Legacy result";
  const { app } = bootApp(draft);
  assert.equal(app.S.problem.result, "Legacy result", "legacy result is migrated when the observation field was absent");
}

// 4. A non-empty observation wins over a stale legacy result after reload.
{
  const draft = baseDraft();
  draft.activity.experimentResults = [{ observation: "Edited observation" }];
  draft.problem.result = "Old result";
  const { app } = bootApp(draft);
  assert.equal(app.S.problem.result, "Edited observation");
}

console.log("Experiment observation sync test passed");
