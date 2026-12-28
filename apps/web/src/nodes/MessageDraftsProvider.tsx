import { type ReactNode, useEffect, useMemo } from "react";
import { useApi } from "../lib/api";
import { MessageDrafts, MessageDraftsContext, useMessageDrafts } from "./message-drafts";

function OwnDrafts({ children }: { children: ReactNode }) {
	const api = useApi();
	// The address of the API names the server and, in its base path, the user, as for cloud documents.
	const scope = new URL(api.url(""), window.location.href).href;
	const drafts = useMemo(() => new MessageDrafts(scope), [scope]);
	useEffect(() => drafts.connect(), [drafts]);
	return <MessageDraftsContext.Provider value={drafts}>{children}</MessageDraftsContext.Provider>;
}

/** The drafts of the account. All below share the outermost ones: only these know which messages are on their way. */
export function MessageDraftsProvider({ children }: { children: ReactNode }) {
	return useMessageDrafts() ? children : <OwnDrafts>{children}</OwnDrafts>;
}
