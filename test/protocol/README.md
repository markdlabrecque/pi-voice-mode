# Converse protocol fixtures

`schemas/` holds copies of `protocol/schemas/` in [markdlabrecque/converse](https://github.com/markdlabrecque/converse)
(protocol version 1), taken from the ticket that set them (PVM-13), without `$schema`, `$id` and `title`. `maxBytes`
is the protocol's own keyword: a string's length in UTF-8 bytes, at most. `test/schema.ts` checks the keywords used.

`examples/` holds lists of instances, `*.valid.json` passing their schema and `*.invalid.json` failing it. They were
written by hand in this repository to fit the schemas; they are not taken from Converse traffic.
