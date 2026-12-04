import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createCopilotProvider } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
	server.registerProvider(createCopilotProvider());
	return () => {};
}
