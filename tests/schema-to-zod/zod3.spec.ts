import { describe, vi } from "vitest";
import { conversionCases } from "./cases";

// The package gets its peer `zod` (Zod 4) in this repository: give it Zod 3 here, as a game still on Zod 3 would.
vi.mock("../../packages/schema-to-zod/node_modules/zod", async () => await import("zod3"));

describe("schema-to-zod with Zod 3", () => conversionCases(3));
