/* Copyright 2022 Mozilla Foundation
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
  clearEditors,
  closePages,
  countStorageEntries,
  createPromise,
  dragAndDrop,
  getAnnotationSelector,
  getEditors,
  getEditorSelector,
  getFirstSerialized,
  getRect,
  getSerialized,
  isCanvasMonochrome,
  kbRedo,
  kbSave,
  kbUndo,
  loadAndWait,
  moveEditor,
  pinch,
  scrollIntoView,
  selectEditor,
  selectEditors,
  switchToEditor,
  unselectEditor,
  waitForAnnotationModeChanged,
  waitForBrowserTrip,
  waitForNoElement,
  waitForPointerUp,
  waitForSelectedEditor,
  waitForSerialized,
  waitForStorageEntries,
  waitForTextToBe,
  waitForTimeout,
} from "./test_utils.mjs";
import { AnnotationEditorType } from "../../src/shared/util.js";

const selectAll = selectEditors.bind(null, "ink");

const clearAll = clearEditors.bind(null, "ink");

const commit = async page => {
  await page.keyboard.press("Escape");
  await page.waitForSelector(".inkEditor.selectedEditor.draggable.disabled");
};

const switchToInk = switchToEditor.bind(null, "Ink");

const drawLine = async (page, x0, y0, x1, y1) => {
  const clickHandle = await waitForPointerUp(page);
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  await page.mouse.move(x1, y1);
  await page.mouse.up();
  await awaitPromise(clickHandle);
};

// Tokenize generated SVG paths, ignoring whitespace.
const getPathTokens = d => d.match(/[a-z]|-?[\d.]+/gi);

// Extract endpoints and control points from the generated M/L/C/Z paths.
const getPathPoints = d => {
  const numbers = d.match(/-?[\d.]+/g).map(Number);
  const points = [];
  for (let i = 0; i < numbers.length; i += 2) {
    points.push([numbers[i], numbers[i + 1]]);
  }
  return points;
};

// Draw an editor large enough to have room for two fingers on it, and leave it
// selected since that's what makes it resizable with a touchscreen.
const drawAndSelectEditor = async page => {
  await switchToInk(page);
  const { x, y, width, height } = await getRect(page, ".annotationEditorLayer");
  await drawLine(
    page,
    x + 0.15 * width,
    y + 0.1 * height,
    x + 0.75 * width,
    y + 0.35 * height
  );
  await commit(page);

  return {
    layer: { x, y, width, height },
    editor: await getRect(page, getEditorSelector(0)),
  };
};

describe("Zoom out with ink near a page edge", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait(
      "empty.pdf",
      ".annotationEditorLayer",
      100,
      null,
      null,
      { width: 1000, height: 900 }
    );
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must keep the stroke at the same PDF coordinates", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const { x, y } = await getRect(page, ".annotationEditorLayer");
        await drawLine(page, x + 8, y + 60, x + 100, y + 90);
        await commit(page);

        const getPoints = () =>
          page.evaluate(() => {
            const { map } =
              window.PDFViewerApplication.pdfDocument.annotationStorage
                .serializable;
            const [drawing] = map.values();
            return Array.from(drawing.paths.points[0]);
          });
        const before = await getPoints();
        await page.evaluate(() => {
          window.PDFViewerApplication.pdfViewer.currentScale /= 4;
        });
        const after = await getPoints();

        expect(after.length).withContext(browserName).toEqual(before.length);
        for (let i = 0; i < before.length; i++) {
          expect(after[i]).withContext(browserName).toBeCloseTo(before[i], 3);
        }
      })
    );
  });
});

describe("Ink Editor", () => {
  describe("Basic operations", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must draw, undo a deletion and check that the editors are not selected", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");
          for (let i = 0; i < 3; i++) {
            const x = rect.x + 100 + i * 100;
            const y = rect.y + 100 + i * 100;
            await drawLine(page, x, y, x + 50, y + 50);
            await commit(page);
          }
          await waitForTextToBe(page, "#viewer-alert", "Drawing added");

          await clearAll(page);

          await kbUndo(page);
          await waitForStorageEntries(page, 3);

          expect(await getEditors(page, "selected"))
            .withContext(`In ${browserName}`)
            .toEqual([]);
        })
      );
    });

    it("must draw, undo/redo and check that the editor don't move", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const rectBefore = await getRect(page, ".canvasWrapper .draw");

          for (let i = 0; i < 30; i++) {
            await kbUndo(page);
            await waitForStorageEntries(page, 0);
            await kbRedo(page);
            await waitForStorageEntries(page, 1);
          }

          const rectAfter = await getRect(page, ".canvasWrapper .draw");

          expect(Math.round(rectBefore.x))
            .withContext(`In ${browserName}`)
            .toEqual(Math.round(rectAfter.x));

          expect(Math.round(rectBefore.y))
            .withContext(`In ${browserName}`)
            .toEqual(Math.round(rectAfter.y));
        })
      );
    });

    it("must draw and move with the keyboard", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 100;
          const y = rect.y + 100;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const editorSelector = getEditorSelector(0);
          await page.waitForSelector(editorSelector);
          const rectBefore = (await getSerialized(page, s => s.rect))[0];

          const N = 20;
          await moveEditor(page, editorSelector, N, () =>
            page.keyboard.press("ArrowDown")
          );
          const rectAfter = (await getSerialized(page, s => s.rect))[0];

          expect(Math.abs(rectBefore[0] - rectAfter[0]))
            .withContext(`In ${browserName}`)
            .toBeLessThan(1e-2);
          expect(Math.abs(rectBefore[1] - N - rectAfter[1]))
            .withContext(`In ${browserName}`)
            .toBeLessThan(1e-2);
          expect(Math.abs(rectBefore[2] - rectAfter[2]))
            .withContext(`In ${browserName}`)
            .toBeLessThan(1e-2);
          expect(Math.abs(rectBefore[3] - N - rectAfter[3]))
            .withContext(`In ${browserName}`)
            .toBeLessThan(1e-2);
        })
      );
    });
  });

  describe("Rotating the pages with a zoom depending on their size", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".annotationEditorLayer",
        "page-fit"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    const rotate = async (page, delta, rotation) => {
      await page.evaluate(angle => {
        window.PDFViewerApplication.rotatePages(angle);
      }, delta);
      await page.waitForSelector(
        `.annotationEditorLayer[data-main-rotation='${rotation}']`
      );
      await waitForBrowserTrip(page);
    };

    // The position of the editor in the unrotated frame of its layer, as
    // fractions of the width and of the height of the layer.
    const getRectInLayer = async (page, rotation) => {
      const layer = await getRect(page, ".annotationEditorLayer");
      const editor = await getRect(page, getEditorSelector(0));
      const centerX = (editor.x + editor.width / 2 - layer.x) / layer.width;
      const centerY = (editor.y + editor.height / 2 - layer.y) / layer.height;
      const width = editor.width / layer.width;
      const height = editor.height / layer.height;
      switch (rotation) {
        case 90:
          return { x: centerY, y: 1 - centerX, width: height, height: width };
        case 180:
          return { x: 1 - centerX, y: 1 - centerY, width, height };
        case 270:
          return { x: 1 - centerY, y: centerX, width: height, height: width };
        default:
          return { x: centerX, y: centerY, width, height };
      }
    };

    it("must keep the drawing in place while the pages are rotated", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const { x, y } = await getRect(page, ".annotationEditorLayer");
          await drawLine(page, x + 100, y + 100, x + 250, y + 200);
          await commit(page);

          const before = await getRectInLayer(page, 0);

          for (const rotation of [90, 180, 270, 0]) {
            await rotate(page, 90, rotation);

            const after = await getRectInLayer(page, rotation);
            for (const key of ["x", "y", "width", "height"]) {
              expect(Math.abs(after[key] - before[key]))
                .withContext(
                  `In ${browserName}, with a rotation of ${rotation}, for ${key}`
                )
                .toBeLessThan(0.005);
            }
          }
        })
      );
    });

    it("must keep a drawing in progress in place after rotating the pages", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const { x, y } = await getRect(page, ".annotationEditorLayer");
          await drawLine(page, x + 100, y + 100, x + 250, y + 200);

          // The drawing session isn't finished: the drawing must be committed
          // before the rotation, otherwise its points would be interpreted in
          // the wrong coordinate system.
          await rotate(page, 90, 90);
          await rotate(page, -90, 0);
          await page.waitForSelector(getEditorSelector(0));

          const layer = await getRect(page, ".annotationEditorLayer");
          const editor = await getRect(page, getEditorSelector(0));
          const tolerance = 20;
          expect(Math.abs(editor.x - layer.x - 100))
            .withContext(`In ${browserName}`)
            .toBeLessThan(tolerance);
          expect(Math.abs(editor.y - layer.y - 100))
            .withContext(`In ${browserName}`)
            .toBeLessThan(tolerance);
          expect(Math.abs(editor.x + editor.width - layer.x - 250))
            .withContext(`In ${browserName}`)
            .toBeLessThan(tolerance);
          expect(Math.abs(editor.y + editor.height - layer.y - 200))
            .withContext(`In ${browserName}`)
            .toBeLessThan(tolerance);
        })
      );
    });
  });

  describe("with a rotated pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue16278.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must draw something", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          await selectAll(page);

          expect(await getEditors(page, "selected"))
            .withContext(`In ${browserName}`)
            .toEqual([0]);
        })
      );
    });
  });

  describe("Invisible layers must be disabled", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the editor layer is disabled", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const oneToFourteen = Array.from(new Array(13).keys(), n => n + 2);
          for (const pageNumber of oneToFourteen) {
            await scrollIntoView(
              page,
              `.page[data-page-number = "${pageNumber}"]`
            );
          }

          await switchToInk(page, /* disable */ true);

          const fourteenToOne = Array.from(new Array(13).keys(), n => 13 - n);
          for (const pageNumber of fourteenToOne) {
            await scrollIntoView(
              page,
              `.page[data-page-number = "${pageNumber}"]`
            );
          }

          await page.waitForSelector(
            `.page[data-page-number = "1"] .annotationEditorLayer.disabled:not(.inkEditing)`
          );
        })
      );
    });
  });

  describe("Ink editor must be committed when blurred", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the ink editor is committed", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);

          await page.mouse.click(rect.x - 10, rect.y + 10);
          await page.waitForSelector(`${getEditorSelector(0)}.disabled`);
        })
      );
    });
  });

  describe("Undo a draw", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that a draw can be undone", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const editorSelector = getEditorSelector(0);
          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);

          await kbUndo(page);
          await waitForSerialized(page, 1);
          await page.waitForSelector(editorSelector);
        })
      );
    });
  });

  describe("Delete a draw and undo it on another page", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that a draw can be undone", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const editorSelector = getEditorSelector(0);
          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);

          const twoToFourteen = Array.from(new Array(13).keys(), n => n + 2);
          for (const pageNumber of twoToFourteen) {
            const pageSelector = `.page[data-page-number = "${pageNumber}"]`;
            await scrollIntoView(page, pageSelector);
          }

          await kbUndo(page);
          await waitForSerialized(page, 1);

          const thirteenToOne = Array.from(new Array(13).keys(), n => 13 - n);
          for (const pageNumber of thirteenToOne) {
            const pageSelector = `.page[data-page-number = "${pageNumber}"]`;
            await scrollIntoView(page, pageSelector);
          }

          await page.waitForSelector(editorSelector);
        })
      );
    });
  });

  describe("Delete a draw, scroll and undo it", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that a draw can be undone", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const editorSelector = getEditorSelector(0);
          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);

          const twoToOne = Array.from(new Array(13).keys(), n => n + 2).concat(
            Array.from(new Array(13).keys(), n => 13 - n)
          );
          for (const pageNumber of twoToOne) {
            const pageSelector = `.page[data-page-number = "${pageNumber}"]`;
            await scrollIntoView(page, pageSelector);
          }

          await kbUndo(page);
          await waitForSerialized(page, 1);
          await page.waitForSelector(editorSelector);
        })
      );
    });
  });

  describe("Draw several times in the same editor", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that we can draw several times on the same canvas", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);
          const rect = await getRect(page, ".annotationEditorLayer");

          let x = rect.x + 10;
          const y = rect.y + 10;
          for (let i = 0; i < 5; i++) {
            await drawLine(page, x, y, x + 50, y + 50);
            x += 70;
          }
          await commit(page);

          await page.waitForSelector(getEditorSelector(0));
        })
      );
    });
  });

  describe("Drawing must unselect all", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that when we start to draw then the editors are unselected", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);
          const rect = await getRect(page, ".annotationEditorLayer");

          let xStart = rect.x + 10;
          const yStart = rect.y + 10;
          for (let i = 0; i < 2; i++) {
            const clickHandle = await waitForPointerUp(page);
            await page.mouse.move(xStart, yStart);
            await page.mouse.down();
            if (i === 1) {
              expect(await getEditors(page, "selected"))
                .withContext(`In ${browserName}`)
                .toEqual([]);
            }
            await page.mouse.move(xStart + 50, yStart + 50);
            await page.mouse.up();
            await awaitPromise(clickHandle);
            await commit(page);
            xStart += 70;
          }
        })
      );
    });
  });

  describe("Selected editor must be updated even if the page has been destroyed", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the color has been changed", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const drawSelector = `.page[data-page-number = "1"] .canvasWrapper .draw`;
          await page.waitForSelector(drawSelector, { visible: true });
          let color = await page.evaluate(sel => {
            const el = document.querySelector(sel);
            return el.getAttribute("stroke");
          }, drawSelector);
          expect(color).toEqual("#000000");

          const oneToFourteen = Array.from(new Array(13).keys(), n => n + 2);
          for (const pageNumber of oneToFourteen) {
            await scrollIntoView(
              page,
              `.page[data-page-number = "${pageNumber}"]`
            );
          }

          const red = "#ff0000";
          await page.evaluate(value => {
            window.PDFViewerApplication.eventBus.dispatch(
              "switchannotationeditorparams",
              {
                source: null,
                type: window.pdfjsLib.AnnotationEditorParamsType.INK_COLOR,
                value,
              }
            );
          }, red);

          const fourteenToOne = Array.from(new Array(13).keys(), n => 13 - n);
          for (const pageNumber of fourteenToOne) {
            await scrollIntoView(
              page,
              `.page[data-page-number = "${pageNumber}"]`
            );
          }
          await page.waitForSelector(drawSelector, { visible: true });
          color = await page.evaluate(sel => {
            const el = document.querySelector(sel);
            return el.getAttribute("stroke");
          }, drawSelector);
          expect(color).toEqual(red);
        })
      );
    });
  });

  describe("Can delete the drawing in progress and undo the deletion", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the deletion has been undid", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);

          const drawSelector = `.canvasWrapper svg.draw path[d]:not([d=""])`;
          await page.waitForSelector(drawSelector);

          await page.keyboard.press("Backspace");

          const editorSelector = getEditorSelector(0);
          await waitForNoElement(page, drawSelector);
          await waitForNoElement(page, editorSelector);

          await kbUndo(page);
          await page.waitForSelector(editorSelector, { visible: true });
          await page.waitForSelector(drawSelector);
        })
      );
    });
  });

  describe("Annotation mustn't take focus if it isn't visible", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the focus isn't taken", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);

          await page.evaluate(() => {
            window.focusedIds = [];
            window.focusCallback = e => {
              window.focusedIds.push(e.target.id);
            };
            window.addEventListener("focusin", window.focusCallback);
          });

          const oneToFourteen = Array.from(new Array(13).keys(), n => n + 2);
          for (const pageNumber of oneToFourteen) {
            await scrollIntoView(
              page,
              `.page[data-page-number = "${pageNumber}"]`
            );
          }

          const ids = await page.evaluate(() => {
            const { focusedIds, focusCallback } = window;
            window.removeEventListener("focusin", focusCallback);
            delete window.focusCallback;
            delete window.focusedIds;
            return focusedIds;
          });

          expect(ids).withContext(`In ${browserName}`).toEqual([]);
        })
      );
    });
  });

  describe("Ink (update existing)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("inks.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must update an existing annotation", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationsRect = await page.evaluate(() => {
            let xm = Infinity,
              xM = -Infinity,
              ym = Infinity,
              yM = -Infinity;
            for (const el of document.querySelectorAll(
              "section.inkAnnotation"
            )) {
              const { x, y, width, height } = el.getBoundingClientRect();
              xm = Math.min(xm, x);
              xM = Math.max(xM, x + width);
              ym = Math.min(ym, y);
              yM = Math.max(yM, y + height);
            }
            return { x: xm, y: ym, width: xM - xm, height: yM - ym };
          });

          await switchToInk(page);

          // The page has been re-rendered but with no ink annotations.
          let isWhite = await isCanvasMonochrome(
            page,
            1,
            annotationsRect,
            0xffffffff
          );
          expect(isWhite).withContext(`In ${browserName}`).toBeTrue();

          let editorIds = await getEditors(page, "ink");
          expect(editorIds.length).withContext(`In ${browserName}`).toEqual(15);

          const pdfjsA = getEditorSelector(0);
          const editorRect = await getRect(page, pdfjsA);
          await selectEditor(page, pdfjsA);

          const red = "#ff0000";
          await page.evaluate(value => {
            window.PDFViewerApplication.eventBus.dispatch(
              "switchannotationeditorparams",
              {
                source: null,
                type: window.pdfjsLib.AnnotationEditorParamsType.INK_COLOR,
                value,
              }
            );
          }, red);

          const serialized = await getSerialized(page);
          expect(serialized.length).withContext(`In ${browserName}`).toEqual(1);
          expect(serialized[0].color).toEqual([255, 0, 0]);

          // Disable editing mode.
          await switchToInk(page, /* disable = */ true);

          // We want to check that the editor is displayed but not the original
          // canvas.
          editorIds = await getEditors(page, "ink");
          expect(editorIds.length).withContext(`In ${browserName}`).toEqual(1);

          isWhite = await isCanvasMonochrome(page, 1, editorRect, 0xffffffff);
          expect(isWhite).withContext(`In ${browserName}`).toBeTrue();

          // Check we've now a svg with a red stroke.
          await page.waitForSelector("svg[stroke = '#ff0000']", {
            visible: true,
          });

          // Re-enable editing mode.
          await switchToInk(page);
          await page.focus(".annotationEditorLayer");

          await kbUndo(page);
          await waitForSerialized(page, 0);

          editorIds = await getEditors(page, "ink");
          expect(editorIds.length).withContext(`In ${browserName}`).toEqual(15);

          // Undo again.
          await kbUndo(page);
          // Nothing should happen, it's why we can't wait for something
          // specific!
          // eslint-disable-next-line no-restricted-syntax
          await waitForTimeout(200);

          // We check that the editor hasn't been removed.
          editorIds = await getEditors(page, "ink");
          expect(editorIds.length).withContext(`In ${browserName}`).toEqual(15);
        })
      );
    });
  });

  describe("Ink (move existing)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("inks.pdf", getAnnotationSelector("277R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must move an annotation", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const modeChangedHandle = await waitForAnnotationModeChanged(page);
          const inkRect = await getRect(page, getAnnotationSelector("277R"));
          await page.mouse.click(
            inkRect.x + inkRect.width / 2,
            inkRect.y + inkRect.height / 2,
            { count: 2 }
          );
          await awaitPromise(modeChangedHandle);
          const edgeB = getEditorSelector(10);
          await waitForSelectedEditor(page, edgeB);

          const editorIds = await getEditors(page, "ink");
          expect(editorIds.length).withContext(`In ${browserName}`).toEqual(15);

          // All the current annotations should be serialized as null objects
          // because they haven't been edited yet.
          const serialized = await getSerialized(page);
          expect(serialized).withContext(`In ${browserName}`).toEqual([]);

          // Select the annotation we want to move.
          await selectEditor(page, edgeB);

          await dragAndDrop(page, edgeB, [[100, 100]]);
          await waitForSerialized(page, 1);
        })
      );
    });
  });

  describe("Undo deletion popup has the expected behaviour", () => {
    let pages;
    const editorSelector = getEditorSelector(0);

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that deleting a drawing can be undone using the undo button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");
          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);
          await page.waitForSelector("#editorUndoBar", { visible: true });

          await page.waitForSelector("#editorUndoBarUndoButton", {
            visible: true,
          });
          await page.click("#editorUndoBarUndoButton");
          await waitForSerialized(page, 1);
          await page.waitForSelector(editorSelector);
        })
      );
    });

    it("must check that the undo deletion popup displays the correct message", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");
          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);
          await waitForTextToBe(
            page,
            "#editorUndoBarMessage",
            "Drawing removed"
          );
        })
      );
    });

    it("must check that the popup disappears when a new drawing is created", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");
          const x = rect.x + 300;
          const y = rect.y + 300;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          await page.waitForSelector(editorSelector);
          await waitForSerialized(page, 1);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 0);
          await page.waitForSelector("#editorUndoBar", { visible: true });

          const newRect = await getRect(page, ".annotationEditorLayer");
          const newX = newRect.x + 300;
          const newY = newRect.y + 300;
          await drawLine(page, newX, newY, newX + 50, newY + 50);
          await commit(page);

          await page.waitForSelector(getEditorSelector(1));
          await waitForSerialized(page, 1);
          await page.waitForSelector("#editorUndoBar", { hidden: true });
        })
      );
    });
  });

  describe("Ink must update its stroke width when not the current active layer", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the stroke width has been updated after zooming", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          const rect = await getRect(page, ".annotationEditorLayer");

          const x = rect.x + 20;
          const y = rect.y + 20;
          await drawLine(page, x, y, x + 50, y + 50);

          const svgSelector = ".canvasWrapper svg.draw";
          const strokeWidth = await page.$eval(svgSelector, el =>
            parseFloat(el.getAttribute("stroke-width"))
          );

          await scrollIntoView(page, `.page[data-page-number = "2"]`);

          const rectPageTwo = await getRect(
            page,
            `.page[data-page-number = "2"] .annotationEditorLayer`
          );
          const originX = rectPageTwo.x + rectPageTwo.width / 2;
          const originY = rectPageTwo.y + rectPageTwo.height / 2;
          await page.evaluate(
            origin => {
              window.PDFViewerApplication.pdfViewer.increaseScale({
                scaleFactor: 1.5,
                origin,
              });
            },
            [originX, originY]
          );

          const newStrokeWidth = await page.$eval(svgSelector, el =>
            parseFloat(el.getAttribute("stroke-width"))
          );

          expect(newStrokeWidth)
            .withContext(`In ${browserName}`)
            .not.toEqual(strokeWidth);
        })
      );
    });
  });

  describe("Draw annotations on several page, move one of them and delete it", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".annotationEditorLayer",
        10
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the first annotation is correctly associated with its SVG", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await switchToInk(page);

          for (let i = 0; i < 2; i++) {
            const pageSelector = `.page[data-page-number = "${i + 1}"]`;
            const rect = await getRect(
              page,
              `${pageSelector} .annotationEditorLayer`
            );
            const x = rect.x + 10;
            const y = rect.y + 10;
            await drawLine(page, x, y, x + 10, y + 10);
            await commit(page);
          }

          const pageOneSelector = `.page[data-page-number = "1"]`;
          const initialRect = await getRect(page, `${pageOneSelector} svg`);

          let editorSelector = getEditorSelector(1);
          await waitForSelectedEditor(page, editorSelector);
          // Cross onto the first page on the only pointer move.
          await dragAndDrop(page, editorSelector, [[0, -30]]);
          await waitForSerialized(page, 2);
          const pageIndices = await getSerialized(page, data => data.pageIndex);
          expect(pageIndices).withContext(browserName).toEqual([0, 0]);

          await page.waitForSelector(`${editorSelector} button.deleteButton`);
          await page.click(`${editorSelector} button.deleteButton`);
          await waitForSerialized(page, 1);
          await page.waitForSelector("#editorUndoBar", { visible: true });

          await page.waitForSelector("#editorUndoBarUndoButton", {
            visible: true,
          });
          await page.click("#editorUndoBarUndoButton");
          await page.waitForSelector("#editorUndoBar", { hidden: true });

          editorSelector = getEditorSelector(0);
          await selectEditor(page, editorSelector);

          await dragAndDrop(page, editorSelector, [[30, 30]], /* steps = */ 10);
          const finalRect = await getRect(page, `${pageOneSelector} svg`);

          expect(initialRect)
            .withContext(`In ${browserName}`)
            .not.toEqual(finalRect);
        })
      );
    });
  });

  describe("Page position should remain unchanged after drawing", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the page position remains the same after drawing", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pageInitialPosition = await getRect(
            page,
            ".page[data-page-number='1']"
          );

          await switchToInk(page);

          const editorLayerRect = await getRect(page, ".annotationEditorLayer");

          const x = editorLayerRect.x + 100;
          const y = editorLayerRect.y + 100;
          await drawLine(page, x, y, x + 50, y + 50);
          await commit(page);

          const pageFinalPosition = await getRect(
            page,
            ".page[data-page-number='1']"
          );

          expect(pageInitialPosition.x)
            .withContext(`In ${browserName}`)
            .toEqual(pageFinalPosition.x);

          expect(pageInitialPosition.y)
            .withContext(`In ${browserName}`)
            .toEqual(pageFinalPosition.y);
        })
      );
    });
  });
});

