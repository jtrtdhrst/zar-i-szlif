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

const flush = () => new Promise((resolve) => setImmediate(resolve));
const okResponse = (data) => ({ ok: true, json: async () => ({ data }) });
const errorResponse = (message) => ({ ok: false, json: async () => ({ message }) });
const activity = (title) => ({ title, category: "terenowa", description: `${title} description`, duration_minutes: 45 });

// The app keeps its catalog cache in IndexedDB. This fake stores entries in a Map and
// satisfies only the request/transaction callbacks the cache helpers use.
function makeIndexedDb(seed = []) {
  const entries = new Map(seed.map((entry) => [entry.key, entry]));
  const db = {
    objectStoreNames: { contains: () => true },
    createObjectStore() {},
    transaction: () => ({
      objectStore: () => ({
        get: (key) => {
          const request = {};
          queueMicrotask(() => {
            request.result = entries.get(key);
            request.onsuccess?.();
          });
          return request;
        },
        put: (value) => entries.set(value.key, value),
      }),
      set oncomplete(fn) { queueMicrotask(fn); },
      set onerror(fn) {},
    }),
  };
  return {
    entries,
    api: {
      open: () => ({
        result: db,
        set onupgradeneeded(fn) {},
        set onsuccess(fn) { queueMicrotask(fn); },
        set onerror(fn) {},
      }),
    },
  };
}

function bootApp({ cache } = {}) {
  const listeners = {};
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "" });
    return elements.get(id);
  };
  const storage = new Map();
  const fetchCalls = [];
  const indexedDb = cache || makeIndexedDb();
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
    indexedDB: indexedDb.api,
    fetch: (url) => {
      const call = { url };
      call.promise = new Promise((resolve, reject) => {
        call.resolve = resolve;
        call.reject = reject;
      });
      fetchCalls.push(call);
      return call.promise;
    },
    document: {
      body: { append() {} },
      getElementById: (id) => element(id),
      addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
      querySelector: () => null,
      querySelectorAll: () => [],
    },
  };
  vm.runInNewContext(
    `${registryRuntime}\n${source}\nglobalThis.__app={S,search,render,activityPickerResults};`,
    context,
  );
  const fire = async (type, event) => {
    for (const listener of listeners[type] || []) await listener(event);
  };
  return { app: context.__app, root: element("root"), results: element("results"), fire, fetchCalls, indexedDb };
}

const actionEvent = (dataset) => ({
  target: {
    dataset: {},
    matches: () => false,
    closest: (selector) => (selector === "[data-action]" ? { dataset } : null),
  },
});

// 1. Reversed completion: the response for the newest filter wins even when it resolves first.
{
  const { app, results, fetchCalls } = bootApp();
  const { S } = app;
  const firstSearch = app.search();
  await flush();
  assert.equal(fetchCalls.length, 1);
  S.filters.level = "odkrywcy";
  const secondSearch = app.search();
  await flush();
  assert.equal(fetchCalls.length, 2, "both filter requests were started");
  fetchCalls[1].resolve(okResponse([activity("B activity")]));
  await flush();
  assert.equal(S.apiData[0].title, "B activity");
  fetchCalls[0].resolve(okResponse([activity("A activity")]));
  await Promise.all([firstSearch, secondSearch]);
  assert.equal(S.apiData[0].title, "B activity", "late A response must not replace B results");
  assert.match(results.innerHTML, /B activity/);
  assert.doesNotMatch(results.innerHTML, /A activity/);
}

// 2. Cached refresh: a background refresh of an older cached filter must not replace newer results.
{
  const api = "https://panel.kompaszbiorek.pl/api/activities?";
  const cache = makeIndexedDb([{
    key: `activities::${api}`,
    version: 1,
    items: [activity("Cached activity")],
    storedAt: Date.now() - 7 * 60 * 60 * 1000,
  }]);
  const { app, fetchCalls } = bootApp({ cache });
  const { S } = app;
  const cachedSearch = app.search();
  await flush();
  assert.equal(S.apiData[0].title, "Cached activity");
  assert.equal(fetchCalls.length, 1, "stale cache triggers one background refresh");
  S.filters.level = "zwiadowcy";
  const freshSearch = app.search();
  await flush();
  assert.equal(fetchCalls.length, 2);
  fetchCalls[1].resolve(okResponse([activity("Fresh B")]));
  await flush();
  assert.equal(S.apiData[0].title, "Fresh B");
  fetchCalls[0].resolve(okResponse([activity("Refreshed A")]));
  await Promise.all([cachedSearch, freshSearch]);
  await flush();
  assert.equal(S.apiData[0].title, "Fresh B", "background refresh must not replace newer results");
  assert.equal(cache.entries.get(`activities::${api}`).items[0].title, "Refreshed A", "refresh still updates the cache");
}

// 3. Picker: selection uses the catalog the picker rendered, not a later result set.
{
  const { app, root, fire, fetchCalls } = bootApp();
  const { S } = app;
  const pickerOpen = fire("click", actionEvent({ action: "open-activity-picker", activityPickerTarget: "plan", planIndex: "0" }));
  await flush();
  assert.equal(fetchCalls.length, 1);
  fetchCalls[0].resolve(okResponse([activity("Picker One"), activity("Picker Two")]));
  await pickerOpen;
  assert.match(root.innerHTML, /Picker One/);
  const search = app.search();
  await flush();
  fetchCalls[1].resolve(okResponse([activity("Results activity")]));
  await search;
  assert.equal(S.apiData[0].title, "Results activity");
  await fire("click", actionEvent({ action: "replace-plan-activity", activityIndex: "0" }));
  assert.equal(S.plan[0].activity, "Picker One", "picker selection must use the rendered picker catalog");
}

// 4. Failure: a late error from an older request must not replace newer successful results.
{
  const { app, results, fetchCalls } = bootApp();
  const { S } = app;
  const firstSearch = app.search();
  await flush();
  S.filters.level = "odkrywcy";
  const secondSearch = app.search();
  await flush();
  fetchCalls[1].resolve(okResponse([activity("B activity")]));
  await flush();
  fetchCalls[0].resolve(errorResponse("A failed"));
  await Promise.all([firstSearch, secondSearch]);
  assert.match(results.innerHTML, /B activity/);
  assert.doesNotMatch(results.innerHTML, /A failed/, "late error must not replace newer results");
}

console.log("Activity search race test passed");
