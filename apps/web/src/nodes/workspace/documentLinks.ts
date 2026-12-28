/** What a docked conversation can ask the document beside it, so that a tool call can name and open the place it changed. */
import { createContext } from "react";

/** An edit as the transcript knows it: the document service gives a change an id of its own, which the answer does not name. */
export interface TranscriptEdit {
	summary: string;
	/** When the answer came. */
	at: number;
}

export interface DocumentLinks {
	id: string;
	title: string;
	/** Tells when `placeOf` may answer something else. */
	subscribe: (listener: () => void) => () => void;
	/** The name of the place the edit changed; undefined while it is not known, or gone. */
	placeOf: (edit: TranscriptEdit) => string | undefined;
	open: (edit: TranscriptEdit) => void;
}

/** Undefined where no document is open beside the conversation. */
export const DocumentLinksContext = createContext<DocumentLinks | undefined>(undefined);
