---
name: imboss-http-api
description: Drive the imboss desktop app over its local HTTP API — list, create, tag, read, message and delete conversations, subscribe to new messages over Server-Sent Events, and hand work to imboss's AI assistant by sending a message. Use when the user asks you to read, search, create or write to their imboss conversations, or to record a result, digest or reminder inside imboss.
---

# imboss HTTP API

imboss is a local-first desktop AI app: conversations ("chats") with an AI
assistant, plus employees (agents) that the assistant can delegate to. The app
ships an optional **local HTTP API** that lets any program on the user's machine
— a script, an editor agent, a CI job — read and manage those conversations and
ask the assistant to do work in them.

Everything below is the wire contract of the API as implemented. The server runs
on the user's machine, so `127.0.0.1` always means the user's own machine.

## 1. Check the server is on, and get its address and token

The API is **off by default**. The user turns it on in the app:
**Settings › Integrations › HTTP API**. It listens on `127.0.0.1:47811` by
default; the user may have moved it to another port, or bound it to `0.0.0.0` to
let other machines on the network reach it (plain HTTP, protected by the token
only — never point a client at a non-loopback address unless the user says the
server is behind a tunnel or firewall).

To connect you need two things, the base URL and the **bearer token**:

- Ask the user for them, or read the config file the app writes (owner-only
  permissions):

  - macOS / Linux: `~/.imboss/api-server.json`
  - Windows: `%USERPROFILE%\.imboss\api-server.json`

  ```json
  { "enabled": true, "listen": "127.0.0.1:47811", "token": "<hex string>" }
  ```

  The app can relocate its data folder, so if the file is not there, ask the
  user where it lives. If `enabled` is `false`, the server is not listening.

- The token is a full-access credential for the user's imboss conversations.
  Never print it, never log it, never put it in a file you commit, and send it
  in the `Authorization` header rather than the URL (the only exception is the
  SSE `?token=` form in §5).

Probe the connection:

```bash
curl -sS -H "Authorization: Bearer $IMBOSS_TOKEN" \
  http://127.0.0.1:47811/api/v1/info
# {"apiVersion":1,"appVersion":"1.31.0"}
```

- `connection refused` → the server is off, or on a different port.
- `401` → the token is wrong.
- `apiVersion` identifies this contract. It is `1`.

## 2. Conventions

- Base URL: `http://<host>:<port>/api/v1`. Everything below is relative to it.
- Every request needs `Authorization: Bearer <token>`. The only exception is the
  browser's CORS preflight (`OPTIONS`), which carries no credentials.
- Requests with a body send JSON and must set `Content-Type: application/json`.
  Bodies are capped at 1 MiB.
- Ids are positive integers. Timestamps are **UNIX seconds**.
- On a message, `senderEmployeeId` tells you who sent it: `null` = the user,
  `0` = the built-in assistant, any other number = one of the user's employees.
- Chats are paged with an opaque `nextCursor` string; messages are paged with
  `after`, the id of the last message you already saw. `limit` is 1–200.
- Errors are JSON in the shape
  `{ "error": { "type": "...", "message": "..." } }`:

| Status | `type`                   | When                                                              |
| ------ | ------------------------ | ----------------------------------------------------------------- |
| 400    | `invalid_request`        | Malformed path, query or JSON body, or a value the server rejects |
| 401    | `unauthorized`           | Missing or wrong bearer token                                     |
| 404    | `not_found`              | Unknown route, or an unknown chat id                              |
| 405    | `method_not_allowed`     | HTTP method not served on that path                               |
| 409    | `conflict`               | Valid request that cannot apply (e.g. tags on a task-group chat)  |
| 413    | `payload_too_large`      | Request body over 1 MiB                                           |
| 415    | `unsupported_media_type` | Body is not `application/json` (or is compressed)                 |
| 429    | `too_many_requests`      | More than 8 requests, or more than 8 event streams, at once       |

