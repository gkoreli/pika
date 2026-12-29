import { act, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentCommand, AgentControllerInfo, AgentImage, AgentInfo, AgentRunState } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { isBotControlledAgent, useAgentThreadController } from "../src/nodes/workspace/threadCanvasHooks";
import { DEFAULT_HOME, makeAgent, makeThread } from "./support/workspace";

beforeAll(() => {
	Element.prototype.scrollIntoView = () => {};
});

const BOT_CONTROLLER: AgentControllerInfo = {
	actor: "actor:bot:bot_1",
	actorKind: "bot",
	botId: "bot_1",
	controllerGeneration: 2,
};

const HUMAN_CONTROLLER: AgentControllerInfo = {
	actor: "actor:human:owner",
	actorKind: "human",
	controllerGeneration: 3,
};

const SAMPLE_IMAGE: AgentImage = {
	type: "image",
	data: "ZmFrZQ==",
	mimeType: "image/png",
};

function renderController(agent: AgentInfo, onCommand: (agentId: string, command: AgentCommand) => Promise<void>) {
	return renderHook(() =>
		useAgentThreadController({
			node: "n1",
			home: DEFAULT_HOME,
			agent,
			thread: makeThread({ agentId: agent.agentId, sessionId: agent.sessionId, runState: agent.runState }),
			connected: true,
			onCommand,
			enableFilePaths: false,
		}),
	);
}

