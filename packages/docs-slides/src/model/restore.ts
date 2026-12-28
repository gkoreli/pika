import { copyInto } from "@pika/docs-canvas";
import type * as Y from "yjs";
import { contentOf } from "./doc.ts";

/** Writes the content of an old state into the live deck with small edits. */
export const restoreDeck = (live: Y.Doc, old: Y.Doc): void => copyInto(contentOf(live), contentOf(old));