## 3. Endpoints

### `GET /info`

Availability probe. Answers `{ "apiVersion": 1, "appVersion": "1.31.0" }`.

### `GET /chats`

Query: `limit` (1–200), `cursor` (the previous page's `nextCursor`), `q` (a
search term matched against titles and message content), `tags` (comma
separated; a chat must carry all of them).

```json
{
  "items": [/* ChatSummary[] */],
  "nextCursor": "…or null",
  "hasMore": true
}
```

Only top-level conversations are listed (the same list the app's chat list
shows), newest activity first, pinned ones first.

A `ChatSummary` is the app's own shape:

| Field              | Meaning                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | Chat id                                                                                                                                                    |
| `title`            | Title (empty until the first message generates one)                                                                                                        |
| `participants`     | Employee ids taking part (a normal chat carries `0`, the assistant; a direct chat the employee)                                                            |
| `unread`           | Unread count the user has not opened yet                                                                                                                   |
| `createdAt`        | UNIX seconds                                                                                                                                               |
| `lastAt`           | UNIX seconds of the last real message, or `null`                                                                                                           |
| `lastMessageAt`    | Recency sort key (falls back to `createdAt`)                                                                                                               |
| `preview`          | `{ "kind": "text", "text": "one-line preview" }` of the latest message, or `null` (kind-specific counters may be added, e.g. `questionCount`, `stepsDone`) |
| `tags`             | `string[]` user tags                                                                                                                                       |
| `pinned`, `muted`  | Booleans                                                                                                                                                   |
| `fromChatId`       | `null` for a top-level chat; the parent id for a task-group chat                                                                                           |
| `directEmployeeId` | Employee id when the chat is a 1:1 with that employee, else `null`                                                                                         |
| `source`           | `"wechat"`, `"qq"`, `"telegram"` for a bridged chat, else `null`                                                                                           |
| `projectDir`       | Absolute folder the chat works on, or `null`                                                                                                               |

### `POST /chats`

Body `{ "title"?: string, "participants"?: number[] }`. Both optional: an empty
title is fine (the first message generates one), and `participants` defaults to
`[]` — the assistant is always added. Answers `201` + the created chat.

### `GET /chats/{id}`

`200` + `ChatSummary`, or `404` when the chat does not exist.

### `PATCH /chats/{id}`

Body `{ "title": string }`. Renames the chat; answers `200` + the updated chat.

### `DELETE /chats/{id}`

Permanently deletes the conversation and any task-group chats spawned from it
(its messages, scheduled jobs and pasted attachments go too). Answers
`200` + `{ "deleted": true }`.

### `PUT /chats/{id}/tags`

Body `{ "tags": string[] }` — **replaces** the chat's tags (each tag is trimmed
and deduped; at most 20 tags per chat — more is rejected with `400`). Answers
`200` + the updated `ChatSummary`. `409` when `{id}` is a task-group chat: tags
live on top-level chats only.

### `POST /chats/{id}/tags`

Same body; **adds** the given tags to the existing ones (`200` + `ChatSummary`).
The merged list is cut off at 20 tags.

### `GET /chats/{id}/messages`

Query: `after` (message id — only messages with a larger id; default `0`),
`limit` (1–200, default 100).

```json
{
  "items": [/* Message[] */],
  "hasMore": false,
  "nextCursor": "401 or null"
}
```

Messages come in conversation order, oldest first. Pass `nextCursor` as `after`
to fetch the next page.

A `Message`:

