/* Copyright 2026 Mozilla Foundation
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  awaitPromise,
  closePages,
  dragAndDrop,
  FSI,
  getRect,
  getThumbnailSelector,
  kbDelete,
  kbFocusNext,
  kbModifierDown,
  kbModifierUp,
  loadAndWait,
  PDI,
  showViewsManager,
  waitAndClick,
  waitForBrowserTrip,
  waitForTextToBe,
  waitForTooltipToBe,
} from "./test_utils.mjs";

function waitForThumbnailVisible(page, pageNum) {
  return page.waitForSelector(getThumbnailSelector(pageNum), { visible: true });
}

function waitForCurrentThumbnail(page, pageNumber) {
  return page.waitForSelector(
    `${getThumbnailSelector(pageNumber)}[aria-current="page"]`,
    { visible: true }
  );
}

async function expectCurrentPage(page, browserName, expected) {
  const currentPage = await page.$eval("#pageNumber", el => el.valueAsNumber);
  expect(currentPage).withContext(`In ${browserName}`).toBe(expected);
}

async function waitForMenu(page, buttonSelector, visible = true) {
  return page.waitForFunction(
    (selector, vis) => {
      const button = document.querySelector(selector);
      if (!button) {
        return false;
      }
      return button.getAttribute("aria-expanded") === (vis ? "true" : "false");
    },
    {},
    buttonSelector,
    visible
  );
}

describe("PDF Thumbnail View", () => {
  describe("Works without errors", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", "#viewsManagerToggleButton");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should render thumbnails without errors", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);

          const thumbSelector =
            "#thumbnailsView .thumbnailImageContainer > img";
          await page.waitForSelector(thumbSelector, { visible: true });

          await waitForThumbnailVisible(page, 1);

          await page.waitForSelector(`${thumbSelector}[src^="blob:http:"]`, {
            visible: true,
          });

          await waitForTooltipToBe(
            page,
            getThumbnailSelector(1),
            `Page ${FSI}1${PDI} of ${FSI}14${PDI}`
          );
        })
      );
    });

    it("should have accessible label on resizer", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);

          const ariaLabel = await page.$eval("#viewsManagerResizer", el =>
            el.getAttribute("aria-label")
          );
          expect(ariaLabel)
            .withContext(`In ${browserName}`)
            .toBe("Sidebar resizer");
        })
      );
    });
  });

  describe("The view is scrolled correctly", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", "#viewsManagerToggleButton");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    async function goToPage(page, number) {
      const handle = await page.evaluateHandle(
        num => [
          new Promise(resolve => {
            const container = document.getElementById("viewsManagerContent");
            container.addEventListener("scrollend", resolve, { once: true });
            // eslint-disable-next-line no-undef
            PDFViewerApplication.pdfLinkService.goToPage(num);
          }),
        ],
        number
      );
      return awaitPromise(handle);
    }

    it("should scroll the view", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          for (const pageNum of [14, 1, 13, 2]) {
            await goToPage(page, pageNum);
            await waitForCurrentThumbnail(page, pageNum);
            const thumbSelector = getThumbnailSelector(pageNum);
            await page.waitForSelector(
              `${thumbSelector} > img[src^="blob:http:"]`,
              {
                visible: true,
              }
            );
          }
        })
      );
    });
  });

  describe("The view is accessible with the keyboard", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", "#viewsManagerToggleButton");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should navigate with the keyboard", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);
          await waitForThumbnailVisible(page, 2);
          await waitForThumbnailVisible(page, 3);

          await kbFocusNext(page, "#viewsManagerSelectorButton");
          await kbFocusNext(page, "#viewsManagerStatusActionButton");
          await kbFocusNext(page, `#thumbnailsView ${getThumbnailSelector(1)}`);

          await page.keyboard.press("ArrowDown");
          await page.waitForSelector(
            `#thumbnailsView ${getThumbnailSelector(2)}:focus`,
            { visible: true }
          );

          await page.keyboard.press("ArrowUp");
          await page.waitForSelector(`${getThumbnailSelector(1)}:focus`, {
            visible: true,
          });

          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("ArrowDown");
          await page.waitForSelector(
            `#thumbnailsView ${getThumbnailSelector(3)}:focus`,
            { visible: true }
          );

          await page.keyboard.press("Enter");
          await expectCurrentPage(page, browserName, 3);

          await page.keyboard.press("End");
          await page.waitForSelector(
            `#thumbnailsView ${getThumbnailSelector(14)}:focus`,
            { visible: true }
          );

          await page.keyboard.press("Home");
          await page.waitForSelector(
            `#thumbnailsView ${getThumbnailSelector(1)}:focus`,
            { visible: true }
          );
        })
      );
    });

    it("must navigate when a synthetic click is dispatched on the thumbnail image (bug 2034568)", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 3);

          // Simulate a screen reader (e.g. NVDA) firing a synthetic click on
          // the <img> child rather than the thumbnailImageContainer button.
          await page.evaluate(() => {
            const img = document.querySelector(
              `.thumbnail[page-number="3"] .thumbnailImageContainer img`
            );
            img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          });

          await expectCurrentPage(page, browserName, 3);
        })
      );
    });
  });

  describe("The manage dropdown menu", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        "#viewsManagerToggleButton",
        null,
        null,
        { enableSplitMerge: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    async function enableMenuItems(page) {
      await page.evaluate(() => {
        document
          .querySelectorAll("#viewsManagerStatusActionOptions button")
          .forEach(button => {
            button.disabled = false;
          });
      });
    }

    it("should open with Enter key and remain open", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          await enableMenuItems(page);

          // Focus the manage button
          await kbFocusNext(page, "#viewsManagerStatusActionButton");

          // Press Enter to open the menu
          await page.keyboard.press("Enter");

          await waitForMenu(page, "#viewsManagerStatusActionButton");

          // Verify first menu item can be focused
          await page.waitForSelector("#viewsManagerStatusActionCopy:focus", {
            visible: true,
          });

          // Close menu with Escape
          await page.keyboard.press("Escape");
          await waitForMenu(page, "#viewsManagerStatusActionButton", false);
        })
      );
    });

    it("should open with Space key and remain open", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          await enableMenuItems(page);

          // Focus the manage button
          await kbFocusNext(page, "#viewsManagerStatusActionButton");

          // Press Space to open the menu
          await page.keyboard.press(" ");

          await waitForMenu(page, "#viewsManagerStatusActionButton");

          // Verify first menu item can be focused
          await page.waitForSelector("#viewsManagerStatusActionCopy:focus", {
            visible: true,
          });

          // Navigate menu items with arrow keys
          await page.keyboard.press("ArrowDown");
          await page.waitForSelector("#viewsManagerStatusActionCut:focus", {
            visible: true,
          });

          // Menu should still be open
          await waitForMenu(page, "#viewsManagerStatusActionButton");

          // Close menu with Escape
          await page.keyboard.press("Escape");
          await waitForMenu(page, "#viewsManagerStatusActionButton", false);
        })
      );
    });

    it("must move to the previous item after pressing the End key", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          await enableMenuItems(page);

          await kbFocusNext(page, "#viewsManagerStatusActionButton");
          await page.keyboard.press("Enter");
          await waitForMenu(page, "#viewsManagerStatusActionButton");
          await page.waitForSelector("#viewsManagerStatusActionCopy:focus", {
            visible: true,
          });

          // Move to the second menu item.
          await page.keyboard.press("ArrowDown");
          await page.waitForSelector("#viewsManagerStatusActionCut:focus", {
            visible: true,
          });

          // Jump to the last menu item.
          await page.keyboard.press("End");
          await page.waitForSelector("#viewsManagerStatusActionExport:focus", {
            visible: true,
          });

          // The focus must move relative to the last menu item, and not
          // relative to the item that was focused before pressing End.
          await page.keyboard.press("ArrowUp");
          await page.waitForSelector("#viewsManagerStatusActionDelete:focus", {
            visible: true,
          });
        })
      );
    });

    it("must move to the next item after pressing the Home key", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          await enableMenuItems(page);

          await kbFocusNext(page, "#viewsManagerStatusActionButton");
          await page.keyboard.press("Enter");
          await waitForMenu(page, "#viewsManagerStatusActionButton");
          await page.waitForSelector("#viewsManagerStatusActionCopy:focus", {
            visible: true,
          });

          // Wrap around to the last menu item.
          await page.keyboard.press("ArrowUp");
          await page.waitForSelector("#viewsManagerStatusActionExport:focus", {
            visible: true,
          });

          // Jump to the first menu item.
          await page.keyboard.press("Home");
          await page.waitForSelector("#viewsManagerStatusActionCopy:focus", {
            visible: true,
          });

          // The focus must move relative to the first menu item, and not
          // relative to the item that was focused before pressing Home.
          await page.keyboard.press("ArrowDown");
          await page.waitForSelector("#viewsManagerStatusActionCut:focus", {
            visible: true,
          });
        })
      );
    });
  });

  describe("Checkbox accessibility", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        "#viewsManagerToggleButton",
        null,
        null,
        { enableSplitMerge: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should have a title on the checkbox", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          await waitForTooltipToBe(
            page,
            `.thumbnail[page-number="1"] input[type="checkbox"]`,
            `Select page ${FSI}1${PDI}`
          );
        })
      );
    });
  });

  describe("Menu keyboard navigation with multi-character keys (bug 2016212)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "page_with_number_and_link.pdf",
        "#viewsManagerSelectorButton",
        null,
        null,
        { enableSplitMerge: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must navigate menus with ArrowDown and Tab keys", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          // Focus the views manager selector button
          await page.waitForSelector("#viewsManagerSelectorButton", {
            visible: true,
          });
          await page.focus("#viewsManagerSelectorButton");

          // Open menu with Enter key
          await page.keyboard.press("Enter");

          // Wait for menu to be expanded
          await waitForMenu(page, "#viewsManagerSelectorButton");

          // Check that focus moved to the first menu button (pages)
          await page.waitForSelector("#thumbnailsViewMenu:focus", {
            visible: true,
          });

          // Press ArrowDown to navigate to second item
          await page.keyboard.press("ArrowDown");

          // Should now be on outlines button
          await page.waitForSelector("#outlinesViewMenu:focus", {
            visible: true,
          });

          // Press Tab to move to the manage button (should close views menu)
          await kbFocusNext(page, "#viewsManagerStatusActionButton");

          // Wait for views manager menu to be collapsed
          await waitForMenu(page, "#viewsManagerSelectorButton", false);

          // Open manage menu with Space key
          await page.keyboard.press(" ");

          // Wait for manage menu to be expanded
          await waitForMenu(page, "#viewsManagerStatusActionButton");
        })
      );
    });
  });

  describe("Views manager status visibility (bug 2016656)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "page_with_number_and_link.pdf",
        "#viewsManagerToggleButton",
        null,
        null,
        { enableSplitMerge: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should show the manage button in thumbnail view and hide it in outline view", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          // The status bar (Select pages + Manage button) must be visible in
          // thumbnail view.
          await page.waitForSelector("#viewsManagerStatus", { visible: true });

          // Switch to outline view.
          await page.click("#viewsManagerSelectorButton");
          await page.waitForSelector("#outlinesViewMenu", { visible: true });
          await page.click("#outlinesViewMenu");
          await page.waitForSelector("#outlinesView", { visible: true });

          // The status bar must no longer be visible in outline view.
          await page.waitForSelector("#viewsManagerStatus", { hidden: true });
        })
      );
    });
  });

  describe("Checkbox keyboard navigation", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        "#viewsManagerToggleButton",
        null,
        null,
        { enableSplitMerge: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should focus checkboxes with Tab key", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);

          // Focus the first thumbnail button
          await kbFocusNext(page, getThumbnailSelector(1));

          // Verify we're on the first thumbnail
          await page.waitForSelector(`${getThumbnailSelector(1)}:focus`, {
            visible: true,
          });

          // Tab to checkbox
          await kbFocusNext(
            page,
            `.thumbnail[page-number="1"] input[type="checkbox"]`
          );
        })
      );
    });

    it("should navigate checkboxes with arrow keys", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);
          await waitForThumbnailVisible(page, 1);
          await waitForThumbnailVisible(page, 2);

          // Navigate to first checkbox
          await kbFocusNext(
            page,
            `.thumbnail[page-number="1"] input[type="checkbox"]`
          );

          // Verify first checkbox is focused
          await page.waitForSelector(
            `.thumbnail[page-number="1"] input[type="checkbox"]:focus`,
            { visible: true }
          );

          // Navigate to next checkbox with ArrowDown
          await page.keyboard.press("ArrowDown");
          await page.waitForSelector(
            `.thumbnail[page-number="2"] input[type="checkbox"]:focus`,
            { visible: true }
          );

          // Navigate back with ArrowUp
          await page.keyboard.press("ArrowUp");
          await page.waitForSelector(
            `.thumbnail[page-number="1"] input[type="checkbox"]:focus`,
            { visible: true }
          );
        })
      );
    });
  });

  describe("Page selection", () => {
    const viewSelector = "#viewsManagerContent";
    const gridSelector = "#thumbnailsView";
    const thumbnailsSelector = `${gridSelector} > .thumbnail`;
    const rectangleSelector = `${gridSelector} > .selectionRectangle`;
    const undoSelector = "#viewsManagerStatusUndo";
    let pages;

    async function openThumbnails(filename) {
      pages = await loadAndWait(
        filename,
        "#viewsManagerToggleButton",
        null,
        null,
        { enableSplitMerge: true },
        { width: 1000, height: 800 }
      );
      await Promise.all(pages.map(([, page]) => showViewsManager(page)));
    }

    afterEach(() => closePages(pages));

    function forEachBrowser(test) {
      return Promise.all(
        pages.map(([browserName, page]) => test(page, browserName))
      );
    }

    function checkboxSelector(pageNumber) {
      return `${thumbnailsSelector}[page-number="${pageNumber}"] > input`;
    }

    function getPageNumbers(page, selector = thumbnailsSelector) {
      return page.$$eval(selector, thumbnails =>
        thumbnails.map(thumb => Number(thumb.getAttribute("page-number")))
      );
    }

    async function expectCheckedPages(page, browserName, expected) {
      const checked = await getPageNumbers(
        page,
        `${thumbnailsSelector}:has(> input:checked)`
      );
      expect(checked).withContext(`In ${browserName}`).toEqual(expected);
    }

    function waitForSelectedCount(page, count) {
      return waitForTextToBe(
        page,
        "#viewsManagerStatusActionLabel",
        `${FSI}${count}${PDI} selected`
      );
    }

    async function deleteSelectedPages(page) {
      await kbDelete(page);
      await page.waitForSelector(undoSelector, { visible: true });
    }

    async function deleteFirstPage(page) {
      await waitAndClick(page, checkboxSelector(1));
      await deleteSelectedPages(page);
    }

    async function moveToThumbnail(page, pageNumber) {
      const { x, y, width, height } = await getRect(
        page,
        getThumbnailSelector(pageNumber)
      );
      await page.mouse.move(x + width / 2, y + height / 2);
      await waitForBrowserTrip(page);
    }

    async function startRectangle(page, x, y, toPage) {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await moveToThumbnail(page, toPage);
    }

    async function dragFromBesideThumbnail(page, fromPage, toPage) {
      const grid = await getRect(page, gridSelector);
      const thumb = await getRect(
        page,
        `${thumbnailsSelector}[page-number="${fromPage}"]`
      );
      await startRectangle(
        page,
        (grid.x + thumb.x) / 2,
        thumb.y + thumb.height / 2,
        toPage
      );
    }

    describe("Selection rectangle with scrollable thumbnails", () => {
      beforeEach(() => openThumbnails("tracemonkey.pdf"));

      it("should check the pages under the rectangle", () =>
        forEachBrowser(async (page, browserName) => {
          await dragFromBesideThumbnail(page, 1, 3);
          await page.waitForSelector(rectangleSelector, { visible: true });
          await expectCheckedPages(page, browserName, [1, 2, 3]);

          await page.mouse.up();
          await page.waitForSelector(rectangleSelector, { hidden: true });
          await waitForSelectedCount(page, 3);
          await expectCheckedPages(page, browserName, [1, 2, 3]);
        }));

      it("should replace the selection on the next drag", () =>
        forEachBrowser(async (page, browserName) => {
          await dragFromBesideThumbnail(page, 1, 2);
          await page.mouse.up();

          await dragFromBesideThumbnail(page, 2, 3);
          await page.mouse.up();
          await expectCheckedPages(page, browserName, [2, 3]);
        }));

      it("should toggle pages as the rectangle grows and shrinks with the modifier key", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(2));
          await kbModifierDown(page);
          await dragFromBesideThumbnail(page, 3, 1);
          await expectCheckedPages(page, browserName, [1, 3]);

          await moveToThumbnail(page, 2);
          await page.mouse.up();
          await kbModifierUp(page);
          await expectCheckedPages(page, browserName, [3]);
        }));

      it("should add the pages under the rectangle with Shift", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(1));
          await page.keyboard.down("Shift");
          await dragFromBesideThumbnail(page, 2, 3);
          await page.mouse.up();
          await page.keyboard.up("Shift");
          await expectCheckedPages(page, browserName, [1, 2, 3]);
        }));

      it("should keep the rectangle within the width of the view", () =>
        forEachBrowser(async (page, browserName) => {
          // Exercise the same drag with fractional layout coordinates.
          await page.$eval(viewSelector, el => {
            el.style.width = "calc(100% - 0.4px)";
          });
          await dragFromBesideThumbnail(page, 1, 2);
          const view = await getRect(page, viewSelector);
          const thumb = await getRect(page, getThumbnailSelector(2));
          await page.mouse.move(
            view.x + view.width + 50,
            thumb.y + thumb.height / 2
          );
          await waitForBrowserTrip(page);
          // Firefox scrolls on the next move once the rectangle overflows.
          await page.mouse.move(
            view.x + view.width + 150,
            thumb.y + thumb.height / 2
          );
          await waitForBrowserTrip(page);

          const { scrollLeft, overflow } = await page.$eval(
            viewSelector,
            el => ({
              scrollLeft: el.scrollLeft,
              overflow: el.scrollWidth - el.clientWidth,
            })
          );
          await page.mouse.up();
          expect(scrollLeft).withContext(`In ${browserName}`).toEqual(0);
          expect(overflow).withContext(`In ${browserName}`).toEqual(0);
        }));

      it("should restore the selection on Escape", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(1));
          await dragFromBesideThumbnail(page, 2, 3);
          await expectCheckedPages(page, browserName, [2, 3]);

          await page.keyboard.press("Escape");
          await page.waitForSelector(rectangleSelector, { hidden: true });
          await page.mouse.up();
          await expectCheckedPages(page, browserName, [1]);
        }));

      it("should keep selecting pages while the pointer scrolls the view", () =>
        forEachBrowser(async (page, browserName) => {
          const pageNumbers = await getPageNumbers(page);
          await dragFromBesideThumbnail(page, 1, 2);
          const view = await getRect(page, viewSelector);
          const thumb = await getRect(page, getThumbnailSelector(2));
          await page.mouse.move(
            thumb.x + thumb.width / 2,
            view.y + view.height - 1
          );
          await page.waitForSelector(
            `${checkboxSelector(pageNumbers.at(-1))}:checked`
          );
          await page.mouse.up();
          await expectCheckedPages(page, browserName, pageNumbers);
        }));

      it("should keep the pending undo when the selection is cancelled", () =>
        forEachBrowser(async (page, browserName) => {
          const pageNumbers = await getPageNumbers(page);
          await deleteFirstPage(page);
          await dragFromBesideThumbnail(page, 1, 2);

          await page.keyboard.press("Escape");
          await page.mouse.up();
          await expectCheckedPages(page, browserName, []);
          await waitAndClick(page, "#viewsManagerStatusUndoButton");
          expect(await getPageNumbers(page))
            .withContext(`In ${browserName}`)
            .toEqual(pageNumbers);
        }));

      it("should dismiss the pending undo when the selection is committed", () =>
        forEachBrowser(async (page, browserName) => {
          await deleteFirstPage(page);
          await dragFromBesideThumbnail(page, 1, 2);
          await page.waitForSelector(undoSelector, { visible: true });

          await page.mouse.up();
          await page.waitForSelector(undoSelector, { hidden: true });
          await waitForSelectedCount(page, 2);
          await expectCheckedPages(page, browserName, [1, 2]);
        }));
    });

    describe("Selection rectangle from below the thumbnails", () => {
      beforeEach(() => openThumbnails("two_pages.pdf"));

      it("should allow keyboard shortcuts after selecting from below the thumbnails", () =>
        forEachBrowser(async (page, browserName) => {
          await dragAndDrop(page, "#viewsManagerResizer", [[270, 0]]);
          const first = await getRect(page, getThumbnailSelector(1));
          const second = await getRect(page, getThumbnailSelector(2));
          expect(second.x)
            .withContext(`In ${browserName}, the pages should be side by side`)
            .toBeGreaterThan(first.x + first.width);

          const grid = await getRect(page, gridSelector);
          const view = await getRect(page, viewSelector);
          await startRectangle(
            page,
            second.x + second.width / 4,
            (grid.y + grid.height + view.y + view.height) / 2,
            2
          );
          await page.mouse.up();
          await expectCheckedPages(page, browserName, [2]);

          await deleteSelectedPages(page);
          expect(await getPageNumbers(page))
            .withContext(`In ${browserName}`)
            .toEqual([1]);
        }));
    });

    describe("Range selection with Shift", () => {
      beforeEach(() => openThumbnails("tracemonkey.pdf"));

      async function shiftClick(page, selector) {
        await page.keyboard.down("Shift");
        await waitAndClick(page, selector);
        await page.keyboard.up("Shift");
      }

      async function clickThumbnail(page, pageNumber) {
        await waitAndClick(page, getThumbnailSelector(pageNumber));
        await waitForCurrentThumbnail(page, pageNumber);
      }

      it("should start the first range at the highlighted thumbnail", () =>
        forEachBrowser(async (page, browserName) => {
          await shiftClick(page, getThumbnailSelector(4));
          await expectCheckedPages(page, browserName, [1, 2, 3, 4]);
          await expectCurrentPage(page, browserName, 1);
        }));

      it("should toggle the range from the last clicked checkbox", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(3));
          await shiftClick(page, checkboxSelector(1));
          await waitForSelectedCount(page, 3);
          await expectCheckedPages(page, browserName, [1, 2, 3]);

          await shiftClick(page, checkboxSelector(2));
          await expectCheckedPages(page, browserName, [3]);
        }));

      it("should toggle the range from the last clicked thumbnail", () =>
        forEachBrowser(async (page, browserName) => {
          await clickThumbnail(page, 2);
          await expectCheckedPages(page, browserName, []);

          await shiftClick(page, getThumbnailSelector(4));
          await waitForSelectedCount(page, 3);
          await expectCheckedPages(page, browserName, [2, 3, 4]);

          await shiftClick(page, getThumbnailSelector(3));
          await waitForSelectedCount(page, 1);
          await expectCheckedPages(page, browserName, [2]);

          await expectCurrentPage(page, browserName, 2);
        }));

      it("should start the range at the new current page after navigating", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(2));
          await page.evaluate(() => {
            window.PDFViewerApplication.page = 4;
          });
          await waitForCurrentThumbnail(page, 4);

          await shiftClick(page, getThumbnailSelector(6));
          await expectCheckedPages(page, browserName, [2, 4, 5, 6]);
        }));

      it("should use the same anchor for the checkboxes and the thumbnails", () =>
        forEachBrowser(async (page, browserName) => {
          await waitAndClick(page, checkboxSelector(2));
          await shiftClick(page, getThumbnailSelector(4));
          await expectCheckedPages(page, browserName, [2, 3, 4]);

          // Clicking the current thumbnail also moves the anchor.
          await clickThumbnail(page, 1);
          await shiftClick(page, checkboxSelector(3));
          await expectCheckedPages(page, browserName, [4]);
        }));

      it("should toggle ranges with Shift+Enter and Shift+Space", () =>
        forEachBrowser(async (page, browserName) => {
          await page.focus(checkboxSelector(2));
          await page.keyboard.press(" ");
          await page.keyboard.down("Shift");
          await page.focus(checkboxSelector(4));
          await page.keyboard.press(" ");
          await expectCheckedPages(page, browserName, [2, 3, 4]);

          await page.focus(getThumbnailSelector(3));
          await page.keyboard.press("Enter");
          await expectCheckedPages(page, browserName, [2]);

          await page.focus(getThumbnailSelector(1));
          await page.keyboard.press(" ");
          await page.keyboard.up("Shift");
          await expectCheckedPages(page, browserName, [1, 2, 3]);
        }));

      it("should use the current page as the anchor after reorganizing pages", () =>
        forEachBrowser(async (page, browserName) => {
          await clickThumbnail(page, 3);
          await deleteFirstPage(page);
          await waitForCurrentThumbnail(page, 2);

          await shiftClick(page, checkboxSelector(4));
          await page.waitForSelector(undoSelector, { hidden: true });
          await expectCheckedPages(page, browserName, [2, 3, 4]);
        }));
    });
  });
});
