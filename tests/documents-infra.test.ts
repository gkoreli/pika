import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const tfDir = path.join(repoRoot, "deploy", "terraform");
const read = (...parts: string[]) => readFileSync(path.join(repoRoot, ...parts), "utf8");

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "pika-documents-infra-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

type Vars = Record<string, string | number | boolean | null>;

/** The part of Terraform's template language that `deploy/terraform/templates` uses. */
function render(name: string, vars: Vars): string {
	const value = (key: string) => {
		if (!Object.hasOwn(vars, key)) throw new Error(`missing template variable ${key}`);
		return vars[key];
	};
	return readFileSync(path.join(tfDir, "templates", name), "utf8")
		.replace(/%\{ if (\w+)( != null| != "")? \}([\s\S]*?)%\{ endif \}/g, (_all, key: string, _test, body: string) => (value(key) ? body : ""))
		.replace(/\$\{([^}]+)\}/g, (_all, expression: string) => {
			const match = /^(jsonencode\()?(\w+)( \? "true" : "false")?\)?$/.exec(expression);
			if (!match) throw new Error(`unsupported template expression ${expression}`);
			const result = match[3] ? String(Boolean(value(match[2]!))) : value(match[2]!);
			return match[1] ? JSON.stringify(result) : String(result);
		});
}

const edgeVars: Vars = {
	worker_name: "pika",
	compatibility_date: "2025-09-06",
	workers_dev: false,
	r2_bucket_name: "pika-objects",
	r2_preview_bucket_name: null,
	queue_name: "pika-jobs",
	dlq_name: "pika-jobs-dlq",
	queue_max_batch_size: 1,
	queue_max_retries: 3,
	worker_cpu_ms: 300000,
	pika_base_path: "/",
	pika_single_user: "default",
	pika_auth_mode: "password",
	pika_cookie_secure: "auto",
	pika_nodes_enabled: true,
	pika_nodes_insecure: false,
	pika_relay_enabled: true,
	pika_agent_enabled: true,
	pika_public_enabled: true,
	cloudflare_turn_key_id: "",
	enable_tail_worker: false,
	tail_worker_name: "pika-tail",
	enable_cloud_conv: false,
	conv_worker_name: "pika-conv",
	cloud_queue_name: "pika-cloud-jobs",
	cloud_dlq_name: "pika-cloud-jobs-dlq",
	pika_cloud_conv_enabled: false,
	pika_cloud_conv_accept_new: false,
	pika_cloud_conv_pause_exec: false,
	pika_cloud_conv_drain_mode: false,
	pika_cloud_conv_insecure: false,
	enable_documents: false,
	docs_worker_name: "pika-docs",
};
const convVars: Vars = {
	conv_worker_name: "pika-conv",
	worker_name: "pika",
	conv_compatibility_date: "2026-10-01",
	pika_base_path: "/",
	conv_max_db_bytes: 805306368,
	enable_tail_worker: false,
	tail_worker_name: "pika-tail",
	enable_documents: false,
	docs_worker_name: "pika-docs",
};
const docsVars: Vars = { docs_worker_name: "pika-docs", docs_compatibility_date: "2026-10-01", documents_bucket_name: "pika-documents" };
const binding = '[[services]]\nbinding = "PIKA_DOCS"\nservice = "pika-docs"\n';
const settings = (toml: string) => toml.split("\n").filter((line) => line && !line.startsWith("#"));

