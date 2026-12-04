import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import type { CopilotSession, SessionEvent } from "@microsoft/copilot-sdk";

type ChildEvent = Extract<
	SessionEvent,
	{ type: "subagent.started" | "subagent.completed" | "subagent.failed" }
>;

export class CopilotSubagents {
	private readonly byTool = new Map<
		string,
		{ id: string; turnId: string; running: boolean }
	>();
	private readonly byAgent = new Map<string, string>();

	constructor(
		private readonly root: string,
		private readonly cwd: string,
		private readonly emit: (event: ProviderEvent) => void,
	) {}

	route(agentId?: string) {
		return agentId ? this.byAgent.get(agentId) : this.root;
	}

	private sessionForTool(toolCallId: string) {
		return `${this.root}:subagent:${toolCallId}`;
	}

	has(sessionId: string) {
		return [...this.byTool.values()].some((child) => child.id === sessionId);
	}

	handle(event: ChildEvent) {
		const { toolCallId } = event.data;
		const id = this.sessionForTool(toolCallId);
		if (event.type === "subagent.started") {
			if (this.byTool.has(toolCallId)) return;
			const parent = event.data.parentId
				? this.byAgent.get(event.data.parentId)
				: undefined;
			if (event.agentId && event.agentId !== event.data.parentId)
				this.byAgent.set(event.agentId, id);
			this.byTool.set(toolCallId, { id, turnId: event.id, running: true });
			this.emit({
				type: "session.opened",
				sessionId: id,
				parentSessionId: parent ?? this.root,
				toolCallId,
				capabilities: [],
				restoration: "parent",
				cwd: this.cwd,
				title: event.data.agentDisplayName,
				description: event.data.agentDescription,
			});
			this.emit({ type: "session.ready", sessionId: id });
			this.emit({
				type: "session.turn",
				sessionId: id,
				turnId: event.id,
				state: "started",
			});
			return;
		}
		const child = this.byTool.get(toolCallId);
		if (!child?.running) return;
		child.running = false;
		const state =
			event.type === "subagent.failed"
				? "failed"
				: event.data.cancelled
					? "canceled"
					: "completed";
		this.emit({
			type: "session.turn",
			sessionId: id,
			turnId: child.turnId,
			state,
			...(event.type === "subagent.failed"
				? { error: { message: event.data.error } }
				: {}),
		});
	}

	async bindTasks(session: CopilotSession) {
		const { tasks } = await session.rpc.tasks.list();
		for (const task of tasks) {
			if (task.type !== "agent") continue;
			const child = this.byTool.get(task.toolCallId);
			if (child) this.byAgent.set(task.id, child.id);
		}
	}

	async stop(session: CopilotSession, sessionId: string) {
		const { tasks } = await session.rpc.tasks.list();
		const task = tasks.find(
			(item) =>
				item.type === "agent" &&
				this.sessionForTool(item.toolCallId) === sessionId,
		);
		if (!task || (task.status !== "running" && task.status !== "idle")) return;
		const result = await session.rpc.tasks.cancel({ id: task.id });
		if (!result.cancelled)
			throw new Error("Copilot did not cancel the subagent.");
	}

	close() {
		for (const { id } of [...this.byTool.values()].reverse())
			this.emit({ type: "session.closed", sessionId: id });
		this.byTool.clear();
		this.byAgent.clear();
	}
}
