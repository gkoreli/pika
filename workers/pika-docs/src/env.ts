import type { RasterService } from "@pika/raster-worker/client";
import type { DocumentObject } from "./document-do.ts";
import type { LibraryObject } from "./library-do.ts";

export interface Env {
	DOCUMENT_DO: DurableObjectNamespace<DocumentObject>;
	LIBRARY_DO: DurableObjectNamespace<LibraryObject>;
	DOCUMENT_ASSETS: R2Bucket;
	/** Draws pictures (workers/pika-raster). Without it, agents get none. */
	PIKA_RASTER?: RasterService;
	/** Return Service Binding to the public Edge Worker for private Docs -> Edge admission (RFC-016 §5). */
	PIKA_EDGE?: Fetcher;
	/** Same `PIKA_CLOUD_CONV_SECRET` used by Edge/Conv for the pinned `Docs -> Edge` HMAC. */
	PIKA_CLOUD_CONV_SECRET?: string;
	PIKA_BASE_PATH?: string;
	PIKA_DOCS_SECRET?: string;
	PIKA_DOCS_SECRET_NEXT?: string;
}
