/**
 * Plain-English action language for the outbox model test.
 * Counterexamples from random runs and TLA+ are expressed directly in these actions.
 */

export type PageId = 1 | 2 | 3;
export type AddressId = "table" | "slides";
export type RestMode = "one" | "two" | "fresh";

export type Action =
	// Page & window lifecycle
	| { do: "open"; page: PageId; address: AddressId }
	| { do: "closeDoc"; page: PageId; address: AddressId }
	| { do: "discardLocal"; page: PageId; address: AddressId }
	| { do: "openBackground"; page: PageId }
	| { do: "close"; page: PageId }
	| { do: "crash"; page: PageId }
	| { do: "reload"; page: PageId; address: AddressId }
	| { do: "hide"; page: PageId }
	| { do: "show"; page: PageId }
	| { do: "freeze"; page: PageId }
	| { do: "loseLocks"; page: PageId }
	| { do: "wake"; page: PageId }
	| { do: "bfcacheReturn"; page: PageId }
	| { do: "claim"; page: PageId; address: AddressId }
	// Owner edits
	| { do: "typeText"; page: PageId; slide: number; word: string }
	| { do: "undoText"; page: PageId }
	| { do: "addComment"; page: PageId; address: AddressId; word: string; reply?: boolean }
	| { do: "editCell"; page: PageId; row: number; word: string; checkExpected?: boolean }
	| { do: "pasteRange"; page: PageId; word: string }
	| { do: "editRowPage"; page: PageId; row: number; word: string }
	| { do: "closeRowPage"; page: PageId; row: number }
	| { do: "undoTable"; page: PageId }
	| { do: "typeInCell"; page: PageId; row: number; word: string; column?: "name" | "count" }
	| { do: "commitCell"; page: PageId }
	| { do: "cancelCell"; page: PageId }
	| { do: "correctCell"; page: PageId }
	| { do: "discardCell"; page: PageId }
	| { do: "discardRefused"; page: PageId; address: AddressId }
	// Another writer (agent on server)
	| { do: "agentEditCell"; row: number; value: string }
	| { do: "agentDeleteRow"; row: number }
	| { do: "agentDeleteSlide"; slide: number }
	| { do: "agentDeleteThread"; address: AddressId }
	| { do: "agentDeleteDoc"; address: AddressId }
	// Connection faults
	| { do: "offline"; page: PageId }
	| { do: "online"; page: PageId }
	| { do: "dropBeforeServer"; page: PageId }
	| { do: "dropAfterServer"; page: PageId }
	| { do: "pauseNet"; page: PageId }
	| { do: "resumeNet"; page: PageId }
	// Storage, locks, and virtual clock
	| { do: "idbSlow"; on: boolean }
	| { do: "stepTx" }
	| { do: "idbFull"; on: boolean }
	| { do: "idbQuota"; bytes: number }
	| { do: "idbSilent"; on: boolean }
	| { do: "idbClose"; page?: PageId }
	| { do: "idbDropComplete" }
	| { do: "idbHangTx" }
	| { do: "localQuota"; chars: number }
	| { do: "locksEnabled"; on: boolean }
	| { do: "lockDelay"; ms: number }
	| { do: "tick"; ms: number };

