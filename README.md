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

## Provider features

- Stream replies, reasoning, shell output, and tool progress. Send text, files, and images, steer a running turn, and stop it from Paseo.
- Use Agent, Plan, and Allow All modes. Paseo shows approval requests, plan reviews, Copilot questions, and structured MCP forms. GitHub policy can restrict which approval modes are available.
- Select models, supported reasoning efforts, and discovered custom agents in the composer. Change those settings in an existing chat.
- Choose **Context window** in the composer when Copilot offers two tiers for the selected model. The options use Copilot's labels, such as **272K** and **1.1M** for GPT-6.2 Sol. Copilot can reserve part of the long window for output, and long-context pricing can differ.
- Type `/` in the composer to find Copilot's available commands and skills. Run `/context` or `/usage` to inspect the current session, `/compact` to summarize its history, or `/plan` and `/review` for planning and code review. Inspect configuration with `/env`, `/list-dirs`, `/mcp`, `/skills`, and `/session`. Model-dependent structured output is available on new turns.
- Resume plugin chats or import local Copilot CLI sessions. Rewind the conversation, with captured file changes when the session has file tracking. New persistent plugin chats enable file tracking from the first turn.
- See Copilot subagents and their activity, context-window usage, token totals, and the signed-in account’s available quota in Paseo.
- Pass the workspace configuration, MCP servers, and appended system prompt through to Copilot. Sessions can run behind a Paseo launch wrapper and honor exact unattended MCP grants. An exact-grant session uses manual approvals for requests outside those grants.

The plugin uses GitHub Copilot's inference service by default. To use an OpenAI-compatible endpoint, set `COPILOT_SDK_BASE_URL` and `COPILOT_SDK_MODEL` in the provider environment. Supply `COPILOT_SDK_API_KEY` there if the endpoint requires one.

### Copilot extensions

On the daemon host, enable experimental features in Copilot CLI with `/settings experimental on` and enable extensions under `/extensions mode`. Open a new Paseo chat or reload an existing one to pick up the saved settings.

Copilot discovers eligible extensions and retains its launch and environment-variable permission policies. Paseo shows the extension name on the launch approval and the requested variable names on any separate environment approval. Extension tools and supported commands become available in the chat. Sessions restricted to exact MCP grants keep standalone extensions disabled.

### Provider limits

- File-only rewind is unavailable. Paseo's chat archive works without provider-side archive and unarchive hooks.
- The plugin uses Paseo's standard timeline rows. It supplies no custom timeline renderer.
- Commands that require Copilot's terminal interface run in the Copilot CLI. Existing Paseo chats from the built-in ACP provider stay with that provider.
- Provider settings show the installed runtime version. Update the SDK runtime through the Git-installed Paseo plugin.

## Development

For a local directory install, run `npm ci` and `node bin/prepare-runtime.mjs` before adding the checkout to Paseo. The preparation command rewrites `server/runtime-command.ts` with a host-local path. Keep that generated path out of commits.

Run `npm ci`, then `npm run typecheck`, `npm run lint`, and `npm test`. The regression tests cover extension settings on create and resume, an accepted steer, and a steer delivered after the original turn ends.
