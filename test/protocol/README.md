# Converse protocol fixtures

**Made up, still to be replaced.** These schemas and examples were written by hand in this repository, from the
shapes the plan describes (a `converse.status` event's data is `{ "text" }` of 1 to 80 code points; `GET <base>/converse`
answers `{ "version": 1 }`). They stand in for the files of `protocol/` in
[markdlabrecque/converse](https://github.com/markdlabrecque/converse) (PR #158), which were not at hand. Replace each
with a copy of the file of the same name there:

- `schemas/status.schema.json`, `schemas/discovery.schema.json`
- `examples/status.valid.json`, `examples/status.invalid.json`, `examples/discovery.valid.json`,
  `examples/discovery.invalid.json` (here each is a list of instances)
