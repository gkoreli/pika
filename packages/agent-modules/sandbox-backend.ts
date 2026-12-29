/**
 * Pika-node-facing sandbox backend export (RFC-013 §4.3, §8.2).
 * `sandbox-preflight.ts` imports `probe()` from here; `@pika/node/setup`
 * stays zero-native-dep and free of `@pika/agent-modules`.
 */
export {
	backendSupported,
	buildBwrapArgs,
	buildSeatbeltProfile,
	bwrapProbeScript,
	canonicalTmpRoot,
	currentBackendKind,
	darwinUserTempDir,
	linuxBinaryOk,
	macosBinaryOk,
	probeBwrap,
	planLinuxMaterialization,
	probeSandboxBackend,
	probeSeatbelt,
	seatbeltProbeScript,
	systemTemporaryRoots,
	wrapSandboxLaunch,
	wrapWithBwrap,
	wrapWithSeatbelt,
	type LinuxMaterializationKind,
	type LinuxMaterializationPlan,
	type LinuxMountPlan,
} from "./shared/sandbox/backend.ts";