describe("The drawn line must reach the pointer", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the line ends at the pointer while drawing", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");
        const x = Math.round(rect.x + 50);
        const y = Math.round(rect.y + rect.height / 2);
        const clickHandle = await waitForPointerUp(page);
        await page.mouse.move(x, y);
        await page.mouse.down();

        // Once at least three points are accepted, each smoothed segment ends
        // halfway between the two latest ones. Without the transient tip, the
        // displayed path would end at that midpoint rather than at the pointer.
        for (const deltaX of [20, 60, 120, 200]) {
          await page.mouse.move(x + deltaX, y);
          const d = await page.$eval(
            `.canvasWrapper svg.draw path[d]:not([d=""])`,
            el => el.getAttribute("d")
          );
          // Ink path coordinates are normalized to a "0 0 10000 10000"
          // viewBox.
          const numbers = d
            .trim()
            .split(/[^0-9.-]+/)
            .filter(Boolean);
          const lastX = (numbers.at(-2) / 10000) * rect.width;
          expect(Math.abs(lastX - deltaX - 50))
            .withContext(`In ${browserName}, at ${deltaX}, with "${d}"`)
            .toBeLessThan(1);
        }

        await page.mouse.up();
        await awaitPromise(clickHandle);

        // Once the line is done, the transient tip segment must be gone.
        const d = await page.$eval(
          `.canvasWrapper svg.draw path[d]:not([d=""])`,
          el => el.getAttribute("d")
        );
        expect(/L\s*[\d.-]+\s+[\d.-]+\s*$/.test(d))
          .withContext(`In ${browserName}, with "${d}"`)
          .toBeFalse();
      })
    );
  });

  it("must update the path when the drawing session is cancelled", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");
        const x = Math.round(rect.x + 50);
        const y = Math.round(rect.y + rect.height / 2);
        await page.evaluate(() => {
          window.addEventListener(
            "pointerdown",
            e => {
              globalThis.__pointerId = e.pointerId;
            },
            { capture: true, once: true }
          );
        });
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (const deltaX of [20, 60, 120, 200]) {
          await page.mouse.move(x + deltaX, y);
        }
        await page.evaluate(() => {
          window.dispatchEvent(
            new PointerEvent("pointercancel", {
              pointerId: globalThis.__pointerId,
            })
          );
          delete globalThis.__pointerId;
        });
        await page.waitForSelector(getEditorSelector(0));

        // Compare paths before releasing the mouse button.
        const { displayed, stored } = await page.evaluate(id => {
          const editor =
            window.PDFViewerApplication.pdfViewer._layerProperties.annotationEditorUIManager.getEditor(
              id
            );
          return {
            displayed: document
              .querySelector(".canvasWrapper svg.draw path[d]")
              .getAttribute("d"),
            stored: editor._drawOutlines.toSVGPath(),
          };
        }, getEditorSelector(0).slice(1));
        await page.mouse.up();

        expect(getPathPoints(displayed))
          .withContext(`In ${browserName}, with "${displayed}"`)
          .toEqual(getPathPoints(stored));
      })
    );
  });

  it("must use coalesced events on a rotated page", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await page.evaluate(() => {
          window.PDFViewerApplication.rotatePages(90);
        });
        await page.waitForSelector(
          ".annotationEditorLayer[data-main-rotation='90']"
        );
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");
        const x = Math.round(rect.x + 50);
        const y = Math.round(rect.y + rect.height / 2);
        // Use a bend to expose dropped intermediate samples.
        const points = [
          [x + 20, y + 10],
          [x + 60, y - 10],
          [x + 120, y + 15],
        ];

        // Replay positions and time intervals: smoothing uses both.
        await page.evaluate(() => {
          const samples = (globalThis.__samples = []);
          const ac = new AbortController();
          globalThis.__stopRecording = () => ac.abort();
          window.addEventListener(
            "pointerdown",
            e => samples.push([e.clientX, e.clientY, e.timeStamp]),
            { capture: true, signal: ac.signal }
          );
          window.addEventListener(
            "pointermove",
            e => {
              if (!samples.length) {
                // The pointer isn't down yet.
                return;
              }
              const coalesced = e.getCoalescedEvents?.();
              for (const s of coalesced?.length ? coalesced : [e]) {
                samples.push([s.clientX, s.clientY, s.timeStamp]);
              }
            },
            { capture: true, signal: ac.signal }
          );
        });
        let pointerUpHandle = await waitForPointerUp(page);
        await page.mouse.move(x, y);
        await page.mouse.down();
        for (const [clientX, clientY] of points) {
          await page.mouse.move(clientX, clientY);
        }
        const sequentialPath = await page.$eval(
          `.canvasWrapper svg.draw path[d]:not([d=""])`,
          el => el.getAttribute("d").trim()
        );
        const samples = await page.evaluate(() => {
          globalThis.__stopRecording();
          delete globalThis.__stopRecording;
          const s = globalThis.__samples;
          delete globalThis.__samples;
          return s;
        });
        await page.mouse.up();
        await awaitPromise(pointerUpHandle);

        pointerUpHandle = await waitForPointerUp(page);
        await page.evaluate(() => {
          window.addEventListener(
            "pointerdown",
            e => {
              globalThis.__pointerDownTime = e.timeStamp;
            },
            { capture: true, once: true }
          );
        });
        await page.mouse.move(x, y);
        await page.mouse.down();
        // Preserve sample offsets if event coordinates are rounded.
        const [[, , startTime], ...moves] = samples;
        const [lastX, lastY] = moves.at(-1);
        const deltas = moves.map(([px, py, time]) => [
          px - lastX,
          py - lastY,
          time - startTime,
        ]);
        await page.evaluate(sampleDeltas => {
          const prototype = PointerEvent.prototype;
          const descriptor = Object.getOwnPropertyDescriptor(
            prototype,
            "getCoalescedEvents"
          );
          globalThis.__restoreGetCoalescedEvents = () => {
            if (descriptor) {
              Object.defineProperty(
                prototype,
                "getCoalescedEvents",
                descriptor
              );
            } else {
              delete prototype.getCoalescedEvents;
            }
          };
          globalThis.__coalescedEventsCalls = 0;
          Object.defineProperty(prototype, "getCoalescedEvents", {
            configurable: true,
            value() {
              globalThis.__coalescedEventsCalls++;
              return sampleDeltas.map(([deltaX, deltaY, deltaTime]) => {
                const sample = new PointerEvent("pointermove", {
                  buttons: this.buttons,
                  clientX: this.clientX + deltaX,
                  clientY: this.clientY + deltaY,
                  isPrimary: this.isPrimary,
                  pointerId: this.pointerId,
                  pointerType: this.pointerType,
                });
                Object.defineProperty(sample, "timeStamp", {
                  value: globalThis.__pointerDownTime + deltaTime,
                });
                return sample;
              });
            },
          });
        }, deltas);
        await page.mouse.move(...points.at(-1));
        const { coalescedEventsCalls, path } = await page.evaluate(() => {
          const d = document
            .querySelector(`.canvasWrapper svg.draw path[d]:not([d=""])`)
            .getAttribute("d");
          const calls = globalThis.__coalescedEventsCalls;
          globalThis.__restoreGetCoalescedEvents();
          delete globalThis.__coalescedEventsCalls;
          delete globalThis.__restoreGetCoalescedEvents;
          delete globalThis.__pointerDownTime;
          return {
            coalescedEventsCalls: calls,
            path: d.slice(d.lastIndexOf("M")).trim(),
          };
        });
        await page.mouse.up();
        await awaitPromise(pointerUpHandle);

        expect(coalescedEventsCalls).withContext(`In ${browserName}`).toBe(1);
        expect(getPathTokens(path))
          .withContext(`In ${browserName}, with "${path}"`)
          .toEqual(getPathTokens(sequentialPath));
      })
    );
  });
});

