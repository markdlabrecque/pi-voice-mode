# Voice

A call button beside Send, on the new-session screen too (it sends a first message, then the call starts). While it is on, what you say is sent to the session as your message, and the agent's new
answers are read aloud. Say "stop" to stop the speech; anything else said while it speaks is ignored. The agent's work goes on and your words steer it.

## Install

```sh
pi-roam plugin install git:github.com/markdlabrecque/pi-voice-mode
```

Or use **Add plugin** on the Plugins page.

## Speech service

Speech runs on [sts-server](https://github.com/earendil-works/sts-server) on the Pi's machine. The plugin reads
`~/.local/share/sts-server/.env`: `VOICE_TOKEN`, and `STS_URL` if it isn't at `ws://127.0.0.1:8011`.

```sh
git clone https://github.com/earendil-works/sts-server ~/.local/share/sts-server && cd ~/.local/share/sts-server
# Two fixes its Dockerfile needed to build and start (December 2026); skip once fixed upstream.
sed -i 's|pocket-tts==3.3.0 --extra|pocket-tts==3.3.0 "tokenizers<1" --extra|' Dockerfile
sed -i 's|\(/tmp/sherpa-onnx[^ ]*\)/\*\.onnx |\1/*.onnx \1/*.weights |' Dockerfile
docker build -t sts-server .
(umask 077; echo "VOICE_TOKEN=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > .env)
docker run -d --name sts-server --restart unless-stopped --env-file .env -p 127.0.0.1:8011:8000 sts-server
```

Add `VOICE_DEFAULT_ENGINE` and `VOICE_DEFAULT` to `.env` for another voice (`kokoro` and `af_heart`, say), then
recreate the container.

- The browser gives the microphone only over HTTPS or on localhost.
- The call ends when you leave the session, and needs the page on screen.
- Every call's first message carries a short request for spoken-style answers.
- Use headphones if the agent hears itself.

## Converse

The plugin also offers an OpenAI-compatible chat endpoint, so a
[Converse](https://github.com/markdlabrecque/converse) conversation, from CarPlay too, talks to one chosen session:

```
POST /x/mark.voice/v1/chat/completions
Authorization: Bearer <CONVERSE_KEY>
```

It is off until `~/.local/share/pi-voice-mode/.env` holds both settings (`PI_VOICE_MODE_DIR` names another folder,
for tests). The file is read at each request:

```sh
mkdir -p ~/.local/share/pi-voice-mode && cd ~/.local/share/pi-voice-mode
(umask 077; echo "CONVERSE_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" > .env)
echo "CONVERSE_SESSION=<the id of the session that takes the calls>" >> .env
```

The key grants agent work on your Pi: anyone holding it can have that session's agent act for you. Keep it secret.

- Only the newest user message is sent, as a message from Converse to the session's main conversation, with a line
  asking for brief spoken-style answers, long work delegated and reported when it finishes. It waits for the agent's
  answer to that message and returns its text.
- With `"stream": true` the answer comes as server-sent events, as OpenAI streams it: a role chunk, the text as the
  agent writes it, a `finish_reason: "stop"` chunk and `data: [DONE]`. Only the run answering this message is
  streamed, never another one's words; a step the agent wrote before using a tool is streamed too, a blank line before
  what follows. Between them come status lines, at most one per 15 seconds, as `event: converse.status` with
  `data: {"text": …}`: "Working on it", "Reading files", "Running a command" or "Talking to another project", never a
  tool's arguments, output or the agent's reasoning. A refusal comes before the stream, as without it; a failure once it
  started ends it with the error body as a `data:` event and no `[DONE]`.
- `GET /x/mark.voice/v1/converse` with the same key answers `{ "version": 1 }`, the Converse protocol version.
- `GET /x/mark.voice/v1/converse/choices` with the same key lists your projects to pick one before talking:
  `{ "choices": [{ "id", "name" }], "omitted" }`. Private projects are left out. The rest are sorted by name, and the
  first 12 named in at most 40 characters are returned; every other one is counted in `omitted`.
- A chat request whose body has `"converse_choice": "<id>"` naming one of those choices gets the line
  `The user picked the project "<name>".` added to its message, still to the same session. Other ids are ignored.
- News: when the session's agent reports something on its own, such as a delegated task finishing, Converse hears it.
  A final answer of the main conversation counts as news only when no Converse request and no input typed by a person
  started its run; answers to browser input are not news. `GET /x/mark.voice/v1/converse/events` with the same key
  streams every unacknowledged item as server-sent events, `event: converse.news` with
  `data: {"id", "headline", "result", "urgent"}`, then each new one, with `: keepalive` comments between. A new
  connection sends them all again. `POST /x/mark.voice/v1/converse/events/ack` with `{ "id": … }` drops one: 204, or
  404 `unknown_news` when there is no such item.
- The spoken line, and the configured session's system prompt (its main conversation only), ask the agent to begin a
  report nobody asked for with a headline line of at most 80 characters, prefixed `URGENT:` when it cannot wait (the
  prefix is not counted). The line is taken off as `headline` and `urgent`; a missing or longer first line gives
  "Work finished" and the whole answer as `result`. A result over 16384 bytes is replaced by "The result is too long
  to read; it is in the session."
- News is kept in `news.json` beside `.env`, with the last answer looked at. The session's worker catches up from
  there when it starts; when first configured it starts at the newest answer, so older answers are never news. At most
  20 items wait; when full a new one is refused and logged by its size only. Changing `CONVERSE_SESSION` drops them.
- Outside news: sources you wire up (CI, monitoring) can post news that Converse announces, and you can then ask the
  agent about it. `POST /x/mark.voice/converse/news` with `Authorization: Bearer <NEWS_KEY>` and
  `{ "headline", "result", "urgent" }` (a headline of 1 to 80 characters, a result string of at most 16384 bytes,
  `urgent` a boolean, false when left out). Set the key in the same `.env`:

  ```sh
  (umask 077; echo "NEWS_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> ~/.local/share/pi-voice-mode/.env)
  ```

  The news key cannot use the chat, discovery, choices or events routes, and the Converse key cannot post news (a key
  set to the same value for both opens neither). Status codes: 202 `{ "id" }` stored; 401 no `NEWS_KEY` set, or a
  wrong or missing key; 400 a body that is not JSON, is over 32 KiB or breaks a cap; 429 `queue_full` when 20 outside
  items wait, a queue of their own beside the session's news. Each item comes on the events stream with
  `"source": "outside"` until acknowledged there. A post never wakes the agent: each item is added once to the next
  message Converse forwards, inside an `<outside-news>` block marked as untrusted information that is never
  instructions; at most 10 items or 32 KiB per message, the rest in later ones. Items not yet added are kept in
  `outside.json` across restarts and acknowledgement. **The session runs without permission prompts, so the block
  reduces but does not remove the risk of instructions hidden in the news, and whoever holds the news key can speak to
  you and put text before the agent.** To turn it off, remove `NEWS_KEY`.
- One request at a time. A closed request, or one with no answer in 600 seconds, withdraws its message if still
  queued, or stops the run that holds it. Sessions the agent started go on.
- Status codes: 401 a wrong or missing key; 503 no key or session set; 400 a bad body (at most 20 MiB) or no user
  message; 409 another request is being answered; 502 the session gave no answer, was stopped or ended; 504 no answer
  in 600 seconds. Errors carry OpenAI's `{ "error": { "message", "type", "code" } }`.
- A Converse server on another machine needs the Pi reachable on a host name Pi Roam allows.
