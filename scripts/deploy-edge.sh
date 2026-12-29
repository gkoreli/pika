#!/usr/bin/env bash
# Sync wrangler.toml file(s) from Terraform state, build apps/web/dist,
# and deploy Cloudflare Worker(s) (`workers/pika-edge`, optional `workers/pika-tail`,
# optional `workers/pika-conv`, and optional `workers/pika-docs`).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
worker_dir="$repo_root/workers/pika-edge"
tail_worker_dir="$repo_root/workers/pika-tail"
conv_worker_dir="$repo_root/workers/pika-conv"
docs_worker_dir="$repo_root/workers/pika-docs"
raster_worker_dir="$repo_root/workers/pika-raster"
web_dist_dir="$repo_root/apps/web/dist"
with_secrets_bin="$script_dir/with-secrets.sh"

cf_api_base="${CLOUDFLARE_API_BASE_URL:-https://api.cloudflare.com/client/v4}"
cf_api_base="${cf_api_base%/}"

tf_bin="${TF_BIN:-}"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
verify_url="${PIKA_EDGE_URL:-}"
expected_health_version="${PIKA_EXPECTED_HEALTH_VERSION:-}"
verify_attempts="${PIKA_VERIFY_ATTEMPTS:-30}"
verify_interval_sec="${PIKA_VERIFY_INTERVAL_SEC:-2}"

sync_only=0
build_only=0
prebuilt_out=""
prebuilt_dir=""
skip_web_build=0
skip_verify=0
dry_run=0
edge_only=0
allow_conv_downgrade=0
edge_dir_explicit=0
web_dist_dir_explicit=0
sync_auth_secret=0
sync_turn_secret=0
sync_tail_secret=0
sync_cloud_conv_secret=0
sync_docs_secret=0
no_op=0
wrangler_args=()

