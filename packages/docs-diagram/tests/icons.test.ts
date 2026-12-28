import { describe, expect, it } from "vitest";
import { writeDrawio } from "../src/drawio/export.ts";
import { readDrawio } from "../src/drawio/import.ts";
import { ICON_NAMES, ICONS, iconRoom, type NodeElement, pageMarkup, readDiagram, textBox } from "../src/index.ts";
import { apply, get, make, refused } from "./helpers.ts";

const none = () => null;

describe("icons", () => {
	it("are paths with a known start", () => {
		expect(ICON_NAMES.length).toBeGreaterThan(150);
		for (const name of ICON_NAMES) for (const d of ICONS[name]!.paths) expect(d, name).toMatch(/^[Mm]/);
	});
	it("are named by agents, stand above their name, and take its room", () => {
		const doc = make();
		const { created } = apply(doc, [
			{
				op: "add",
				nodes: [
					{ as: "$a", shape: "icon", icon: "database", text: "Orders of the shop" },
					{ as: "$b", shape: "icon", icon: "logo-docker" },
				],
			},
		]);
		const [a, b] = [get<NodeElement>(doc, created.$a!), get<NodeElement>(doc, created.$b!)];
		expect(iconRoom(a)).toBe(40);
		expect(textBox(a).y).toBe(40);
		expect(a.w).toBeGreaterThan(80);
		expect([b.w, b.h]).toEqual([40, 40]);
		const { pages, theme } = readDiagram(doc);
		const markup = pageMarkup(pages[0]!, theme, { asset: none });
		expect(markup).toContain(ICONS.database!.paths[0]);
		expect(markup).toContain(ICONS["logo-docker"]!.paths[0]);
	});
	it("that do not exist are refused with the names of some that do", () => {
		const error = refused(make(), [
			{
				op: "add",
				nodes: [
					{ as: "$a", shape: "icon", icon: "file" },
					{ as: "$b", shape: "icon", icon: "folders" },
				],
			},
		]);
		expect(error.message).toMatch(/folder/);
		expect(refused(make(), [{ op: "add", nodes: [{ as: "$a", shape: "icon", icon: "constructor" }] }]).message).toMatch(/name of an icon/);
	});
	it("go to draw.io as images, with their names below", async () => {
		const doc = make();
		apply(doc, [{ op: "add", nodes: [{ as: "$a", shape: "icon", icon: "server", text: "Web" }] }]);
		const { xml, lost } = await writeDrawio(readDiagram(doc), { asset: () => ({ bytes: new Uint8Array(), mimeType: "" }) });
		expect(lost).toEqual([]);
		const { images } = await readDrawio(xml);
		const [image] = [...images.values()];
		expect(image!.mimeType).toBe("image/svg+xml");
		expect(new TextDecoder().decode(image!.bytes)).toContain(`<path d="${ICONS.server!.paths[1]}"/>`);
	});
});
