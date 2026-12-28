import { WorkerEntrypoint } from "cloudflare:workers";

/** Draws nothing: the label tells what was asked, and the size of the "PNG" follows the width and the address. */
export default class extends WorkerEntrypoint {
	picture({ type, state, address, width = 1280, images }) {
		if (width === 666) throw new Error("the engine broke");
		if (!Number.isInteger(width) || width < 200 || width > 2048) return { ok: false, code: "invalid_request", message: "bad width" };
		const label = JSON.stringify({ type, state: state.byteLength > 0, address, images: images.map(({ id, mimeType, bytes }) => [id, mimeType, bytes.byteLength]) });
		return {
			ok: true,
			png: new Uint8Array(width * width),
			width,
			height: Math.round((width * 9) / 16),
			label,
			missing: width === 700 ? ["𓀀", "𓀁"] : [],
			missingFamilies: width === 700 ? ["georgia"] : [],
			unreadableImages: width === 700 ? ["broken"] : [],
		};
	}
}
