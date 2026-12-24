# Voidwire Msg brief

A six-page, plain-language explanation of how Voidwire Msg works, for readers who know nothing about blockchains. It follows the Armature brief's layout and its worked example, a gate network five players own together.

Everything it states comes from [the spec](../spec/voidwire-msg-spec.md), its ADRs and [docs/user-experiences.md](../docs/user-experiences.md). When one of them changes a fact the brief states, change the brief in the same pull request. Its last section names what isn't built yet, from [crates/server/README.md](../crates/server/README.md), so update it when a gap closes.

Build it with [Typst](https://typst.app) (`brew install typst`):

```sh
cd brief
typst compile --root . main.typ dist/voidwire-msg-brief.pdf   # or: typst watch --root . main.typ
```

The build fails if the brief runs past six pages (`max-pages` in `main.typ`). The published copy is `public/papers/voidwire-msg-brief.pdf` in dynamic-config-registry, served at https://public.trinary.exchange/files/papers/voidwire-msg-brief.pdf.
