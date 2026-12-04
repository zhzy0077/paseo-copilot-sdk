# Copilot SDK for Paseo

Adds a **Copilot SDK** provider with mid-turn steering. The plugin maps Paseo's **Steer** action to Microsoft Copilot SDK immediate delivery. If Copilot accepts the message after the running turn ends, Copilot can deliver it in the next turn.

## Install on the daemon host

Requirements: Paseo 0.18.2 or later, Node.js 20.19+ in the 20.x series or Node.js 22.12+, and a GitHub Copilot account signed in on the daemon host. The plugin uses the local Copilot login. It starts the SDK's own runtime rather than using the installed Copilot CLI as the agent transport.

1. Clone this repository and run `npm ci --omit=dev --ignore-scripts` in the checkout.
2. Set `pluginsEnabled` to `true` in the daemon's `config.json`. Merge the following provider entry into the existing configuration. Use the actual absolute checkout path.

   ```json
   {
     "pluginsEnabled": true,
     "agents": {
       "providers": {
         "copilot-sdk": {
           "command": ["node", "/absolute/path/to/paseo-copilot-sdk/bin/runtime.mjs"]
         }
       }
     }
   }
   ```

3. Run `paseo reload` and `paseo plugin install /absolute/path/to/paseo-copilot-sdk` against that daemon. Check that the plugin is running with `paseo plugin ls`.
4. Start a **new** agent and select **Copilot SDK**. Use **Steer** to send a correction during the turn, or **Queue** to send a follow-up after the turn.

If `node` is missing from the daemon's PATH, use its absolute path in the provider command. The command locates the installed SDK so the SDK can load its platform-specific runtime from the same package installation.

## Scope

The provider supports model selection when starting a session, streaming text and reasoning, tool-call output and approvals, stopping a turn, and reopening sessions created by the plugin. Paseo passes the workspace, configured MCP servers, and appended system prompt to the Copilot SDK. The plugin uses GitHub Copilot's inference service with the signed-in account. Tool execution takes place on the daemon host.

The built-in Copilot provider and its existing ACP chats remain separate. This version does not import ACP chats, expose Copilot Plan mode, or configure a self-hosted model endpoint. Cross-platform installation has not been verified.

## Development

Run `npm ci`, then `npm run typecheck`, `npm run lint`, and `npm test`. The two regression tests cover an accepted steer and a steer delivered after the original turn ends.
