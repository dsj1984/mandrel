# ADR 20260802-4938-schema-compilers: A schema is compiled by code, or declares in-file why not

**Status:** Accepted
**Date:** 2026-08-02
**Surface:** `scripts/check-schema-references.js`

### Context

`friction-event.schema.json` outlived the Epic #4406 cutover that superseded
it. Nothing compiled it, but it parsed and sat where enforced contracts live,
so readers took it for one — an `/audit-documentation` lens graded a High
finding against it, and that reached an acceptance criterion before a
delivering worker overruled it. Existence plus valid syntax passed for
authority at every layer.

### Decision

A schema under `.agents/schemas/` must be compiled by some code path;
`check-schema-references.js` gates it, resolving a literal basename, a `$ref`,
or a computed-path directory whose stem is the runtime key — comments
stripped, since counting a docblock would let the gate certify itself. One
kept deliberately says so in a root `x-mandrel-uncompiled` block naming the
`runtimeGate` that really enforces the shape: in the document, not a side-car
allowlist, because the failure was a reader trusting the document.

### Consequences

`friction-event.schema.json` is deleted, its shape surviving in the
data-dictionary archive. The first run found a second case,
`model-attribution.schema.json`, now declared in-file. The gate asks "is
anything compiling this?", never "is what compiles it faithful to it?".
