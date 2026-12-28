import { Code, Columns2, File, type LucideIcon } from "lucide-react";
import { uiIcon } from "../../../components/icons";
import { tip } from "../../../nodes/chrome/Tooltips";
import { Switch, SwitchItem } from "../../Switch";
import { type SplitView, VIEWS } from "./Split";

/** As in text documents. */
const ICONS: Record<SplitView, LucideIcon> = { source: Code, split: Columns2, preview: File };

/** Words in a wide window. In a narrower one icons, so that the controls stay in the bar beside a docked agent. */
export function ViewSwitch({ view, onChange }: { view: SplitView; onChange: (view: SplitView) => void }) {
	return (
		<Switch label="View" value={view} onChoose={onChange}>
			{VIEWS.map((item) => {
				const Icon = ICONS[item.id];
				return (
					<SwitchItem key={item.id} value={item.id} aria-label={item.label} {...tip(item.label)}>
						<Icon {...uiIcon(14)} className="min-[1500px]:hidden" />
						<span className="max-[1499px]:hidden">{item.label}</span>
					</SwitchItem>
				);
			})}
		</Switch>
	);
}
