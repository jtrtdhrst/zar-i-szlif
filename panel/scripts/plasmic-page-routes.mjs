export const PLASMIC_PROJECT_ID="uSQPKY9PsZvrZSxJGSdBbi";export const PLASMIC_PUBLISHED_REVISION=149;export const ROUTE_PAGE_MAP=[{route:"/",page:"Panel Home",pageId:"mcpmy1y8s3gdf4eowzl"},{route:"/panel-login/",page:"NewPage",pageId:"tnSFe1kwfvzI"},{route:"/auth/",page:"Panel Auth",pageId:"mcpmy1yb1628w4bkxtc"},{route:"/integrations/google/callback/",page:"Panel Google Callback",pageId:"mcpmy1yb1jj7xr8h7wz"},{route:"/aktywnosci/planowanie/",page:"Panel Activity Planning",pageId:"mcpmy1yb24mtr6qb6xg"},{route:"/aktywnosci/podsumowanie/",page:"Panel Activity Summary",pageId:"mcpmy1yb2httu8d2jdf"},{route:"/aktywnosci/problemy/",page:"Panel Activity Problems",pageId:"mcpmy1yb2uj4lyqj7gr"},{route:"/eksperymenty/",page:"Panel Experiments",pageId:"mcpmy1yb35nbiqug4so"},{route:"/eksperymenty/eksperyment/",page:"Panel Experiment Detail",pageId:"mcpmy1yb3iw7io613hj"},{route:"/eksperymenty/problem/",page:"Panel Experiment Problem",pageId:"mcpmy1yb3txdbqggm6p"},{route:"/plan-roczny/",page:"Panel Annual Plan",pageId:"mcpmy1yb46y0qnarts7"},{route:"/kontekst-zastepu/",page:"Panel Team Profile",pageId:"mcpmy1yb4oo66o5id9p"},{route:"/kontekst-zastepu/role/",page:"Panel Team Roles",pageId:"mcpmy1yb561dkxyp058"},{route:"/kontekst-zastepu/sprawnosci/",page:"Panel Team Skills",pageId:"mcpmy1yb5ihapjulx54"},{route:"/picker-google/",page:"Panel Google Picker",pageId:"mcpmy1yb5v7mj5w8eua"}];

// Product Auth and the Google OAuth callback keep their existing real handlers.
export const PANEL_RUNTIME_ROUTE_MAP = ROUTE_PAGE_MAP.filter(({ route }) =>
  route !== "/auth/" && route !== "/integrations/google/callback/"
);

export function panelRouteOutputPath(route) {
  if (!PANEL_RUNTIME_ROUTE_MAP.some((entry) => entry.route === route)) {
    throw new Error(`Unknown Product panel route: ${route}`);
  }
  return route === "/" ? "dist/index.html" : `dist${route}index.html`;
}
