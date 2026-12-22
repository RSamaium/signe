import { expect, test } from "vitest";
import { jsonSchemaToZod, jsonSchemaToZodSchema } from "../../packages/schema-to-zod/src";

/** The same cases run with Zod 3 (`zod`) and with Zod 4 (`zod4` in place of `zod`). */
export function conversionCases(major: 3 | 4) {
    test(`builds schemas of Zod ${major}`, () => {
        // Zod 4 schemas carry `_zod`, Zod 3 schemas do not
        expect("_zod" in (jsonSchemaToZodSchema({ type: "string" }) as object)).toBe(major === 4);
    });

    const ok = (schema: any, value: unknown) => jsonSchemaToZodSchema(schema).safeParse(value).success;

    test("types, string and number constraints", () => {
        const schema = {
            type: "object",
            required: ["name", "level"],
            properties: {
                name: { type: "string", minLength: 2, maxLength: 5 },
                level: { type: "integer", minimum: 1, maximum: 99 },
                ratio: { type: "number" },
                alive: { type: "boolean" },
                tags: { type: "array", items: { type: "string" } },
            },
        };
        expect(ok(schema, { name: "Ann", level: 3, tags: ["a"] })).toBe(true);
        expect(ok(schema, { name: "A", level: 3 })).toBe(false);
        expect(ok(schema, { name: "Ann", level: 100 })).toBe(false);
        expect(ok(schema, { name: "Ann", level: 1.5 })).toBe(false);
        expect(ok(schema, { name: "Ann" })).toBe(false);
        expect(ok(schema, { name: "Ann", level: 3, tags: [1] })).toBe(false);
    });

    test("formats", () => {
        const formats: Array<[string, string, string]> = [
            ["ipv4", "192.168.1.10", "300.1.1.1"],
            ["ipv6", "2001:db8::1", "2001:db8::zz"],
            ["email", "hero@example.com", "hero"],
            ["uri", "https://example.com/a", "not a url"],
            ["uuid", "123e4567-e89b-42d3-a456-426614174000", "123"],
            ["date", "2026-12-15", "15/12/2026"],
            ["date-time", "2026-12-15T10:00:00Z", "2026-12-15"],
            ["color", "#ff0000", "red"],
        ];
        for (const [format, valid, invalid] of formats) {
            const schema = { type: "string", format };
            expect(ok(schema, valid), `${format} accepts ${valid}`).toBe(true);
            expect(ok(schema, invalid), `${format} rejects ${invalid}`).toBe(false);
        }
        expect(ok({ type: "number", format: "percent" }, 50)).toBe(true);
        expect(ok({ type: "number", format: "percent" }, 150)).toBe(false);
    });

    test("enum and pattern", () => {
        const schema = {
            type: "object",
            properties: {
                mode: { type: "string", enum: ["easy", "hard"] },
                code: { type: "string", pattern: "^[A-Z]{3}$" },
            },
        };
        expect(ok(schema, { mode: "easy", code: "ABC" })).toBe(true);
        expect(ok(schema, { mode: "other" })).toBe(false);
        expect(ok(schema, { code: "abc" })).toBe(false);
    });

    test("anyOf and not", () => {
        const anyOf = { anyOf: [{ type: "string" }, { type: "number" }] };
        expect(ok(anyOf, "a")).toBe(true);
        expect(ok(anyOf, 1)).toBe(true);
        expect(ok(anyOf, true)).toBe(false);

        const not = { not: { type: "string" } };
        expect(ok(not, 1)).toBe(true);
        expect(ok(not, "a")).toBe(false);
    });

    test("allOf and if/then/else", () => {
        const schema = {
            type: "object",
            properties: { kind: { type: "string" }, power: { type: "number" } },
            if: { properties: { kind: { const: "magic" } }, required: ["kind"] },
            then: { required: ["power"] },
        };
        expect(ok(schema, { kind: "magic", power: 3 })).toBe(true);
        expect(ok(schema, { kind: "magic" })).toBe(false);
        expect(ok(schema, { kind: "sword" })).toBe(true);

        const allOf = [
            { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
            { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
        ];
        expect(ok(allOf, { a: "x", b: 1 })).toBe(true);
        expect(ok(allOf, { a: "x" })).toBe(false);
    });

    test("dependentRequired", () => {
        const schema = {
            type: "object",
            properties: { card: { type: "string" }, cvc: { type: "string" } },
            dependentRequired: { card: ["cvc"] },
        };
        expect(ok(schema, { card: "x", cvc: "1" })).toBe(true);
        expect(ok(schema, { card: "x" })).toBe(false);
        expect(ok(schema, {})).toBe(true);
    });

    test("jsonSchemaToZod returns a shape", () => {
        const shape = jsonSchemaToZod({
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" }, note: { type: "string" } },
        });
        expect(Object.keys(shape)).toEqual(["id", "note"]);
        expect(shape.id.safeParse("x").success).toBe(true);
        expect(shape.id.safeParse(undefined).success).toBe(false);
        expect(shape.note.safeParse(undefined).success).toBe(true);
    });
}