describe("The pen-drawn shape must maintain correct curvature regardless of the page it is drawn on or whether the curve's endpoint lies within or beyond the page boundaries", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("tracemonkey.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  const getCurveOnPage = async ({ pageNumber = 1, page }) => {
    const clickHandle = await waitForPointerUp(page);
    const pageSelector = `.page[data-page-number = "${pageNumber}"]`;
    await scrollIntoView(page, pageSelector);
    await page.waitForSelector(pageSelector);
    const rect = await getRect(page, `${pageSelector} .annotationEditorLayer`);
    const x = rect.x + 100;
    const y = rect.y + 200;
    await page.mouse.move(x, y);
    await page.mouse.down();
    // Draw to the left page edge.
    await page.mouse.move(x - 100, y);
    if (pageNumber !== 1) {
      // Continue beyond the page boundary.
      await page.mouse.move(x - 200, y);
    }
    await page.mouse.up();
    await awaitPromise(clickHandle);
    const d = await page.$eval(
      `${pageSelector} .canvasWrapper svg.draw path[d]:not([d=""])`,
      el => el.getAttribute("d")
    );
    return d;
  };

  it("must retain correct curvature regardless of the page or the curve's endpoint location", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        if (browserName === "chrome" && navigator.platform.includes("Win")) {
          pending(
            "Chrome on Windows doesn't allow having elements outside the viewport."
          );
        }

        await switchToInk(page);

        // End at the page edge.
        const d1 = await getCurveOnPage({ pageNumber: 1, page });

        // Release outside the second page.
        const d2 = await getCurveOnPage({ pageNumber: 2, page });

        // Timestamps can change the samples, but all path points must stay on
        // the horizontal segment between the start and the left page edge.
        const points1 = getPathPoints(d1);
        const points2 = getPathPoints(d2);
        const [startX, startY] = points1[0];
        expect(points2[0])
          .withContext(`In ${browserName}, with "${d2}"`)
          .toEqual(points1[0]);
        expect(
          [...points1, ...points2].every(
            ([x, y]) => y === startY && x >= 0 && x <= startX
          )
        )
          .withContext(`In ${browserName}, with "${d1}" and "${d2}"`)
          .toBeTrue();
      })
    );
  });
});

