# Changelog

## [Unreleased]

- Converse: a request queued behind a run that is stopped or fails is dropped and answered 502 `unanswered` at once,
  instead of waiting 600 seconds while every other request is refused as busy.
- Converse: news, acknowledgement and choices follow Converse protocol version 1. Each news item has
  `"source": "agent"` and an id `<session>:<entry>` (was `<session>/<entry>`); it is acknowledged with
  `POST /x/mark.voice/v1/converse/events/{id}/ack` and an empty body, always 204, and the old `events/ack` route is
  removed; a choice is `{ "id", "label" }`, `label` replacing `name`.
- Converse: news. Unprompted final answers of the configured session's main conversation are kept in `news.json`
  and streamed by `GET /x/mark.voice/v1/converse/events` until acknowledged with
  `POST /x/mark.voice/v1/converse/events/{id}/ack`. The spoken line and that session's system prompt ask for a headline
  line on such reports.
- Converse: `GET /x/mark.voice/v1/converse/choices` lists up to 12 projects that are not Private as `{ "id", "label" }`, and a chat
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