describe("Bot-controlled Agent busy owner hint dispatch (RFC-015 P1-5)", () => {
	it("identifies bot-controlled agents by actorKind or actor prefix", () => {
		expect(isBotControlledAgent(makeAgent({ controller: BOT_CONTROLLER }))).toBe(true);
		expect(
			isBotControlledAgent(
				makeAgent({
					controller: {
						actor: "actor:bot:bot_legacy",
						actorKind: "human",
						controllerGeneration: 1,
					},
				}),
			),
		).toBe(true);
		expect(isBotControlledAgent(makeAgent({ controller: HUMAN_CONTROLLER }))).toBe(false);
		expect(isBotControlledAgent(makeAgent())).toBe(false);
		expect(isBotControlledAgent(undefined)).toBe(false);
	});

	it.each(["running", "waiting_approval", "queued"] as const satisfies readonly AgentRunState[])(
		"always dispatches type 'prompt' when a Bot-controlled Agent is %s, regardless of steer/follow_up delivery",
		async (runState) => {
			const onCommand = vi.fn(async () => {});
			const agent = makeAgent({ agentId: "ag-bot", runState, controller: BOT_CONTROLLER });
			const { result } = renderController(agent, onCommand);

			await act(async () => {
				result.current.submitAgentPrompt({
					message: "Watch out for the migration lock",
					images: [SAMPLE_IMAGE],
					delivery: "steer",
					messageId: "msg-steer-1",
				});
				result.current.submitAgentPrompt({
					message: "Also update the changelog",
					images: [],
					delivery: "follow_up",
					messageId: "msg-followup-2",
				});
			});

			expect(onCommand).toHaveBeenCalledTimes(2);
			expect(onCommand).toHaveBeenNthCalledWith(1, "ag-bot", {
				type: "prompt",
				message: "Watch out for the migration lock",
				images: [SAMPLE_IMAGE],
				messageId: "msg-steer-1",
			});
			expect(onCommand).toHaveBeenNthCalledWith(2, "ag-bot", {
				type: "prompt",
				message: "Also update the changelog",
				messageId: "msg-followup-2",
			});
		},
	);

	it("preserves steer and follow_up delivery for busy Human-controlled Agents (explicit human controller or unset)", async () => {
		for (const controller of [undefined, HUMAN_CONTROLLER] as const) {
			const onCommand = vi.fn(async () => {});
			const agent = makeAgent({
				agentId: controller ? "ag-human-explicit" : "ag-human-default",
				runState: "running",
				...(controller ? { controller } : {}),
			});
			const { result } = renderController(agent, onCommand);

			await act(async () => {
				result.current.submitAgentPrompt({
					message: "Stop and pivot",
					images: [],
					delivery: "steer",
					messageId: "msg-h-steer",
				});
				result.current.submitAgentPrompt({
					message: "Run tests next",
					images: [SAMPLE_IMAGE],
					delivery: "follow_up",
					messageId: "msg-h-followup",
				});
			});

			expect(onCommand).toHaveBeenCalledTimes(2);
			expect(onCommand).toHaveBeenNthCalledWith(1, agent.agentId, {
				type: "steer",
				message: "Stop and pivot",
				messageId: "msg-h-steer",
			});
			expect(onCommand).toHaveBeenNthCalledWith(2, agent.agentId, {
				type: "follow_up",
				message: "Run tests next",
				images: [SAMPLE_IMAGE],
				messageId: "msg-h-followup",
			});
		}
	});

	it("routes composer submissions on a busy Bot-controlled AgentThreadView as 'prompt' for both steer and follow_up", async () => {
		const onCommand = vi.fn(async () => {});
		const botAgent = makeAgent({ agentId: "ag-bot-ui", runState: "running", controller: BOT_CONTROLLER });

		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={botAgent}
				thread={makeThread({ agentId: botAgent.agentId, sessionId: botAgent.sessionId, runState: "running" })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		expect(textarea).not.toBeNull();

		// Default delivery mode while running is "steer" -> must still dispatch "prompt" for Bot-controlled Agent.
		fireEvent.change(textarea, { target: { value: "Remember edge case" } });
		expect(document.querySelector("[data-composer-delivery]")?.getAttribute("data-delivery-mode")).toBe("steer");
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
		expect(onCommand).toHaveBeenNthCalledWith(1, "ag-bot-ui", {
			type: "prompt",
			message: "Remember edge case",
		});

		// Switch composer delivery to "follow_up" -> must still dispatch "prompt" for Bot-controlled Agent.
		fireEvent.change(textarea, { target: { value: "Verify docs after" } });
		fireEvent.click(document.querySelector("[data-composer-delivery]")!);
		const followUpOption = await waitFor(
			() => document.querySelector("[data-delivery-option='follow_up']") ?? Promise.reject(new Error("follow_up option missing")),
		);
		fireEvent.click(followUpOption);
		expect(document.querySelector("[data-composer-delivery]")?.getAttribute("data-delivery-mode")).toBe("follow_up");

		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2));
		expect(onCommand).toHaveBeenNthCalledWith(2, "ag-bot-ui", {
			type: "prompt",
			message: "Verify docs after",
		});
	});

	it("routes composer submissions on a busy Human-controlled AgentThreadView as 'steer' and 'follow_up'", async () => {
		const onCommand = vi.fn(async () => {});
		const humanAgent = makeAgent({ agentId: "ag-human-ui", runState: "running", controller: HUMAN_CONTROLLER });

		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={humanAgent}
				thread={makeThread({ agentId: humanAgent.agentId, sessionId: humanAgent.sessionId, runState: "running" })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		expect(textarea).not.toBeNull();

		// Default delivery mode while running is "steer".
		fireEvent.change(textarea, { target: { value: "Pivot now" } });
		expect(document.querySelector("[data-composer-delivery]")?.getAttribute("data-delivery-mode")).toBe("steer");
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(1));
		expect(onCommand).toHaveBeenNthCalledWith(1, "ag-human-ui", {
			type: "steer",
			message: "Pivot now",
		});

		// Switch composer delivery to "follow_up".
		fireEvent.change(textarea, { target: { value: "Check lint after" } });
		fireEvent.click(document.querySelector("[data-composer-delivery]")!);
		const followUpOption = await waitFor(
			() => document.querySelector("[data-delivery-option='follow_up']") ?? Promise.reject(new Error("follow_up option missing")),
		);
		fireEvent.click(followUpOption);
		expect(document.querySelector("[data-composer-delivery]")?.getAttribute("data-delivery-mode")).toBe("follow_up");

		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledTimes(2));
		expect(onCommand).toHaveBeenNthCalledWith(2, "ag-human-ui", {
			type: "follow_up",
			message: "Check lint after",
		});
	});
});