describe("Should switch from an editor and mode to others by double clicking", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the editor an the mode are correct", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const editorLayerRect = await getRect(page, ".annotationEditorLayer");

        const x = editorLayerRect.x + 100;
        const y = editorLayerRect.y + 100;
        await drawLine(page, x, y, x + 50, y + 50);
        await commit(page);

        await switchToEditor("FreeText", page);

        const freeTextSelector = getEditorSelector(1);
        const data = "Hello PDF.js World !!";
        await page.mouse.click(
          editorLayerRect.x + 200,
          editorLayerRect.y + 200
        );
        await page.waitForSelector(freeTextSelector, { visible: true });
        await page.type(`${freeTextSelector} .internal`, data);
        await page.keyboard.press("Escape");
        await page.waitForSelector(
          ".freeTextEditor.selectedEditor .overlay.enabled"
        );

        await page.waitForSelector("#editorInkButton:not(.toggled)");
        let modeChangedHandle = await waitForAnnotationModeChanged(page);
        const inkSelector = getEditorSelector(0);
        await selectEditor(page, inkSelector, 2);
        await awaitPromise(modeChangedHandle);
        await page.waitForSelector("#editorInkButton.toggled");
        await waitForSelectedEditor(page, inkSelector);

        await page.waitForSelector("#editorFreeTextButton:not(.toggled)");
        modeChangedHandle = await waitForAnnotationModeChanged(page);
        await selectEditor(page, freeTextSelector, 2);
        await awaitPromise(modeChangedHandle);
        await page.waitForSelector("#editorFreeTextButton.toggled");
        await waitForSelectedEditor(page, freeTextSelector);
      })
    );
  });
});

