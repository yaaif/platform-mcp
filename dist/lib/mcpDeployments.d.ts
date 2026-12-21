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
    operation_attempt?: {
        operation_id: string;
        action?: string;
        state: "not_recorded" | "accepted" | "current" | "superseded";
        generation?: number;
    };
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
        generation?: number;
        exists?: boolean;
        deleting_at?: string;
        redeploy_operation_id?: string;
        registration_operation_id?: string;
    };
    status?: {
        replicas: number;
        ready_replicas: number;
        observed_generation?: number;
        registered_operation_id?: string;
        conditions?: {
            type: string;
            status: string;
            observed_generation?: number;
            failure?: boolean;
        }[];
    } | null;
};
export declare function observesCurrentResource(deployment: DeploymentRecord): boolean;
export declare function registrationAttemptState(deployment: DeploymentRecord, operationId: string): "pending" | "failed" | "registered";
export declare function registrationState(deployment: DeploymentRecord): "pending" | "registered" | "failed";
export declare function deploymentLogsPath(deploymentId: string, tail?: number): string;
