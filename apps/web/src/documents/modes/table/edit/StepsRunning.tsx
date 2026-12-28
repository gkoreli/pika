/** Says that an undo or redo still runs, as one over very many rows does. */
import type { TableSession } from "@pika/documents/table";
import { useStore } from "zustand";
import { WorkingRing } from "../../../../nodes/workspace/status";
import { stepsOf } from "./send";

export function StepsRunning({ table }: { table: TableSession }) {
	const words = useStore(stepsOf(table), (steps) => steps.at(-1));
	if (!words) return null;
	return (
		<span role="status" className="flex shrink-0 items-center gap-1 text-meta text-muted" data-steps-running="">
			<WorkingRing size={14} />
			{words}…
		</span>
	);
}
