import { addSlide, contentOf, deleteSlides, moveSlides, slidesModule } from "@pika/docs-slides";
import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModeShell } from "../src/documents/mode";
import { Strip } from "../src/documents/modes/slides/Strip";
import { viewOf } from "../src/documents/modes/slides/view";

let scrolled: (string | null)[] = [];
beforeEach(() => {
	localStorage.clear();
	scrolled = [];
	Element.prototype.scrollIntoView = function (this: Element) {
		scrolled.push(this.getAttribute("data-slide-thumb"));
	};
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
		measureText: (text: string) => ({ width: text.length * 9 }),
	} as never);
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const thumbs = () => [...document.querySelectorAll<HTMLElement>("[data-slide-thumb]")];
const list = () => q("[role='listbox']")!;
const chosen = () => thumbs().flatMap((node, i) => (node.getAttribute("aria-selected") === "true" ? [i + 1] : []));
const key = (init: object) => act(async () => void fireEvent.keyDown(list(), init));
const command = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };

async function setup(count: number, marks: (session: DocumentSession) => Partial<ModeShell> = () => ({})) {
	const { client } = createMemoryDocuments({ modules: [slidesModule], seed: [{ id: "a", type: "slides", title: "Deck" }] });
	const session = client.open("a");
	await waitFor(() => expect(session.connection.get().state).toBe("live"));
	const view = viewOf(session);
	for (let i = 1; i < count; i++) view.addSlide();
	const ids = view.get().deck!.slides.map((slide) => slide.id);
	view.open(ids[0]!);
	const shell = { readOnly: false, threads: [], changes: [], notify: () => {}, ...marks(session) } as unknown as ModeShell;
	render(<Strip session={session} shell={shell} />);
	const order = () => view.get().deck!.slides.map((slide) => ids.indexOf(slide.id) + 1);
	return { view, ids, order };
}

