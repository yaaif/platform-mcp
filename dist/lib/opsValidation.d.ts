import { type ApiClient } from "../client/http.js";
export declare function probeOpsValidation(api: Pick<ApiClient, "agentJSON">, route: "correlate" | "flow-events"): Promise<{
    readonly status: "validated";
    readonly http_status: 400;
    readonly detail?: undefined;
} | {
    readonly status: "permission_denied";
    readonly http_status: 403;
    readonly detail: "Input validation was not exercised. Telemetry requires api.metrics.read.";
} | {
    readonly status: "failed";
    readonly detail: string;
    readonly http_status?: undefined;
}>;
