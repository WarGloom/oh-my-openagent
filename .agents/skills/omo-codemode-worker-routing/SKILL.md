---
name: omo-codemode-worker-routing
description: Resolve a worker with OMO routing before starting native Code Mode agents or a homogeneous batch.
---

# OMO worker routing in Code Mode

Use this with OpenCode V2 Execute and native `agent()`. Search for `resolve_worker` in the Execute catalog. If the tool or `agent()` is not available, stop; use the normal OMO `task` workflow where authorized.

Resolve before spawning. Omit `agent`, `model`, and `effort` for automatic routing. If the user pins any, pass the pins to the resolver. `agent: "general"` pins that agent; it does not mean automatic. `effort` alone constrains the model choice. Use `model_routing: false` to bypass optional Jev selection. If Jev cannot route, an eligible configured default can still resolve with a reason.

Pass only `route.options` as native options. Preserve `prompt_append` in the worker prompt if supplied. Surface a fallback reason, and stop before spawning on an error. Admission and execution permissions still belong to OpenCode. Use OMO `task` when the work requires task-only restrictions, skill admission, fallback or concurrency controls.

```js
const found = search({ query: "resolve_worker", namespace: "omo" });
if (!found.items.some(({ path }) => path === "tools.omo.resolve_worker"))
  throw new Error("OMO worker routing is unavailable in this Execute catalog");

async function resolve(brief) {
  const route = await tools.omo.resolve_worker({ brief });
  if (route.status !== "resolved") throw new Error(route.reason);
  if (route.reason) console.log(route.reason);
  return route;
}

const scans = await resolve("Summarize each assigned module's exported API without editing.");
const synthesis = await resolve("Compare the inventories and explain the API naming inconsistency.");
const prompt = (route, text) => [route.prompt_append, text].filter(Boolean).join("\n\n");
const results = [];
for (const path of ["src/request.ts", "src/response.ts"]) {
  results.push(await agent(prompt(scans, "Summarize the exported API of " + path), scans.options));
}
return await agent(prompt(synthesis, JSON.stringify(results)), synthesis.options);
```

Reuse a route only for items with the same work, constraints, and pins. Resolve heterogeneous briefs individually. The example runs serially; keep any authorized concurrency cap. Resolver calls do not start workers or reserve slots.
