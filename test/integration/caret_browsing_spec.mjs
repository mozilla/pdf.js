/* Copyright 2021 Mozilla Foundation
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
  getRect,
  setCaretAt,
  waitForSelectionChange,
  withPages,
  withStructTree,
} from "./test_utils.mjs";

async function extendSelection(page, key, expected, count = 1) {
  await page.keyboard.down("Shift");
  for (let i = 0; i < count; i++) {
    await page.keyboard.press(key);
  }
  await page.keyboard.up("Shift");
  await waitForSelectionChange(page, expected);
}

describe("Caret browsing", () => {
  it("moves the caret into a tagged paragraph from a heading", async () => {
    await withStructTree("structure_simple.pdf", async (browserName, page) => {
      await setCaretAt(page, 1, "Heading 1", 0);
      await extendSelection(page, "ArrowDown", "Heading 1\n");
    });
  });

  it("extends and shrinks the selection across lines", async () => {
    await withPages(
      "tracemonkey.pdf",
      ".textLayer .endOfContent",
      async (name, page) => {
        const rect = await getRect(
          page,
          '.page[data-page-number="1"] > .textLayer > span'
        );
        await page.mouse.click(rect.x + 1, rect.y + rect.height / 2, {
          count: 2,
        });
        const firstLine =
          "Trace-based Just-in-Time Type Specialization for Dynamic\n";
        await extendSelection(page, "ArrowRight", "Trace-based", 6);
        await extendSelection(page, "ArrowDown", firstLine);
        await extendSelection(
          page,
          "ArrowDown",
          firstLine + "Languages\nAndreas Gal∗+, Brendan Eich∗, "
        );
        await extendSelection(page, "ArrowUp", firstLine);
        await extendSelection(page, "ArrowUp", "Trace-based Just-in-Tim");
      }
    );
  });
});