| Field                                      | Meaning                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                       | Message id (monotonic; this is your `after` cursor)                                                                                                                                                                                                                         |
| `chatId`                                   | Owning chat                                                                                                                                                                                                                                                                 |
| `senderEmployeeId`                         | `null` = user, `0` = assistant, other = employee                                                                                                                                                                                                                            |
| `kind`                                     | `"text"` for normal chat; `"ack"` is an app-generated silent receipt (ignore it); other kinds such as `"progress"`, `"ask"`, `"answer"`, `"image"`, `"error"`, `"interrupted"` can appear — show `content` when it is non-empty, and do not assume every row is a chat line |
| `content`                                  | Text content (`""` for some non-text kinds)                                                                                                                                                                                                                                 |
| `createdAt`                                | UNIX seconds                                                                                                                                                                                                                                                                |
| `attachments`                              | Metadata of files attached to the message, or `null`                                                                                                                                                                                                                        |
| `comments`                                 | Annotations the user attached, or `null`                                                                                                                                                                                                                                    |
| `steps`, `imageStatus`, `groupChatId`, `…` | Other app fields — treat as opaque                                                                                                                                                                                                                                          |

### `POST /chats/{id}/messages`

Body `{ "content": string }` (non-empty, text only — the API does not accept
attachments or annotations). Stores the message **as if the user sent it** and
starts the assistant's turn. Answers `201` + the stored user message.

Read §4 before calling this: it spends the user's model quota and starts real
work.

### `GET /events` and `GET /chats/{id}/events`

Server-Sent Events; see §5.

## 4. Sending a message, and getting the assistant's answer

`POST /chats/{id}/messages` does the same thing as the user typing into that
conversation and pressing Enter:

1. the message is stored (the `201` response is that stored row);
2. the assistant's agent turn starts in the background and **spends the user's
   model quota** (it may read files, call tools, delegate to employees, and take
   from a few seconds to several minutes).

The assistant's answer is **not** in the POST response. It arrives later as new
messages in the conversation. Rules for a well-behaved client:

- Never send in a loop, per keystroke, or as an automatic retry on a timeout —
  each POST is another turn and another bill. After a network error the message
  may already be stored: re-read the chat (`GET /chats/{id}/messages?after=…`)
  before sending again.
- Only send when the user asked you to put something into imboss.
- You cannot delete a single message over the API; a wrong message stays in the
  conversation (the user can withdraw it in the app). Check before you send.
- Subscribe to the chat's events **before** sending, so you cannot miss a fast
  reply; alternatively poll `GET /chats/{id}/messages?after=<last id you saw>`.
- The user's own message comes back on the event stream too — dedupe by `id`
  (you already know the POSTed id).
- A turn may emit more than one message: the final answer is typically a
  `kind: "text"` message from `senderEmployeeId: 0`; earlier rows can be
  `progress` cards or others, and a failed run records an `error` row. Wait for
  a text reply from the assistant, with a sensible timeout (minutes, not
  seconds); the turn keeps running in the app after your client gives up.
- A direct chat (`directEmployeeId` set) answers as that employee instead of
  the assistant — the same `senderEmployeeId` rule applies.

## 5. Subscribing to new messages (Server-Sent Events)

Two SSE endpoints:

- `GET /api/v1/events` — every conversation's events;
- `GET /api/v1/chats/{id}/events` — one conversation's events only (`404` if the
  chat does not exist).

Response is `text/event-stream`. Each frame looks like:

```
event: message
data: {"id":401,"chatId":12,"senderEmployeeId":0,"kind":"text","content":"…"}

```

A `: ping` comment frame every 15 seconds keeps the connection alive — ignore
comment lines. The exact frames and their `data`:

| `event`           | `data`                                                                   |
| ----------------- | ------------------------------------------------------------------------ |
| `ready`           | `{ serverTime, apiVersion }` — sent as soon as the stream opens          |
| `message`         | a stored message row (the full `Message`, same shape as `GET /messages`) |
| `message.deleted` | `{ chatId, messageId }` — a message was withdrawn                        |
| `chat.changed`    | `{ chatId, summary }` — title, tags, pin/mute, participants changed      |
| `chat.deleted`    | `{ chatIds }` — those conversations are gone                             |
| `chat.unread`     | `{ chatId, unread }`                                                     |
| `resync`          | `{ reason }` — **this client fell behind; refetch over REST**            |

