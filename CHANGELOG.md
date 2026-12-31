# Changelog

## [Unreleased]

- Converse: outside news. `POST /x/mark.voice/converse/news` with the bearer `NEWS_KEY` queues up to 20 items,
  streamed on the events stream with `source: "outside"` and added once, as untrusted information, to the next
  forwarded message. A post never wakes the agent.
- Converse: news. Unprompted final answers of the configured session's main conversation are kept in `news.json`
  and streamed by `GET /x/mark.voice/v1/converse/events` until acknowledged with
  `POST /x/mark.voice/v1/converse/events/ack`. The spoken line and that session's system prompt ask for a headline
  line on such reports.
- Converse: `GET /x/mark.voice/v1/converse/choices` lists up to 12 projects that are not Private, and a chat
  request's `converse_choice` adds the line `The user picked the project "<name>".` to its message.
- Converse: with `stream: true` the answer is streamed as it is written, with short `converse.status` lines (at most
  one per 15 s) on what the agent does; `GET /x/mark.voice/v1/converse` answers the protocol version.
- An OpenAI-compatible chat endpoint for Converse (`POST /x/mark.voice/v1/chat/completions`), guarded by a key, that
  talks to one chosen session.
- Only "stop" (alone or in up to three words) stops the speech. Anything else said while it speaks is ignored.

## [0.2.0]

- A call can be started from the new-session screen.

## [0.1.1]

- Says why the microphone did not start.

## [0.1.0]

- Voice calls in a session.