describe("Ink must update its color", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the stroke color is the one chosen from the color picker", async () => {
    await Promise.all(
      pages.map(async ([_, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");

        const x = rect.x + 20;
        const y = rect.y + 20;
        await drawLine(page, x, y, x + 50, y + 50);
        await commit(page);

        const editorSelector = getEditorSelector(0);
        const colorPickerSelector = `${editorSelector} input.basicColorPicker`;
        await page.waitForSelector(colorPickerSelector, { visible: true });
        await page.locator(colorPickerSelector).fill("#ff0000");

        await page.waitForSelector(
          ".canvasWrapper svg.draw[stroke='#ff0000']",
          { visible: true }
        );
      })
    );
  });
});

describe("Ink color and opacity change must be a single undo step", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must restore both color and opacity with a single undo", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");
        const x = rect.x + 20;
        const y = rect.y + 20;
        await drawLine(page, x, y, x + 50, y + 50);
        await commit(page);

        const drawSelector = ".canvasWrapper svg.draw";
        await page.waitForSelector(drawSelector, { visible: true });

        // Dispatch a combined color+opacity update (single undo step).
        await page.evaluate(
          value => {
            window.PDFViewerApplication.eventBus.dispatch(
              "switchannotationeditorparams",
              {
                source: null,
                type: window.pdfjsLib.AnnotationEditorParamsType
                  .INK_COLOR_AND_OPACITY,
                value,
              }
            );
          },
          { color: "#ff0000", opacity: 0.5 }
        );

        await page.waitForSelector(`${drawSelector}[stroke='#ff0000']`, {
          visible: true,
        });
        let opacity = await page.evaluate(
          sel => document.querySelector(sel).getAttribute("stroke-opacity"),
          drawSelector
        );
        expect(opacity).withContext(`In ${browserName}`).toEqual("0.5");

        // One undo must restore both color and opacity atomically.
        await kbUndo(page);

        await page.waitForSelector(`${drawSelector}[stroke='#000000']`, {
          visible: true,
        });
        opacity = await page.evaluate(
          sel => document.querySelector(sel).getAttribute("stroke-opacity"),
          drawSelector
        );
        expect(opacity).withContext(`In ${browserName}`).toEqual("1");

        // A second undo removes the draw, proving the color+opacity change
        // was a single undo step and not two.
        await kbUndo(page);
        await waitForNoElement(page, drawSelector);
      })
    );
  });
});

