import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useStore as useZustand } from "zustand";
import { useCoversThreads } from "../../../nodes/onScreen";
import { Scene } from "./Scene";
import type { SlidesView } from "./view";

/** The slide show: full screen where the browser allows it, and otherwise over the whole window. */
export function Present({ view, owner = view }: { view: SlidesView; owner?: SlidesView }) {
	useCoversThreads();
	const root = useRef<HTMLDivElement>(null);
	const { deck, slideId, assets } = useZustand(view.store);
	const [black, setBlack] = useState(false);
	const [number, setNumber] = useState("");
	const slides = deck!.slides;
	const index = Math.max(
		0,
		slides.findIndex((slide) => slide.id === slideId),
	);

	useEffect(() => {
		const node = root.current!;
		const before = document.activeElement as HTMLElement | null;
		node.focus();
		let entered = false;
		// Refused inside some frames and by a setting of the system. The show then fills the window instead.
		node.requestFullscreen?.().then(
			() => {
				entered = true;
			},
			() => {},
		);
		const onChange = () => {
			if (entered && document.fullscreenElement !== node) owner.set({ presenting: false });
		};
		document.addEventListener("fullscreenchange", onChange);
		return () => {
			document.removeEventListener("fullscreenchange", onChange);
			if (document.fullscreenElement === node) void document.exitFullscreen();
			before?.focus();
		};
	}, [owner]);

	const go = (to: number) => {
		setBlack(false);
		setNumber("");
		const slide = slides[Math.max(0, Math.min(slides.length - 1, to))];
		if (slide && slide.id !== view.get().slideId) view.open(slide.id);
	};
	const onKeyDown = (event: React.KeyboardEvent) => {
		event.stopPropagation();
		if (event.metaKey || event.ctrlKey || event.altKey) return;
		const { key } = event;
		const run = (): boolean => {
			if (["ArrowRight", "ArrowDown", "PageDown", " ", "n"].includes(key)) return (go(index + 1), true);
			if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace", "p"].includes(key)) return (go(index - 1), true);
			if (key === "Home") return (go(0), true);
			if (key === "End") return (go(slides.length - 1), true);
			if (key === "Enter") return (go(number ? Number(number) - 1 : index + 1), true);
			if (/^\d$/.test(key)) return (setNumber((text) => text + key), true);
			if (key === "b" || key === ".") return (setBlack((on) => !on), true);
			if (key === "Escape") return (owner.set({ presenting: false }), true);
			return false;
		};
		if (run()) event.preventDefault();
	};
	const slide = slides[index];
	return createPortal(
		<div
			ref={root}
			role="dialog"
			aria-modal="true"
			aria-label="Slide show"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: the show takes the keyboard
			tabIndex={0}
			onKeyDown={onKeyDown}
			onClick={(event) => {
				if ((event.target as Element).closest("a")) return;
				go(index + (event.clientX < window.innerWidth / 4 ? -1 : 1));
			}}
			className="fixed inset-0 z-[100] flex cursor-none items-center justify-center bg-black outline-none"
			data-slide-show={index + 1}
		>
			{slide && !black && (
				<div
					className="slide-show-frame"
					style={{ aspectRatio: `${deck!.size.w} / ${deck!.size.h}`, width: `min(100vw, calc(100vh * ${deck!.size.w / deck!.size.h}))` }}
				>
					<Scene deck={deck!} slide={slide} assets={assets} scope="show" label={`Slide ${index + 1} of ${slides.length}`} />
				</div>
			)}
			<span className="sr-only" aria-live="polite">{`Slide ${index + 1} of ${slides.length}`}</span>
		</div>,
		document.body,
	);
}
