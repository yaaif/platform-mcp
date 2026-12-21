import { ApiHttpError, type ApiClient } from "../client/http.js";

export async function probeOpsValidation(api: Pick<ApiClient, "agentJSON">, route: "correlate" | "flow-events") {
  const expected = route === "correlate" ? /at least one of session_id/i : /request_id is required/i;
  try {
    await api.agentJSON("GET", `/api/ops/${route}`);
    return { status: "failed", detail: "The endpoint accepted a request missing its required input." } as const;
  } catch (error) {
    if (error instanceof ApiHttpError) {
      if (error.status === 400 && expected.test(error.message)) {
        return { status: "validated", http_status: 400 } as const;
      }
      if (route === "flow-events" && error.status === 403) {
        return { status: "permission_denied", http_status: 403, detail: "Input validation was not exercised. Telemetry requires api.metrics.read." } as const;
      }
    }
    return { status: "failed", detail: String(error).slice(0, 240) } as const;
  }
}
