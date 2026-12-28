/** Runs in workerd like the Worker itself, so it also shows that no document type needs a DOM or Node to load. */
import { prepareTableScript, runScript } from "@pika/docs-script/worker";
import { DOCUMENT_TYPES } from "@pika/documents";
import { expect, it } from "vitest";
import { DOCUMENT_MODULES, PAGE_MODULE } from "../src/modules.ts";
import { servedTypes } from "../src/served.ts";

it("serves every document type of the contract", () => {
	expect(servedTypes({ modules: DOCUMENT_MODULES, pages: PAGE_MODULE, runScript, prepareTableScript }).types().sort()).toEqual([...DOCUMENT_TYPES].sort());
});
