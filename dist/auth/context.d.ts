import type { Config } from "../config.js";
import type { Session } from "./store.js";
export type RequestContext = {
    subject: string;
    tenant: string;
    profile: string;
    origin: string;
};
export declare function requestContext(cfg: Config, session: Session): RequestContext;
export declare function sameContext(a: RequestContext | undefined, b: RequestContext): boolean;
