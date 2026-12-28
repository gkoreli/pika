/// <reference path="./wasm.d.ts" />
import wasm from "../generated/quickjs.wasm";
import { runDocumentScript } from "./index.ts";

import { prepareTableDocumentScript } from "./table.ts";

/** Wrangler passes a precompiled module. No compilation or eval on the host. */
export const runScript = runDocumentScript.bind(null, wasm);
export const prepareTableScript = prepareTableDocumentScript.bind(null, wasm);
