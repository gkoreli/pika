import { prepareTableScript, runScript } from "@pika/docs-script/worker";
import { DocumentObject } from "./document-do.ts";
import type { Env } from "./env.ts";
import { LibraryObject } from "./library-do.ts";
import { DOCUMENT_MODULES, PAGE_MODULE } from "./modules.ts";
import { handleRequest } from "./router.ts";
import { servedTypes } from "./served.ts";

const served = servedTypes({ modules: DOCUMENT_MODULES, pages: PAGE_MODULE, runScript, prepareTableScript });

export class DocumentDO extends DocumentObject {
	protected readonly served = served;
}
export class LibraryDO extends LibraryObject {}

export default {
	fetch: (request, env) => handleRequest(request, env, served),
} satisfies ExportedHandler<Env>;
