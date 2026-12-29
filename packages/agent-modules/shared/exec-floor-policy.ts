import { basename } from "node:path";
import { forEachChild, parse, type SyntaxNode } from "unbash";
import { findShellInlineScript, SHELL_BINARIES, unwrapCommand } from "./path-policy.ts";

/**
 * Shared `unbash` shell guard for `execFloor: "propose-only"` (RFC-013 §3.2,
 * §7): blocks `git push`, `git merge`, and privilege escalation
 * (`sudo`/`doas`/`su`), including wrapped or inline `sh -c`/`bash -c`
 * invocations. Retained as an application-layer complement to the OS kernel
 * sandbox (network egress isolation is a non-goal, so `git push` cannot be
 * stopped at the kernel). Used by `exec-floor` and the legacy `bot` module.
 */

const PRIVILEGE_BINARIES = new Set(["sudo", "doas", "su"]);
const BLOCKED_GIT_SUBCOMMANDS = new Set(["push", "merge"]);
const GIT_FLAGS_WITH_VALUE = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--exec-path",
]);
const MAX_SHELL_DEPTH = 4;

function findGitSubcommand(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") return args[i + 1];
		if (!arg.startsWith("-")) return arg;
		if (GIT_FLAGS_WITH_VALUE.has(arg)) {
			i++;
			continue;
		}
	}
	return undefined;
}

function inspectShellAst(command: string, depth: number): string | undefined {
	if (depth > MAX_SHELL_DEPTH) {
		return "Blocked by propose-only mode: nested shell command exceeds maximum inspection depth.";
	}
	let ast: ReturnType<typeof parse>;
	try {
		ast = parse(command);
	} catch {
		return "Blocked by propose-only mode: could not safely parse shell command.";
	}
	if (ast.errors && ast.errors.length > 0) {
		return "Blocked by propose-only mode: could not safely parse shell command.";
	}

	let blocked: string | undefined;
	const visit = (node: SyntaxNode): void => {
		if (blocked) return;
		if (node.type === "Command") {
			const { words } = unwrapCommand(node, "/", { unwrapPrivilegeWrappers: false });
			if (words.length > 0) {
				const bin = basename(words[0]!);
				const rest = words.slice(1);
				if (PRIVILEGE_BINARIES.has(bin)) {
					blocked = `Blocked by propose-only mode: '${bin}' is not allowed. Request user action instead.`;
					return;
				}
				if (bin === "git") {
					const sub = findGitSubcommand(rest);
					if (sub && BLOCKED_GIT_SUBCOMMANDS.has(sub)) {
						blocked = `Blocked by propose-only mode: 'git ${sub}' is not allowed. Keep code edits parked in an isolated worktree proposal.`;
						return;
					}
				}
				if (SHELL_BINARIES.has(bin)) {
					const script = findShellInlineScript(rest);
					if (script) {
						const nested = inspectShellAst(script, depth + 1);
						if (nested) {
							blocked = nested;
							return;
						}
					}
				}
			}
		}
		forEachChild(node, visit);
	};

	visit(ast);
	return blocked;
}

/**
 * Checks a shell command string under `propose-only` policy.
 * Blocks `git push`, `git merge`, and privilege escalation (`sudo`, `doas`, `su`),
 * including wrapped or inline `sh -c`/`bash -c` invocations.
 */
export function checkProposeOnlyShellCommand(command: string): string | undefined {
	const trimmed = command.trim();
	if (!trimmed) return undefined;
	return inspectShellAst(trimmed, 0);
}
