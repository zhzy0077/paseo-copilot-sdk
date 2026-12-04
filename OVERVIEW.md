# Copilot SDK

Copilot SDK adds a GitHub Copilot provider to Paseo. When you select Steer during a running turn, the provider uses the Microsoft Copilot SDK's immediate delivery mode. It displays Copilot text, reasoning, tool activity, and permission requests in the Paseo conversation.

Set up Node.js, sign in to Copilot on the daemon host, and configure the provider command as described in the repository README. The provider sends workspace prompts and tool context to GitHub Copilot through the authenticated account. Copilot tools run on the daemon host.

Start a new chat with the Copilot SDK provider. Existing Copilot ACP chats belong to the built-in provider.
