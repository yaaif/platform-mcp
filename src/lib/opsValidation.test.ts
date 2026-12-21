import assert from "node:assert/strict";
import test from "node:test";
import { ApiHttpError } from "../client/http.js";
import { probeOpsValidation } from "./opsValidation.js";

test("ops probes distinguish missing-input validation, missing permission and unexpected responses", async () => {
  for (const route of ["correlate", "flow-events"] as const) {
    const probe = (error?: Error) => probeOpsValidation({ agentJSON: async (method, path) => {
      assert.equal(method, "GET");
      assert.equal(path, `/api/ops/${route}`);
      if (error) throw error;
      return undefined as never;
    } }, route);
    const message = route === "correlate" ? "at least one of session_id is required" : "request_id is required";
    assert.equal((await probe(new ApiHttpError(message, 400))).status, "validated");
    assert.equal((await probe(new ApiHttpError("forbidden", 403))).status, route === "correlate" ? "failed" : "permission_denied");
    for (const error of [undefined, new ApiHttpError("tenant is required", 400), new ApiHttpError(message, 500), new Error(message)]) {
      assert.equal((await probe(error)).status, "failed");
    }
  }
});
