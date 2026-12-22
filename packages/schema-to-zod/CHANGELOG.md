# @signe/schema-to-zod

## 3.2.0

### Minor Changes

- 5953f4f: Fix the `npm audit` warnings of RSamaium/signe#57:

  - `@signe/sync`: `fflate` goes from the exact version `0.8.2` to `^0.8.4` ([GHSA-px8p-9vwx-vf98](https://github.com/advisories/GHSA-px8p-9vwx-vf98)).
  - `@signe/room`: `zod` goes from `^3.23.8` to `^4.6.7`, as the 3.x line has no fix for [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

  `@Action` and `@Request` now take a `BodyValidationSchema`: any object with a `safeParse` method. A Zod 3 schema and a Zod 4 schema both work, so a game keeps the Zod version it uses. The `details` of a 400 response for an invalid body (`@Request`, and the `World` room's own requests) keep the Zod 3 shape `{ name, issues }`: a Zod 4 error alone would serialize without its `issues`.

  `@signe/schema-to-zod` declares `zod` as a peer dependency (`^3.23.8 || ^4.0.0`): it imported it without declaring it. It now works with Zod 4 too: the `ipv4` and `ipv6` formats threw `z.string(...).ip is not a function` under Zod 4, and now use `z.ipv4()` / `z.ipv6()` there.

## 3.0.0

### Major Changes

- Release the Signe 3.0 package line.

## 2.10.0

### Minor Changes

- Reset the package line to the 2.9.0 runtime baseline for the 2.10 release.

## 2.9.2

### Patch Changes

- e9907e0: Harden public package usage with clearer package metadata, reliable typechecking, safer sync client listener removal, stronger room request routing, and aligned load behavior for typed collections.
