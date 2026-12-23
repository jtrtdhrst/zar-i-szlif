# Build-time vendor bundle

`panel-ssr.mjs` renders the published Plasmic user panel to static HTML during
the web build (`app/web/scripts/panel-login.mjs`). It is **not** shipped to the
browser and must never be copied into `app/web/public/`.

Provenance:

- Source entry: `renderPlasmicPage({ projectId, token, host, component, revision })`
  using `react@18`, `react-dom@18` (`react-dom/server`) and
  `@plasmicapp/loader-react@2.0.34`.
- Generated with `npx esbuild entry.mjs --bundle --platform=node --format=esm
  --target=node24 --minify`.
- The committed file has trailing whitespace stripped so the repository's
  `git diff --check` PR baseline passes. That only trims a space at the end of
  two bundled error-message strings and a license comment; re-run
  `sed -i 's/[[:space:]]*$//' panel-ssr.mjs` after regenerating.
- The project API token is never passed to this bundle through an ARG or ENV:
  Docker mounts it as the BuildKit secret `product_plasmic_api_token` and the
  build reads `PRODUCT_PLASMIC_API_TOKEN_FILE`.
- Licenses: React is MIT; `@plasmicapp/loader-react` and its `@plasmicapp/*`
  dependencies are MIT. The upstream license texts apply to the bundled code.

Regenerate only after a loader upgrade, and re-run
`node --test web/scripts/panel-login.test.mjs` plus the web build. The page falls
back to `/auth/` when the bundle cannot render.

Entry source:

```js
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  initPlasmicLoader,
  extractPlasmicQueryDataFromElement,
  PlasmicRootProvider,
  PlasmicComponent,
} from "@plasmicapp/loader-react";

export async function renderPlasmicPage({ projectId, token, host, component, revision }) {
  if (!projectId || !token) throw new Error("missing Plasmic project configuration");
  const loader = initPlasmicLoader({
    projects: [{ id: projectId, token, ...(revision ? { version: revision } : {}) }],
    host,
    platform: "react",
  });
  const pages = await loader.fetchPages();
  const page =
    (component && pages.find((p) => p.name === component)) ||
    pages.find((p) => p.path === "/") ||
    pages[0];
  if (!page) throw new Error("the published Plasmic project has no page component");
  const prefetchedData = await loader.fetchComponentData(page.name);
  const element = React.createElement(
    PlasmicRootProvider,
    { loader, prefetchedData },
    React.createElement(PlasmicComponent, { component: page.name })
  );
  const prefetchedQueryData = await extractPlasmicQueryDataFromElement(
    loader,
    { name: page.name },
    element
  );
  const html = renderToStaticMarkup(
    React.createElement(
      PlasmicRootProvider,
      { loader, prefetchedData, prefetchedQueryData },
      React.createElement(PlasmicComponent, { component: page.name })
    )
  );
  return { html, component: page.name, path: page.path };
}
```