describe("Ink must committed when leaving the tab", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the annotation storage is updated when leaving the tab", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");

        const x = rect.x + 20;
        const y = rect.y + 20;
        await drawLine(page, x, y, x + 50, y + 50);

        const count = await countStorageEntries(page);
        expect(count).withContext(`In ${browserName}`).toEqual(0);

        // Trigger the beforeunload event to force auto-commit
        await page.evaluate(() => {
          window.dispatchEvent(new Event("beforeunload"));
        });

        // Wait for the annotation to be committed to storage
        await waitForStorageEntries(page, 1);

        const countAfter = await countStorageEntries(page);
        expect(countAfter).withContext(`In ${browserName}`).toEqual(1);
      })
    );
  });
});

describe("Ink must be committed when the document is saved", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that an in-progress drawing is committed and saved", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");

        const x = rect.x + 20;
        const y = rect.y + 20;
        await drawLine(page, x, y, x + 50, y + 50);

        // The drawing session is still open, hence nothing has been committed
        // to the annotation storage yet.
        const count = await countStorageEntries(page);
        expect(count).withContext(`In ${browserName}`).toEqual(0);

        // `saveDocument` is only called when the annotation storage isn't
        // empty. If the in-progress drawing weren't committed first, then
        // `downloadOrSave` would take the "download" path and `saveDocument`
        // would never run.
        const saveDocumentCalled = await createPromise(page, resolve => {
          window.PDFViewerApplication.pdfDocument.saveDocument = () =>
            resolve();
        });

        // Save the document with the keyboard shortcut (Ctrl/Cmd+S).
        await kbSave(page);

        // The in-progress drawing must have been committed to the storage...
        await waitForStorageEntries(page, 1);

        // ...as an ink annotation...
        const serialized = await getSerialized(page);
        expect(serialized.length).withContext(`In ${browserName}`).toEqual(1);
        expect(serialized[0].annotationType)
          .withContext(`In ${browserName}`)
          .toEqual(AnnotationEditorType.INK);

        // ...and the document must have been saved (and not merely downloaded).
        await awaitPromise(saveDocumentCalled);
      })
    );
  });
});

