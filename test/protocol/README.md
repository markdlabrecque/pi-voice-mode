# Converse protocol fixtures

**Made up, still to be replaced.** These schemas and examples were written by hand in this repository, from the
shapes the plan describes (a `converse.status` event's data is `{ "text" }` of 1 to 80 code points; `GET <base>/converse`
answers `{ "version": 1 }`). They stand in for the files of `protocol/` in
[markdlabrecque/converse](https://github.com/markdlabrecque/converse) (PR #158), which were not at hand. Replace each
with a copy of the file of the same name there:

- `schemas/status.schema.json`, `schemas/discovery.schema.json`
- `examples/status.valid.json`, `examples/status.invalid.json`, `examples/discovery.valid.json`,
  `examples/discovery.invalid.json` (here each is a list of instances)

`schemas/choices.schema.json`, `examples/choices.valid.json` and `examples/choices.invalid.json` are **made up** the
same way, from the ticket's shape (`GET <base>/converse/choices` answers `{ "choices": [{ "id", "name" }], "omitted" }`,
at most 12 choices, each name 1 to 40 code points). They stand in for the files of the same names in
markdlabrecque/converse (PR #145); replace them with copies of those.

`schemas/news.schema.json`, `examples/news.valid.json` and `examples/news.invalid.json` are **made up** the same way,
from the plan's shape (a `converse.news` event's data is `{ "id", "headline", "result", "urgent" }`, the id 1 to 200
code points, the headline 1 to 80, nothing else). The event's name, `GET <base>/converse/events` as server-sent events
and `POST <base>/converse/events/ack` with `{ "id" }` are made up too, as is the optional `source` field
(`"outside"` on items posted to `POST /x/mark.voice/converse/news`, absent on the session's own news). They stand in for the protocol files of
markdlabrecque/converse (PR #143); replace them with copies of those, and follow them where the route shape differs.