orig_args=()
if (( $# > 0 )); then
  orig_args=("$@")
fi

usage() {
  cat <<'EOF'
Usage: scripts/deploy-edge.sh [options] [-- <extra wrangler deploy args>]

Syncs workers/pika-edge/wrangler.toml (and optional workers/pika-tail/wrangler.toml,
workers/pika-conv/wrangler.toml, workers/pika-docs/wrangler.toml) from Terraform
outputs, builds apps/web/dist, and deploys the Cloudflare Workers with Wrangler:
  When enable_cloud_conv=true (and not --edge-only):
    - Checks installed `workers/pika-conv/node_modules/@earendil-works/pi-durable/package.json`
      against `workers/pika-conv/package.json`, and refuses a version lower than the one the deployed
      Conv Worker has in its variable `PIKA_PI_DURABLE_VERSION` (unless `--allow-conv-downgrade` is passed).
    - Probes Edge Worker existence via Cloudflare Workers REST API
      (`GET /accounts/{id}/workers/scripts/{name}`, checking HTTP 404 + codes 10007/10090).
    - Runs no-write E0 bootstrap deploy ONLY if Edge Worker does not exist yet.
    - Deploys workers/pika-raster + workers/pika-docs (if enabled), workers/pika-tail (if enabled),
      workers/pika-conv, then workers/pika-edge.
    - Verifies live /api/health when a URL is configured.

When run locally with a `.env.op` file (and not in CI), automatically wraps
itself via `scripts/with-secrets.sh --scope cloudflare` to load missing
Cloudflare/R2 credentials from 1Password.

Options:
  --tf-bin <bin>                Terraform/OpenTofu binary (default: $TF_BIN, else terraform, then tofu)
  --tf-dir <dir>                Terraform configuration directory (default: deploy/terraform)
  --edge-dir <dir>              Edge Worker directory (default: workers/pika-edge)
  --tail-dir <dir>              Tail Worker directory (default: workers/pika-tail)
  --conv-dir <dir>              Cloud Conv Worker directory (default: workers/pika-conv)
  --docs-dir <dir>              Documents Worker directory (default: workers/pika-docs; deployed first when enable_documents=true)
  --raster-dir <dir>            Raster Worker directory (default: workers/pika-raster; deployed before the documents Worker)
  --web-dist-dir <dir>          Built web dist directory (default: apps/web/dist)
  --verify-url <url>            Override live Edge base URL for /api/health verification
  --expected-health-version <v> Require /api/health .version to equal <v>
  --sync-only                   Only write wrangler.toml file(s); skip web build and wrangler deploy
  --build-only                  Build workers/pika-edge (wasm32) + apps/web/dist into --prebuilt-out without Terraform/Cloudflare
  --prebuilt-out <dir>          Output directory for --build-only (stores edge-build/, web-dist/, manifest.json)
  --prebuilt-dir <dir>          Deploy using prebuilt edge-build/ + web-dist/ from <dir> (skips web build & worker-build)
  --skip-web-build              Skip `pnpm run build:web` (expects web dist dir to already exist)
  --skip-verify                 Skip post-deploy live /api/health verification
  --edge-only                   Deploy ONLY workers/pika-edge, leaving other Workers untouched
  --allow-conv-downgrade        Override forward-only @earendil-works/pi-durable downgrade guard
  --sync-auth-secret            Push PIKA_AUTH_PASSWORD_HASH (preferred) or PIKA_AUTH_PASSWORD via `wrangler secret put`
  --sync-turn-secret            Push PIKA_TURN_API_TOKEN to workers/pika-edge via `wrangler secret put`
  --sync-tail-secret            Push PIKA_TAIL_INGEST_SECRET to workers/pika-edge (and workers/pika-tail when enabled)
  --sync-cloud-conv-secret      Push PIKA_CLOUD_CONV_SECRET to edge & conv workers; required on the first deployment
                                of workers/pika-conv
  --sync-docs-secret            Push PIKA_DOCS_SECRET to docs, edge & (when enabled) conv workers; required on the
                                first deployment of workers/pika-docs (not for rotation, see deploy/terraform/README.md)
  --no-op                       Bypass local 1Password secret loading even if `.env.op` exists
  --dry-run                     Validate Terraform outputs and guards without writing files or deploying
  -h, --help                    Show this help text

Environment:
  TF_BIN                              Fallback Terraform/OpenTofu binary when --tf-bin is omitted
  WRANGLER_BIN                        Wrangler binary name or path (default: wrangler)
  CLOUDFLARE_API_TOKEN                Cloudflare API token used by Workers REST API probe & wrangler deploy
  CLOUDFLARE_ACCOUNT_ID               Cloudflare Account ID (used for Workers REST API probe)
  CLOUDFLARE_API_BASE_URL             Override Cloudflare REST API base URL (default: https://api.cloudflare.com/client/v4)
  R2_ACCESS_KEY_ID                    R2 S3 access key ID (mapped to AWS_ACCESS_KEY_ID if unset)
  R2_SECRET_ACCESS_KEY                R2 S3 secret access key (mapped to AWS_SECRET_ACCESS_KEY if unset)
  PIKA_EDGE_URL                       Explicit Edge base URL for live /api/health verification
  PIKA_CUSTOM_DOMAIN                  Optional custom domain hostname for live verification
  PIKA_EXPECTED_HEALTH_VERSION        Optional expected `version` asserted in post-deploy `/api/health` checks
  PIKA_VERIFY_ATTEMPTS                Post-deploy `/api/health` retry attempts (default: 30)
  PIKA_VERIFY_INTERVAL_SEC            Seconds between post-deploy verification retries (default: 2)
  PIKA_CLOUD_CONV_ENABLED             When set, must match rendered wrangler.toml (and enable_cloud_conv when truthy)
  PIKA_CLOUD_CONV_ACCEPT_NEW          When set, must match rendered wrangler.toml (fails closed on drift)
  PIKA_CLOUD_CONV_DRAIN_MODE          When set, must match rendered wrangler.toml (fails closed on drift)
  PIKA_CLOUD_CONV_PAUSE_EXEC          When set, must match rendered wrangler.toml (fails closed on drift)
  PIKA_CLOUD_CONV_INSECURE            When set, must match rendered wrangler.toml (fails closed on drift)
  PIKA_CLOUD_CONV_SECRET              Shared HMAC secret (for --sync-cloud-conv-secret)
  PIKA_AUTH_PASSWORD_HASH             Optional PBKDF2/SHA-256 auth hash pushed by --sync-auth-secret
  PIKA_AUTH_PASSWORD                  Optional fallback plaintext password pushed by --sync-auth-secret
  PIKA_TURN_API_TOKEN                 Optional Cloudflare Realtime TURN API token pushed by --sync-turn-secret
  PIKA_TAIL_INGEST_SECRET             Optional pika-tail shared ingest secret pushed by --sync-tail-secret
  PIKA_DOCS_ENABLED                   When truthy, Terraform output enable_documents must be true (fails closed on drift)
  PIKA_DOCS_SECRET                    Shared documents secret pushed by --sync-docs-secret
  PIKA_NO_OP, CI                      Bypass 1Password when set to 1/true
  PIKA_OP_ENV_FILE                    Override default `.env.op` path
EOF
}

die() {
  echo "deploy-edge: $*" >&2
  exit 1
}

require_arg() {
  local flag="$1"
  local remaining="$2"
  if (( remaining < 2 )); then
    echo "deploy-edge: missing value for $flag" >&2
    usage >&2
    exit 2
  fi
}

is_truthy() {
  case "${1:-}" in
    1|true|TRUE|True) return 0 ;;
    *) return 1 ;;
  esac
}

resolve_op_env_file() {
  if [[ -n "${PIKA_OP_ENV_FILE:-}" ]]; then
    if [[ "$PIKA_OP_ENV_FILE" == /* || -e "$PIKA_OP_ENV_FILE" ]]; then
      printf '%s\n' "$PIKA_OP_ENV_FILE"
    elif [[ -e "$repo_root/$PIKA_OP_ENV_FILE" ]]; then
      printf '%s\n' "$repo_root/$PIKA_OP_ENV_FILE"
    else
      printf '%s\n' "$PIKA_OP_ENV_FILE"
    fi
  else
    printf '%s\n' "$repo_root/.env.op"
  fi
}

while (( $# > 0 )); do
  case "$1" in
    --tf-bin)
      require_arg "$1" "$#"
      tf_bin="$2"
      shift 2
      ;;
    --tf-bin=*)
      tf_bin="${1#*=}"
      [[ -n "$tf_bin" ]] || die "missing value for --tf-bin"
      shift
      ;;
    --tf-dir)
      require_arg "$1" "$#"
      tf_dir="$2"
      shift 2
      ;;
    --tf-dir=*)
      tf_dir="${1#*=}"
      [[ -n "$tf_dir" ]] || die "missing value for --tf-dir"
      shift
      ;;
    --edge-dir)
      require_arg "$1" "$#"
      worker_dir="$2"
      edge_dir_explicit=1
      shift 2
      ;;
    --edge-dir=*)
      worker_dir="${1#*=}"
      [[ -n "$worker_dir" ]] || die "missing value for --edge-dir"
      edge_dir_explicit=1
      shift
      ;;
    --tail-dir)
      require_arg "$1" "$#"
      tail_worker_dir="$2"
      shift 2
      ;;
    --tail-dir=*)
      tail_worker_dir="${1#*=}"
      [[ -n "$tail_worker_dir" ]] || die "missing value for --tail-dir"
      shift
      ;;
    --conv-dir)
      require_arg "$1" "$#"
      conv_worker_dir="$2"
      shift 2
      ;;
    --conv-dir=*)
      conv_worker_dir="${1#*=}"
      [[ -n "$conv_worker_dir" ]] || die "missing value for --conv-dir"
      shift
      ;;
    --docs-dir)
      require_arg "$1" "$#"
      docs_worker_dir="$2"
      shift 2
      ;;
    --docs-dir=*)
      docs_worker_dir="${1#*=}"
      [[ -n "$docs_worker_dir" ]] || die "missing value for --docs-dir"
      shift
      ;;
    --raster-dir)
      require_arg "$1" "$#"
      raster_worker_dir="$2"
      shift 2
      ;;
    --raster-dir=*)
      raster_worker_dir="${1#*=}"
      [[ -n "$raster_worker_dir" ]] || die "missing value for --raster-dir"
      shift
      ;;
    --web-dist-dir)
      require_arg "$1" "$#"
      web_dist_dir="$2"
      web_dist_dir_explicit=1
      shift 2
      ;;
    --web-dist-dir=*)
      web_dist_dir="${1#*=}"
      [[ -n "$web_dist_dir" ]] || die "missing value for --web-dist-dir"
      web_dist_dir_explicit=1
      shift
      ;;
    --verify-url)
      require_arg "$1" "$#"
      verify_url="$2"
      shift 2
      ;;
    --verify-url=*)
      verify_url="${1#*=}"
      [[ -n "$verify_url" ]] || die "missing value for --verify-url"
      shift
      ;;
    --expected-health-version)
      require_arg "$1" "$#"
      expected_health_version="$2"
      shift 2
      ;;
    --expected-health-version=*)
      expected_health_version="${1#*=}"
      [[ -n "$expected_health_version" ]] || die "missing value for --expected-health-version"
      shift
      ;;
    --sync-only)
      sync_only=1
      shift
      ;;
    --build-only)
      build_only=1
      shift
      ;;
    --prebuilt-out)
      require_arg "$1" "$#"
      prebuilt_out="$2"
      shift 2
      ;;
    --prebuilt-out=*)
      prebuilt_out="${1#*=}"
      [[ -n "$prebuilt_out" ]] || die "missing value for --prebuilt-out"
      shift
      ;;
    --prebuilt-dir)
      require_arg "$1" "$#"
      prebuilt_dir="$2"
      shift 2
      ;;
    --prebuilt-dir=*)
      prebuilt_dir="${1#*=}"
      [[ -n "$prebuilt_dir" ]] || die "missing value for --prebuilt-dir"
      shift
      ;;
    --skip-web-build)
      skip_web_build=1
      shift
      ;;
    --skip-verify)
      skip_verify=1
      shift
      ;;
    --edge-only)
      edge_only=1
      shift
      ;;
    --allow-conv-downgrade)
      allow_conv_downgrade=1
      shift
      ;;
    --sync-auth-secret)
      sync_auth_secret=1
      shift
      ;;
    --sync-turn-secret)
      sync_turn_secret=1
      shift
      ;;
    --sync-tail-secret)
      sync_tail_secret=1
      shift
      ;;
    --sync-cloud-conv-secret)
      sync_cloud_conv_secret=1
      shift
      ;;
    --sync-docs-secret)
      sync_docs_secret=1
      shift
      ;;
    --no-op)
      no_op=1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if (( $# > 0 )); then
        wrangler_args=("$@")
      fi
      break
      ;;
    *)
      echo "deploy-edge: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# When --edge-dir <dir> is explicitly passed without --web-dist-dir, derive
# web build root and web_dist_dir from <edge-dir> instead of current repo's apps/web/dist.
web_build_root="$repo_root"
if (( edge_dir_explicit == 1 )); then
  worker_dir_norm="${worker_dir%/}"
  if [[ -d "$worker_dir_norm/apps/web" || -d "$worker_dir_norm/apps/web/dist" ]]; then
    web_build_root="$worker_dir_norm"
  elif [[ "$(basename "$worker_dir_norm")" == "pika-edge" && "$(basename "$(dirname "$worker_dir_norm")")" == "workers" ]]; then
    web_build_root="$(dirname "$(dirname "$worker_dir_norm")")"
  else
    web_build_root="$worker_dir_norm"
  fi
  if (( web_dist_dir_explicit == 0 )); then
    web_dist_dir="$web_build_root/apps/web/dist"
  fi
fi

wrangler_toml="$worker_dir/wrangler.toml"
tail_wrangler_toml="$tail_worker_dir/wrangler.toml"
conv_wrangler_toml="$conv_worker_dir/wrangler.toml"
docs_wrangler_toml="$docs_worker_dir/wrangler.toml"

# Validate --build-only / --prebuilt-out / --prebuilt-dir combinations up front (fail closed).
if (( build_only == 1 )); then
  [[ -n "$prebuilt_out" ]] || die "--build-only requires --prebuilt-out <dir>"
  [[ -z "$prebuilt_dir" ]] || die "--build-only and --prebuilt-dir cannot be combined"
  if (( sync_only == 1 || sync_auth_secret == 1 || sync_turn_secret == 1 || sync_tail_secret == 1 || sync_cloud_conv_secret == 1 || sync_docs_secret == 1 )); then
    die "--build-only cannot be combined with --sync-only or secret sync flags"
  fi
elif [[ -n "$prebuilt_out" ]]; then
  die "--prebuilt-out requires --build-only"
fi

# Auto-wrap via `scripts/with-secrets.sh --scope cloudflare` locally when `.env.op` exists.
if (( build_only == 0 && no_op == 0 )) \
  && ! is_truthy "${PIKA_NO_OP:-}" \
  && ! is_truthy "${CI:-}" \
  && ! is_truthy "${GITHUB_ACTIONS:-}" \
  && ! is_truthy "${PIKA_SECRETS_LOADED:-}"; then
  op_env_file="$(resolve_op_env_file)"
  if [[ -f "$op_env_file" && -x "$with_secrets_bin" ]]; then
    exec "$with_secrets_bin" --scope cloudflare --env-file "$op_env_file" -- "$script_dir/deploy-edge.sh" ${orig_args[@]+"${orig_args[@]}"}
  fi
fi

# Resolve revision for Edge build metadata and prebuilt verification.
resolve_pika_revision() {
  local rev="${PIKA_REVISION:-}"
  if [[ -z "$rev" ]]; then
    rev="$(git -C "$worker_dir" rev-parse --verify HEAD 2>/dev/null || true)"
    rev="${rev:-${GITHUB_SHA:-}}"
  fi
  printf '%s' "$rev"
}

read_cargo_pkg_version() {
  local cargo_toml="$1"
  if [[ -f "$cargo_toml" ]]; then
    sed -n 's/^version = "\(.*\)"$/\1/p' "$cargo_toml" | head -1
  fi
}

# Build-only path: compiles web UI (unless --skip-web-build) + workers/pika-edge wasm32 into
# --prebuilt-out with zero Terraform or Cloudflare API access.
if (( build_only == 1 )); then
  [[ -d "$worker_dir" ]] || die "Worker directory not found: $worker_dir"
  if (( dry_run == 1 )); then
    echo "deploy-edge: [dry-run] --build-only would build web UI (skip=$skip_web_build) and workers/pika-edge into $prebuilt_out"
    exit 0
  fi
  if (( skip_web_build == 0 )); then
    command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found in PATH (install pnpm >= 10 or pass --skip-web-build)"
  fi
  command -v worker-build >/dev/null 2>&1 || die "'worker-build' not found in PATH (install via 'cargo install worker-build')"
  command -v node >/dev/null 2>&1 || die "'node' not found in PATH (required to write prebuilt manifest.json)"

  resolved_rev="$(resolve_pika_revision)"
  if [[ -n "$resolved_rev" ]]; then
    export PIKA_REVISION="$resolved_rev"
  else
    unset PIKA_REVISION
    echo "deploy-edge: no PIKA_REVISION, git commit, or GITHUB_SHA found; building the Worker without a revision"
  fi

  if (( skip_web_build == 0 )); then
    echo "deploy-edge: building web UI (${web_dist_dir} from ${web_build_root})"
    pnpm --dir "$web_build_root" run build:web
  else
    echo "deploy-edge: skipping web UI build (--skip-web-build)"
  fi

  if [[ ! -d "$web_dist_dir" || ! -s "$web_dist_dir/index.html" ]]; then
    die "missing built web assets in $web_dist_dir (run 'pnpm --dir \"$web_build_root\" run build:web' or omit --skip-web-build)"
  fi

  echo "deploy-edge: building workers/pika-edge via worker-build --release (PIKA_REVISION=${PIKA_REVISION:-<unset>})"
  (
    cd "$worker_dir"
    worker-build --release
  )

  for required_rel in worker/shim.mjs index.js index_bg.wasm package.json; do
    if [[ ! -s "$worker_dir/build/$required_rel" ]]; then
      die "worker-build --release did not produce required artifact: $worker_dir/build/$required_rel"
    fi
  done

  prebuilt_out="${prebuilt_out%/}"
  mkdir -p "$prebuilt_out"
  rm -rf "$prebuilt_out/edge-build" "$prebuilt_out/web-dist"
  cp -R "$worker_dir/build" "$prebuilt_out/edge-build"
  cp -R "$web_dist_dir" "$prebuilt_out/web-dist"

  edge_pkg_ver="$(read_cargo_pkg_version "$worker_dir/Cargo.toml")"
  [[ -n "$edge_pkg_ver" ]] || die "failed to read version from $worker_dir/Cargo.toml"
  backend_cargo_toml="$web_build_root/crates/pika-backend/Cargo.toml"
  if [[ ! -f "$backend_cargo_toml" ]]; then
    die "missing crates/pika-backend/Cargo.toml relative to edge checkout: $backend_cargo_toml"
  fi
  backend_pkg_ver="$(read_cargo_pkg_version "$backend_cargo_toml")"
  [[ -n "$backend_pkg_ver" ]] || die "failed to read version from $backend_cargo_toml"
  MANIFEST_PATH="$prebuilt_out/manifest.json" \
  MANIFEST_REV="$resolved_rev" \
  MANIFEST_EDGE_VER="$edge_pkg_ver" \
  MANIFEST_BACKEND_VER="$backend_pkg_ver" \
    node --input-type=module -e '
      import fs from "node:fs";
      const payload = {
        formatVersion: 1,
        revision: process.env.MANIFEST_REV || "",
        edgeVersion: process.env.MANIFEST_EDGE_VER || "",
        backendVersion: process.env.MANIFEST_BACKEND_VER || "",
        builtAt: new Date().toISOString(),
      };
      fs.writeFileSync(process.env.MANIFEST_PATH, JSON.stringify(payload, null, 2) + "\n", "utf8");
    '
  echo "deploy-edge: staged prebuilt Cloudflare bundle in $prebuilt_out (revision=${resolved_rev:-<unset>}, backendVersion=${backend_pkg_ver:-<unset>})"
  exit 0
fi

# Validate --prebuilt-dir strictly up front (fail closed before touching Cloudflare).
if [[ -n "$prebuilt_dir" ]]; then
  prebuilt_dir="${prebuilt_dir%/}"
  [[ -d "$prebuilt_dir" ]] || die "--prebuilt-dir not found: $prebuilt_dir"
  [[ -s "$prebuilt_dir/manifest.json" ]] || die "--prebuilt-dir is missing manifest.json: $prebuilt_dir/manifest.json"
  for required_rel in edge-build/worker/shim.mjs edge-build/index.js edge-build/index_bg.wasm edge-build/package.json web-dist/index.html; do
    if [[ ! -s "$prebuilt_dir/$required_rel" ]]; then
      die "--prebuilt-dir is missing required artifact: $prebuilt_dir/$required_rel"
    fi
  done
  command -v node >/dev/null 2>&1 || die "'node' not found in PATH (required to validate --prebuilt-dir manifest.json)"
  current_rev="$(resolve_pika_revision)"
  current_edge_ver="$(read_cargo_pkg_version "$worker_dir/Cargo.toml")"
  MANIFEST_PATH="$prebuilt_dir/manifest.json" \
  CURRENT_REV="$current_rev" \
  CURRENT_EDGE_VER="$current_edge_ver" \
  EXPECTED_HEALTH_VER="$expected_health_version" \
    node --input-type=module -e '
      import fs from "node:fs";
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(process.env.MANIFEST_PATH, "utf8"));
      } catch (err) {
        console.error(`deploy-edge: invalid --prebuilt-dir manifest.json: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      if (!manifest || typeof manifest !== "object" || manifest.formatVersion !== 1) {
        console.error("deploy-edge: unsupported or missing formatVersion in --prebuilt-dir manifest.json (expected 1)");
        process.exit(1);
      }
      const manifestRev = typeof manifest.revision === "string" ? manifest.revision : "";
      const currentRev = process.env.CURRENT_REV || "";
      if (!currentRev) {
        console.error("deploy-edge: cannot validate --prebuilt-dir revision (no PIKA_REVISION, git HEAD, or GITHUB_SHA available)");
        process.exit(1);
      }
      if (!manifestRev || manifestRev !== currentRev) {
        console.error(`deploy-edge: --prebuilt-dir revision mismatch (manifest=${manifestRev || "<empty>"}, current=${currentRev})`);
        process.exit(1);
      }
      const currentEdgeVer = process.env.CURRENT_EDGE_VER || "";
      const manifestEdgeVer = typeof manifest.edgeVersion === "string" ? manifest.edgeVersion : "";
      if (!currentEdgeVer) {
        console.error("deploy-edge: cannot validate --prebuilt-dir edgeVersion (missing version in workers/pika-edge/Cargo.toml)");
        process.exit(1);
      }
      if (!manifestEdgeVer || manifestEdgeVer !== currentEdgeVer) {
        console.error(`deploy-edge: --prebuilt-dir edgeVersion mismatch (manifest=${manifestEdgeVer || "<empty>"}, current=${currentEdgeVer})`);
        process.exit(1);
      }
      const expectedVer = process.env.EXPECTED_HEALTH_VER || "";
      const backendVer = typeof manifest.backendVersion === "string" ? manifest.backendVersion : "";
      if (expectedVer && backendVer !== expectedVer) {
        console.error(`deploy-edge: --prebuilt-dir backendVersion mismatch (manifest=${backendVer || "<empty>"}, expected=${expectedVer})`);
        process.exit(1);
      }
    '
  skip_web_build=1
fi

# Map unified R2 credentials for Terraform remote state without overwriting explicit AWS_* vars.
if [[ -z "${AWS_ACCESS_KEY_ID:-}" && -n "${R2_ACCESS_KEY_ID:-}" ]]; then
  export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
fi
if [[ -z "${AWS_SECRET_ACCESS_KEY:-}" && -n "${R2_SECRET_ACCESS_KEY:-}" ]]; then
  export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
fi

# Validate requested secret sync credentials up front (fail fast before building/deploying).
auth_secret_name=""
if (( sync_auth_secret == 1 )); then
  if [[ -n "${PIKA_AUTH_PASSWORD_HASH:-}" ]]; then
    auth_secret_name="PIKA_AUTH_PASSWORD_HASH"
  elif [[ -n "${PIKA_AUTH_PASSWORD:-}" ]]; then
    auth_secret_name="PIKA_AUTH_PASSWORD"
  else
    die "--sync-auth-secret requires PIKA_AUTH_PASSWORD_HASH (recommended) or PIKA_AUTH_PASSWORD to be set in the environment or .env.op"
  fi
fi

if (( sync_turn_secret == 1 )) && [[ -z "${PIKA_TURN_API_TOKEN:-}" ]]; then
  die "--sync-turn-secret requires PIKA_TURN_API_TOKEN to be set in the environment or .env.op"
fi

if (( sync_tail_secret == 1 )) && [[ -z "${PIKA_TAIL_INGEST_SECRET:-}" ]]; then
  die "--sync-tail-secret requires PIKA_TAIL_INGEST_SECRET to be set in the environment or .env.op"
fi

if (( sync_docs_secret == 1 )) && [[ -z "${PIKA_DOCS_SECRET:-}" ]]; then
  die "--sync-docs-secret requires PIKA_DOCS_SECRET to be set in the environment or .env.op"
fi

if (( sync_cloud_conv_secret == 1 )) && [[ -z "${PIKA_CLOUD_CONV_SECRET:-}" ]]; then
  die "--sync-cloud-conv-secret requires PIKA_CLOUD_CONV_SECRET to be set in the environment or .env.op"
fi

# Auto-detect terraform or tofu unless explicitly specified.
if [[ -z "$tf_bin" ]]; then
  if command -v terraform >/dev/null 2>&1; then
    tf_bin="terraform"
  elif command -v tofu >/dev/null 2>&1; then
    tf_bin="tofu"
  else
    die "neither 'terraform' nor 'tofu' found in PATH (install Terraform >= 1.10 or pass --tf-bin)"
  fi
else
  command -v "$tf_bin" >/dev/null 2>&1 || die "Terraform binary not found or not executable: $tf_bin"
fi

[[ -d "$tf_dir" ]] || die "Terraform directory not found: $tf_dir"
[[ -d "$worker_dir" ]] || die "Worker directory not found: $worker_dir"

if (( dry_run == 0 )); then
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found in PATH (install pnpm >= 10 or pass --skip-web-build)"
    fi
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
    if [[ -z "$prebuilt_dir" ]]; then
      command -v worker-build >/dev/null 2>&1 || die "'worker-build' not found in PATH (install via 'cargo install worker-build')"
    fi
  elif (( sync_auth_secret == 1 || sync_turn_secret == 1 || sync_tail_secret == 1 || sync_cloud_conv_secret == 1 || sync_docs_secret == 1 )); then
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
  fi
fi

tmp_file=""
tail_tmp_file=""
conv_tmp_file=""
docs_tmp_file=""
tail_log_tmp=""
bootstrap_toml=""
prebuilt_toml=""
probe_body_tmp=""
cleanup() {
  local f
  for f in "$tmp_file" "$tail_tmp_file" "$conv_tmp_file" "$docs_tmp_file" "$tail_log_tmp" "$bootstrap_toml" "$prebuilt_toml" "$probe_body_tmp"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Sets pi_durable_version to the declared @earendil-works/pi-durable version. Refuses when another one is
# installed, or when the deployed Conv Worker ($1, empty if unknown) has a higher one: chats are forward-only.
check_pi_durable_version() {
  pi_durable_version="$(
    CONV_DIR="$conv_worker_dir" LIVE_VER="$1" ALLOW_DOWNGRADE="$allow_conv_downgrade" node --input-type=module -e '
      import fs from "node:fs";
      const { CONV_DIR, LIVE_VER, ALLOW_DOWNGRADE } = process.env;
      const readJson = (file) => JSON.parse(fs.readFileSync(`${CONV_DIR}/${file}`, "utf8"));
      const refuse = (why) => { console.error(`deploy-edge: refusing @earendil-works/pi-durable ${why}`); process.exit(1); };
      const parse = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number);
      const declared = String(readJson("package.json").dependencies?.["@earendil-works/pi-durable"] ?? "").trim().replace(/^[~^=]/, "");
      const next = parse(declared);
      if (!next) refuse(`version "${declared}" in ${CONV_DIR}/package.json`);
      const installedPkg = "node_modules/@earendil-works/pi-durable/package.json";
      if (fs.existsSync(`${CONV_DIR}/${installedPkg}`)) {
        const installed = readJson(installedPkg).version;
        if (installed !== declared) refuse(`version mismatch: ${CONV_DIR}/package.json declares ${declared} but installed is ${installed}`);
      } else if (fs.existsSync(`${CONV_DIR}/node_modules`) && fs.readdirSync(`${CONV_DIR}/node_modules`).length > 0) {
        refuse(`${declared}: declared in package.json but not installed`);
      }
      const live = parse(LIVE_VER);
      const changed = live ? next.findIndex((part, i) => part !== live[i]) : -1;
      if (changed >= 0 && next[changed] < live[changed]) {
        if (ALLOW_DOWNGRADE !== "1") refuse(`downgrade (${LIVE_VER} -> ${declared}); use --edge-only or --allow-conv-downgrade`);
        console.error(`deploy-edge: WARNING: --allow-conv-downgrade enabled for @earendil-works/pi-durable (${LIVE_VER} -> ${declared})`);
      }
      process.stdout.write(declared);
    '
  )"
}

# Helper: probe Worker existence strictly via direct Cloudflare Workers REST API.
# Returns 0 if Worker exists (HTTP 200), returns 1 ONLY on structured HTTP 404 with Cloudflare
# error code 10007 or 10090, and aborts immediately (die) on auth/network/unexpected errors.
# With a variable name as $3 it reads the Worker's settings and puts that variable's value (or "") in probed_var.
probe_cloudflare_worker_exists() {
  local account_id="$1"
  local target_worker_name="$2"
  local var_name="${3:-}"

  [[ -n "$account_id" ]] || die "CLOUDFLARE_ACCOUNT_ID is required for direct Cloudflare Workers REST API probe when enable_cloud_conv=true or enable_documents=true"
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || die "CLOUDFLARE_API_TOKEN is required for direct Cloudflare Workers REST API probe when enable_cloud_conv=true or enable_documents=true"
  command -v curl >/dev/null 2>&1 || die "'curl' not found in PATH (required for Cloudflare Workers REST API probe)"

  local probe_url="${cf_api_base}/accounts/${account_id}/workers/scripts/${target_worker_name}${var_name:+/settings}"
  probe_body_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-cf-probe.XXXXXX")"

  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -o "$probe_body_tmp" -w '%{http_code}' "$probe_url"
  )" || curl_rc=$?

  if (( curl_rc != 0 )); then
    rm -f "$probe_body_tmp"
    probe_body_tmp=""
    die "Cloudflare Workers REST API probe network failure for '${target_worker_name}' (curl exit ${curl_rc}); aborting instead of assuming E0 bootstrap"
  fi

  local verdict=""
  verdict="$(
    HTTP_CODE="$http_code" BODY_FILE="$probe_body_tmp" VAR_NAME="$var_name" node --input-type=module -e '
      import fs from "node:fs";
      const code = Number(process.env.HTTP_CODE);
      const body = fs.readFileSync(process.env.BODY_FILE, "utf8");
      const trimmed = body.trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      const hasNotFoundCode = (obj) =>
        Boolean(
          obj &&
            obj.success === false &&
            Array.isArray(obj.errors) &&
            obj.errors.some((e) => Number(e?.code) === 10007 || Number(e?.code) === 10090),
        );

      if (code === 200) {
        if (parsed && parsed.success === false) {
          if (hasNotFoundCode(parsed)) {
            process.stdout.write("missing");
          } else {
            process.stdout.write(`error:HTTP 200 with success=false (${JSON.stringify(parsed.errors ?? [])})`);
          }
        } else if (process.env.VAR_NAME) {
          const bindings = parsed?.result?.bindings;
          const variable = Array.isArray(bindings) && bindings.find((b) => b.type === "plain_text" && b.name === process.env.VAR_NAME);
          process.stdout.write(Array.isArray(bindings) ? `exists:${variable?.text ?? ""}` : "error:HTTP 200 without result.bindings");
        } else {
          process.stdout.write("exists:");
        }
        process.exit(0);
      }

      if (code === 404) {
        if (hasNotFoundCode(parsed)) {
          process.stdout.write("missing");
        } else {
          process.stdout.write(`error:HTTP 404 without Cloudflare script-not-found code 10007/10090 (body=${trimmed.slice(0, 200)})`);
        }
        process.exit(0);
      }

      process.stdout.write(`error:HTTP ${code} (body=${trimmed.slice(0, 200)})`);
    '
  )"

  rm -f "$probe_body_tmp"
  probe_body_tmp=""

  case "$verdict" in
    exists:*)
      probed_var="${verdict#exists:}"
      return 0
      ;;
    missing)
      return 1
      ;;
    error:*)
      die "Cloudflare Workers REST API probe failed for '${target_worker_name}': ${verdict#error:}"
      ;;
    *)
      die "Cloudflare Workers REST API probe returned unexpected verdict for '${target_worker_name}': ${verdict}"
      ;;
  esac
}

# Helper: strip [build] section from a wrangler.toml copy so `wrangler deploy -c` uses
# prebuilt workers/pika-edge/build/ artifacts instead of re-invoking `worker-build --release`.
strip_wrangler_build_section() {
  local src_toml="$1"
  local dst_toml="$2"
  SRC_TOML="$src_toml" DST_TOML="$dst_toml" node --input-type=module -e '
    import fs from "node:fs";
    const src = fs.readFileSync(process.env.SRC_TOML, "utf8");
    const lines = src.split(/\r?\n/);
    const out = [];
    let i = 0;
    while (i < lines.length) {
      if (/^\s*\[build(?:\.|\])/.test(lines[i])) {
        i++;
        while (i < lines.length && !/^\s*\[/.test(lines[i])) {
          i++;
        }
        continue;
      }
      out.push(lines[i]);
      i++;
    }
    fs.writeFileSync(process.env.DST_TOML, out.join("\n"), "utf8");
  '
}

# Helper: build temporary no-write E0 bootstrap wrangler.toml (strips tail_consumers and PIKA_CONV
# service binding, and forces all 5 PIKA_CLOUD_CONV_* vars to "false"; also strips [build] when
# deploying from --prebuilt-dir).
build_e0_bootstrap_toml() {
  local src_toml="$1"
  local dst_toml="$2"
  local strip_build="${3:-0}"
  SRC_TOML="$src_toml" DST_TOML="$dst_toml" STRIP_BUILD="$strip_build" node --input-type=module -e '
    import fs from "node:fs";
    const src = fs.readFileSync(process.env.SRC_TOML, "utf8");
    const stripBuild = process.env.STRIP_BUILD === "1";
    const lines = src.split(/\r?\n/);
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (stripBuild && /^\s*\[build(?:\.|\])/.test(line)) {
        i++;
        while (i < lines.length && !/^\s*\[/.test(lines[i])) {
          i++;
        }
        continue;
      }
      if (/^\s*tail_consumers\s*=/.test(line)) {
        i++;
        continue;
      }
      if (/^\s*\[\[services\]\]\s*$/.test(line)) {
        const block = [line];
        i++;
        while (i < lines.length && !/^\s*\[/.test(lines[i])) {
          block.push(lines[i]);
          i++;
        }
        if (/binding\s*=\s*"PIKA_CONV"/.test(block.join("\n"))) {
          continue;
        }
        out.push(...block);
        continue;
      }
      const m = /^(\s*PIKA_CLOUD_CONV_(?:ENABLED|ACCEPT_NEW|PAUSE_EXEC|DRAIN_MODE|INSECURE)\s*=\s*).+$/.exec(line);
      if (m) {
        out.push(`${m[1]}"false"`);
        i++;
        continue;
      }
      out.push(line);
      i++;
    }
    fs.writeFileSync(process.env.DST_TOML, out.join("\n"), "utf8");
  '
}

# Helper: extract a quoted TOML string var value from a wrangler.toml file.
read_toml_string_var() {
  local toml_file="$1"
  local key="$2"
  TOML_FILE="$toml_file" TOML_KEY="$key" node --input-type=module -e '
    import fs from "node:fs";
    const text = fs.readFileSync(process.env.TOML_FILE, "utf8");
    const key = process.env.TOML_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m");
    const m = re.exec(text);
    if (m) process.stdout.write(m[1]);
  '
}

# Helper: normalize PIKA_BASE_PATH identically to crates/pika-backend/src/routing.rs.
normalize_base_path() {
  local raw="${1:-/}"
  if [[ -z "$raw" || "$raw" == "/" ]]; then
    printf ''
    return
  fi
  raw="${raw%/}"
  if [[ "$raw" != /* ]]; then
    raw="/$raw"
  fi
  printf '%s' "$raw"
}

# Helper: resolve live Edge Worker base URL from --verify-url / PIKA_EDGE_URL / custom domain / Cloudflare subdomain API.
resolve_live_edge_url() {
  local toml_file="$1"
  local edge_name="$2"
  local custom_domain_tf="$3"
  local workers_dev_tf="$4"

  if [[ -n "$verify_url" ]]; then
    printf '%s' "${verify_url%/}"
    return 0
  fi

  local base_path
  base_path="$(normalize_base_path "$(read_toml_string_var "$toml_file" "PIKA_BASE_PATH")")"

  local domain="${PIKA_CUSTOM_DOMAIN:-}"
  if [[ -z "$domain" && -n "$custom_domain_tf" && "$custom_domain_tf" != "null" ]]; then
    domain="$custom_domain_tf"
  fi
  if [[ -n "$domain" ]]; then
    printf 'https://%s%s' "$domain" "$base_path"
    return 0
  fi

  if is_truthy "$workers_dev_tf" && [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" && -n "${CLOUDFLARE_API_TOKEN:-}" ]] && command -v curl >/dev/null 2>&1; then
    local sub_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/subdomain"
    local sub_resp=""
    sub_resp="$(
      printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
        | curl -fsS --max-time 15 -K - "$sub_url" 2>/dev/null || true
    )"
    if [[ -n "$sub_resp" ]]; then
      local subdomain=""
      subdomain="$(
        SUB_RESP="$sub_resp" node --input-type=module -e '
          try {
            const parsed = JSON.parse(process.env.SUB_RESP);
            if (parsed?.success && typeof parsed?.result?.subdomain === "string" && parsed.result.subdomain) {
              process.stdout.write(parsed.result.subdomain);
            }
          } catch {}
        '
      )"
      if [[ -n "$subdomain" && -n "$edge_name" ]]; then
        printf 'https://%s.%s.workers.dev%s' "$edge_name" "$subdomain" "$base_path"
        return 0
      fi
    fi
  fi

  return 0
}

# Helper: verify live /api/health endpoint returns valid JSON with a version (and optional expected version).
verify_live_health() {
  local base_url="$1"
  local health_url="${base_url%/}/api/health"
  echo "deploy-edge: verifying live health at $health_url"

  local attempt=1
  local last_body=""
  local last_err=""
  while (( attempt <= verify_attempts )); do
    local body=""
    if body="$(curl -fsS --max-time 15 -H "Cache-Control: no-cache" -H "Accept: application/json" "$health_url" 2>/dev/null)"; then
      last_body="$body"
      local check_res=""
      check_res="$(
        BODY="$body" EXPECTED_VER="$expected_health_version" node --input-type=module -e '
          let parsed;
          try { parsed = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON"); process.exit(0); }
          const ver = typeof parsed?.version === "string" ? parsed.version : "";
          if (!ver) { process.stdout.write("err:missing version field"); process.exit(0); }
          if (process.env.EXPECTED_VER && ver !== process.env.EXPECTED_VER) {
            process.stdout.write(`err:version=${ver} expected=${process.env.EXPECTED_VER}`);
            process.exit(0);
          }
          process.stdout.write(`ok:${ver}`);
        '
      )"
      if [[ "$check_res" == ok:* ]]; then
        echo "deploy-edge: verified live /api/health (version=${check_res#ok:})"
        return 0
      fi
      last_err="${check_res#err:}"
    else
      last_err="HTTP/network error"
    fi
    if (( attempt < verify_attempts )); then
      echo "deploy-edge: health check attempt ${attempt}/${verify_attempts} (${last_err}), retrying in ${verify_interval_sec}s..."
      if (( verify_interval_sec > 0 )); then
        sleep "$verify_interval_sec"
      fi
    fi
    attempt=$((attempt + 1))
  done

  die "live /api/health verification failed at ${health_url}: ${last_err} (last body: ${last_body:-<empty>})"
}

print_auth_reminder() {
  cat <<'EOF'

deploy-edge: reminder — configure runtime Worker secrets via Wrangler
(never store secrets in Terraform state or commit them to git):
  cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD_HASH
  # or pass --sync-auth-secret / --sync-turn-secret / --sync-tail-secret / --sync-cloud-conv-secret
  # Optional TURN / Tail / Cloud Conv secrets:
  #   cd workers/pika-edge && wrangler secret put PIKA_TURN_API_TOKEN
  #   cd workers/pika-edge && wrangler secret put PIKA_TAIL_INGEST_SECRET
  #   cd workers/pika-tail && wrangler secret put PIKA_TAIL_INGEST_SECRET
  #   cd workers/pika-edge && wrangler secret put PIKA_CLOUD_CONV_SECRET
  #   cd workers/pika-conv && wrangler secret put PIKA_CLOUD_CONV_SECRET
EOF
}

sync_worker_auth_secret() {
  echo "deploy-edge: syncing Worker auth secret $auth_secret_name via $wrangler_bin"
  (
    cd "$worker_dir"
    if [[ "$auth_secret_name" == "PIKA_AUTH_PASSWORD_HASH" ]]; then
      printf '%s' "$PIKA_AUTH_PASSWORD_HASH" | "$wrangler_bin" secret put PIKA_AUTH_PASSWORD_HASH
    else
      printf '%s' "$PIKA_AUTH_PASSWORD" | "$wrangler_bin" secret put PIKA_AUTH_PASSWORD
    fi
  )
  echo "deploy-edge: synced Worker auth secret $auth_secret_name"
}

sync_worker_turn_secret() {
  echo "deploy-edge: syncing PIKA_TURN_API_TOKEN to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_TURN_API_TOKEN" | "$wrangler_bin" secret put PIKA_TURN_API_TOKEN
  )
  echo "deploy-edge: synced PIKA_TURN_API_TOKEN"
}

sync_worker_tail_secret() {
  echo "deploy-edge: syncing PIKA_TAIL_INGEST_SECRET to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_TAIL_INGEST_SECRET" | "$wrangler_bin" secret put PIKA_TAIL_INGEST_SECRET
  )
  if (( tail_enabled == 1 && edge_only == 0 )); then
    echo "deploy-edge: syncing PIKA_TAIL_INGEST_SECRET to workers/pika-tail via $wrangler_bin"
    (
      cd "$tail_worker_dir"
      printf '%s' "$PIKA_TAIL_INGEST_SECRET" | "$wrangler_bin" secret put PIKA_TAIL_INGEST_SECRET
    )
  fi
  echo "deploy-edge: synced PIKA_TAIL_INGEST_SECRET"
}

sync_worker_cloud_conv_secret() {
  echo "deploy-edge: syncing PIKA_CLOUD_CONV_SECRET to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_CLOUD_CONV_SECRET" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SECRET
  )
  if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
    echo "deploy-edge: syncing PIKA_CLOUD_CONV_SECRET to workers/pika-conv via $wrangler_bin"
    (
      cd "$conv_worker_dir"
      printf '%s' "$PIKA_CLOUD_CONV_SECRET" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SECRET
    )
  fi
  echo "deploy-edge: synced PIKA_CLOUD_CONV_SECRET"
}

sync_worker_docs_secret() {
  local dirs=("$worker_dir")
  if (( edge_only == 0 )); then
    dirs=("$docs_worker_dir" "$worker_dir")
    if (( cloud_conv_enabled == 1 )); then
      dirs=("$docs_worker_dir" "$conv_worker_dir" "$worker_dir")
    fi
  fi
  local dir
  for dir in "${dirs[@]}"; do
    echo "deploy-edge: syncing PIKA_DOCS_SECRET to $dir via $wrangler_bin"
    (
      cd "$dir"
      printf '%s' "$PIKA_DOCS_SECRET" | "$wrangler_bin" secret put PIKA_DOCS_SECRET
    )
  done
}

sync_requested_secrets() {
  if (( sync_auth_secret == 1 )); then
    sync_worker_auth_secret
  fi
  if (( sync_turn_secret == 1 )); then
    sync_worker_turn_secret
  fi
  if (( sync_tail_secret == 1 )); then
    sync_worker_tail_secret
  fi
  if (( sync_cloud_conv_secret == 1 )); then
    sync_worker_cloud_conv_secret
  fi
  if (( sync_docs_secret == 1 )); then
    sync_worker_docs_secret
  fi
  if (( sync_auth_secret == 0 )); then
    print_auth_reminder
  fi
}

if (( dry_run == 1 )); then
  tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-wrangler-toml.XXXXXX")"
else
  # Same directory as target so mv is an atomic same-filesystem rename.
  tmp_file="$(mktemp "$worker_dir/.wrangler.toml.tmp.XXXXXX")"
  chmod 644 "$tmp_file"
fi

echo "deploy-edge: reading wrangler_toml output via $tf_bin ($tf_dir)"
if ! "$tf_bin" -chdir="$tf_dir" output -raw wrangler_toml > "$tmp_file"; then
  die "failed to read Terraform output 'wrangler_toml' from $tf_dir (run './scripts/tf-edge.sh init && ./scripts/tf-edge.sh apply' or '$tf_bin -chdir=$tf_dir init -backend-config=backend.hcl && $tf_bin -chdir=$tf_dir apply' first)"
fi

if [[ ! -s "$tmp_file" ]] || ! grep -q '^name = ' "$tmp_file"; then
  die "Terraform output 'wrangler_toml' was empty or did not look like a valid wrangler.toml"
fi

# Ensure a trailing newline without altering valid output.
if [[ -n "$(tail -c 1 "$tmp_file")" ]]; then
  printf '\n' >> "$tmp_file"
fi

edge_worker_name="$("$tf_bin" -chdir="$tf_dir" output -raw worker_name 2>/dev/null || true)"
if [[ -z "$edge_worker_name" ]]; then
  edge_worker_name="$(read_toml_string_var "$tmp_file" "name")"
fi

normalize_bool_env() {
  local var_name="$1"
  local raw="$2"
  case "$raw" in
    1|true|TRUE|True) printf 'true' ;;
    0|false|FALSE|False) printf 'false' ;;
    *) die "invalid boolean value for ${var_name}='${raw}' (expected 'true' or 'false')" ;;
  esac
}

verify_cloud_conv_env_matches_rendered_toml() {
  local toml_src="$1"
  local tf_cc_enabled="$2"
  local var_name=""
  if [[ -n "${PIKA_CLOUD_CONV_INFRA_ENABLED:-}" ]]; then
    local exp_infra=""
    exp_infra="$(normalize_bool_env "PIKA_CLOUD_CONV_INFRA_ENABLED" "$PIKA_CLOUD_CONV_INFRA_ENABLED")"
    if [[ "$exp_infra" == "true" ]] && ! is_truthy "$tf_cc_enabled"; then
      die "config mismatch: PIKA_CLOUD_CONV_INFRA_ENABLED=true but Terraform output enable_cloud_conv='${tf_cc_enabled}'. Run Terraform apply before deploying."
    fi
  fi
  for var_name in \
    PIKA_CLOUD_CONV_ENABLED \
    PIKA_CLOUD_CONV_ACCEPT_NEW \
    PIKA_CLOUD_CONV_DRAIN_MODE \
    PIKA_CLOUD_CONV_PAUSE_EXEC \
    PIKA_CLOUD_CONV_INSECURE; do
    local env_val="${!var_name:-}"
    [[ -n "$env_val" ]] || continue
    local exp_bool=""
    exp_bool="$(normalize_bool_env "$var_name" "$env_val")"
    local rendered_val=""
    rendered_val="$(read_toml_string_var "$toml_src" "$var_name")"
    if [[ -z "$rendered_val" ]]; then
      rendered_val="false"
    fi
    if [[ "$rendered_val" != "$exp_bool" ]]; then
      die "config mismatch: env ${var_name}=${exp_bool} does not match Terraform-rendered wrangler.toml (${var_name}=${rendered_val}). Run Terraform apply (action=apply or action=apply-and-deploy) before deploying so runtime flags match."
    fi
  done
}

tf_custom_domain="$("$tf_bin" -chdir="$tf_dir" output -raw custom_domain_hostname 2>/dev/null || true)"
tf_workers_dev="$("$tf_bin" -chdir="$tf_dir" output -raw workers_dev 2>/dev/null || echo "false")"

# Check whether the optional pika-tail consumer Worker is enabled in Terraform state.
tail_enabled=0
tf_tail_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_tail_worker 2>/dev/null || echo "false")"
if is_truthy "$tf_tail_enabled"; then
  tail_enabled=1
  if (( edge_only == 0 )); then
    [[ -d "$tail_worker_dir" ]] || die "Tail worker directory not found: $tail_worker_dir"
    if (( dry_run == 1 )); then
      tail_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-tail-wrangler-toml.XXXXXX")"
    else
      tail_tmp_file="$(mktemp "$tail_worker_dir/.wrangler.toml.tmp.XXXXXX")"
      chmod 644 "$tail_tmp_file"
    fi
    echo "deploy-edge: reading tail_wrangler_toml output via $tf_bin ($tf_dir)"
    if ! "$tf_bin" -chdir="$tf_dir" output -raw tail_wrangler_toml > "$tail_tmp_file"; then
      die "failed to read Terraform output 'tail_wrangler_toml' from $tf_dir"
    fi
    if [[ ! -s "$tail_tmp_file" ]] || ! grep -q '^name = ' "$tail_tmp_file"; then
      die "Terraform output 'tail_wrangler_toml' was empty or did not look like a valid wrangler.toml"
    fi
    if [[ -n "$(tail -c 1 "$tail_tmp_file")" ]]; then
      printf '\n' >> "$tail_tmp_file"
    fi
  fi
fi

# Check whether Cloud Conversations (`workers/pika-conv` + `PIKA_CLOUD_JOBS`) is enabled in Terraform state.
cloud_conv_enabled=0
conv_worker_name=""
cloud_queue_name=""
cloud_dlq_name=""

tf_cloud_conv_rc=0
tf_cloud_conv_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_cloud_conv 2>/dev/null)" || tf_cloud_conv_rc=$?

if (( tf_cloud_conv_rc != 0 )); then
  if is_truthy "${TF_VAR_enable_cloud_conv:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_INFRA_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_ACCEPT_NEW:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_DRAIN_MODE:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_PAUSE_EXEC:-}"; then
    die "Terraform output 'enable_cloud_conv' is missing from $tf_dir state, but Cloud Conversations is enabled in env; run 'terraform apply' BEFORE deploying"
  fi
  tf_cloud_conv_enabled="false"
elif ! is_truthy "$tf_cloud_conv_enabled"; then
  if is_truthy "${TF_VAR_enable_cloud_conv:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_INFRA_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_ACCEPT_NEW:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_DRAIN_MODE:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_PAUSE_EXEC:-}"; then
    die "Terraform output 'enable_cloud_conv' is '${tf_cloud_conv_enabled}' in $tf_dir state, but Cloud Conversations is enabled in env; run 'terraform apply' first"
  fi
fi

if (( edge_only == 0 )); then
  verify_cloud_conv_env_matches_rendered_toml "$tmp_file" "$tf_cloud_conv_enabled"
fi

if is_truthy "$tf_cloud_conv_enabled"; then
  cloud_conv_enabled=1

  conv_worker_name="$("$tf_bin" -chdir="$tf_dir" output -raw conv_worker_name 2>/dev/null || true)"
  cloud_queue_name="$("$tf_bin" -chdir="$tf_dir" output -raw cloud_queue_name 2>/dev/null || true)"
  cloud_dlq_name="$("$tf_bin" -chdir="$tf_dir" output -raw cloud_dlq_name 2>/dev/null || true)"

  if [[ -z "$edge_worker_name" ]]; then
    die "missing required Terraform output 'worker_name' when enable_cloud_conv=true"
  fi
  if [[ -z "$conv_worker_name" || "$conv_worker_name" == "null" ]]; then
    die "missing required Terraform output 'conv_worker_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi
  if [[ -z "$cloud_queue_name" || "$cloud_queue_name" == "null" ]]; then
    die "missing required Terraform output 'cloud_queue_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi
  if [[ -z "$cloud_dlq_name" || "$cloud_dlq_name" == "null" ]]; then
    die "missing required Terraform output 'cloud_dlq_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi

  if (( edge_only == 0 )); then
    [[ -d "$conv_worker_dir" ]] || die "Cloud Conversations worker directory not found: $conv_worker_dir"
    if (( dry_run == 1 )); then
      conv_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-conv-wrangler-toml.XXXXXX")"
    else
      conv_tmp_file="$(mktemp "$conv_worker_dir/.wrangler.toml.tmp.XXXXXX")"
      chmod 644 "$conv_tmp_file"
    fi
    echo "deploy-edge: reading conv_wrangler_toml output via $tf_bin ($tf_dir)"
    if ! "$tf_bin" -chdir="$tf_dir" output -raw conv_wrangler_toml > "$conv_tmp_file"; then
      die "failed to read required Terraform output 'conv_wrangler_toml' from $tf_dir when enable_cloud_conv=true (run 'terraform apply' first)"
    fi
    if [[ ! -s "$conv_tmp_file" ]] || ! grep -q '^name = ' "$conv_tmp_file" || ! grep -q 'CONVERSATION_DO' "$conv_tmp_file" || ! grep -q 'PIKA_EDGE' "$conv_tmp_file"; then
      die "Terraform output 'conv_wrangler_toml' was empty or missing required ConversationDO/PIKA_EDGE bindings"
    fi
    if [[ -n "$(tail -c 1 "$conv_tmp_file")" ]]; then
      printf '\n' >> "$conv_tmp_file"
    fi
  fi
fi

# Check whether documents (`workers/pika-docs`) are enabled; Terraform state from before this output means off.
docs_enabled=0
tf_docs_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_documents 2>/dev/null || echo "false")"
if is_truthy "$tf_docs_enabled"; then
  docs_enabled=1
  if (( edge_only == 0 )); then
    [[ -d "$docs_worker_dir" ]] || die "Documents worker directory not found: $docs_worker_dir"
    [[ -f "$raster_worker_dir/wrangler.toml.example" ]] || die "Raster worker configuration not found: $raster_worker_dir/wrangler.toml.example"
    if (( dry_run == 1 )); then
      docs_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-docs-wrangler-toml.XXXXXX")"
    else
      docs_tmp_file="$(mktemp "$docs_worker_dir/.wrangler.toml.tmp.XXXXXX")"
      chmod 644 "$docs_tmp_file"
    fi
    echo "deploy-edge: reading docs_wrangler_toml output via $tf_bin ($tf_dir)"
    if ! "$tf_bin" -chdir="$tf_dir" output -raw docs_wrangler_toml > "$docs_tmp_file"; then
      die "failed to read required Terraform output 'docs_wrangler_toml' from $tf_dir when enable_documents=true (run 'terraform apply' first)"
    fi
    if ! grep -q '^name = ' "$docs_tmp_file" || ! grep -q 'DOCUMENT_DO' "$docs_tmp_file"; then
      die "Terraform output 'docs_wrangler_toml' was empty or missing required DocumentDO bindings"
    fi
    if [[ -n "$(tail -c 1 "$docs_tmp_file")" ]]; then
      printf '\n' >> "$docs_tmp_file"
    fi
  fi
elif is_truthy "${TF_VAR_enable_documents:-}" || is_truthy "${PIKA_DOCS_ENABLED:-}"; then
  die "Terraform output 'enable_documents' is not true in $tf_dir state, but documents are enabled in env; run 'terraform apply' first"
elif (( sync_docs_secret == 1 )); then
  die "--sync-docs-secret requires Terraform output enable_documents=true (run 'terraform apply' first)"
fi

if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
  probed_var=""
  if (( sync_only == 0 && dry_run == 0 )); then
    # Without the shared secret a new Conv Worker refuses every chat, so stop before any deployment.
    if ! probe_cloudflare_worker_exists "${CLOUDFLARE_ACCOUNT_ID:-}" "$conv_worker_name" PIKA_PI_DURABLE_VERSION \
      && (( sync_cloud_conv_secret == 0 )); then
      die "refusing the first deployment of workers/pika-conv without its shared secret: set PIKA_CLOUD_CONV_SECRET and pass --sync-cloud-conv-secret"
    fi
  fi
  check_pi_durable_version "$probed_var"
fi

# Without the shared secret a new documents Worker refuses every request, so stop before any deployment.
if (( docs_enabled == 1 && edge_only == 0 && sync_only == 0 && dry_run == 0 && sync_docs_secret == 0 )); then
  if ! probe_cloudflare_worker_exists "${CLOUDFLARE_ACCOUNT_ID:-}" "$(read_toml_string_var "$docs_tmp_file" "name")"; then
    die "refusing the first deployment of workers/pika-docs without its shared secret: set PIKA_DOCS_SECRET and pass --sync-docs-secret"
  fi
fi

if (( dry_run == 1 )); then
  byte_count="$(wc -c < "$tmp_file" | tr -d '[:space:]')"
  echo "deploy-edge: [dry-run] verified wrangler_toml output ($byte_count bytes); would atomically write $wrangler_toml"
  if (( tail_enabled == 1 && edge_only == 0 )); then
    tail_byte_count="$(wc -c < "$tail_tmp_file" | tr -d '[:space:]')"
    echo "deploy-edge: [dry-run] verified tail_wrangler_toml output ($tail_byte_count bytes); would atomically write $tail_wrangler_toml"
  fi
  if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
    conv_byte_count="$(wc -c < "$conv_tmp_file" | tr -d '[:space:]')"
    echo "deploy-edge: [dry-run] verified conv_wrangler_toml output ($conv_byte_count bytes, worker=$conv_worker_name, queue=$cloud_queue_name, dlq=$cloud_dlq_name); would atomically write $conv_wrangler_toml"
  elif (( edge_only == 1 )); then
    echo "deploy-edge: [dry-run] --edge-only set; leaving other Workers untouched"
  fi
  if (( docs_enabled == 1 && edge_only == 0 )); then
    echo "deploy-edge: [dry-run] verified docs_wrangler_toml output; would atomically write $docs_wrangler_toml"
  fi
  if (( sync_only == 0 )); then
    if [[ -n "$prebuilt_dir" ]]; then
      echo "deploy-edge: [dry-run] using prebuilt Edge + web bundle from $prebuilt_dir (skipping web build & worker-build)"
    elif (( skip_web_build == 0 )); then
      echo "deploy-edge: [dry-run] would run: pnpm --dir \"$web_build_root\" run build:web (dist=$web_dist_dir)"
    else
      echo "deploy-edge: [dry-run] skipping web UI build (--skip-web-build; dist=$web_dist_dir)"
    fi
    if (( edge_only == 1 )); then
      echo "deploy-edge: [dry-run] --edge-only: would deploy ONLY $worker_dir"
    else
      if (( cloud_conv_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would probe Edge Worker '$edge_worker_name' existence via Cloudflare REST API (${cf_api_base}/accounts/<id>/workers/scripts/${edge_worker_name}) for conditional E0 bootstrap"
      fi
      if (( docs_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would run in $raster_worker_dir: $wrangler_bin deploy"
        echo "deploy-edge: [dry-run] would run in $docs_worker_dir: $wrangler_bin deploy"
      fi
      if (( tail_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would run in $tail_worker_dir: $wrangler_bin deploy"
      fi
      if (( cloud_conv_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would run in $conv_worker_dir: $wrangler_bin deploy --var PIKA_PI_DURABLE_VERSION:$pi_durable_version"
      fi
    fi
    if (( ${#wrangler_args[@]} > 0 )); then
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy ${wrangler_args[*]}"
    else
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy"
    fi
  else
    echo "deploy-edge: [dry-run] --sync-only set; would skip web build and wrangler deploy"
  fi
  if (( sync_auth_secret == 1 )); then
    echo "deploy-edge: [dry-run] would sync auth secret $auth_secret_name via $wrangler_bin secret put $auth_secret_name (from stdin)"
  fi
  if (( sync_turn_secret == 1 )); then
    echo "deploy-edge: [dry-run] would sync PIKA_TURN_API_TOKEN to workers/pika-edge via $wrangler_bin secret put (from stdin)"
  fi
  if (( sync_tail_secret == 1 )); then
    if (( tail_enabled == 1 && edge_only == 0 )); then
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge and workers/pika-tail via $wrangler_bin secret put (from stdin)"
    else
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge via $wrangler_bin secret put (from stdin)"
    fi
  fi
  if (( sync_cloud_conv_secret == 1 )); then
    if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
      echo "deploy-edge: [dry-run] would sync PIKA_CLOUD_CONV_SECRET to workers/pika-edge and workers/pika-conv via $wrangler_bin secret put (from stdin)"
    else
      echo "deploy-edge: [dry-run] would sync PIKA_CLOUD_CONV_SECRET to workers/pika-edge via $wrangler_bin secret put (from stdin)"
    fi
  fi
  if (( sync_docs_secret == 1 )); then
    echo "deploy-edge: [dry-run] would sync PIKA_DOCS_SECRET via $wrangler_bin secret put (from stdin)"
  fi
  if (( sync_auth_secret == 0 )); then
    print_auth_reminder
  fi
  exit 0
fi

mv -f "$tmp_file" "$wrangler_toml"
tmp_file=""
echo "deploy-edge: synced $wrangler_toml"

if (( tail_enabled == 1 && edge_only == 0 )); then
  mv -f "$tail_tmp_file" "$tail_wrangler_toml"
  tail_tmp_file=""
  echo "deploy-edge: synced $tail_wrangler_toml"
fi

if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
  mv -f "$conv_tmp_file" "$conv_wrangler_toml"
  conv_tmp_file=""
  echo "deploy-edge: synced $conv_wrangler_toml"
fi

if (( docs_enabled == 1 && edge_only == 0 )); then
  mv -f "$docs_tmp_file" "$docs_wrangler_toml"
  docs_tmp_file=""
  echo "deploy-edge: synced $docs_wrangler_toml"
fi

if (( sync_only == 1 )); then
  sync_requested_secrets
  exit 0
fi

# Every `wrangler deploy` below builds the Worker, which takes its revision from the environment.
resolved_rev="$(resolve_pika_revision)"
if [[ -n "$resolved_rev" ]]; then
  export PIKA_REVISION="$resolved_rev"
else
  unset PIKA_REVISION
  echo "deploy-edge: no PIKA_REVISION, git commit, or GITHUB_SHA found; building the Worker without a revision"
fi

use_prebuilt=0
if [[ -n "$prebuilt_dir" ]]; then
  use_prebuilt=1
  echo "deploy-edge: staging prebuilt Edge Worker and web assets from $prebuilt_dir"
  rm -rf "$worker_dir/build" "$web_dist_dir"
  mkdir -p "$(dirname "$web_dist_dir")"
  cp -R "$prebuilt_dir/edge-build" "$worker_dir/build"
  cp -R "$prebuilt_dir/web-dist" "$web_dist_dir"
  prebuilt_toml="$worker_dir/.wrangler.prebuilt.$$.toml"
  strip_wrangler_build_section "$wrangler_toml" "$prebuilt_toml"
elif (( skip_web_build == 0 )); then
  echo "deploy-edge: building web UI (${web_dist_dir} from ${web_build_root})"
  pnpm --dir "$web_build_root" run build:web
else
  echo "deploy-edge: skipping web UI build (--skip-web-build)"
fi

if [[ ! -d "$web_dist_dir" || ! -f "$web_dist_dir/index.html" ]]; then
  die "missing built web assets in $web_dist_dir (run 'pnpm --dir \"$web_build_root\" run build:web' or omit --skip-web-build)"
fi

deploy_edge_worker() {
  if (( use_prebuilt == 1 )); then
    (
      cd "$worker_dir"
      "$wrangler_bin" deploy -c "$(basename "$prebuilt_toml")" ${wrangler_args[@]+"${wrangler_args[@]}"}
    )
  else
    (
      cd "$worker_dir"
      "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
    )
  fi
}

if (( edge_only == 1 )); then
  echo "deploy-edge: --edge-only: deploying ONLY workers/pika-edge via $wrangler_bin (leaving other Workers untouched)"
  deploy_edge_worker
  sync_requested_secrets
  if (( skip_verify == 0 )); then
    live_url="$(resolve_live_edge_url "$wrangler_toml" "$edge_worker_name" "$tf_custom_domain" "$tf_workers_dev")"
    if [[ -n "$live_url" ]]; then
      verify_live_health "$live_url"
    fi
  fi
  exit 0
fi

# With enable_documents=true, workers/pika-docs goes first (also before E0 bootstrap): it needs no other
# Worker, and Edge and Conv cannot be deployed with a PIKA_DOCS binding to a Worker that does not exist.
# workers/pika-raster goes before pika-docs for the same reason.
docs_deployed=0
deploy_docs_worker() {
  if (( docs_enabled == 0 || docs_deployed == 1 )); then
    return 0
  fi
  echo "deploy-edge: deploying workers/pika-raster via $wrangler_bin"
  (
    cd "$raster_worker_dir"
    cp -f wrangler.toml.example wrangler.toml
    "$wrangler_bin" deploy
  )
  echo "deploy-edge: deploying workers/pika-docs via $wrangler_bin"
  (
    cd "$docs_worker_dir"
    "$wrangler_bin" deploy
  )
  docs_deployed=1
}

did_e0_bootstrap=0
if (( cloud_conv_enabled == 1 )); then
  echo "deploy-edge: probing Edge Worker '${edge_worker_name}' via Cloudflare Workers REST API"
  if probe_cloudflare_worker_exists "${CLOUDFLARE_ACCOUNT_ID:-}" "$edge_worker_name"; then
    echo "deploy-edge: Edge Worker '${edge_worker_name}' already exists; skipping E0 bootstrap"
  else
    echo "deploy-edge: Edge Worker '${edge_worker_name}' not found (404 / 10007|10090); executing no-write E0 bootstrap"
    deploy_docs_worker
    bootstrap_toml="$worker_dir/.wrangler.bootstrap.$$.toml"
    build_e0_bootstrap_toml "$wrangler_toml" "$bootstrap_toml" "$use_prebuilt"
    (
      cd "$worker_dir"
      "$wrangler_bin" deploy -c "$(basename "$bootstrap_toml")" ${wrangler_args[@]+"${wrangler_args[@]}"}
    )
    rm -f "$bootstrap_toml"
    bootstrap_toml=""
    did_e0_bootstrap=1
  fi
fi

deploy_docs_worker

if (( tail_enabled == 1 )); then
  echo "deploy-edge: deploying workers/pika-tail via $wrangler_bin"
  if (( did_e0_bootstrap == 1 || cloud_conv_enabled == 1 )); then
    (
      cd "$tail_worker_dir"
      "$wrangler_bin" deploy
    )
  else
    tail_log_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-tail-deploy.XXXXXX")"
    if (
      cd "$tail_worker_dir"
      "$wrangler_bin" deploy
    ) >"$tail_log_tmp" 2>&1; then
      cat "$tail_log_tmp"
    else
      cat "$tail_log_tmp" >&2
      # First-time bootstrap when cloud_conv is disabled: break pika-tail <-> pika-edge cycle.
      if grep -qE 'code: 10143|was not found' "$tail_log_tmp"; then
        echo "deploy-edge: target edge Worker does not exist yet; bootstrapping workers/pika-edge without tail_consumers first"
        bootstrap_toml="$worker_dir/.wrangler.bootstrap.$$.toml"
        if (( use_prebuilt == 1 )); then
          grep -v '^tail_consumers = ' "$prebuilt_toml" > "$bootstrap_toml"
        else
          grep -v '^tail_consumers = ' "$wrangler_toml" > "$bootstrap_toml"
        fi
        (
          cd "$worker_dir"
          "$wrangler_bin" deploy -c "$(basename "$bootstrap_toml")" ${wrangler_args[@]+"${wrangler_args[@]}"}
        )
        rm -f "$bootstrap_toml"
        bootstrap_toml=""
        echo "deploy-edge: retrying workers/pika-tail deploy via $wrangler_bin"
        (
          cd "$tail_worker_dir"
          "$wrangler_bin" deploy
        )
      else
        exit 1
      fi
    fi
    rm -f "$tail_log_tmp"
    tail_log_tmp=""
  fi
fi

if (( cloud_conv_enabled == 1 )); then
  echo "deploy-edge: deploying workers/pika-conv via $wrangler_bin"
  (
    cd "$conv_worker_dir"
    "$wrangler_bin" deploy --var "PIKA_PI_DURABLE_VERSION:$pi_durable_version"
  )
fi

echo "deploy-edge: deploying workers/pika-edge via $wrangler_bin"
deploy_edge_worker

sync_requested_secrets

if (( skip_verify == 0 )); then
  live_url="$(resolve_live_edge_url "$wrangler_toml" "$edge_worker_name" "$tf_custom_domain" "$tf_workers_dev")"
  if [[ -n "$live_url" ]]; then
    verify_live_health "$live_url"
  fi
fi
