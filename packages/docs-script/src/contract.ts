import type { AgentRef, JsonValue } from "@pika/documents";
export interface ScriptRequest {
	script: string;
	data?: JsonValue;
	summary?: string;
	seen?: number;
	dryRun?: boolean;
	timeZone?: string;
	hostZone?: string;
}

export interface ScriptCall extends ScriptRequest {
	agent: AgentRef;
	changeId: string;
	turnId: string;
}
export interface ScriptAnswer {
	changeId?: string;
	seen?: number;
	replayed?: boolean;
	proposals?: { id: string; revision: number }[];
	status: "proposed" | "applied" | "preview" | "read" | "replayed";
	result: Record<string, unknown>;
}
