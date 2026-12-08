import assert from "node:assert/strict";
import { test } from "node:test";
import { modelRefusal, selectableModels } from "../../lib/remote-control/models.ts";

const haiku = { provider: "cliproxy", id: "haiku" };
const opus = { provider: "cliproxy", id: "opus" };
const other = { provider: "elsewhere", id: "haiku" };

test("selectableModels: scoped models when the session has any, else every available one", () => {
	assert.deepEqual(selectableModels([{ model: haiku }], () => assert.fail("not needed")), { scoped: true, list: [haiku] });
	assert.deepEqual(selectableModels([], () => [haiku, opus]), { scoped: false, list: [haiku, opus] });
	assert.deepEqual(selectableModels(undefined, () => [opus]), { scoped: false, list: [opus] });
});

test("set_model: a session with scoped models refuses any other model (security F8)", () => {
	const scoped = selectableModels([{ model: haiku }, { model: opus }], () => []);
	assert.equal(modelRefusal(haiku, scoped), undefined);
	assert.equal(modelRefusal(opus, scoped), undefined);
	assert.equal(modelRefusal(other, scoped), "elsewhere/haiku is not one of this session's scoped models");
	assert.equal(modelRefusal({ provider: "cliproxy", id: "sonnet" }, scoped), "cliproxy/sonnet is not one of this session's scoped models");
	assert.equal(modelRefusal(other, selectableModels([], () => [haiku])), undefined, "no scoping: any known model with credentials");
});
