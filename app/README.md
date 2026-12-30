# Cloudflare Workers

The app/ directory contains the independently built Cloudflare Workers. Product Web and its shared UI/MCP plugin source live under panel/.

- cloudflare-worker/ serves the Product API and OAuth integrations. It imports the shared plugin implementation from panel/plugin/; keep that worker's source and deployment root here.
- mcp-worker/ is a separate Cloudflare MCP Worker with its own package, tests, and deployment configuration.
- website/ is a scaffold covered by the website CI lane.

From the repository root, use npm run validate:cloudflare-build and npm run validate:mcp for the two worker validation lanes. Product Web builds from the root workspace and the panel/ source root.