import { diagramModule } from "@pika/docs-diagram";
import { slidesModule } from "@pika/docs-slides";
import { latexModule, typstModule, webModule } from "@pika/docs-source";
import { textModule } from "@pika/docs-text";
import type { DocumentTypeModule } from "@pika/documents";

/** The served types whose content is a Yjs document. */
export const DOCUMENT_MODULES: readonly DocumentTypeModule[] = [textModule, typstModule, latexModule, slidesModule, webModule, diagramModule];
/** The pages of table rows. */
export const PAGE_MODULE: DocumentTypeModule = textModule;
