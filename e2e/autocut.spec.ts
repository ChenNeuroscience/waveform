import { test, expect, type Page } from "@playwright/test";
import { ready } from "./controls";

const tile = (page: Page, n: number) => page.locator(`.cell-tile[data-cell="${n}"]`);
const cutPrompt = (page: Page) => page.getByRole("region", { name: "Auto-cut", exact: true });

test("auto-cut grows a lone group's cut as a draft, kept as one undoable edit", async ({
  page,
}) => {
  test.setTimeout(120000);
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
  const prompt = cutPrompt(page);
  // X away from any tile acts as the button: the lone group is cut without asking.
  // Esc discards the cut, leaving the tetrode uncut and showing no error.
  await page.mouse.move(5, 5);
  await page.keyboard.press("x");
  await expect(page.getByRole("region", { name: "Auto-cut group" })).toHaveCount(0);
  await expect(prompt).toContainText("group 0");
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await ready(page);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(tiles).toHaveCount(before);
  // The button starts a cut and X stops it, as a draft.
  await button.click();
  await expect(prompt).toContainText("Auto-cutting group 0", { timeout: 60000 });
  await page.keyboard.press("x");
  await expect(prompt).toContainText(/Auto-cut (of group 0|found nothing)/, { timeout: 60000 });
  // Continue grows it until no split pays; Enter keeps it.
  const more = prompt.getByRole("button", { name: "Continue [X]" });
  if (await more.isVisible()) {
    await more.click();
  }
  await expect(prompt).toContainText("no further split pays", { timeout: 60000 });
  await page.keyboard.press("Enter");
  await expect(prompt).toHaveCount(0);
  await ready(page, 60000);
  expect(await tiles.count()).toBeGreaterThan(3);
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
  test.setTimeout(180000);
  await page.goto("/?demo=quick");
  await page.getByText("Try it now with simulated data").click();
  await ready(page);
  const button = page.getByRole("button", { name: "Auto-cut", exact: true });
  const picker = page.getByRole("region", { name: "Auto-cut group" });
  const prompt = cutPrompt(page);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  // Runs the cut to its end, checks other groups fade meanwhile, accepts it and undoes it.
  const cutAndUndo = async () => {
    await expect(prompt).toContainText("no further split pays", { timeout: 60000 });
    // The rest of the app fades, as for a split.
    await expect(page.locator(".splitting")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(prompt).toHaveCount(0);
    await ready(page, 60000);
    await expect(undo).toBeEnabled();
    await undo.click();
    await ready(page);
    await expect(undo).toBeDisabled();
    // The cut scrolled the wall to its new groups; go back to the top.
    await page.locator(".tile-wall").evaluate((wall) => (wall.scrollTop = 0));
  };
  // Tetrode 1 is cut, so the button asks which group.
  await button.click();
  await expect(picker).toContainText("Auto-cut one group");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(prompt).toHaveCount(0);
  // A typed number must name a group with spikes.
  await button.click();
  const box = picker.getByRole("textbox", { name: "Group to auto-cut" });
  await box.fill("-1");
  await box.press("Enter");
  await expect(picker.getByRole("alert")).toContainText("Enter a group number");
  // Group 0 is tetrode 1's largest.
  await box.fill("0");
  await box.press("Enter");
  await expect(picker).toHaveCount(0);
  await cutAndUndo();
  // Clicking a tile picks its group.
  await button.click();
  await tile(page, 0).click();
  await cutAndUndo();
  // X cuts the group under the pointer; once cut, the tile under the still pointer is
  // hovered without it moving.
  await tile(page, 0).hover();
  await page.keyboard.press("x");
  await expect(prompt).toContainText("no further split pays", { timeout: 60000 });
  await page.keyboard.press("Enter");
  await ready(page, 60000);
  await expect(page.locator(".tile-hover-glow")).toBeVisible();
  await undo.click();
  await ready(page);
  await page.locator(".tile-wall").evaluate((wall) => (wall.scrollTop = 0));
  // A group too small to cut says so in the same prompt, which Esc closes.
  const small = await page.locator(".cell-tile").evaluateAll((tiles) =>
    tiles
      .map((t) => ({
        cell: (t as HTMLElement).dataset.cell!,
        n: Number(/([\d,]+)\s*n spikes/.exec(t.textContent ?? "")?.[1].replace(/,/g, "") ?? NaN),
      }))
      .find(({ n }) => n > 0 && n < 200),
  );
  expect(small).toBeTruthy();
  await button.click();
  await box.fill(small!.cell);
  await box.press("Enter");
  await expect(prompt).toContainText("auto-cut needs at least 200");
  await expect(prompt.getByRole("button", { name: "Close [Esc]" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  // X away from any tile asks which group.
  await page.mouse.move(5, 5);
  await page.keyboard.press("x");
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
});