export function formatAction(action: Action): string {
	switch (action.do) {
		case "open":
			return `page ${action.page} opens ${action.address}`;
		case "closeDoc":
			return `page ${action.page} closes ${action.address} (page stays open)`;
		case "discardLocal":
			return `page ${action.page} chooses "Close and lose edits" on ${action.address}`;
		case "openBackground":
			return `page ${action.page} runs background sender`;
		case "close":
			return `page ${action.page} closes`;
		case "crash":
			return `page ${action.page} crashes`;
		case "reload":
			return `page ${action.page} reloads ${action.address}`;
		case "hide":
			return `page ${action.page} hides`;
		case "show":
			return `page ${action.page} shows`;
		case "freeze":
			return `page ${action.page} freezes`;
		case "loseLocks":
			return `page ${action.page} loses its Web Locks`;
		case "wake":
			return `page ${action.page} wakes`;
		case "bfcacheReturn":
			return `page ${action.page} returns from back/forward cache`;
		case "claim":
			return `page ${action.page} claims ${action.address}`;
		case "typeText":
			return `page ${action.page} types "${action.word}" in slide ${action.slide}`;
		case "undoText":
			return `page ${action.page} undoes text`;
		case "addComment":
			return `page ${action.page} ${action.reply ? "replies" : "comments"} "${action.word}" on ${action.address}`;
		case "editCell":
			return `page ${action.page} edits cell row ${action.row} = "${action.word}"${action.checkExpected ? " (with expected)" : ""}`;
		case "pasteRange":
			return `page ${action.page} pastes range with "${action.word}"`;
		case "editRowPage":
			return `page ${action.page} types "${action.word}" in row ${action.row} page`;
		case "closeRowPage":
			return `page ${action.page} closes row ${action.row} page`;
		case "undoTable":
			return `page ${action.page} undoes table edit`;
		case "typeInCell":
			return `page ${action.page} types "${action.word}" in open cell row ${action.row} (${action.column ?? "name"})`;
		case "commitCell":
			return `page ${action.page} commits open cell`;
		case "cancelCell":
			return `page ${action.page} cancels open cell`;
		case "correctCell":
			return `page ${action.page} clicks "Correct it" on returned cell`;
		case "discardCell":
			return `page ${action.page} discards returned cell`;
		case "discardRefused":
			return `page ${action.page} discards refused item on ${action.address}`;
		case "agentEditCell":
			return `agent writes row ${action.row} = "${action.value}"`;
		case "agentDeleteRow":
			return `agent deletes row ${action.row}`;
		case "agentDeleteSlide":
			return `agent deletes slide ${action.slide}`;
		case "agentDeleteThread":
			return `agent deletes thread on ${action.address}`;
		case "agentDeleteDoc":
			return `agent deletes document ${action.address}`;
		case "offline":
			return `page ${action.page} goes offline`;
		case "online":
			return `page ${action.page} goes online`;
		case "dropBeforeServer":
			return `cut connection of page ${action.page} before next message arrives`;
		case "dropAfterServer":
			return `cut connection of page ${action.page} after next message takes effect (answer lost)`;
		case "pauseNet":
			return `pause network of page ${action.page}`;
		case "resumeNet":
			return `resume network of page ${action.page}`;
		case "idbSlow":
			return action.on ? "pause IndexedDB transactions" : "resume IndexedDB transactions";
		case "stepTx":
			return "step one IndexedDB transaction";
		case "idbFull":
			return action.on ? "IndexedDB becomes full" : "IndexedDB has room again";
		case "idbQuota":
			return Number.isFinite(action.bytes) ? `set IndexedDB quota to ${action.bytes} bytes` : "remove IndexedDB quota";
		case "idbSilent":
			return action.on ? "IndexedDB stops answering open" : "IndexedDB answers open again";
		case "idbClose":
			return action.page ? `close IndexedDB connection of page ${action.page}` : "close all IndexedDB connections";
		case "idbDropComplete":
			return "next IndexedDB commit will not notify its page";
		case "idbHangTx":
			return "next IndexedDB transaction hangs";
		case "localQuota":
			return `set localStorage quota to ${action.chars} chars`;
		case "locksEnabled":
			return action.on ? "enable Web Locks" : "disable Web Locks (plain http)";
		case "lockDelay":
			return `set Web Lock release delay to ${action.ms}ms`;
		case "tick":
			return `wait ${action.ms}ms`;
	}
}

export function formatSequence(actions: readonly Action[]): string {
	return actions.map((a, i) => `  ${String(i + 1).padStart(2, " ")}. ${formatAction(a)}`).join("\n");
}
