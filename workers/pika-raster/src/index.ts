import { WorkerEntrypoint } from "cloudflare:workers";
import module from "./engine.wasm";
import type { PictureAnswer, PictureRequest, RasterService } from "./client.ts";
import { Drawer } from "./draw.ts";

interface Env {
	FONTS: { fetch(request: string): Promise<Response> };
}

let drawer: Drawer | null = null;

/** Reached only through a service binding: `env.PIKA_RASTER.picture(...)`. */
export default class Raster extends WorkerEntrypoint<Env> implements RasterService {
	fetch(): Response {
		return new Response("Not found", { status: 404 });
	}

	picture(request: PictureRequest): Promise<PictureAnswer> {
		drawer ??= new Drawer(module, async (file) => {
			const answer = await this.env.FONTS.fetch(`https://fonts/${file}`);
			if (!answer.ok) throw new Error(`Font ${file} is missing: ${answer.status}`);
			return new Uint8Array(await answer.arrayBuffer());
		});
		return drawer.draw(request);
	}
}
