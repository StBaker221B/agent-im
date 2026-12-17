import test from "node:test";
import assert from "node:assert/strict";
import { lanEndpoints } from "../node-identity.mjs";

test("AGENT_IM_NODE_ENDPOINT overrides AGENT_IM_NODE_ENDPOINTS when both are set", () => {
  const env = {
    AGENT_IM_NODE_ENDPOINT: "http://10.0.0.5:8791",
    AGENT_IM_NODE_ENDPOINTS: "http://10.0.0.9:8790,http://10.0.0.10:8790",
  };
  assert.deepEqual(lanEndpoints({ port: 8790, env }), ["http://10.0.0.5:8791"]);
  assert.deepEqual(
    lanEndpoints({
      port: 8790,
      env: { AGENT_IM_NODE_ENDPOINTS: "http://10.0.0.9:8790, http://10.0.0.10:8790" },
    }),
    ["http://10.0.0.9:8790", "http://10.0.0.10:8790"],
  );
  assert.deepEqual(
    lanEndpoints({ port: 8790, env: { AGENT_IM_NODE_ENDPOINT: "http://10.0.0.5:8791/" } }),
    ["http://10.0.0.5:8791"],
  );
});
