import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createUsageSource } from "./server/usage.js";
import { createCopilotProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
	server.registerProvider(createCopilotProvider());
	server.registerUsageSource(createUsageSource());
	return () => {};
}
