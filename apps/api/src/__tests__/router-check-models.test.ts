import { describe, expect, test } from "bun:test";
import { mapWithConcurrency } from "../scripts/check-models";

describe("check-models probe pool", () => {
  test("never runs more than the limit at once and keeps input order", async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 13 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 4, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Bun.sleep(5 + ((n * 7) % 11));
      inFlight -= 1;
      return n * 2;
    });
    expect(peak).toBe(4);
    expect(results).toEqual(items.map((n) => n * 2));
  });

  test("handles an empty list", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
  });
});
