/** What the shell gets to know about a selection. */
export interface Reported {
	anchor: unknown;
	more?: readonly unknown[];
	label: string;
	quote: string;
}
interface Shell<S> {
	setSelection(selection: S | null): void;
	layoutChanged(): void;
}

/**
 * Tells the shell what is selected and that places moved, after React is done with the change and only when the shell
 * would see a difference.
 *
 * An effect of the canvas must not do this itself: it would leave work of the shell behind in the commit of every key.
 * When the next key comes before that work is drawn, no commit is ever the last one, and React stops with "Maximum
 * update depth exceeded" after 50 of them, in the middle of an edit.
 */
export class ShellReport<S extends Reported> {
	readonly #shell: Shell<S>;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#make: (() => { selection: S | null; place: string }) | null = null;
	#moved = false;
	#sent: string | undefined;

	constructor(shell: Shell<S>) {
		this.#shell = shell;
	}

	/** `make` is called later, once for everything that changed until then. `place` tells apart where the selection lies. */
	selection(make: () => { selection: S | null; place: string }): void {
		this.#make = make;
		this.#later();
	}
	/** The same selection is at another place of the window. */
	moved(): void {
		this.#moved = true;
		this.#later();
	}

	#later(): void {
		this.#timer ??= setTimeout(this.flush, 0);
	}

	/** Before a shortcut of the shell, which is about the selection as it is now. */
	flush = (): void => {
		this.stop();
		const make = this.#make;
		const moved = this.#moved;
		this.#make = null;
		this.#moved = false;
		if (make) {
			const { selection, place } = make();
			const key = JSON.stringify(selection && [selection.anchor, selection.more ?? [], selection.label, selection.quote, place]);
			if (key !== this.#sent) {
				this.#sent = key;
				this.#shell.setSelection(selection);
			}
		}
		if (moved) this.#shell.layoutChanged();
	};

	stop(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}
}
