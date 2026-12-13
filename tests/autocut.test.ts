import { describe, expect, it } from "vitest";
import { autocutDescription, groupList } from "../src/worker/autocut";

describe("auto-cut history entries", () => {
  it("lists groups with runs of three or more as ranges", () => {
    expect(groupList([15, 8, 16, 17, 9, 18, 19, 20, 21, 22, 23])).toBe("8, 9 and 15–23");
    expect(groupList([3])).toBe("3");
    expect(groupList([4, 3])).toBe("3 and 4");
    expect(groupList([1, 2, 3, 7])).toBe("1–3 and 7");
  });
  it("names the cut group and its clusters", () => {
    expect(autocutDescription(2, [2, 3, 4, 5, 6])).toBe("Auto-cut group 2 into 5 groups: 2–6");
    expect(autocutDescription(0, [1])).toBe("Auto-cut group 0 into 1 group: 1");
    expect(autocutDescription(0, [])).toBe("Auto-cut group 0: all noise");
  });
});