describe("Pinch to resize a drawing", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must keep resizing a drawing which came back with an undo", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const rect = await getRect(page, ".annotationEditorLayer");
        await drawLine(
          page,
          rect.x + 200,
          rect.y + 200,
          rect.x + 300,
          rect.y + 260
        );
        await commit(page);

        const editorSelector = getEditorSelector(0);
        await clearAll(page);
        await waitForNoElement(page, editorSelector);
        await kbUndo(page);
        await page.waitForSelector(editorSelector);
        await selectEditor(page, editorSelector);

        const before = await getRect(page, editorSelector);
        const startGap = Math.min(before.width, before.height) * 0.2;
        const endGap = Math.max(before.width, before.height) * 1.8;
        await pinch(page, {
          centerX: before.x + before.width / 2,
          centerY: before.y + before.height / 2,
          startGap,
          endGap,
        });
        const { width: after } = await getRect(page, editorSelector);

        expect(after)
          .withContext(`In ${browserName}`)
          .toBeGreaterThan(before.width);
      })
    );
  });
});

describe("Resize with a touchscreen", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the resize session is ended when the finger is lifted while another one is down", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { layer } = await drawAndSelectEditor(page);

        // Grabbing a resizer starts a resize session, which disables the
        // pointer events of the editor layer until the finger is lifted.
        const resizer = await getRect(
          page,
          `${getEditorSelector(0)} .resizer.bottomRight`
        );
        await pinch(page, {
          steps: 0,
          startPoints: [
            {
              x: resizer.x + resizer.width / 2,
              y: resizer.y + resizer.height / 2,
            },
            {
              x: layer.x + 0.3 * layer.width,
              y: layer.y + 0.9 * layer.height,
            },
          ],
          afterFirstStart: () =>
            page.waitForSelector(".annotationEditorLayer.disabled"),
          afterFirstEnd: () =>
            // The `pointerup` of the resizing finger must still be dispatched,
            // else the resize session would never end and the editor would keep
            // being resized by the plain mouse moves coming afterwards.
            page.waitForSelector(".annotationEditorLayer:not(.disabled)"),
        });
      })
    );
  });

  it("must end pinch-resize when one editor finger is lifted with another finger elsewhere", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { layer, editor } = await drawAndSelectEditor(page);
        // Keep both fingers inside the editor body.
        const fingerY = editor.y + 0.8 * editor.height;
        let finger0, finger1, finger2;

        try {
          // Two fingers start a pinch-resize session, which disables the layer.
          finger0 = await page.touchscreen.touchStart(
            editor.x + 0.2 * editor.width,
            fingerY
          );
          finger1 = await page.touchscreen.touchStart(
            editor.x + 0.55 * editor.width,
            fingerY
          );
          await page.waitForSelector(".annotationEditorLayer.disabled");

          // On the following editor `touchend`, this foreign finger is present
          // in `evt.touches` but absent from `evt.changedTouches`.
          finger2 = await page.touchscreen.touchStart(
            layer.x + 0.2 * layer.width,
            layer.y + 0.85 * layer.height
          );

          // Fewer than two editor fingers remain, so its pinch-resize session
          // ends.
          await finger0.end();
          finger0 = null;
          await page.waitForSelector(".annotationEditorLayer:not(.disabled)");
        } finally {
          await finger0?.end();
          await finger1?.end();
          await finger2?.end();
        }
      })
    );
  });

  it("must keep pinch-resizing when a finger is lifted and put down again", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { editor } = await drawAndSelectEditor(page);
        const editorSelector = getEditorSelector(0);
        // Keep every finger inside the editor body.
        const fingerY = editor.y + 0.8 * editor.height;
        const getCenter = async () => {
          const { x, y, width, height } = await getRect(page, editorSelector);
          return [x + width / 2, y + height / 2];
        };
        let finger0, finger1;

        try {
          finger0 = await page.touchscreen.touchStart(
            editor.x + 0.15 * editor.width,
            fingerY
          );
          finger1 = await page.touchscreen.touchStart(
            editor.x + 0.85 * editor.width,
            fingerY
          );
          await page.waitForSelector(".annotationEditorLayer.disabled");

          // The second finger is lifted, which ends the session, and put down
          // again next to the first one, which starts a new one.
          await finger1.end();
          await page.waitForSelector(".annotationEditorLayer:not(.disabled)");
          // Let Firefox update hit-testing after the layer is re-enabled.
          await waitForBrowserTrip(page);
          finger1 = await page.touchscreen.touchStart(
            editor.x + 0.5 * editor.width,
            fingerY
          );
          await page.waitForSelector(".annotationEditorLayer.disabled");

          // Spreading the fingers must resize the editor around its center and
          // not drag it: the `pointerdown` of the returning finger mustn't have
          // started a drag session. The editor is deliberately grown by little,
          // else it would hit the page borders and be moved to fit in them.
          const [centerX, centerY] = await getCenter();
          for (let i = 1; i <= 6; i++) {
            await finger1.move(editor.x + 0.5 * editor.width + 10 * i, fingerY);
          }

          const [newCenterX, newCenterY] = await getCenter();
          expect(Math.abs(newCenterX - centerX))
            .withContext(`In ${browserName}`)
            .toBeLessThan(2);
          expect(Math.abs(newCenterY - centerY))
            .withContext(`In ${browserName}`)
            .toBeLessThan(2);
        } finally {
          await finger0?.end();
          await finger1?.end();
        }
      })
    );
  });
});

describe("Tap after a two-finger gesture", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that the tap following a two-finger gesture selects the editor", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { layer, editor } = await drawAndSelectEditor(page);
        const editorSelector = getEditorSelector(0);

        // One finger on the editor, which starts a drag session, and a second
        // one elsewhere on the page, which turns it into a two-finger gesture.
        await pinch(page, {
          steps: 0,
          startPoints: [
            {
              x: editor.x + 0.5 * editor.width,
              y: editor.y + 0.8 * editor.height,
            },
            {
              x: layer.x + 0.3 * layer.width,
              y: layer.y + 0.9 * layer.height,
            },
          ],
        });

        // Once every finger is up, no listener may be left behind to swallow
        // the `pointerdown` of the next tap on the editor.
        await unselectEditor(page, editorSelector);
        await page.touchscreen.tap(
          editor.x + 0.5 * editor.width,
          editor.y + 0.8 * editor.height
        );
        await waitForSelectedEditor(page, editorSelector);
      })
    );
  });
});

describe("Removal during a pinch-resize", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("empty.pdf", ".annotationEditorLayer");
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must check that removing the editor being pinch-resized ends the gesture", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { editor } = await drawAndSelectEditor(page);
        const fingerY = editor.y + 0.8 * editor.height;
        let finger0, finger1;

        try {
          finger0 = await page.touchscreen.touchStart(
            editor.x + 0.2 * editor.width,
            fingerY
          );
          finger1 = await page.touchscreen.touchStart(
            editor.x + 0.55 * editor.width,
            fingerY
          );
          await page.waitForSelector(".annotationEditorLayer.disabled");

          // Removal must re-enable the layer before the touches end.
          await page.keyboard.press("Backspace");
          await waitForStorageEntries(page, 0);
          await page.waitForSelector(".annotationEditorLayer:not(.disabled)");
        } finally {
          await finger0?.end();
          await finger1?.end();
        }
      })
    );
  });
});