describe("documents in Terraform", () => {
	it("is off by default, and then nothing in the Edge and Conv files mentions it", () => {
		expect(read("deploy", "terraform", "variables.tf")).toMatch(/variable "enable_documents" \{[^}]*default\s+= false/);
		expect(render("wrangler.toml.tftpl", edgeVars)).not.toMatch(/docs/i);
		expect(render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv: true })).not.toMatch(/docs/i);
		expect(render("conv-wrangler.toml.tftpl", convVars)).not.toMatch(/docs/i);
	});

	it("binds Edge and Conv to the documents Worker when on", () => {
		for (const enable_cloud_conv of [false, true]) {
			const edge = render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv, enable_documents: true });
			expect(edge).toContain(`\n\n${binding}\n[limits]`);
			expect(edge.slice(edge.indexOf("[vars]"))).toContain('\nPIKA_DOCS_ENABLED = "true"\n');
			expect(edge).toContain("# - PIKA_DOCS_SECRET ");
			expect(edge).not.toContain("\n\n\n");
		}
		const conv = render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents: true });
		expect(conv).toContain(`\n\n${binding}\n[limits]`);
		expect(conv).toContain("# - PIKA_DOCS_SECRET ");
	});

	it("renders the same documents Worker as its wrangler.toml.example", () => {
		expect(settings(render("docs-wrangler.toml.tftpl", docsVars))).toEqual(settings(read("workers", "pika-docs", "wrangler.toml.example")));
	});

	it("keeps the manual configuration files off", () => {
		expect(settings(read("workers", "pika-edge", "wrangler.toml.example")).filter((line) => line.includes("DOCS"))).toEqual(['PIKA_DOCS_ENABLED = "false"']);
		const conv = read("workers", "pika-conv", "wrangler.toml");
		expect(settings(conv).join("\n")).not.toContain("DOCS");
		expect(conv).toContain('# binding = "PIKA_DOCS"');
		expect(conv).toContain("# - PIKA_DOCS_SECRET ");
	});

	it("binds the documents Worker to the raster Worker under the name that one has", () => {
		const [, name] = /^name = (".+")$/m.exec(read("workers", "pika-raster", "wrangler.toml.example"))!;
		expect(render("docs-wrangler.toml.tftpl", docsVars)).toContain(`[[services]]\nbinding = "PIKA_RASTER"\nservice = ${name}\n`);
	});

	it("creates the bucket only when on and refuses names that collide", () => {
		const main = read("deploy", "terraform", "main.tf");
		const bucket = /resource "cloudflare_r2_bucket" "documents" \{[\s\S]*?\n\}\n/.exec(main)?.[0] ?? "";
		expect(bucket).toMatch(/count = var\.enable_documents \? 1 : 0/);

		const terraform = ["terraform", "tofu"].find((bin) => spawnSync(bin, ["version"]).error === undefined);
		if (!terraform) return;
		// The real preconditions and validations of the variables they use, without the Cloudflare provider.
		const dir = makeTempDir();
		const used = new Set([...bucket.matchAll(/var\.(\w+)/g)].map((match) => match[1]!));
		const variables = read("deploy", "terraform", "variables.tf").match(/variable "\w+" \{[\s\S]*?\n\}\n/g) ?? [];
		writeFileSync(path.join(dir, "variables.tf"), variables.filter((block) => used.has(/"(\w+)"/.exec(block)![1]!)).join("\n"));
		writeFileSync(
			path.join(dir, "main.tf"),
			bucket
				.replace('"cloudflare_r2_bucket"', '"terraform_data"')
				.replace(/^ {2}(account_id|name|location) .*\n/gm, "")
				.replace(/^ {4}ignore_changes.*\n/m, ""),
		);
		execFileSync(terraform, [`-chdir=${dir}`, "init", "-backend=false", "-input=false"], { stdio: "pipe" });
		const plan = (vars: Record<string, string>) => {
			const args = Object.entries({ account_id: "0".repeat(32), ...vars }).map(([key, value]) => `-var=${key}=${value}`);
			const { status, stderr } = spawnSync(terraform, [`-chdir=${dir}`, "plan", "-input=false", "-no-color", ...args], { encoding: "utf8" });
			return { status, stderr: stderr.replace(/[│\s]+/g, " ") };
		};
		expect(plan({})).toEqual({ status: 0, stderr: "" });
		expect(plan({ enable_documents: "true", enable_cloud_conv: "true", enable_tail_worker: "true" })).toEqual({ status: 0, stderr: "" });
		for (const vars of [
			{ docs_worker_name: "pika" },
			{ docs_worker_name: "pika-conv", enable_cloud_conv: "true" },
			{ docs_worker_name: "pika-tail", enable_tail_worker: "true" },
		] as Array<Record<string, string>>) {
			expect(plan({ enable_documents: "true", ...vars }).stderr).toContain("docs_worker_name must differ from");
		}
		for (const documents_bucket_name of ["pika-objects", "pika-objects-preview"]) {
			expect(plan({ enable_documents: "true", documents_bucket_name }).stderr).toContain("documents_bucket_name must differ from");
		}
		expect(plan({ docs_worker_name: "Pika_Docs" }).stderr).toContain("docs_worker_name must be 1-63");
	}, 120_000);
});

