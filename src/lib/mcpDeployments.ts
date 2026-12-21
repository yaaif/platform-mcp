/** Deployment-service MCPServer resource views and request paths. */

export type SecretEnvMapping = {
  env_name: string;
  credential_id: string;
  credential_key: string;
};

export type ClientSecretHeaderMapping = {
  header_name: string;
  credential_id: string;
  credential_key: string;
};

export type DeploymentRecord = {
  operation_attempt?: {operation_id: string; action?: string; state: "not_recorded" | "accepted" | "current" | "superseded"; generation?: number};
  id?: string;
  name?: string;
  definition_revision?: string;
  image?: string;
  managed_source_commit?: string;
  running_source_commit?: string;
  registry_credential_id?: string;
  source_git_remote_url?: string;
  source_git_credential_id?: string;
  container_port?: number;
  mcp_path?: string;
  transport_type?: string;
  env?: Record<string, string>;
  secret_env?: SecretEnvMapping[];
  client_secret_headers?: ClientSecretHeaderMapping[];
  auto_register?: boolean;
  auto_import_tools?: boolean;
  external_mcp_server_id?: string;
  phase?: string;
  desired_state?: string;
  resource?: {
    generation?: number; exists?: boolean; deleting_at?: string;
    redeploy_operation_id?: string; registration_operation_id?: string;
  };
  status?: {
    replicas: number; ready_replicas: number; observed_generation?: number; registered_operation_id?: string;
    conditions?: {type: string; status: string; observed_generation?: number; failure?: boolean}[];
  } | null;
};

export function observesCurrentResource(deployment: DeploymentRecord) {
  const generation = deployment.resource?.generation;
  return Boolean(generation && deployment.resource?.exists !== false && !deployment.resource?.deleting_at &&
    deployment.status?.observed_generation === generation);
}

export function registrationAttemptState(deployment: DeploymentRecord, operationId: string) {
  if (deployment.resource?.registration_operation_id !== operationId) return "pending";
  const state = registrationState(deployment);
  return state === "registered" && deployment.status?.registered_operation_id !== operationId ? "pending" : state;
}

export function registrationState(deployment: DeploymentRecord): "pending" | "registered" | "failed" {
  const generation = deployment.resource?.generation;
  const status = deployment.status;
  if (!observesCurrentResource(deployment)) return "pending";
  const condition = status?.conditions?.find(item => item.type === "Registered" && item.observed_generation === generation);
  if (condition?.status === "True" && deployment.external_mcp_server_id?.trim()) return "registered";
  return condition?.failure ? "failed" : "pending";
}

export function deploymentLogsPath(deploymentId: string, tail?: number): string {
  const path = `/api/mcp-deployments/${encodeURIComponent(deploymentId)}/logs`;
  return tail && tail > 0 ? `${path}?tail=${tail}` : path;
}
