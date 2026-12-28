/** The Worker with the small document type of the contract's own tests in place of `text`, and the real other types. */
import { diagramModule } from "@pika/docs-diagram";
import { prepareTableScript, runScript } from "@pika/docs-script/worker";
import { slidesModule } from "@pika/docs-slides";
import { latexModule, typstModule, webModule } from "@pika/docs-source";
import type { DocumentTypeModule } from "@pika/documents";
import { createTestModule } from "@pika/documents/testing";
import { DocumentObject } from "../src/document-do.ts";
import type { Env } from "../src/env.ts";
import { LibraryObject } from "../src/library-do.ts";
import { handleRequest } from "../src/router.ts";
import { servedTypes } from "../src/served.ts";

const testModule = createTestModule();
const modules: DocumentTypeModule[] = [
	{
		...testModule,
		apply(doc, ops) {
			const result = testModule.apply(doc, ops);
			const [op] = ops;
			if (op?.op !== "replace") return result;
			return { ...result, edits: [{ kind: "replaced", label: "Body", anchor: 0, before: { text: String(op.expected) }, after: { text: String(op.content) } }] };
		},
	},
	slidesModule,
	diagramModule,
	typstModule,
	latexModule,
	webModule,
];
const served = servedTypes({ modules, pages: testModule, runScript, prepareTableScript });
export class DocumentDO extends DocumentObject {
	protected readonly served = served;
}
export class LibraryDO extends LibraryObject {}
export default { fetch: (request, env) => handleRequest(request, env, served) } satisfies ExportedHandler<Env>;
