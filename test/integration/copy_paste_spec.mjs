/* Copyright 2023 Mozilla Foundation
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
  copy,
  createPromise,
  getTextLayerSelection,
  kbSelectAll,
  withPages,
  withStructTree,
} from "./test_utils.mjs";

async function copyAll(page) {
  const clipboard = await createPromise(page, resolve => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: resolve },
    });
  });
  await kbSelectAll(page);
  await page.waitForFunction(() => {
    const selection = document.getSelection();
    const hiddenCopyElement = document.getElementById("hiddenCopyElement");
    return selection.containsNode(hiddenCopyElement);
  });
  await copy(page);
  return awaitPromise(clipboard);
}

describe("Copy and paste", () => {
  it("copies all text in the same order as the tagged text layer", async () => {
    await withStructTree(
      "annotation-button-widget.pdf",
      async (browserName, page) => {
        const selected = await getTextLayerSelection(page);
        const copied = await copyAll(page);
        // The text layer uses spaces of different widths for positioning.
        expect(copied.replaceAll(/\s+/g, " "))
          .withContext(browserName)
          .toEqual(selected.replaceAll(/\s+/g, " "));
      }
    );
  });

  it("copies text from all pages", async () => {
    await withPages(
      "tracemonkey.pdf",
      ".textLayer .endOfContent",
      async (browserName, page) => {
        const text = await copyAll(page);
        for (const excerpt of [
          "Dynamic languages such as JavaScript",
          "This section provides an overview of our system",
          "are represented by function calls. This makes the LIR used by",
          "When compiling loops, we consult the oracle before",
          "Nested Trace Tree Formation",
          "An important detail is that the call to the inner trace",
          "When trace recording is completed, nanojit",
          "SpiderMonkey, like many VMs, needs to preempt the user program",
          "Using similar computations, we find that trace recording takes",
          "specialization algorithm. We also described our trace compiler",
          "dynamic optimization system. In Proceedings of the ACM SIGPLAN",
        ]) {
          expect(text).withContext(browserName).toContain(excerpt);
        }
      },
      { zoom: 100 }
    );
  });

  it("expands ligatures when copying text", async () => {
    await withPages(
      "copy_paste_ligatures.pdf",
      ".textLayer .endOfContent",
      async (browserName, page) => {
        expect(await copyAll(page))
          .withContext(browserName)
          .toEqual("abcdeffffiflffifflſtstghijklmno");
      },
      { zoom: 100 }
    );
  });
});
