import type { Code, Construct, Effects, Extension, State, TokenizeContext } from "micromark-util-types";

/**
 * Inline math with Pandoc's rule for single dollars, so that prices stay text: the opening `$` is followed by a
 * non-space, the closing one follows a non-space and is not followed by a digit. `\$` inside math does not close it.
 * Replaces the construct of micromark-extension-math, which turns "$5 and $6" into math; the token names are its own.
 */
function tokenize(this: TokenizeContext, effects: Effects, ok: State, nok: State): State {
	let open = 0;
	let close = 0;
	let last: Code = null;
	const space = (code: Code) => code === null || code < 0 || code === 32;

	const start: State = (code) => {
		effects.enter("mathText");
		effects.enter("mathTextSequence");
		return opening(code);
	};
	const opening: State = (code) => {
		if (code === 36) {
			effects.consume(code);
			open++;
			return opening;
		}
		if (open > 2 || (open === 1 && space(code))) return nok(code);
		effects.exit("mathTextSequence");
		return between(code);
	};
	const between: State = (code) => {
		if (code === null) return nok(code);
		if (code === 36) {
			if (open === 1 && space(last)) return nok(code);
			effects.enter("mathTextSequence");
			close = 0;
			return closing(code);
		}
		if (code < -2) {
			effects.enter("lineEnding");
			effects.consume(code);
			effects.exit("lineEnding");
			last = code;
			return between;
		}
		effects.enter("mathTextData");
		return data(code);
	};
	const data: State = (code) => {
		if (code === null || code === 36 || code < -2) {
			effects.exit("mathTextData");
			return between(code);
		}
		effects.consume(code);
		last = code;
		return code === 92 ? escaped : data;
	};
	const escaped: State = (code) => {
		if (code === 36 || code === 92) {
			effects.consume(code);
			last = code;
			return data;
		}
		return data(code);
	};
	const closing: State = (code) => {
		if (code === 36) {
			if (close === open) return nok(code);
			effects.consume(code);
			close++;
			return closing;
		}
		if (close !== open || (open === 1 && code !== null && code >= 48 && code <= 57)) return nok(code);
		effects.exit("mathTextSequence");
		effects.exit("mathText");
		return ok(code);
	};
	return start;
}

const construct: Construct = {
	name: "mathText",
	tokenize,
	previous(code) {
		return code !== 36 || this.events[this.events.length - 1]?.[1].type === "characterEscape";
	},
};

export const mathTextExtension: Extension = { text: { 36: construct } };
