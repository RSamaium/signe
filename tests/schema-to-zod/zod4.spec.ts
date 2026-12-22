import { describe } from "vitest";
import { conversionCases } from "./cases";

// The package's own peer `zod` in this repository is Zod 4.
describe("schema-to-zod with Zod 4", () => conversionCases(4));