Things to know:

- **No replay.** Events that happened while you were disconnected are not sent.
  On (re)connect, and whenever a `resync` frame arrives (or your socket queue
  overflowed), refetch the conversation with
  `GET /chats/{id}/messages?after=<last message id you saw>` (and
  `GET /chats/{id}` for the summary). The `ready` frame tells you the stream is
  live — everything after it is new.
- Authentication: send `Authorization: Bearer <token>`. A browser `EventSource`
  cannot set headers, so these two endpoints alone also accept
  `?token=<token>`. Any `fetch` client should use the header instead (a query
  string can end up in logs).
- At most **8 concurrent streams**; more get `429`.
- A stalled reader is told to resync rather than being silently handed an
  incomplete stream.
- Any other client's writes, the assistant's replies, IM-bridged messages and
  the user working in the app all show up here — that is the point of the
  stream.

## 6. Limits and things that are not in the API

- 1 MiB request body; 8 requests in flight at once (`429` beyond that — back off
  and retry); 8 SSE streams.
- Text only: no attachment upload or download, no annotations/comments.
- Conversations only: the API cannot create or edit task-group chats (a
  task-group chat can be read by id, and refuses tags with `409`), cannot
  manage employees, models, skills, scheduled tasks or app settings, and has a
  single all-access token (no scopes).
- No HTTPS: the listener is plain HTTP on loopback. If the user bound it to
  `0.0.0.0`, keep it behind a tunnel or firewall.
- `HEAD` is not served (`405`).
- Deleting a chat is permanent.

## 7. Worked example (Node.js 18+)

`IMBOSS_API` defaults to `http://127.0.0.1:47811`; put the token in
`IMBOSS_TOKEN` (never hard-code it).

```js
const api = process.env.IMBOSS_API ?? "http://127.0.0.1:47811";
const token = process.env.IMBOSS_TOKEN;
const auth = { authorization: `Bearer ${token}` };

async function call(method, path, body) {
  const res = await fetch(`${api}/api/v1${path}`, {
    method,
    headers: {
      ...auth,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      `${method} ${path} -> ${res.status} ${data?.error?.message ?? ""}`,
    );
  }
  return data;
}

// 1. find the conversation, or create one
const { items } = await call("GET", "/chats?limit=50");
const chat =
  items.find((c) => c.title.includes("Weekly report")) ??
  (await call("POST", "/chats", { title: "Weekly report" }));

// 2. subscribe first, so the reply cannot be missed
const events = await fetch(`${api}/api/v1/chats/${chat.id}/events`, {
  headers: auth,
});
if (!events.ok) throw new Error(`events -> ${events.status}`);

// 3. send the request — this starts the assistant's turn (spends quota)
const sent = await call("POST", `/chats/${chat.id}/messages`, {
  content: "Summarise this week's open issues.",
});
const seen = new Set([sent.id]);

// 4. read the stream until the assistant answers in text
const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += value;
  let cut;
  while ((cut = buffer.indexOf("\n\n")) >= 0) {
    const raw = buffer.slice(0, cut);
    buffer = buffer.slice(cut + 2);
    let event = "message";
    let data = "";
    for (const line of raw.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data += line.slice(5).trim();
    }
    if (event === "resync") throw new Error("stream fell behind — refetch");
    if (event !== "message") continue;
    const msg = JSON.parse(data);
    if (seen.has(msg.id)) continue; // our own POSTed message comes back too
    seen.add(msg.id);
    if (msg.senderEmployeeId === 0 && msg.kind === "text" && msg.content) {
      console.log(msg.content);
      process.exit(0);
    }
  }
}
```

For a fire-and-forget write ("record this summary in my inbox"), skip steps 2
and 4: `POST /chats/{id}/messages` and report the stored message id back to the
user.
