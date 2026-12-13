import { test, expect, type Page } from "@playwright/test";
import { ready } from "./controls";

const tile = (page: Page, n: number) => page.locator(`.cell-tile[data-cell="${n}"]`);

test("quick merge: M merges the group under the pointer; the mode merges every click", async ({
  page,
}) => {
  await page.goto("/?demo=quick");
  await page.getByText("Try it now with simulated data").click();
  await ready(page);
  const prompt = page.getByRole("region", { name: "Quick merge" });
  const box = prompt.getByRole("textbox", { name: "Group to merge into" });
  const history = async () => {
    await page.getByRole("button", { name: "Edit history", exact: true }).click();
    const text = (await page.locator(".history-list").textContent()) ?? "";
    await page.keyboard.press("Escape");
    return text;
  };
  // A quick M over a tile merges its group into 0, with no prompt.
  await tile(page, 3).hover();
  await page.keyboard.press("m");
  await ready(page);
  await expect(prompt).toHaveCount(0);
  expect(await history()).toContain("Quick merge group 3 into 0");
  // The button turns the mode on, aimed at 0; another target merges each click there.
  const button = page.getByRole("button", { name: "Quick merge", exact: true });
  await button.click();
  await expect(box).toHaveValue("0");
  await expect(tile(page, 0)).toHaveClass(/tile-marked/);
  await box.fill("1");
  await tile(page, 4).click();
  await ready(page);
  await tile(page, 5).click();
  await ready(page);
  await expect(prompt).toBeVisible();
  const text = await history();
  expect(text).toContain("Quick merge group 4 into 1");
  expect(text).toContain("Quick merge group 5 into 1");
  // Undo keeps the mode; any other edit ends it.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await ready(page);
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await button.click();
  await expect(box).toHaveValue("1");
  await page.mouse.move(5, 5);
  await page.getByRole("button", { name: "Sort groups by spike count", exact: true }).click();
  await ready(page);
  await expect(prompt).toHaveCount(0);
  // Holding M opens the mode without merging; a quick M away from the tiles does too.
  const before = (await history()).length;
  await tile(page, 2).hover();
  await page.keyboard.down("m");
  await page.waitForTimeout(700);
  await page.keyboard.up("m");
  await expect(prompt).toBeVisible();
  await expect(box).toHaveValue("1");
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  expect((await history()).length).toBe(before);
  await page.mouse.move(5, 5);
  await page.keyboard.press("m");
  await expect(prompt).toBeVisible();
  // Changing tetrode ends it.
  await page.getByRole("button", { name: "demo_box-a tetrode 2", exact: true }).click();
  await ready(page);
  await expect(prompt).toHaveCount(0);
});
