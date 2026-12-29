/**
 * Shared verified-Git-layout type (RFC-013 §6.2). Lives in `shared/` so the
 * `launch-policy` compiler and `scratch/sandbox-policy` discovery agree on
 * one classification without a `shared -> scratch` import (headless isolation).
 */
export type VerifiedGitLayout =
	| { kind: "checkout"; top: string; common: string; gitDir: string; owned: true }
	| { kind: "linked_worktree"; top: string; gitDir: string; common: string; mainRepoRoot: string; owned: true }
	| { kind: "submodule"; top: string; gitDir: string; common: string; owned: true }
	| { kind: "subdirectory"; top: string; common: string; gitDir: string; owned: true }
	| { kind: "separate_unverified"; gitDir: string; owned: false }
	| { kind: "none"; owned: false };

/** A typed external-path grant (RFC-013 §6.3), shared by scratch and launch-policy. */
export interface SandboxGrantContract {
	path: string;
	kind: "file" | "directory";
	identity: string;
}