describe("the strip of slides", () => {
	it("keeps 'Add slide' outside of the list that scrolls, and adds behind the last of 40", async () => {
		const { view, ids } = await setup(40);
		expect(thumbs()).toHaveLength(40);
		const add = q("[data-add-slide]")!;
		expect(list().contains(add)).toBe(false);
		expect(q("[data-strip]")!.contains(add)).toBe(true);
		await key({ key: "End" });
		expect(view.get().slideId).toBe(ids[39]);
		expect(scrolled.at(-1)).toBe(ids[39]);
		await act(async () => void fireEvent.click(add));
		expect(thumbs()).toHaveLength(41);
		expect(thumbs()[40]!.dataset.slideThumb).toBe(view.get().slideId);
		expect(scrolled.at(-1)).toBe(view.get().slideId);
	});

	it("adds a slide with a chosen layout", async () => {
		const { view } = await setup(1);
		await act(async () => void fireEvent.click(q("[data-add-slide-layout]")!));
		const layout = Object.values(view.get().deck!.layouts).at(-1)!;
		const item = await waitFor(() => {
			const found = [...document.querySelectorAll("[role='menuitem']")].find((node) => node.textContent === layout.name);
			if (!found) throw new Error("no menu");
			return found;
		});
		await act(async () => void fireEvent.click(item));
		expect(view.get().deck!.slides.at(-1)!.layout).toBe(layout.id);
	});

	it("takes the keys and clicks that it took in the sidebar", async () => {
		const { view, order } = await setup(5);
		await key({ key: "ArrowDown" });
		expect(chosen()).toEqual([2]);
		await act(async () => void fireEvent.click(thumbs()[3]!, { shiftKey: true }));
		expect(chosen()).toEqual([2, 3, 4]);
		await act(async () => void fireEvent.click(thumbs()[2]!, command));
		expect(chosen()).toEqual([2, 4]);
		await key({ key: "ArrowDown", altKey: true });
		expect(order()).toEqual([1, 3, 5, 2, 4]);
		await key({ key: "z", ...command });
		expect(order()).toEqual([1, 2, 3, 4, 5]);
		await key({ key: "a", ...command });
		expect(chosen()).toEqual([1, 2, 3, 4, 5]);
		await key({ key: "Home" });
		await key({ key: "d", ...command });
		expect(thumbs()).toHaveLength(6);
		await key({ key: "Delete" });
		expect(order()).toEqual([1, 2, 3, 4, 5]);
		const focus = vi.spyOn(view, "focus").mockImplementation(() => {});
		await key({ key: "Enter" });
		expect(focus).toHaveBeenCalledOnce();
	});

	it("gives the focus to the neighbour of a deleted slide, so that one undo brings it back", async () => {
		const { view, ids, order } = await setup(4);
		const at = () => (document.activeElement as HTMLElement).dataset.slideThumb;
		for (const [i, next] of [
			[1, 2],
			[3, 2],
			[0, 1],
		] as const) {
			await act(async () => {
				fireEvent.click(thumbs()[i]!);
				thumbs()[i]!.focus();
			});
			const press = (init: object) => act(async () => void fireEvent.keyDown(document.activeElement!, init));
			await press({ key: "Backspace" });
			expect(order()).toHaveLength(3);
			expect([at(), view.get().slideId]).toEqual([ids[next], ids[next]]);
			await press({ key: "z", ...command });
			expect(order()).toEqual([1, 2, 3, 4]);
			expect(at()).toBe(ids[i]);
		}
	});

	it("keeps the focus when all slides are deleted, and takes none from elsewhere", async () => {
		const { view, order } = await setup(3);
		await act(async () => thumbs()[0]!.focus());
		await key({ key: "a", ...command });
		await key({ key: "Delete" });
		expect(order()).toEqual([]);
		expect(document.activeElement).toBe(list());
		await key({ key: "z", ...command });
		expect(order()).toEqual([1, 2, 3]);
		const add = q("[data-add-slide]")!;
		await act(async () => add.focus());
		await act(async () => view.deleteSlides());
		expect(document.activeElement).toBe(add);
	});

	it("deletes no slide with the Backspace that corrects a word typed there", async () => {
		const { order } = await setup(3);
		for (const k of ["z", "h", " ", "Backspace", "Delete"]) await key({ key: k });
		expect(order()).toHaveLength(3);
		await key({ key: "ArrowDown" });
		await key({ key: "Backspace" });
		expect(order()).toEqual([1, 3]);
	});

	it("goes from slide to slide with each undo and redo, and the focus with it", async () => {
		const { view, ids } = await setup(4);
		await act(async () => {
			for (const i of [0, 2, 1]) {
				view.open(ids[i]!);
				const [el] = view.slide()!.elements;
				if (i === 1) view.run(() => view.notesText(ids[1]!).insert(0, "Notes"));
				else view.run(() => view.textOf({ id: el!.id }).insert(0, "Words"));
			}
		});
		await act(async () => {
			fireEvent.click(thumbs()[3]!);
			thumbs()[3]!.focus();
		});
		const seen: [number, number][] = [];
		const press = async (shiftKey: boolean) => {
			await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", shiftKey, ...command }));
			seen.push([ids.indexOf(view.get().slideId!), ids.indexOf((document.activeElement as HTMLElement).dataset.slideThumb!)]);
		};
		for (let i = 0; i < 3; i += 1) await press(false);
		for (let i = 0; i < 3; i += 1) await press(true);
		expect(seen).toEqual([1, 2, 0, 0, 2, 1].map((i) => [i, i]));
	});

	it("undoes and redoes also from the button below the list", async () => {
		const { order } = await setup(2);
		const add = q("[data-add-slide]")!;
		await act(async () => void fireEvent.click(add));
		expect(order()).toHaveLength(3);
		await act(async () => void fireEvent.keyDown(add, { key: "z", ...command }));
		expect(order()).toHaveLength(2);
		await act(async () => void fireEvent.keyDown(add, { key: "z", shiftKey: true, ...command }));
		expect(order()).toHaveLength(3);
		// Once, and not a second time in the frame.
		await key({ key: "z", ...command });
		expect(order()).toHaveLength(2);
	});

	it("leaves the keys of an input method alone", async () => {
		await setup(3);
		await key({ key: "ArrowDown", isComposing: true });
		// Safari's key that ends a composition.
		await key({ key: "Delete", keyCode: 229 });
		expect([thumbs().length, chosen()]).toEqual([3, [1]]);
	});

	describe("dragging", () => {
		/** The list goes from 40 to 440, and every slide in it is 80 high. */
		const TOP = 40;
		beforeEach(() => {
			vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
				if (this === list()) return new DOMRect(0, TOP, 120, 400);
				const i = thumbs().indexOf(this as HTMLElement);
				return i === -1 ? new DOMRect() : new DOMRect(0, TOP + i * 80 - list().scrollTop, 120, 80);
			});
			// jsdom captures no pointer.
			Element.prototype.setPointerCapture = vi.fn();
		});
		afterEach(() => void Reflect.deleteProperty(Element.prototype, "setPointerCapture"));

		const init = (clientY: number, more: PointerEventInit = {}) => ({
			clientX: 60,
			clientY,
			button: 0,
			buttons: 1,
			pointerId: 1,
			pointerType: "mouse",
			...more,
		});
		const press = (slide: number, more?: PointerEventInit) =>
			act(async () => void fireEvent.pointerDown(thumbs()[slide - 1]!, init(slide * 80, more)));
		const move = (clientY: number, more?: PointerEventInit, target: Element = document.body) =>
			act(async () => void fireEvent.pointerMove(target, init(clientY, more)));
		/** The browser sends the click right behind it, to what is under the pointer or to the list. */
		const release = (clientY: number, click: Element = list(), more?: MouseEventInit) =>
			act(async () => {
				fireEvent.pointerUp(document.body, init(clientY, { buttons: 0 }));
				fireEvent.click(click, more);
			});
		const drag = async (slide: number, clientY: number) => {
			await press(slide);
			await move(clientY);
			await release(clientY);
		};
		const ghost = () => q("[data-slide-ghost]");
		/** Above which slide the line is, counted from 1; behind the last one it is one more. */
		const line = () => {
			const at = thumbs().findIndex((node) => node.querySelector(":scope > .bg-ink"));
			return at === -1 ? null : at + (thumbs()[at]!.querySelector(":scope > .-bottom-px") ? 2 : 1);
		};
		const somebody = (view: { session: DocumentSession }, edit: (content: ReturnType<typeof contentOf>) => unknown) =>
			act(async () => void view.session.doc.transact(() => edit(contentOf(view.session.doc)), "somebody else"));

		it("moves what is dragged to the line that is shown", async () => {
			const { order } = await setup(4);
			await press(1);
			await move(275);
			expect(line()).toBe(4);
			expect(ghost()!.style.transform).toBe("translate(68px, 283px)");
			await release(275);
			expect(order()).toEqual([2, 3, 1, 4]);
			expect([line(), ghost()]).toEqual([null, null]);
		});

		it("moves a slide wherever on another one it is dropped, and past both ends of the list", async () => {
			const { view, order } = await setup(3);
			const dropped = async (from: number, clientY: number) => {
				const steps = view.undo.undoStack.length;
				await drag(from, clientY);
				const got = order();
				expect(view.undo.undoStack.length - steps).toBe(got.join() === "1,2,3" ? 0 : 1);
				if (got.join() !== "1,2,3") await act(async () => view.undo.undo());
				expect(order()).toEqual([1, 2, 3]);
				return got;
			};
			// The third one on the lower and the upper half of the second, and the first on both halves of the second.
			expect(await dropped(3, 190)).toEqual([1, 3, 2]);
			expect(await dropped(3, 130)).toEqual([1, 3, 2]);
			expect(await dropped(1, 130)).toEqual([2, 1, 3]);
			expect(await dropped(1, 190)).toEqual([2, 1, 3]);
			expect(await dropped(3, 10)).toEqual([3, 1, 2]);
			expect(await dropped(1, 600)).toEqual([2, 3, 1]);
			expect(await dropped(2, 170)).toEqual([1, 2, 3]);
		});

		it("still selects with a click whose pointer went a few pixels", async () => {
			const { order } = await setup(4);
			const click = async (slide: number, more?: MouseEventInit) => {
				await press(slide, more);
				await move(slide * 80 + 4, more);
				expect([line(), ghost()]).toEqual([null, null]);
				await release(slide * 80 + 4, thumbs()[slide - 1], more);
			};
			await click(2);
			expect(chosen()).toEqual([2]);
			await click(4, { shiftKey: true });
			expect(chosen()).toEqual([2, 3, 4]);
			await click(3, command);
			expect(chosen()).toEqual([2, 4]);
			expect(order()).toEqual([1, 2, 3, 4]);
		});

		it("selects what it drags, and no click after it changes that", async () => {
			const { order } = await setup(4);
			await press(3);
			expect(chosen()).toEqual([1]);
			await move(90);
			expect(chosen()).toEqual([3]);
			await release(90, thumbs()[1]);
			expect([order(), chosen()]).toEqual([[3, 1, 2, 4], [1]]);
			await act(() => new Promise((resolve) => setTimeout(resolve)));
			await act(async () => void fireEvent.click(thumbs()[1]!));
			expect(chosen()).toEqual([2]);
		});

		it("moves several slides together in the order of the deck, with one undo from where the focus is", async () => {
			const { view, ids, order } = await setup(5);
			await act(async () => void fireEvent.click(thumbs()[3]!));
			await act(async () => void fireEvent.click(thumbs()[1]!, command));
			expect(chosen()).toEqual([2, 4]);
			await press(2);
			await move(430);
			expect([ghost()!.textContent!.endsWith("2"), line()]).toEqual([true, 6]);
			await release(430);
			expect(order()).toEqual([1, 3, 5, 2, 4]);
			expect(chosen()).toEqual([4, 5]);
			expect((document.activeElement as HTMLElement).dataset.slideThumb).toBe(view.get().slideId);
			expect([ids[1], ids[3]]).toContain(view.get().slideId);
			await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", ...command }));
			expect(order()).toEqual([1, 2, 3, 4, 5]);
		});

		it("shows the line where the pointer is between slides that move and are not beside each other", async () => {
			const { order } = await setup(5);
			await act(async () => void fireEvent.click(thumbs()[1]!));
			await act(async () => void fireEvent.click(thumbs()[3]!, command));
			await press(2);
			await move(TOP + 170);
			expect(line()).toBe(3);
			await move(TOP + 230);
			expect(line()).toBe(4);
			await release(TOP + 230);
			expect(order()).toEqual([1, 3, 2, 4, 5]);
		});

		it("is cancelled by Escape, which nobody else hears, and by the loss of the pointer", async () => {
			const { view, order } = await setup(3);
			const heard = vi.fn();
			document.body.addEventListener("keydown", heard);
			const focus = vi.spyOn(view, "focus");
			const ways: (() => unknown)[] = [
				() => fireEvent.keyDown(document.activeElement!, { key: "Escape" }),
				() => fireEvent.pointerCancel(list(), init(300)),
				() => fireEvent.lostPointerCapture(list(), init(300)),
			];
			for (const way of ways) {
				await press(1);
				await move(300);
				expect(line()).toBe(4);
				await act(async () => void way());
				expect([line(), ghost()]).toEqual([null, null]);
				await move(200);
				expect([line(), ghost()]).toEqual([null, null]);
				await release(200, way === ways[0] ? thumbs()[2] : undefined);
				expect([order(), chosen()]).toEqual([[1, 2, 3], [1]]);
			}
			expect([heard.mock.calls.length, focus.mock.calls.length]).toEqual([0, 0]);
			document.body.removeEventListener("keydown", heard);
		});

		it("does not need the buttons in a move, which some tools leave out", async () => {
			const { order } = await setup(4);
			await press(1);
			await move(180, { buttons: 0 });
			await move(275, { buttons: 0 });
			expect(line()).toBe(4);
			await release(275);
			expect(order()).toEqual([2, 3, 1, 4]);
		});

		it("ends with a menu or when the window loses the focus, as the release may not be heard then", async () => {
			const { order } = await setup(3);
			for (const lose of [() => fireEvent.contextMenu(thumbs()[0]!), () => fireEvent.blur(window)]) {
				// Before it is a drag.
				await press(1);
				await act(async () => void lose());
				await move(300);
				expect([line(), ghost()]).toEqual([null, null]);
				await release(300, thumbs()[0]);
				// During the drag: the click at its end still means nothing.
				await press(1);
				await move(300);
				expect(line()).toBe(4);
				await act(async () => void lose());
				expect([line(), ghost()]).toEqual([null, null]);
				await move(200);
				expect([line(), ghost()]).toEqual([null, null]);
				await release(200, thumbs()[2]);
				expect([order(), chosen()]).toEqual([[1, 2, 3], [1]]);
				await act(() => new Promise((resolve) => setTimeout(resolve)));
				// Its release was not heard: the next click, wherever it is, counts.
				await press(1);
				await move(300);
				await act(async () => void lose());
				const clicked = vi.fn();
				document.body.addEventListener("click", clicked);
				fireEvent.pointerDown(document.body, init(300));
				fireEvent.pointerUp(document.body, init(300, { buttons: 0 }));
				fireEvent.click(document.body);
				document.body.removeEventListener("click", clicked);
				expect(clicked).toHaveBeenCalledOnce();
			}
		});

		it("ends without a move when the strip goes away", async () => {
			const { order } = await setup(3);
			await press(1);
			await move(300);
			cleanup();
			expect(ghost()).toBeNull();
			fireEvent.pointerUp(document.body, init(300, { buttons: 0 }));
			expect(order()).toEqual([1, 2, 3]);
		});

		it("starts neither with another button or a finger, nor where the deck cannot be edited", async () => {
			const { order } = await setup(3);
			for (const more of [{ button: 2, buttons: 2 }, { button: 1, buttons: 4 }, { pointerType: "touch" }]) {
				await press(1, more);
				await move(300, more);
				expect(ghost()).toBeNull();
				await release(300);
			}
			expect(order()).toEqual([1, 2, 3]);
			cleanup();
			const other = await setup(3, () => ({ readOnly: true }));
			await drag(1, 300);
			expect([other.order(), chosen()]).toEqual([[1, 2, 3], [1]]);
		});

		it("ends the text that is being written when the drag begins", async () => {
			const { view } = await setup(3);
			const field = document.body.appendChild(document.createElement("textarea"));
			field.focus();
			const editing: unknown[] = [];
			field.addEventListener("blur", () => editing.push(view.get().editing));
			await act(async () => view.set({ editing: { id: "text" } }));
			await press(1);
			await move(300);
			// It leaves the field while the text is still open, so that what is composed is written.
			expect(editing).toEqual([{ id: "text" }]);
			expect(view.get().editing).toBeNull();
			field.remove();
		});

		it("scrolls while the pointer rests at an edge", async () => {
			const { ids, order } = await setup(10);
			let top = 0;
			Object.defineProperty(list(), "scrollTop", { get: () => top, set: (value: number) => (top = Math.max(0, Math.min(400, value))) });
			await press(1);
			await move(439);
			await waitFor(() => expect(top).toBe(400));
			await waitFor(() => expect(line()).toBe(11));
			scrolled = [];
			await release(439);
			expect(order().at(-1)).toBe(1);
			expect(scrolled).toEqual([ids[0]]);
		});

		it("goes behind the slide above the line, whatever somebody else does meanwhile", async () => {
			const { view, ids, order } = await setup(5);
			// Between 3 and 4.
			const begin = async () => {
				await press(1);
				await move(TOP + 200);
				expect(line()).toBe(4);
			};
			await begin();
			await somebody(view, (content) => addSlide(content, { layout: "title", after: ids[1] }));
			expect(line()).toBe(5);
			await release(TOP + 200);
			expect(order()).toEqual([2, 0, 3, 1, 4, 5]);
			await somebody(view, (content) => deleteSlides(content, [view.get().deck!.slides[1]!.id]));
			await somebody(view, (content) => moveSlides(content, [ids[0]!], null));

			await begin();
			await somebody(view, (content) => moveSlides(content, [ids[2]!], ids[4]!));
			expect(line()).toBe(6);
			await release(TOP + 200);
			expect(order()).toEqual([2, 4, 5, 3, 1]);
			await somebody(view, (content) => moveSlides(content, ids, null));

			await begin();
			await somebody(view, (content) => deleteSlides(content, [ids[2]!]));
			expect(line()).toBe(3);
			await release(TOP + 200);
			expect(order()).toEqual([2, 1, 4, 5]);
		});

		it("moves nothing when both slides beside the line are deleted", async () => {
			const { view, ids, order } = await setup(5);
			await press(1);
			await move(TOP + 200);
			await somebody(view, (content) => deleteSlides(content, [ids[2]!, ids[3]!]));
			expect(line()).toBeNull();
			await release(TOP + 200);
			expect(order()).toEqual([1, 2, 5]);
		});

		it("leaves out a slide that somebody deleted, and moves no other one for it", async () => {
			const { view, ids, order } = await setup(5);
			await act(async () => void fireEvent.click(thumbs()[1]!, { shiftKey: true }));
			expect([chosen(), view.get().slideId]).toEqual([[1, 2], ids[0]]);
			await press(2);
			await move(TOP + 200);
			await somebody(view, (content) => deleteSlides(content, [ids[0]!]));
			await release(TOP + 200);
			expect([order(), chosen(), view.get().slideId]).toEqual([[3, 2, 4, 5], [2], ids[1]]);
			await press(2);
			await move(TOP + 300);
			await somebody(view, (content) => deleteSlides(content, [ids[1]!]));
			expect([line(), ghost()]).toEqual([null, null]);
			await release(TOP + 300);
			expect(order()).toEqual([3, 4, 5]);
		});
	});

	it("marks the current slide, and says with one dot what waits on a slide", async () => {
		await setup(4, (session) => {
			const { slides } = viewOf(session).get().deck!;
			const mark = (id: string, slide: number) => ({ id, anchor: { data: { slide: slides[slide]!.id } } });
			// A change has a mark for each of its places.
			return {
				threads: [mark("t1", 1), mark("t2", 3), mark("t3", 3)],
				changes: [mark("c1", 2), mark("c1", 2), mark("c1", 3), mark("c2", 3)],
			} as unknown as Partial<ModeShell>;
		});
		const dots = thumbs().map((node) => [...node.querySelectorAll<HTMLElement>("[data-strip-dot]")]);
		const words = [[], ["1 comment"], ["1 change waits for you"], ["2 comments, 2 changes wait for you"]];
		expect(dots.map((all) => all.map((dot) => dot.getAttribute("aria-label")))).toEqual(words);
		expect(dots.map((all) => all.map((dot) => dot.dataset.tip))).toEqual(words);
		expect(document.querySelectorAll("[data-strip-dot] .bg-yellow-glyph")).toHaveLength(3);
		expect(thumbs()[2]!.getAttribute("aria-label")).toBe("Slide 3, 1 change waits for you");
		expect(thumbs().map((node) => node.querySelector(".outline-ink") !== null)).toEqual([true, false, false, false]);
	});

	it("says the place in the deck while it is hidden", async () => {
		const { view, ids } = await setup(41);
		await act(async () => void fireEvent.click(q("[data-toggle-strip]")!));
		const place = () => q("[data-strip-place] [aria-hidden]")!.textContent;
		expect(place()).toBe("1/41");
		act(() => view.open(ids[38]!));
		act(() => view.step(1));
		expect(place()).toBe("40/41");
	});

	it("copies and pastes slides", async () => {
		await setup(2);
		await act(async () => void fireEvent.click(thumbs()[0]!));
		const data = new Map<string, string>();
		const clipboardData = {
			getData: (type: string) => data.get(type) ?? "",
			setData: (type: string, value: string) => void data.set(type, value),
			files: [],
			items: [],
			get types() {
				return [...data.keys()];
			},
		};
		await act(async () => void fireEvent.copy(list(), { clipboardData }));
		expect(data.size).toBeGreaterThan(0);
		await act(async () => void fireEvent.paste(list(), { clipboardData }));
		await waitFor(() => expect(thumbs()).toHaveLength(3));
	});

	it("moves focus and selection together on paste, immediate cut, duplicate, add slide, layout add, and undo (no doubled slide on second move)", async () => {
		const { view } = await setup(8);
		const focusedId = () => (document.activeElement as HTMLElement | null)?.dataset?.slideThumb ?? null;
		const makeClip = () => {
			const data = new Map<string, string>();
			return {
				data,
				clipboardData: {
					getData: (type: string) => data.get(type) ?? "",
					setData: (type: string, value: string) => void data.set(type, value),
					files: [],
					items: [],
					get types() {
						return [...data.keys()];
					},
				} as unknown as DataTransfer,
			};
		};
		const clipEvent = (target: EventTarget, type: "copy" | "cut" | "paste", clipboardData: DataTransfer) => {
			const event = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperty(event, "clipboardData", { value: clipboardData });
			target.dispatchEvent(event);
			return event;
		};

		// Mark slide 4 so we can verify it is moved without leaving two copies
		const slide4Id = view.get().deck!.slides[3]!.id;
		act(() => {
			view.open(slide4Id);
			view.insertText("Arrival");
		});
		const countArrival = () =>
			view
				.get()
				.deck!.slides.filter((s) =>
					s.elements.some((el) => el.type === "text" && el.text.some((p) => p.runs.some((r) => r.text.includes("Arrival")))),
				).length;
		expect(countArrival()).toBe(1);

		// 1. Click slide 4, Cmd-X -> 7 slides, focus and selection on neighbour (new slide 4)
		await act(async () => {
			fireEvent.click(thumbs()[3]!);
			thumbs()[3]!.focus();
		});
		const firstCut = makeClip();
		await act(async () => void clipEvent(document.activeElement!, "cut", firstCut.clipboardData));
		expect(thumbs()).toHaveLength(7);
		expect(view.get().slidesPicked).toBe(true);
		expect(focusedId()).toBe(view.get().slideId);

		// 2. Click slide 6, Cmd-V -> 8 slides, focus and selection on newly pasted slide 7
		await act(async () => {
			fireEvent.click(thumbs()[5]!);
			thumbs()[5]!.focus();
		});
		await act(async () => void clipEvent(document.activeElement!, "paste", firstCut.clipboardData));
		await waitFor(() => expect(thumbs()).toHaveLength(8));
		const pastedId = thumbs()[6]!.dataset.slideThumb!;
		expect(view.get().slideId).toBe(pastedId);
		expect(view.get().slidesPicked).toBe(true);
		expect(focusedId()).toBe(pastedId);

		// 3. Immediately Cmd-X WITHOUT clicking -> cuts pasted slide 7 (back to 7 slides), focus follows
		const secondCut = makeClip();
		await act(async () => void clipEvent(document.activeElement!, "cut", secondCut.clipboardData));
		expect(thumbs()).toHaveLength(7);
		expect(secondCut.data.size).toBeGreaterThan(0);
		expect(focusedId()).toBe(view.get().slideId);

		// 4. Click slide 1, Cmd-V -> 8 slides total, Arrival exists ONCE at slide 2, focus & selection match
		await act(async () => {
			fireEvent.click(thumbs()[0]!);
			thumbs()[0]!.focus();
		});
		await act(async () => void clipEvent(document.activeElement!, "paste", secondCut.clipboardData));
		await waitFor(() => expect(thumbs()).toHaveLength(8));
		const movedId = thumbs()[1]!.dataset.slideThumb!;
		expect(countArrival()).toBe(1);
		expect(view.get().slideId).toBe(movedId);
		expect(focusedId()).toBe(movedId);

		// 5. Undo paste -> back to 7 slides, focus & selection match
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", ...command }));
		expect(thumbs()).toHaveLength(7);
		expect(focusedId()).toBe(view.get().slideId);

		// 6. Duplicate (Cmd-D) -> 8 slides, focus & selection on duplicated slide
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "d", ...command }));
		expect(thumbs()).toHaveLength(8);
		expect(focusedId()).toBe(view.get().slideId);

		// 7. Undo duplicate -> 7 slides, focus & selection match
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", ...command }));
		expect(thumbs()).toHaveLength(7);
		expect(focusedId()).toBe(view.get().slideId);

		// 8. Add slide button -> 8 slides, focus & selection on new slide
		await act(async () => void fireEvent.click(q("[data-add-slide]")!));
		expect(thumbs()).toHaveLength(8);
		expect(view.get().slidesPicked).toBe(true);
		expect(focusedId()).toBe(view.get().slideId);

		// 9. Undo Add slide -> 7 slides, focus & selection match
		await act(async () => void fireEvent.keyDown(document.activeElement!, { key: "z", ...command }));
		expect(thumbs()).toHaveLength(7);
		expect(focusedId()).toBe(view.get().slideId);

		// 10. Add a slide with a layout -> 8 slides, focus & selection on new slide
		await act(async () => void fireEvent.click(q("[data-add-slide-layout]")!));
		const layout = Object.values(view.get().deck!.layouts).at(-1)!;
		const menuItem = await waitFor(() => {
			const found = [...document.querySelectorAll("[role='menuitem']")].find((node) => node.textContent === layout.name);
			if (!found) throw new Error("no layout menu");
			return found;
		});
		await act(async () => void fireEvent.click(menuItem));
		await waitFor(() => expect(thumbs()).toHaveLength(8));
		expect(view.get().slidesPicked).toBe(true);
		await waitFor(() => expect(focusedId()).toBe(view.get().slideId));
	});

	it("is hidden and shown with the same button, which keeps the focus, and stays so on this device", async () => {
		const { ids, view } = await setup(3);
		const toggle = () => q("[data-toggle-strip]")!;
		thumbs()[0]!.focus();
		await act(async () => void fireEvent.click(toggle()));
		expect([thumbs().length, q("[data-add-slide]")]).toEqual([0, null]);
		expect([toggle().getAttribute("aria-label"), toggle().getAttribute("aria-expanded"), toggle().dataset.tip]).toEqual([
			"Show slides",
			"false",
			"Show slides",
		]);
		expect(document.activeElement).toBe(toggle());
		cleanup();
		render(<Strip session={view.session} shell={{ readOnly: false, threads: [], changes: [] } as unknown as ModeShell} />);
		expect(q("[data-strip]")!.dataset.strip).toBe("hidden");
		act(() => view.open(ids[2]!));
		scrolled = [];
		await act(async () => void fireEvent.click(toggle()));
		expect(thumbs()).toHaveLength(3);
		expect(scrolled).toEqual([ids[2]]);
		expect(localStorage.getItem("pika.documents.strip.slides")).toBe("shown");
	});

	it("is wide only in a wide window", async () => {
		vi.stubGlobal("matchMedia", (query: string) => ({
			matches: query === "(min-width: 1400px)",
			addEventListener() {},
			removeEventListener() {},
		}));
		await setup(1);
		expect(q("[data-strip]")!.style.width).toBe("176px");
		cleanup();
		vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
		await setup(1);
		expect(q("[data-strip]")!.style.width).toBe("128px");
	});

	it("offers nothing that changes the deck where it cannot be edited", async () => {
		await setup(2, () => ({ readOnly: true }));
		await key({ key: "Delete" });
		expect([thumbs().length, thumbs()[0]!.draggable, q("[data-add-slide]")]).toEqual([2, false, null]);
	});
});
