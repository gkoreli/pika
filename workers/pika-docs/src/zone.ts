/**
 * The calendar of an agent's request: the zone it names, else the one of the owner's browser, else that of the host of its tools. The
 * browser comes first, because a node can be a server in another zone.
 */
export function calendarZone(asked: { timeZone?: string; hostZone?: string }, ownerZone: string | undefined): string {
	return asked.timeZone ?? ownerZone ?? asked.hostZone ?? "UTC";
}
