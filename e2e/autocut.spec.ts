import { test, expect, type Page } from "@playwright/test";
import { ready } from "./controls";

const tile = (page: Page, n: number) => page.locator(`.cell-tile[data-cell="${n}"]`);

test("auto-cut cuts a lone group straight away, as one undoable edit", async ({ page }) => {
  await page.goto("/?demo=quick");
  await page.getByText("Try it now with simulated data").click();
  await ready(page);
  // The demo's last tetrode is uncut: every spike is in group 0.
  await page.getByRole("button", { name: "demo_box-a tetrode 8", exact: true }).click();
  await ready(page);
  const button = page.getByRole("button", { name: "Auto-cut", exact: true });
  await expect(button).toBeEnabled();
  const tiles = page.locator(".cell-tile");
  const before = await tiles.count();
  const dialog = page.getByRole("dialog", { name: "Auto-cut" });
  // Cancelling leaves the tetrode uncut and shows no error. X away from any tile acts
  // as the button: the lone group is cut without asking.
  await page.mouse.move(5, 5);
  await page.keyboard.press("x");
  await expect(page.getByRole("region", { name: "Auto-cut group" })).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await ready(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(tiles).toHaveCount(before);
  // A full run reports its stages as it goes.
  await button.click();
  await expect(dialog.getByRole("list", { name: "Finished stages" })).toContainText("k-means");
  await expect(dialog).toHaveCount(0, { timeout: 60000 });
  await ready(page, 60000);
  expect(await tiles.count()).toBeGreaterThan(3);
  await expect(page.locator(".desktop-notice")).toHaveText(
    /^Auto-cut group 0 into \d+ groups: 1–\d+$/,
  );
  await page.getByRole("button", { name: "Edit history", exact: true }).click();
  await expect(page.locator(".history-list")).toContainText(
    /Auto-cut group 0 into \d+ groups: 1–\d+/,
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await ready(page);
  await expect(tiles).toHaveCount(before);
});

test("with several groups, auto-cut waits for a group: picked, typed or under X", async ({
  page,
}) => {
  await page.goto("/?demo=quick");
  await page.getByText("Try it now with simulated data").click();
  await ready(page);
  const button = page.getByRole("button", { name: "Auto-cut", exact: true });
  const prompt = page.getByRole("region", { name: "Auto-cut group" });
  const dialog = page.getByRole("dialog", { name: "Auto-cut" });
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  // Tetrode 1's groups are small, so a run may finish before it could be cancelled:
  // check the cut happened, then undo it.
  const cutAndUndo = async () => {
    await ready(page, 60000);
    await expect(dialog).toHaveCount(0, { timeout: 60000 });
    await expect(undo).toBeEnabled();
    await undo.click();
    await ready(page);
    await expect(undo).toBeDisabled();
    // The cut scrolled the wall to its new groups; go back to the top.
    await page.locator(".tile-wall").evaluate((wall) => (wall.scrollTop = 0));
  };
  // Tetrode 1 is cut, so the button asks which group.
  await button.click();
  await expect(prompt).toContainText("Auto-cut one group");
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  // A typed number must name a group with spikes.
  await button.click();
  const box = prompt.getByRole("textbox", { name: "Group to auto-cut" });
  await box.fill("-1");
  await box.press("Enter");
  await expect(prompt.getByRole("alert")).toContainText("Enter a group number");
  // Group 0 is tetrode 1's largest; groups under 200 spikes aren't cut.
  await box.fill("0");
  await box.press("Enter");
  await expect(prompt).toHaveCount(0);
  await cutAndUndo();
  // Clicking a tile picks its group.
  await button.click();
  await tile(page, 0).click();
  await cutAndUndo();
  // X cuts the group under the pointer.
  await tile(page, 0).hover();
  await page.keyboard.press("x");
  // Once cut, the tile under the still pointer is hovered without it moving.
  await ready(page, 60000);
  await expect(dialog).toHaveCount(0, { timeout: 60000 });
  await expect(page.locator(".tile-hover-glow")).toBeVisible();
  await cutAndUndo();
  // X away from any tile asks which group.
  await page.mouse.move(5, 5);
  await page.keyboard.press("x");
  await expect(prompt).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
});
