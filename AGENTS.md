# Working on Switchboard

Keep changes small and complete. Read the relevant callers before editing; test changed logic. Never expose provider credentials or call records in client code, source control, logs or development graphs. Saving a draft must never change an active phone agent.

Graphify is optional developer tooling, separate from the telephone runtime. `npm run graph:build` creates a local AST code map in `graphify-out/`; `npm run graph:query -- "how are calls associated with phone lines?"` helps find connected code. Verify important behavior in the source and tests; a graph is navigation, not proof of correctness. Refresh the graph after code changes when the isolated tool is installed.

Use the pinned commands in `docs/graphify.md`. Do not run global Graphify installers, install hooks, enable semantic/LLM extraction, or include data, recordings, environment files or generated dependencies in the graph as part of routine development.
