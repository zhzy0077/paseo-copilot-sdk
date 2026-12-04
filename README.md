# Copilot SDK for Paseo

Adds a **Copilot SDK** provider with mid-turn steering. The plugin maps Paseo's **Steer** action to Microsoft Copilot SDK immediate delivery. If Copilot accepts the message after the running turn ends, Copilot can deliver it in the next turn.

## Install from GitHub

On each Paseo host, open **Settings → Plugins → Install from source** and paste:

```text
https://github.com/zhzy0077/paseo-copilot-sdk
```

Start a **new** agent and choose **Copilot SDK**. Use **Steer** to send a correction during the turn, or **Queue** to send a follow-up after the turn.

The daemon host needs Paseo 0.18.2 or later, Node.js 20.19+ in the 20.x series or Node.js 22.12+, npm on its command path, and a local GitHub Copilot sign-in. Paseo installs the pinned SDK dependencies during plugin installation. The setup command keeps a copy of the platform runtime under `~/.cache/paseo-copilot-sdk/` so it can load after Paseo moves the checkout out of its staging directory. Removing the plugin leaves that cache on the host.

On a host that previously used a local directory installation, remove that plugin source and any manually configured `agents.providers.copilot-sdk.command` override before switching to the Git URL.

## Scope

The provider supports model selection when starting a session, streaming text and reasoning, tool-call output and approvals, stopping a turn, and reopening sessions created by the plugin. Paseo passes the workspace, configured MCP servers, and appended system prompt to the Copilot SDK. The plugin uses GitHub Copilot's inference service with the signed-in account. Tool execution takes place on the daemon host.

The built-in Copilot provider and its existing ACP chats remain separate. This version does not import ACP chats, expose Copilot Plan mode, or configure a self-hosted model endpoint. Cross-platform installation has not been verified.

## Development

For a local directory install, run `npm ci` and `node bin/prepare-runtime.mjs` before adding the checkout to Paseo. The preparation command rewrites `server/runtime-command.ts` with a host-local path. Keep that generated path out of commits.

Run `npm ci`, then `npm run typecheck`, `npm run lint`, and `npm test`. The two regression tests cover an accepted steer and a steer delivered after the original turn ends.
