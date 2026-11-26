# Graphify integration

Switchboard uses the actual [Graphify codebase](https://github.com/Graphify-Labs/graphify) to map code dependencies for developers. It is not part of the phone agent or customer-data processing.

`graphify.lock.json` pins upstream commit `013a6461c31da6e003c0dea191aca84c94cb8d47` (package version `0.9.118`). It also pins AnyIO to the version in upstream's lockfile: Graphify's CLI query imports this optional dependency, even without its MCP server. The setup command needs Git, [uv](https://docs.astral.sh/uv/getting-started/installation/) and a network connection. uv uses a compatible Python 3.12 and installs the tool inside `.tools/`, downloading Python there if necessary. The system Python and global assistant configuration are unchanged.

```sh
npm run graph:setup
npm run graph:test
npm run graph:build
npm run graph:query -- "how are calls associated with phone lines?"
node scripts/graphify.mjs explain buildPrompt
```

If the pinned upstream source is already checked out, avoid downloading it again:

```sh
node scripts/graphify.mjs setup /absolute/path/to/graphify-source
```

Open `graphify-out/graph.html` for the interactive map, `graphify-out/GRAPH_REPORT.md` for a component summary or `graphify-out/graph.json` for machine-readable connections. The upstream HTML viewer loads its pinned visualization library from unpkg, so viewing it needs internet; the JSON, report and CLI queries work offline. Re-run `graph:build` after editing application code. The wrapper disables automatic skill refresh and uses `extract --code-only` followed by `cluster-only --no-label`; these commands do not call an LLM. Node connections may include Graphify's explicitly marked inferred edges.

`.graphifyignore` excludes runtime data, the local `work/` demo folder, environment files, recordings, dependencies, bundled voice SDK, tests and documentation. `.mjs` files are explicitly parsed as JavaScript. The self-check builds a temporary sample, verifies `.mjs` indexing, checks that excluded secret/customer/work/bundle canaries are absent, opens a symbol query, and checks that the HTML and report were produced.

The tool is optional: the app runs and its normal tests pass without Python or Graphify. The code map is a development aid; it cannot verify telephone audio quality, provider behavior or customer demand. Graphify itself and its dependency set are installed only in `.tools/`; no global hooks or cloud graph are enabled.
