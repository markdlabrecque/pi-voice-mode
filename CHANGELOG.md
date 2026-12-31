# Changelog

## [Unreleased]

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
