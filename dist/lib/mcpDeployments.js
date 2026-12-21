/** Deployment-service MCPServer resource views and request paths. */
export function observesCurrentResource(deployment) {
    const generation = deployment.resource?.generation;
    return Boolean(generation && deployment.resource?.exists !== false && !deployment.resource?.deleting_at &&
        deployment.status?.observed_generation === generation);
}
export function registrationAttemptState(deployment, operationId) {
    if (deployment.resource?.registration_operation_id !== operationId)
        return "pending";
    const state = registrationState(deployment);
    return state === "registered" && deployment.status?.registered_operation_id !== operationId ? "pending" : state;
}
export function registrationState(deployment) {
    const generation = deployment.resource?.generation;
    const status = deployment.status;
    if (!observesCurrentResource(deployment))
        return "pending";
    const condition = status?.conditions?.find(item => item.type === "Registered" && item.observed_generation === generation);
    if (condition?.status === "True" && deployment.external_mcp_server_id?.trim())
        return "registered";
    return condition?.failure ? "failed" : "pending";
}
export function deploymentLogsPath(deploymentId, tail) {
    const path = `/api/mcp-deployments/${encodeURIComponent(deploymentId)}/logs`;
    return tail && tail > 0 ? `${path}?tail=${tail}` : path;
}
