---
name: "cliproxy-add-provider-models"
description: "Add or refresh models from an OpenAI-compatible provider (e.g. Venice.ai) in mrinal's CLIProxyAPI on the proxy host and give pi correct per-model params (context, max tokens, reasoning levels, vision, cost). Triggers: \"added X key to cliproxy\", \"models not showing\", \"provider added ... models=0\", \"add venice models\", \"context/reasoning wrong for proxy model\"."
version: 2
created: "2026-11-24"
updated: "2026-11-28"
---
## When to Use
Use when a new upstream key or provider was added to CLIProxyAPI (config ~/.config/cli-proxy-api/config.yaml on the proxy host) and its models must appear in pi via the cliproxy extension, or when model metadata in pi (context window, thinking levels) is wrong for proxy models.

## Procedure
1. Check the live list: GET $baseUrl/v1/models with the key from ~/.pi/agent/cliproxy.json. Then check the proxy log on the proxy host (ls -t ~/.cli-proxy-api/logs/*.log) for 'provider added: X (models=0)'.
2. Validate the upstream key on the server (keep the key there) by calling the provider's /models and one chat completion. A 402 means the account has no credit.
3. Pull the provider's model specs (for Venice: /api/v1/models?type=text, model_spec.availableContextTokens, maxCompletionTokens, capabilities.reasoningEffortOptions, supportsVision, pricing).
4. Back up config.yaml (cp -p config.yaml config.yaml.bak-<ts>), then add a models: list to the openai-compatibility entry: name, display-name, max-context-length, input-modalities, and thinking.levels set to the provider's exact effort options.
5. For Venice, add payload.default with venice_parameters.include_venice_system_prompt=false for those model names. Before writing, validate the YAML with python yaml.safe_load. The proxy hot-reloads, so confirm 'models 0 -> N' in the log.
6. Test every model via the proxy (reply, prompt_tokens, reasoning) and test that reasoning_effort passes through.
7. Write the per-model metadata to data/cliproxy-model-meta.json in the pi-setup repo (dev clone ~/projects/pi-setup, or `gh repo clone smrinalsingh/pi-setup`), formatted as {models:{id:{name,contextWindow,maxTokens,reasoning,input,cost,thinkingLevelMap}}}. Bump the package.json version, add a CHANGELOG.md entry, commit and push, then run `pi update --extensions` so every device gets it. Use ~/.pi/agent/cliproxy-model-meta.json only for machine-local overrides; it is merged on top of the packaged file. In thinkingLevelMap, pi levels off,minimal,low,medium,high,xhigh,max map to provider values; set null for unsupported levels, and map off to 'none' if offered.
8. Run /cliproxy-refresh in pi (or /reload, or restart it) after updating, then test with: pi -p --model cliproxy/<id> --thinking <lvl> and a bash tool call.

## Pitfalls
- openai-compatibility providers expose ONLY the models listed under models:. There is no auto-discovery.
- Without thinking.levels, CLIProxyAPI clamps effort to low/medium/high, so xhigh and max are lost.
- Venice injects about 1.5k tokens of its own system prompt per request unless include_venice_system_prompt=false. That prompt also suppressed reasoning output in tests.
- Keep upstream IDs unaliased when they don't collide, so payload rules can match by name.
- Nested ssh plus python -c quoting breaks f-strings. Write a local .py file and run: ssh host python3 - < file.
- Parallel tool calls race: don't read or run a file in the same batch that creates it.

## Verification
1. The proxy log shows 'provider updated: X (models 0 -> N)' and payload.default with 1 rule.
2. Every model returns HTTP 200 via the proxy, and prompt_tokens for 'Reply ok' is under 100 (for Venice).
3. pi -p with --thinking at the highest mapped level completes a bash tool call, and the session records that thinkingLevel.