describe("documents in the scripts", { timeout: 90_000 }, () => {
	it("maps PIKA_DOCS_ENABLED in tf-edge.sh without overriding an explicit variable", () => {
		const tf = path.join(makeTempDir(), "terraform");
		writeFileSync(tf, '#!/usr/bin/env bash\nprintf %s "${TF_VAR_enable_documents-unset}"\n', { mode: 0o755 });
		const run = (extra: Record<string, string>) => {
			const env: NodeJS.ProcessEnv = { ...process.env, CI: "1", ...extra };
			return execFileSync(path.join(repoRoot, "scripts", "tf-edge.sh"), ["--no-op", "--tf-bin", tf, "--tf-dir", tfDir, "plan"], { env, encoding: "utf8" });
		};
		expect(run({})).toBe("unset");
		expect(run({ PIKA_DOCS_ENABLED: "true" })).toBe("true");
		expect(run({ PIKA_DOCS_ENABLED: "false" })).toBe("false");
		expect(run({ PIKA_DOCS_ENABLED: "true", TF_VAR_enable_documents: "false" })).toBe("false");
	});

	interface Setup {
		documents?: boolean | "absent";
		conv?: boolean;
		existing?: string[];
		args?: string[];
		env?: Record<string, string>;
	}

	/** Runs deploy-edge.sh with stand-ins for Terraform, Wrangler, and the Cloudflare API. */
	async function deploy({ documents = true, conv = false, existing = ["pika", "pika-docs", "pika-conv"], args = [], env = {} }: Setup) {
		const root = makeTempDir();
		const dir = (...parts: string[]) => {
			const full = path.join(root, ...parts);
			mkdirSync(full, { recursive: true });
			return full;
		};
		const [edgeDir, tailDir, convDir, docsDir, rasterDir] = ["pika-edge", "pika-tail", "pika-conv", "pika-docs", "pika-raster"].map((name) => dir("workers", name)) as [string, string, string, string, string];
		writeFileSync(path.join(rasterDir, "wrangler.toml.example"), read("workers", "pika-raster", "wrangler.toml.example"));
		const dist = dir("dist");
		const bin = dir("bin");
		const log = path.join(root, "wrangler.log");
		writeFileSync(path.join(dist, "index.html"), "<!doctype html>\n");
		writeFileSync(path.join(convDir, "package.json"), JSON.stringify({ version: "0.4.1", dependencies: { "@earendil-works/pi-durable": "1.10.0" } }));

		const enable_documents = documents === true;
		const outputs: Record<string, string> = {
			wrangler_toml: render("wrangler.toml.tftpl", { ...edgeVars, enable_cloud_conv: conv, enable_documents }),
			conv_wrangler_toml: conv ? render("conv-wrangler.toml.tftpl", { ...convVars, enable_documents }) : "",
			enable_cloud_conv: String(conv),
			enable_tail_worker: "false",
			worker_name: "pika",
			conv_worker_name: "pika-conv",
			cloud_queue_name: "pika-cloud-jobs",
			cloud_dlq_name: "pika-cloud-jobs-dlq",
			r2_bucket_name: "pika-objects",
			workers_dev: "false",
			...(documents !== "absent" && {
				enable_documents: String(enable_documents),
				docs_wrangler_toml: enable_documents ? render("docs-wrangler.toml.tftpl", docsVars) : "",
			}),
		};
		const outputsDir = dir("outputs");
		for (const [name, value] of Object.entries(outputs)) writeFileSync(path.join(outputsDir, name), value);
		const executable = (name: string, script: string) => {
			writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
			return path.join(bin, name);
		};
		const terraform = executable("terraform", `cat "${outputsDir}/\${!#}"`);
		const wrangler = executable(
			"wrangler",
			`input=""; [[ "$1" == secret ]] && input="=$(cat)"
config=""; [[ "$*" == *.wrangler.bootstrap.* ]] && config=" bootstrap"
echo "$(basename "$PWD") $1\${3:+ \${3#$PWD/}}$input$config" | sed -E 's/ [^ ]*\\.toml| PIKA_PI_DURABLE_VERSION:.*//' >> "${log}"`,
		);
		executable("worker-build", "exit 0");

		const server = http.createServer((request, response) => {
			const [name = "", settings] = request.url?.split("/workers/scripts/")[1]?.split("/") ?? [];
			response.writeHead(existing.includes(name) ? 200 : 404);
			response.end(existing.includes(name) ? (settings ? '{"success":true,"result":{"bindings":[]}}' : "// script") : JSON.stringify({ success: false, errors: [{ code: 10007 }] }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => server.close());

		const child = spawn(
			path.join(repoRoot, "scripts", "deploy-edge.sh"),
			["--no-op", "--skip-web-build", "--skip-verify", "--tf-bin", terraform, "--tf-dir", root, "--edge-dir", edgeDir, "--tail-dir", tailDir]
				.concat(["--conv-dir", convDir, "--docs-dir", docsDir, "--raster-dir", rasterDir, "--web-dist-dir", dist], args),
			{
				env: {
					PATH: `${bin}:${process.env.PATH}`,
					HOME: root,
					CI: "1",
					WRANGLER_BIN: wrangler,
					CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
					CLOUDFLARE_API_TOKEN: "test",
					CLOUDFLARE_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
					...env,
				},
			},
		);
		let output = "";
		child.stdout.on("data", (chunk) => (output += chunk));
		child.stderr.on("data", (chunk) => (output += chunk));
		const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
		const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
		return { status, output, calls, docsToml: path.join(docsDir, "wrangler.toml"), rasterToml: path.join(rasterDir, "wrangler.toml") };
	}

	it("does nothing new when documents are off or the Terraform state is older", async () => {
		for (const documents of [false, "absent"] as const) {
			const run = await deploy({ documents, existing: ["pika"] });
			expect(run.status, run.output).toBe(0);
			expect(run.calls).toEqual(["pika-edge deploy"]);
			expect(run.output).not.toMatch(/docs|raster/i);
			expect(existsSync(run.docsToml)).toBe(false);
			expect(existsSync(run.rasterToml)).toBe(false);
		}
	});

	it("deploys raster, then docs, then conv, then edge", async () => {
		const run = await deploy({ conv: true });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual(["pika-raster deploy", "pika-docs deploy", "pika-conv deploy", "pika-edge deploy"]);
		expect(readFileSync(run.rasterToml, "utf8")).toBe(read("workers", "pika-raster", "wrangler.toml.example"));
		expect(readFileSync(run.docsToml, "utf8")).toBe(render("docs-wrangler.toml.tftpl", docsVars));
	});

	it("refuses a first deployment without the secret before it deploys anything", async () => {
		const missing = await deploy({ conv: true, existing: ["pika", "pika-conv"] });
		expect(missing.status).not.toBe(0);
		expect(missing.output).toContain("--sync-docs-secret");
		expect(missing.calls).toEqual([]);

		const empty = await deploy({ existing: ["pika"], args: ["--sync-docs-secret"] });
		expect(empty.status).not.toBe(0);
		expect(empty.output).toContain("requires PIKA_DOCS_SECRET");
		expect(empty.calls).toEqual([]);
	});

	it("deploys everything the first time, raster and docs even before the Edge bootstrap, and shares the secret", async () => {
		const run = await deploy({ conv: true, existing: [], args: ["--sync-docs-secret", "--sync-cloud-conv-secret"], env: { PIKA_DOCS_SECRET: "shared", PIKA_CLOUD_CONV_SECRET: "chats" } });
		expect(run.status, run.output).toBe(0);
		expect(run.calls).toEqual([
			"pika-raster deploy",
			"pika-docs deploy",
			"pika-edge deploy bootstrap",
			"pika-conv deploy",
			"pika-edge deploy",
			"pika-edge secret PIKA_CLOUD_CONV_SECRET=chats",
			"pika-conv secret PIKA_CLOUD_CONV_SECRET=chats",
			"pika-docs secret PIKA_DOCS_SECRET=shared",
			"pika-conv secret PIKA_DOCS_SECRET=shared",
			"pika-edge secret PIKA_DOCS_SECRET=shared",
		]);
		expect(run.output).not.toContain("shared\n");
	});

	it("leaves the documents Worker alone with --edge-only and deploys nothing with --sync-only", async () => {
		const edgeOnly = await deploy({ conv: true, existing: ["pika"], args: ["--edge-only"] });
		expect(edgeOnly.status, edgeOnly.output).toBe(0);
		expect(edgeOnly.calls).toEqual(["pika-edge deploy"]);
		expect(existsSync(edgeOnly.docsToml)).toBe(false);

		const syncOnly = await deploy({ existing: [], args: ["--sync-only"] });
		expect(syncOnly.status, syncOnly.output).toBe(0);
		expect(syncOnly.calls).toEqual([]);
		expect(existsSync(syncOnly.docsToml)).toBe(true);
	});

	it("fails when the environment expects documents but Terraform has not applied them", async () => {
		const run = await deploy({ documents: "absent", env: { PIKA_DOCS_ENABLED: "true" } });
		expect(run.status).not.toBe(0);
		expect(run.output).toContain("run 'terraform apply' first");
		expect(run.calls).toEqual([]);
	});
});

describe("documents in the workflows", () => {
	it("passes the switch to every Terraform step and watches what the Workers import", () => {
		const workflow = read(".github", "workflows", "deploy-cloudflare.yml");
		expect(workflow.match(/TF_VAR_enable_documents: \$\{\{ vars\.PIKA_DOCS_ENABLED == 'true' \}\}/g)).toHaveLength(3);
		for (const watched of ["workers/pika-docs/**", "workers/pika-raster/**", "packages/documents/**", "packages/docs-*/**", "packages/agent-modules/shared/document-tools.ts"]) {
			expect(workflow).toContain(`      - ${watched}\n`);
		}
	});
});
