import type { RasterService } from "@pika/raster-worker/client";
import type { DocumentObject } from "./document-do.ts";
import type { LibraryObject } from "./library-do.ts";

export interface Env {
	DOCUMENT_DO: DurableObjectNamespace<DocumentObject>;
	LIBRARY_DO: DurableObjectNamespace<LibraryObject>;
	DOCUMENT_ASSETS: R2Bucket;
	/** Draws pictures (workers/pika-raster). Without it, agents get none. */
	PIKA_RASTER?: RasterService;
	PIKA_DOCS_SECRET?: string;
	PIKA_DOCS_SECRET_NEXT?: string;
}
