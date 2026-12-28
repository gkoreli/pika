/**
 * Seeded random model runner (part of `@pika/web`'s normal test suite with 2,000 seeds,
 * also invoked directly by `pnpm run test:model`).
 * Environment controls:
 *   MODEL_SEEDS=2000       number of sequences to run (default 2000; 0 = unlimited until MODEL_MAX_MS)
 *   MODEL_START_SEED=1     starting seed (default 1)
 *   MODEL_MAX_MS=0         wall-clock budget in ms (0 = run MODEL_SEEDS)
 *   MODEL_STOP_FIRST=0     stop on first failure (1 = fault-detection mode for breaks)
 *   MODEL_SHRINK=1         shrink each distinct violation (default 1)
 *   MODEL_CONTRACT_RULES=1 check Rules 2/4/5/7 in addition to word conservation (default 1)
 *   MODEL_ONLY_RULE=       optional substring filter on violation rule
 *   MODEL_REST_MODE=       optional override ("one" | "two" | "fresh"); default chosen by seed % 3
 */
import { readFileSync, writeFileSync } from "node:fs";
import { it } from "vitest";
import { formatSequence, type RestMode } from "./actions.ts";
import { generateSequence } from "./generator.ts";
import { executeSequence, shrinkSequence, type Violation } from "./harness.ts";

const REST_MODES: readonly RestMode[] = ["one", "two", "fresh"];

interface FoundFault {
	readonly signature: string;
	readonly rule: string;
	readonly firstSeed: number;
	readonly restMode: RestMode;
	readonly count: number;
	readonly sampleMessage: string;
	readonly shortest: { seed: number; restMode: RestMode; actions: ReturnType<typeof generateSequence>; violation: Violation };
}

function faultSignature(v: Violation): string {
	if (v.rule === "Word conservation (word lost)") {
		const m = v.message.match(/\(([^)]+)\)/);
		return `${v.rule} [${m?.[1] ?? "other"}]`;
	}
	if (v.rule === "At rest (nothing waits)") {
		if (v.message.includes(":open")) return `${v.rule} [open entry left unclaimed]`;
		if (v.message.includes(":pending")) return `${v.rule} [pending entry unsent]`;
		if (v.message.includes(":confirmed")) return `${v.rule} [confirmed entry unremoved]`;
		if (v.message.includes("localStorage over mark")) return `${v.rule} [stale over mark]`;
		if (v.message.includes("localStorage")) return `${v.rule} [stale localStorage mirror]`;
		if (v.message.includes("unsavedUpdates")) return `${v.rule} [unsavedUpdates > 0]`;
	}
	if (v.rule === "At rest (no warning stands)") {
		if (v.message.includes("persistedLocally")) return `${v.rule} [persistedLocally=false]`;
		if (v.message.includes("atRisk")) return `${v.rule} [atRisk=true]`;
		if (v.message.includes("outbox.persisted")) return `${v.rule} [outbox.persisted=false]`;
	}
	if (v.rule === "Rule 7 (unexpected console.error)") {
		const normalized = v.message.replace(/\b(?:cel|chg|tab|ent|lost)_[A-Za-z0-9_-]+(?::\d+)?/g, "<id>");
		return `${v.rule} [${normalized.slice(0, 80)}]`;
	}
	return v.rule;
}

it(
	"runs random outbox model sequences",
	async () => {
		const maxSeeds = Number(process.env.MODEL_SEEDS ?? "2000");
		const startSeed = Number(process.env.MODEL_START_SEED ?? "1");
		const maxMs = Number(process.env.MODEL_MAX_MS ?? "0");
		const stopFirst = process.env.MODEL_STOP_FIRST === "1";
		const doShrink = process.env.MODEL_SHRINK !== "0";
		const checkContractRules = process.env.MODEL_CONTRACT_RULES !== "0";
		const onlyRule = process.env.MODEL_ONLY_RULE ?? "";
		const forcedRestMode = process.env.MODEL_REST_MODE as RestMode | undefined;
		const savePassingPath = process.env.MODEL_SAVE_PASSING;
		const onlySeedsPath = process.env.MODEL_ONLY_SEEDS;
		const allowedSeeds = onlySeedsPath ? new Set<number>(JSON.parse(readFileSync(onlySeedsPath, "utf8")) as number[]) : undefined;
		const passingSeeds: number[] = [];

		const startedAt = Date.now();
		const byRule = new Map<string, FoundFault>();
		let runCount = 0;
		let failCount = 0;
		let firstFailAt: number | undefined;

		for (let offset = 0; maxSeeds === 0 || offset < maxSeeds; offset++) {
			if (maxMs > 0 && Date.now() - startedAt >= maxMs) break;
			const seed = startSeed + offset;
			if (allowedSeeds && !allowedSeeds.has(seed)) continue;
			const restMode: RestMode = forcedRestMode ?? REST_MODES[seed % REST_MODES.length]!;
			const seq = generateSequence(seed);
			const res = await executeSequence(seq, { checkRest: true, restMode, checkContractRules });
			runCount++;

			if (res.ok) {
				if (savePassingPath) passingSeeds.push(seed);
				continue;
			}
			if (res.violation) {
				if (onlyRule && !res.violation.rule.includes(onlyRule) && !res.violation.message.includes(onlyRule)) {
					continue;
				}
				failCount++;
				if (firstFailAt === undefined) firstFailAt = runCount;
				const key = faultSignature(res.violation);
				const existing = byRule.get(key);
				if (!existing) {
					const shrunk = doShrink
						? await shrinkSequence(seq, { checkRest: true, restMode, checkContractRules, sameRule: true })
						: undefined;
					const bestActions = shrunk?.actions ?? seq;
					const bestViolation = shrunk?.violation ?? res.violation;
					byRule.set(key, {
						signature: key,
						rule: res.violation.rule,
						firstSeed: seed,
						restMode,
						count: 1,
						sampleMessage: bestViolation.message,
						shortest: { seed, restMode, actions: bestActions, violation: bestViolation },
					});
				} else {
					byRule.set(key, { ...existing, count: existing.count + 1 });
				}
				if (stopFirst) break;
			}
		}

		if (savePassingPath) writeFileSync(savePassingPath, JSON.stringify(passingSeeds));

		const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
		const lines: string[] = [
			`=== OUTBOX MODEL SUMMARY ===`,
			`Sequences run: ${runCount} (seeds ${startSeed}..${startSeed + runCount - 1}) in ${elapsedSec}s`,
			`Failures: ${failCount} (${byRule.size} distinct faults)${firstFailAt ? `, first at sequence #${firstFailAt}` : ""}`,
		];
		for (const fault of byRule.values()) {
			lines.push(
				`\n--- ${fault.signature} (hits: ${fault.count}, first seed: ${fault.firstSeed}, rest=${fault.restMode}, shrunk to ${fault.shortest.actions.length} actions) ---`,
				`Message: ${fault.shortest.violation.message}`,
				formatSequence(fault.shortest.actions),
			);
		}
		console.log(lines.join("\n"));

		if (failCount > 0 && process.env.MODEL_ALLOW_FAILURES !== "1") {
			throw new Error(
				`Outbox model found ${failCount} failure(s) across ${byRule.size} distinct rule(s); first at sequence #${firstFailAt}.`,
			);
		}
	},
	20 * 60 * 1000,
);