describe("Rebuild ink after zooming and rotating an unloaded page", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait(
      "empty.pdf",
      ".annotationEditorLayer",
      50,
      null,
      null,
      { width: 1000, height: 900 }
    );
  });

  afterEach(async () => {
    await closePages(pages);
  });

  it("must update the editor padding and the SVG transform", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await switchToInk(page);

        const { x, y } = await getRect(page, ".annotationEditorLayer");
        await drawLine(page, x + 60, y + 60, x + 150, y + 100);
        await commit(page);

        const editorSelector = getEditorSelector(0);
        const svgSelector = ".canvasWrapper svg.draw";
        const before = await getRect(page, editorSelector);
        await page.evaluate(() => {
          const { pdfViewer } = window.PDFViewerApplication;
          const { renderingQueue } = pdfViewer;
          const pageView = pdfViewer.getPageView(0);
          renderingQueue.renderHighestPriority = () => {};
          pageView.reset();
          pdfViewer.currentScale *= 2;
          pdfViewer.pagesRotation = 90;
          renderingQueue.renderView(pageView);
        });

        const editorRect = await getRect(page, editorSelector);
        const svgRect = await getRect(page, svgSelector);
        for (const key of ["x", "y", "width", "height"]) {
          expect(Math.abs(editorRect[key] - svgRect[key]))
            .withContext(`${browserName} ${key}`)
            .toBeLessThanOrEqual(1);
        }

        // Rotation swaps the dimensions, and the three CSS pixels of
        // padding on each side stay constant through the zoom change.
        const padding = 6;
        expect(Math.abs(editorRect.width - (2 * before.height - padding)))
          .withContext(browserName)
          .toBeLessThanOrEqual(1);
        expect(Math.abs(editorRect.height - (2 * before.width - padding)))
          .withContext(browserName)
          .toBeLessThanOrEqual(1);
        const transform = await page.$eval(`${svgSelector} defs > path`, path =>
          path.getAttribute("transform")
        );
        expect(transform)
          .withContext(browserName)
          .toMatch(/^matrix\(0 [\d.]+ -/);
      })
    );
  });
});

describe("Drag a drawing from a rotated page to a non-rotated one", () => {
  const source = '.page[data-page-number="2"]';
  const destination = '.page[data-page-number="1"]';
  const editor = getEditorSelector(0);
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait(
      "rotation.pdf",
      `${source} .annotationEditorLayer`,
      50,
      null,
      null,
      { width: 1000, height: 900 }
    );
    await Promise.all(pages.map(([, page]) => switchToInk(page)));
  });

  afterEach(async () => {
    await closePages(pages);
  });

  function getDrawing(page) {
    return page.evaluate(() => {
      const { map } =
        window.PDFViewerApplication.pdfDocument.annotationStorage.serializable;
      const [{ pageIndex, rotation, rect, paths }] = map.values();
      // Return plain arrays so page.evaluate preserves the path coordinates.
      return {
        pageIndex,
        rotation,
        rect,
        lines: paths.lines.map(line => Array.from(line)),
        points: paths.points.map(points => Array.from(points)),
      };
    });
  }

  it("must stay upright and undo/redo moves with unloaded pages", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const expectRect = (actual, expected) => {
          for (const [property, value] of Object.entries(expected)) {
            expect(Math.abs(actual[property] - value))
              .withContext(`${browserName} ${property}`)
              .toBeLessThanOrEqual(1);
          }
        };
        const getAlignedRect = async () => {
          const rect = await getRect(page, `${destination} ${editor}`);
          expectRect(
            rect,
            await getRect(page, `${destination} .canvasWrapper svg.draw`)
          );
          return rect;
        };
        const expectDrawing = async (expected, checkRect = true) => {
          const actual = await getDrawing(page);
          expect([actual.pageIndex, actual.rotation])
            .withContext(browserName)
            .toEqual([expected.pageIndex, expected.rotation]);
          const expectCoordinates = (coordinates, values, precision) => {
            expect(coordinates.length).toEqual(values.length);
            for (const [index, value] of values.entries()) {
              const match = expect(coordinates[index]).withContext(browserName);
              if (Number.isFinite(value)) {
                match.toBeCloseTo(value, precision);
              } else {
                match.toEqual(value);
              }
            }
          };
          if (checkRect) {
            expectCoordinates(actual.rect, expected.rect, 4);
          }
          for (const key of ["lines", "points"]) {
            expect(actual[key].length).toEqual(expected[key].length);
            for (const [index, path] of expected[key].entries()) {
              expectCoordinates(actual[key][index], path, 3);
            }
          }
        };
        const resetPage = pageIndex =>
          page.evaluate(index => {
            const { pdfViewer } = window.PDFViewerApplication;
            pdfViewer.renderingQueue.renderHighestPriority = () => {};
            pdfViewer.getPageView(index).reset();
          }, pageIndex);
        const zoomBy = factor =>
          page.evaluate(scale => {
            window.PDFViewerApplication.pdfViewer.currentScale *= scale;
          }, factor);

        const layer = await getRect(page, `${source} .annotationEditorLayer`);
        const x = layer.x + layer.width / 2;
        const y = layer.y + 60;
        await drawLine(page, x, y, x + 60, y + 30);
        await commit(page);

        const originalRect = await getRect(page, editor);
        const original = await getDrawing(page);
        await dragAndDrop(page, editor, [[20, -200]], 20);
        const movedRect = await getAlignedRect();
        expectRect(movedRect, {
          ...originalRect,
          x: originalRect.x + 20,
          y: originalRect.y - 200,
        });
        const moved = await getDrawing(page);

        // The next drag should still follow the pointer.
        await dragAndDrop(page, editor, [[40, 20]], 5);
        expectRect(await getAlignedRect(), {
          x: movedRect.x + 40,
          y: movedRect.y + 20,
        });

        await resetPage(1);
        await kbUndo(page);
        await expectDrawing(moved);
        await kbUndo(page);
        await expectDrawing(original);
        await kbRedo(page);
        expectRect(await getAlignedRect(), movedRect);

        await kbUndo(page);
        await resetPage(0);
        await kbRedo(page);
        await expectDrawing(moved);

        // Compare paths only, since zoom can change the padded bounds.
        await zoomBy(2);
        await kbUndo(page);
        await expectDrawing(original, /* checkRect = */ false);
        await zoomBy(0.25);
        await kbRedo(page);
        await expectDrawing(moved, /* checkRect = */ false);
      })
    );
  });

  it("must keep a drawing on its page when it is too wide for the destination", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const { x, y, width } = await getRect(
          page,
          `${source} .annotationEditorLayer`
        );
        await drawLine(page, x + 35, y + 60, x + width - 35, y + 90);
        await commit(page);

        const original = await getRect(page, editor);
        const target = await getRect(
          page,
          `${destination} .annotationEditorLayer`
        );
        expect(original.width)
          .withContext(browserName)
          .toBeGreaterThan(target.width);

        await dragAndDrop(page, editor, [[45, -200]], 20);
        const { pageIndex } = await getFirstSerialized(page);
        expect(pageIndex).withContext(browserName).toEqual(1);
        expect((await getRect(page, `${source} ${editor}`)).width)
          .withContext(browserName)
          .toBeCloseTo(original.width, 0);
      })
    );
  });
});
