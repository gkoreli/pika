import { contentOf, findSlide, readDeck } from "@pika/docs-slides";
import { createDocumentsClient, createHttpRemote, createMemoryLocalStore } from "@pika/documents/browser";
import { createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Scene } from "../../../apps/web/src/documents/modes/slides/Scene.tsx";
import { DOCUMENT_TOOLS, DocumentObservations } from "../../agent-modules/shared/document-tools.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const client = createDocumentsClient({
	remote: createHttpRemote({
		url: (p) => p,
		webSocketUrl: (p) => location.origin.replace("http:", "ws:") + p,
		fetch: (url, init) => fetch(url, init),
	}),
	local: createMemoryLocalStore(),
});
const observations = new DocumentObservations();
const root = createRoot(document.getElementById("root"));
const agent = { sessionId: "bench_session", name: "Test" };
async function invoke(name, args) {
	const tool = DOCUMENT_TOOLS.find((t) => t.name === name);
	const r = observations.request(tool, args, { turnId: "turn_1", requestId: crypto.randomUUID() }, agent.sessionId);
	const response = await fetch("/agent" + r.path, {
		method: r.method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ ...r.body, agent }),
	});
	const answer = await response.json();
	if (response.ok) observations.observe(answer, args, agent.sessionId);
	if (!response.ok) throw Error(JSON.stringify(answer).slice(0, 350));
	return answer;
}
function View({ deck, done }) {
	useLayoutEffect(() => {
		if (done) requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now())));
	}, [done]);
	return createElement(Scene, { deck, slide: deck.slides[0], scope: "bench", assets: {} });
}
window.bench = async (n) => {
	const { summary } = await invoke("document_create", { type: "slides", title: "Speed" });
	const documentId = summary.id;
	const runaway = n === -1 || n === -2;
	const size = Math.abs(n);
	const s = client.open(documentId);
	try {
		for (let i = 0; s.connection.get().state !== "live"; i++) {
			if (i > 500) throw Error(JSON.stringify(s.connection.get()));
			await sleep(10);
		}
		const init = readDeck(s.doc);
		await new Promise((done) => root.render(createElement(View, { deck: init, done })));
		const base = init.slides[0].elements.length;
		let finish, arrived, renderMs, count;
		const painted = new Promise((r) => (finish = r));
		let sent = false;
		s.doc.on("update", () => {
			if (sent || runaway) return;
			const t = performance.now(),
				deck = readDeck(s.doc);
			count = deck.slides[0].elements.length - base;
			if (count !== size) return;
			sent = true;
			arrived = t;
			root.render(
				createElement(View, {
					deck,
					done: (time) => {
						renderMs = time - t;
						finish(time);
					},
				}),
			);
		});
		const script = runaway
			? n === -1
				? "while(true){}"
				: "/^(a+)+$/.test('a'.repeat(90)+'!')"
			: 'const s=doc.slide(1);s.grid(Array.from({length:data},(_,i)=>({shape:"rect",fill:i%2?"accent":"surface"})),{cols:Math.min(data, Math.ceil(Math.sqrt(data*1.75))),gap:1,at:{x:8,y:8,w:1264,h:704}});return data';
		const start = performance.now();
		const call = invoke("document_script", { documentId, script, data: size })
			.then((r) => ({ r, t: performance.now() }))
			.catch((e) => ({ err: e.message, t: performance.now() }));
		let owner;
		if (n < 0) {
			const field = document.createElement("textarea");
			field.style.cssText = "position:fixed;top:0;left:0";
			document.body.append(field);
			field.focus();
			try {
				const typed = new Promise((resolve) => field.addEventListener("input", () => resolve(performance.now()), { once: true }));
				await sleep(5);
				const k = performance.now();
				await window.typeNote();
				const inputAt = await typed;
				s.doc.transact(() => findSlide(contentOf(s.doc), init.slides[0].id).get("notes").insert(0, field.value), s.localOrigin);
				const local = performance.now() - k;
				const paint = new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - k))));
				await s.flush();
				const ack = performance.now() - k;
				const res = await call;
				owner = { local, paint: await paint, ack, keyAt: inputAt - start, script: res.t - start };
				if (runaway) return { n, ...owner, error: res.err };
				owner.note = readDeck(s.doc).slides[0].notes;
			} finally {
				field.remove();
			}
		}
		const answer = await call;
		if (answer.err) return { n, error: answer.err, elapsed: answer.t - start };
		const time = await Promise.race([painted, sleep(15000).then(() => 0)]);
		if (!time) throw Error("The new scene did not paint in 15 seconds");
		return {
			n,
			...(owner && { owner }),
			count,
			answer: answer.t - start,
			arrived: arrived - start,
			screen: time - start,
			renderMs,
			svg: document.querySelectorAll("svg *").length,
			history: s.changes.get().length,
			findings: answer.r.result.problems.length,
		};
	} finally {
		s.close();
	}
};
