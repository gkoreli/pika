import { devNull } from "node:os";

const HOOK_EVENTS = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-receive",
	"update",
	"proc-receive",
	"post-receive",
	"post-update",
	"reference-transaction",
	"push-to-checkout",
	"pre-auto-gc",
	"post-rewrite",
	"sendemail-validate",
	"fsmonitor-watchman",
	"post-index-change",
];
export const NO_HOOKS = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false", ...HOOK_EVENTS.flatMap((event) => ["-c", `hook.${event}.enabled=false`])];

/** Some Git versions identify configured hooks by name rather than event. */
export function withoutNamedHooks(env: NodeJS.ProcessEnv, keys: string[]) {
	const names = keys.filter(key => /^hook\..+\.command$/.test(key)).map(key => key.slice("hook.".length, -".command".length));
	if (!names.length) return env;
	const result = { ...env };
	let count = Number(env.GIT_CONFIG_COUNT ?? 0);
	for (const name of names) {
		result[`GIT_CONFIG_KEY_${count}`] = `hook.${name}.enabled`;
		result[`GIT_CONFIG_VALUE_${count++}`] = "false";
	}
	result.GIT_CONFIG_COUNT = String(count);
	return result;
}
