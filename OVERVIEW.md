# Copilot SDK

Copilot SDK adds a GitHub Copilot provider to Paseo. When you select Steer during a running turn, the provider uses the Microsoft Copilot SDK's immediate delivery mode. It shows Copilot text, reasoning, tools, questions, structured MCP forms, approvals, and subagent activity in Paseo. It supports Agent, Plan, and Allow All modes, live model and reasoning controls, local Copilot CLI session import, token metrics, and account quota.

Set up Node.js and npm and sign in to Copilot on the daemon host. During Git installation, Paseo installs the locked SDK dependencies and caches the native runtime in the daemon user’s home directory. The provider sends workspace prompts and tool context to GitHub Copilot through the authenticated account. Copilot tools run on the daemon host.

Start a new chat with the Copilot SDK provider or import a local Copilot CLI session. The built-in provider still owns its existing Paseo chats.

Enable Copilot extensions in the Copilot CLI settings on the daemon host to use their tools and commands in Paseo. Copilot applies its eligibility policies and sends launch and sensitive environment-variable approvals to the chat.
