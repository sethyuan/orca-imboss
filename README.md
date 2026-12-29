[简体中文](README.zh.md) · [Website](https://orca-studio.com/imboss/)

# imboss

**Run a one-man company with AI employees — from a single chat window.**

imboss is a desktop app where you chat with an AI **Assistant** who acts as your chief of staff. Tell it what you need, and it assembles a team of AI **Employees**, hands out the work in group chats, keeps you posted on progress, and reports back with the result.

<img width="1938" height="1412" alt="imboss" src="https://github.com/user-attachments/assets/e785e2e1-145a-436b-a1e6-975710ffbd24" />

## Intro Video

[imboss intro video](https://www.bilibili.com/video/BV1e3po6rET6/?share_source=copy_web&vd_source=89506ada1738e6a7900dc6eb24d24da5)

## How it works

1. **You talk to the Assistant.** Chat naturally, like messaging a colleague — no prompt engineering required.
2. **The Assistant plans and staffs the job.** It breaks your request into tasks, checks who is already on the team, recruits specialists when the right expertise is missing, and opens a task group chat.
3. **Employees do the work.** Each employee has its own role, persona, model, thinking level, tools, skills and MCP servers. They research, write, run commands and produce real deliverables.
4. **The team coordinates itself.** Employees @-mention each other, ask questions and report results, while the Assistant keeps the task moving and unblocks them.
5. **You stay in control.** Follow progress in the chat, answer questions when a decision is genuinely needed, and receive the finished result. You can also message any employee directly, or step in to steer or interrupt work while it runs.

## Features

### Conversations

- A WeChat-style messaging UI: conversation list, message bubbles, avatars, unread badges and read state.
- Organize the list: pin, mute or rename (double-click) a conversation, drag to reorder, tag it, or delete it.
- Search conversations by name or content (⌘K / Ctrl+K) and filter them by tags; find text inside an open conversation with ⌘F / Ctrl+F.
- Optional automatic cleanup: conversations whose last message is older than the chosen window (from 1 week to 1 year) are deleted permanently; pinned conversations are never touched.
- Rich Markdown rendering with syntax highlighting and KaTeX math; copy any message as Markdown.
- In the composer, type `@` to mention an employee, `#` to reference a task chat, and `/` to pick a custom prompt.
- Dedicated **ask cards** collect structured answers from you (options, free-form text and extra notes), while **progress cards** show the live step-by-step status of a task.
- Step in while work is running: interrupt the current turn, interrupt a whole task or every session of a task group, and in an employee's session interject an instruction or withdraw one that has not been delivered yet.
- Comment on a passage of an earlier message — your comment is delivered to the agent together with your next message.
- Click the avatar on a progress card to open the employee's session and see what it actually did — its thinking, tool calls and messages — and talk to it there.

### Attachments

- Attach images, files and folders — pick them, drag them in, or paste them; up to 16 attachments per message. Files picked or dropped on your own computer are attached in place, whatever their size; pasted copies and files uploaded to a remote backend are limited to 50 MiB each.
- Attach another conversation to a message as a reference.
- Preview text, Markdown, HTML and PDF attachments right in the app; images open in a zoomable viewer and a stack you can browse.
- Annotate an image with points or regions before sending: the marked copy and the annotation list travel with your message.
- Employees equipped with the built-in **Generate image** tool can draw a picture from a text prompt and post it into a conversation (choose an image model in Settings › General first).

### An Assistant that manages the team

- A built-in Assistant (the team's orchestrator) plots the plan, recruits employees, creates task chats, assigns work and reports to you.
- Set its name and avatar, edit its system prompt, and pick its model and thinking level from the Assistant's detail page.
- Built-in skills let it manage MCP servers, skills and custom prompts, and build or debug mini apps for you.

### A team of employees

- **Recruit** specialists with a name, role and persona, an avatar and a system prompt that defines who they are and how they work.
- Give each employee their own **model**, **thinking level** and **speaking voice**, or let them follow the app defaults.
- Equip employees with **skills**, **MCP servers** and built-in tools (scheduled tasks, image generation).
- **Chat with an employee directly** in a one-to-one conversation; direct chats also show up on the work status board.
- **Export** an employee — persona, settings and linked skills — to a file and **import** it on another machine; credentials are left out and filled in again after importing.
- Employees share one working directory you pick in Settings › General, reply in the same language you use, and can search past conversations for context.
- Employees report their results back to whoever assigned the task.

### Task group chats

- The Assistant opens a **group chat** per task and @-mentions the employees who own each part.
- Group chats are readable from your chat list, showing the full back-and-forth between your employees.
- Questions, answers and reports flow through the same messaging model, so you can audit how any result was produced.
- You can interrupt every session in a group chat at once.

### Work status

- A live board where every piece of work in progress appears as a room — task group chats and direct chats where someone is working.
- See at a glance who is working and who is waiting for your decision; open a room to read its latest messages and progress, or jump straight to the chat.
- Finished rooms stay on the board for a while and can be closed by hand.

### Scheduled tasks

- Give an employee a schedule (for example a daily digest or a periodic check) and it wakes up automatically.
- The Scheduled tasks module lists every task with its next run time, lets you enable, disable, edit, run it now or remove it, and opens the chat it reports to.
- Employees given the matching built-in tools can create and remove their own scheduled tasks.
- Tasks run while the app is open.

### Statistics

- See how much each conversation and each employee uses: calls, input and output tokens, cache reads, cache hit rate and cost.
- Group by conversation or by employee; filter by tags (conversations) or time range (today, week, month, total); see the daily trend and a per-model breakdown.
- Costs reported by the provider are marked as reported; the rest are shown as estimates.

### Model providers

- Connect providers through a curated list (Anthropic, OpenAI, DeepSeek, Google, Groq, MiniMax, Moonshot AI, OpenRouter, OpenCode Zen, OpenCode Go, xAI, Xiaomi, Xiaomi Token Plan (CN/AMS/SGP), Z.ai, GitHub Copilot, and more) or add a **custom** provider.
- Sign in with a subscription for Anthropic (Claude Pro or Max) and xAI (SuperGrok or X Premium), or paste an API key.
- Fetch available models with one click, and keep API keys masked behind an explicit reveal.
- Pick the app-wide default model and default thinking level, plus the model used for image generation.
- Custom providers let you list models yourself and say whether each accepts images.

### MCP servers

- Register [Model Context Protocol](https://modelcontextprotocol.io) servers — started as a local command, or reached by URL — and describe what each is for.
- Assign servers per employee, so each session only connects the tools it actually needs.
- Per-server environment variables and headers, plus app-wide environment variables shared with tools and servers.

### Skills

- Install [Agent Skills](https://agentskills.io) from local folders and uninstall them when done; skills that other tools keep under `~/.agents/skills` are listed too, read-only.
- Choose exactly which skills each employee can use; each skill's page shows the employees using it.
- With **Experience** on (Settings › General), employees and the Assistant turn reusable experience from finished tasks into skills of their own and keep them up to date; turn it off to stop the automatic accumulation.

### Custom prompts

- Save reusable messages in Settings › Custom prompts, each with a short description.
- Pick one in any composer by typing `/`, then edit it before sending.
- The Assistant can create, edit and delete custom prompts for you.

### Common projects

- Save a folder together with tags as a **common project** in Settings › Common projects.
- Pick it from the composer's attach menu to attach the folder and tag the conversation in one click.

### Mini Apps

- Run local web apps in the sidebar next to your chats; a mini app is just a local folder, either a static page or a small local service you start.
- Mini apps keep running while you move between modules; drag them to reorder in the sidebar, and they fold into a panel when there are many.
- The Assistant can create, change and debug mini apps for you.

### Voice and read-aloud

- Give the Assistant a voice in Settings › Voice: connect a speech service, pick a model and a default voice, choose which kinds of messages are read aloud, the speaking rate and the maximum length.
- With automatic reading on, new reports, questions and replies in your own conversations are read out; task groups, muted conversations and progress cards are never read aloud. Any message can still be read with its **Read this message** button.
- Give each employee its own voice, or let it follow the default.
- Reading aloud sends the plain text of the message to the service you configured; code blocks, tables and attachments are never sent.

### Messaging integrations

- Bridge imboss to your real messaging apps so you can work from your phone. Connect them in Settings › Integrations:
  - **WeChat** via the official iLink Bot (QR-code login).
  - **QQ** via the official QQ Bot platform.
  - **Telegram** via a @BotFather bot.
- Owner accounts are whitelisted: messages you send are treated as yours, and the Assistant's replies are delivered back to that conversation.
- Inbound images and files are imported into the chat; outbound messages are forwarded natively.
- Bot commands, typed in the chat: `/new` (also `/新对话`) starts a fresh conversation; `/chat` (also `/chats`, `/对话`) lists the current and recent conversations, and `/chat N` switches to conversation number N.
- Commands are control only: they never appear in the chat history, and a message that carries an image or file is delivered as an ordinary message, never run as a command.

### Local HTTP API

- Turn on an optional local HTTP API in Settings › Integrations › HTTP API (off by default, reachable from this machine only) to manage conversations from your own scripts or a third-party AI assistant: list, create, tag, read, send to and delete them.
- Subscribe to new messages as they arrive; sending a message runs the Assistant's turn just like typing it.
- Synthesize speech with the app's read-aloud voice, so mini apps and scripts can read text aloud.
- Access is protected by a token you can copy and regenerate; mini apps receive the address and token automatically.

### Notifications

- Native desktop notifications when an agent posts while the window is in the background — click to jump straight to the chat.
- Unread counters, a notification sound and per-conversation mute keep you aware of what matters.

### Appearance and language

- Light, dark and system themes with **18 accent colors**; switch the theme mode from the title bar.
- English and Simplified Chinese, defaulting to your system locale.

### Tray, shortcut and background

- Closing the window hides it: imboss keeps running in the tray, so agents, scheduled tasks and messaging integrations stay alive. The tray menu shows or hides the window and quits the app.
- A global shortcut shows or hides the window from anywhere — ⌘⌃B on macOS, Ctrl+Alt+Shift+B on Windows and Linux by default; change or turn it off in Settings › General.
- One window, one instance — always.

### Backup and moving

- Settings › Backup exports everything — conversations, employees, skills, avatars, attachments, mini apps, MCP servers and credentials — into one file and restores it later, so you can move to another machine or roll back.
- Restoring replaces all current data and restarts the app; the data it replaced is kept aside. Keep the file somewhere you trust: it holds your API keys and integration credentials in plain text.
- Export and import individual employees from the Employees module.

### Private and local by design

- Everything lives in a single folder in your home directory: **`~/.imboss`** — database, avatars, agent environment, sessions and mini apps.
- imboss manages its own isolated agent environment, so it never touches a system-wide installation.
- API keys are stored locally with restrictive file permissions.
- Send outbound model requests through an HTTP(S) proxy if you need one (Settings › Network); local addresses always go direct.

### Remote mode

- You can run imboss's backend on a server of your own and connect the desktop app to it from your machine. Started normally, imboss behaves as before: everything local, nothing leaves your computer.
- Chats, employees, scheduled tasks, integrations and your data live on the server; the desktop keeps the window, tray, shortcut, notifications and its own updates.
- Files you attach are uploaded to the server, and images in the history are fetched from it on demand.
- **Security.** A shared token is the only authentication, and the connection is not encrypted. Do not expose the port to the open internet: put it behind a firewall or a private network such as Tailscale or WireGuard, or reach it through an SSH tunnel.
- **Known limits.** One client per backend (a second one is refused with a clear message), mini apps are unavailable remotely, the backend does not update itself (replace it and restart), pasted copies and files uploaded to a remote backend are capped at 50 MiB each, and imports such as backups and employee packages are capped at 2 GiB.

### Automatic updates

- Built-in updates from GitHub releases: get notified, download and restart to apply.

## Getting started

1. Download the installer for macOS, Windows or Linux from the [Releases page](https://github.com/sethyuan/orca-imboss/releases) and install it.
2. On first launch, add a model provider in **Settings › Model Providers** — an API key or a supported subscription sign-in.
3. Open **Chats** and say hello to your Assistant.

## License

imboss is **dual-licensed**:

- **Open source — GPL-3.0.** Free for personal use. The full text is in [LICENSE](LICENSE).
- **Commercial license.** Required for **any use by or within an enterprise, including purely internal use**. See [LICENSE-COMMERCIAL.md](LICENSE-COMMERCIAL.md) and contact [kefroth@outlook.com](mailto:kefroth@outlook.com) for details.

If you use imboss under GPL-3.0 you must comply with all of its terms, including making your derivative work available under the same license. Note that GPL-3.0 compliance alone does **not** grant enterprise use: any use by or within an enterprise requires a commercial license. If you cannot or do not want to comply with GPL-3.0, or if you need enterprise use, a commercial license is required.

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and the [Contributor License Agreement](CLA.md).

## Buy me a coffee

If you think the software I have developed is helpful to you and would like to give recognition and support, you may buy me a coffee using following link. Thank you for your support and attention.

<a href='https://ko-fi.com/R5R213X8MC' target='_blank'><img height='36' style='border:0px;height:36px;' src='https://storage.ko-fi.com/cdn/kofi1.png?v=3' border='0' alt='Buy Me a Coffee at ko-fi.com' /></a>
