---
"@signe/room": minor
"@signe/sync": patch
---

Fix the `npm audit` warnings of RSamaium/signe#57:

- `@signe/sync`: `fflate` goes from the exact version `0.8.2` to `^0.8.4` ([GHSA-px8p-9vwx-vf98](https://github.com/advisories/GHSA-px8p-9vwx-vf98)).
- `@signe/room`: `zod` goes from `^3.23.8` to `^4.6.7`, as the 3.x line has no fix for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

`@Action` and `@Request` now take a `BodyValidationSchema`: any object with a `safeParse` method. A Zod 3 schema and a Zod 4 schema both work, so a game keeps the Zod version it uses.
