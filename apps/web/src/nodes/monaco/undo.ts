import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices";
import { IUndoRedoService } from "monaco-editor/platform/undoRedo/common/undoRedo";
import type { monaco } from "./setup";

/** Forgets what can be undone and redone in a model. Monaco itself does so only when the whole text is set, which moves the caret. */
export function clearUndo(model: monaco.editor.ITextModel): void {
	StandaloneServices.get(IUndoRedoService).removeElements(model.uri);
}
