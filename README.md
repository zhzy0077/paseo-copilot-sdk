# Copilot SDK for Paseo

Adds a **Copilot SDK** provider that runs sessions on the Paseo daemon host. The plugin maps Paseo's **Steer** action to Microsoft Copilot SDK immediate delivery. If Copilot accepts the message after the running turn ends, Copilot can deliver it in the next turn.

## Install from GitHub

On each Paseo host, open **Settings → Plugins → Install from source** and paste:

```text
https://github.com/zhzy0077/paseo-copilot-sdk
```

Start a **new** agent and choose **Copilot SDK**. Use **Steer** to send a correction during the turn, or **Queue** to send a follow-up after the turn.

The daemon host needs Paseo 0.18.2 or later, Node.js 20.19+ in the 20.x series or Node.js 22.12+, npm on its command path, and a local GitHub Copilot sign-in. Paseo installs the pinned SDK dependencies during plugin installation. The setup command keeps a copy of the platform runtime under `~/.cache/paseo-copilot-sdk/` so it can load after Paseo moves the checkout out of its staging directory. Removing the plugin leaves that cache on the host.

On a host that previously used a local directory installation, remove that plugin source and any manually configured `agents.providers.copilot-sdk.command` override before switching to the Git URL.

The plugin prefers the standalone `copilot` executable from absolute directories on the provider's effective `PATH`. It uses the bundled runtime when no executable is found. Set `agents.providers.copilot-sdk.env.COPILOT_CLI_PATH` to an absolute executable path to override the search. The selected launcher determines which model catalog GitHub returns.

## Provider features

- Stream replies, reasoning, shell output, and tool progress. Send text, files, and images, steer a running turn, and stop it from Paseo.
- Read Copilot's successful task completion summaries directly in the chat, including after reopening a session.
- Choose **Manual Approval**, **Assisted Approval**, or **Allow All** in Paseo's mode picker. GitHub policy determines which approval modes are available. Assisted Approval follows Copilot's recommendation when policy permits and shows a prompt for requests that still need your approval.
- Choose **Agent**, **Plan**, or **Autopilot** in the separate **Execution** picker. Select **Allow All** with **Autopilot** when you want Copilot to keep working and approve tool requests automatically. Changing one picker preserves the other.
- Paseo shows approval requests, plan reviews, Copilot questions, and structured MCP forms.
- Select models, supported reasoning efforts, and discovered custom agents in the composer. Change those settings in an existing chat.
- The model picker shows standard input and output rates in AI credits per million tokens when Copilot publishes both prices.
- Choose **Context window** in the composer when Copilot offers two tiers for the selected model. The options use Copilot's labels, such as **272K** and **1.1M** for GPT-6.2 Sol. Copilot can reserve part of the long window for output, and long-context pricing can differ.
- Type `/` in the composer to find available Copilot commands and skills. Use `/autopilot on` or `/autopilot off` to switch modes, `/goal <objective>` to set an objective, and `/fleet <prompt>` to start parallel subagent work. Run `/context` or `/usage` to inspect the current session, `/compact` to summarize its history, or `/plan` and `/review` for planning and code review. Inspect configuration with `/env`, `/list-dirs`, `/mcp`, `/skills`, and `/session`. Model-dependent structured output is available on new turns.
- Schedule a prompt in the current chat with `/after 30m <prompt>` or repeat one with `/every 5m <prompt>` (`/loop`). Use `/after list` to see active schedules and `/after cancel <id>` to remove one. Copilot runs these schedules while the chat runtime is open.
- Run `/mcp auth <server>` to sign in to a configured remote MCP server. Open the sign-in link in a browser on the Paseo daemon host so that Copilot can receive the OAuth callback. Use `/mcp show <server>` to check the connection.
- Resume plugin chats or import local Copilot CLI sessions. Rewind the conversation, with captured file changes when the session has file tracking. New persistent plugin chats enable file tracking from the first turn.
- Follow Copilot’s session to-dos in the **Tasks** track as Copilot adds or updates them. The track restores the current to-do list when a chat reopens.
- See Copilot subagents and their activity, context-window usage, token totals, and the signed-in account’s available quota in Paseo.
- Pass the workspace configuration, MCP servers, and appended system prompt through to Copilot. Sessions can run behind a Paseo launch wrapper and honor exact unattended MCP grants. An exact-grant session uses manual approvals for requests outside those grants.

The plugin uses GitHub Copilot's inference service by default. To use an OpenAI-compatible endpoint, set `COPILOT_SDK_BASE_URL` and `COPILOT_SDK_MODEL` in the provider environment. Supply `COPILOT_SDK_API_KEY` there if the endpoint requires one.

### Copilot extensions

On the daemon host, enable experimental features in Copilot CLI with `/settings experimental on` and enable extensions under `/extensions mode`. Open a new Paseo chat or reload an existing one to pick up the saved settings.

Copilot discovers eligible extensions and retains its launch and environment-variable permission policies. Paseo shows the extension name on the launch approval and the requested variable names on any separate environment approval. Extension tools and supported commands become available in the chat. Sessions restricted to exact MCP grants keep standalone extensions disabled.

### Provider limits

- File-only rewind is unavailable. Paseo's chat archive works without provider-side archive and unarchive hooks.
- The plugin uses Paseo's standard timeline rows. It supplies no custom timeline renderer.
- Use Paseo's composer for models, custom agents, and permission modes. Use Paseo's agent menu to rename a chat. The plugin runs local Copilot sessions, so GitHub session sharing and remote handoff are unavailable.
- `/cwd` and `/cd` report the current directory. Paseo sets the working directory when the workspace opens. Copilot's sandbox command supports status, policy, enable, and disable. Use Copilot CLI on the host for the sandbox settings screen and certificate-authority management.
- `/session` shows information, checkpoints, files, and the current plan. Manage chat history from Paseo. `/plugin list` shows installed Copilot plugins. Manage Copilot plugin installations and marketplaces from Copilot CLI.
- Existing Paseo chats from the built-in ACP provider stay with that provider.
- Provider settings show the plugin's bundled SDK version. Update the bundled runtime through the Git-installed Paseo plugin, and update a standalone Copilot CLI through its own installer.

## Development

For a local directory install, run `npm ci` and `node bin/prepare-runtime.mjs` before adding the checkout to Paseo. The preparation command rewrites `server/runtime-command.ts` with a host-local path. Keep that generated path out of commits.

Run `npm ci`, then `npm run typecheck`, `npm run lint`, and `npm test`. The regression tests cover extension settings on create and resume, an accepted steer, and a steer delivered after the original turn ends.
