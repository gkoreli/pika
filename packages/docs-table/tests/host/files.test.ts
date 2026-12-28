/** Files of any type in tables, in memory: taken, refused elsewhere, known better later. */
import { ANY_FILE_TYPE } from "@pika/documents";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codeOf, ID, pass, type Setup, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
});
const bytes = new TextEncoder().encode("%!anything");
/** Hashing takes real time, and answers wait for timers. */
const settled = async <T>(promise: Promise<T>): Promise<T> => {
	let done = false;
	promise.then(() => (done = true), () => (done = true));
	while (!done) {
		await pass();
		await new Promise<void>((resolve) => void setImmediate(resolve));
	}
	return promise;
};

it("are taken by a table and by no other type, under the one type for them", async () => {
	made = await setup(1);
	const { session, table } = await made.open();
	expect(table.takesAnyFile!.get()).toBe(true);
	const file = await settled(session.assets.upload(bytes, ANY_FILE_TYPE));
	expect(file).toMatchObject({ mimeType: ANY_FILE_TYPE, size: bytes.byteLength });
	expect(await settled(codeOf(session.assets.upload(bytes, "application/zip")))).toBe("invalid_request");
	const { id } = await settled(made.tables.client.create({ type: "text", title: "Text", idempotencyKey: "k" }));
	const text = made.tables.client.open(id);
	await pass();
	expect(await settled(codeOf(text.assets.upload(bytes, ANY_FILE_TYPE)))).toBe("invalid_request");
	expect(await settled(codeOf(text.assets.copyFrom(ID, [file.id])))).toBe("invalid_request");
	text.close();
});
it("get their real type when the same bytes come with it, and keep it", async () => {
	made = await setup(1);
	const { session } = await made.open();
	const blobs: string[] = [];
	const revoked: string[] = [];
	vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => `blob:${blobs.push((blob as Blob).type)}`);
	vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void revoked.push(url));
	const { id } = await settled(session.assets.upload(bytes, ANY_FILE_TYPE));
	const first = await settled(session.assets.url(id));
	expect(await settled(session.assets.upload(bytes, "image/png"))).toMatchObject({ id, mimeType: "image/png" });
	const second = await settled(session.assets.url(id));
	expect(await settled(session.assets.upload(bytes, ANY_FILE_TYPE))).toMatchObject({ id, mimeType: "image/png" });
	expect(await settled(session.assets.url(id))).toBe(second);
	expect(blobs).toEqual([ANY_FILE_TYPE, "image/png"]);
	expect(revoked).toEqual([]);
	session.close();
	await settled(Promise.resolve());
	expect(revoked.sort()).toEqual([first, second].sort());
});
it("are not offered on an old version, also after a new connection", async () => {
	made = await setup(1);
	const { session, table } = await made.open();
	const saving = session.createVersion("v");
	await pass();
	const opening = session.openVersion((await saving).id);
	await pass();
	const old = (await opening).table!;
	expect(old.takesAnyFile!.get()).toBe(false);
	made.tables.setOnline(false);
	await pass();
	made.tables.setOnline(true);
	await pass(5_000);
	expect([table.takesAnyFile!.get(), old.takesAnyFile!.get(), old.supported.get()]).toEqual([true, false, true]);
});
