/* Copyright 2024 Mozilla Foundation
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
  createPromise,
  decodePNG,
  getRect,
  getSpanRectFromText,
  loadAndWait,
  pinch,
  scrollIntoView,
  showViewsManager,
  switchToEditor,
  waitAndClick,
  waitForPageChanging,
  waitForPageRendered,
  waitForTextToBe,
  withPages,
} from "./test_utils.mjs";
import path from "path";

const __dirname = import.meta.dirname;

async function openLayersView(page) {
  await showViewsManager(page);
  await waitAndClick(page, "#viewsManagerSelectorButton");
  await waitAndClick(page, "#layersViewMenu");

  const selector = "#layersView input[type='checkbox']";
  await page.waitForSelector(selector);
  return page.$$(selector);
}

describe("PDF viewer", () => {
  describe("EFOpen attachments", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "auth-event-ef-open.pdf",
        ".textLayer .endOfContent",
        "page-fit"
      );
    });

    afterEach(async () => {
      if (pages) {
        await closePages(pages);
      }
    });

    it("keeps rendering after cancelling attachment password prompt", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Open the views manager sidebar.
          await showViewsManager(page);

          // Open the view selector menu.
          await page.click("#viewsManagerSelectorButton");

          // Check that the attachments option is not disabled.
          await page.waitForSelector("#attachmentsViewMenu", { visible: true });
          const attachmentsEnabled = await page.$eval(
            "#attachmentsViewMenu",
            el => !el.disabled
          );
          expect(attachmentsEnabled)
            .withContext(`In ${browserName}`)
            .toBeTrue();

          // Switch to the attachments view.
          await page.click("#attachmentsViewMenu");
          await page.waitForSelector("#attachmentsView a", { timeout: 0 });

          await page.click("#attachmentsView a");
          await page.waitForSelector("#passwordDialog[open]", { timeout: 0 });
          await waitAndClick(page, "#passwordCancel");

          const stillRendered = await page.evaluate(() => {
            const textLayer = document.querySelector(
              ".page[data-page-number='1'] .textLayer .endOfContent"
            );
            const canvas = document.querySelector(
              ".page[data-page-number='1'] canvas"
            );
            return !!textLayer && !!canvas;
          });
          expect(stillRendered).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });

  describe("Zoom origin", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".textLayer .endOfContent",
        "page-width",
        null,
        { page: 2 }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    async function zoomAt(page, point, scale) {
      const handlePromise = await createPromise(page, resolve => {
        const callback = e => {
          if (e.pageNumber === 2) {
            window.PDFViewerApplication.eventBus.off(
              "textlayerrendered",
              callback
            );
            resolve();
          }
        };
        window.PDFViewerApplication.eventBus.on("textlayerrendered", callback);
      });

      await page.evaluate(
        (scaleFactor, origin) => {
          window.PDFViewerApplication.pdfViewer.updateScale({
            drawingDelay: 0,
            scaleFactor,
            origin,
          });
        },
        scale,
        point
      );

      await awaitPromise(handlePromise);
    }

    it("supports specifying a custom origin", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // We use this text span of page 2 because:
          // - it's in the visible area even when zooming at page-width
          // - it's small, so it easily catches if the page moves too much
          // - it's in a "random" position: not near the center of the
          //   viewport, and not near the borders
          const text = "guards";

          const rect = await getSpanRectFromText(page, 2, text);
          const originX = rect.x + rect.width / 2;
          const originY = rect.y + rect.height / 2;
          const origin = [originX, originY];

          for (const scale of [2, 0.8]) {
            await zoomAt(page, origin, scale);

            const { x, y, width, height } = await getSpanRectFromText(
              page,
              2,
              text
            );
            const context = `In ${browserName} after zooming by ${scale}`;
            expect(originX).withContext(context).toBeGreaterThanOrEqual(x);
            expect(originX)
              .withContext(context)
              .toBeLessThanOrEqual(x + width);
            expect(originY).withContext(context).toBeGreaterThanOrEqual(y);
            expect(originY)
              .withContext(context)
              .toBeLessThanOrEqual(y + height);
          }
        })
      );
    });
  });

  describe("Zoom with the mouse wheel", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty.pdf", ".textLayer .endOfContent", 1000);
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that we can zoom with the mouse wheel and pressed control key", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.keyboard.down("Control");
          let zoom = 10;
          const zoomGetter = () =>
            page.evaluate(
              () => window.PDFViewerApplication.pdfViewer.currentScale
            );
          while (zoom > 0.1) {
            await page.mouse.wheel({ deltaY: 100 });
            zoom = await zoomGetter();
          }
          while (zoom < 10) {
            await page.mouse.wheel({ deltaY: -100 });
            zoom = await zoomGetter();
          }
          await page.keyboard.up("Control");
        })
      );
    });
  });

  describe("Zoom while scrolling (bug 1915803)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".textLayer .endOfContent",
        "page-width"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("allows pinching during scrolling while blocking Ctrl+wheel", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          for (const { scrolling, ctrlKeyDown, zoomed } of [
            { scrolling: true, ctrlKeyDown: true, zoomed: false },
            { scrolling: true, ctrlKeyDown: false, zoomed: true },
            { scrolling: false, ctrlKeyDown: true, zoomed: true },
          ]) {
            // Check in an animation frame: a zoom moves the scroll position
            // synchronously but the `scroll` event only comes with the next
            // frame, before the rAF callbacks.
            await page.waitForFunction(
              () =>
                new Promise(resolve => {
                  requestAnimationFrame(() =>
                    resolve(!window.PDFViewerApplication._isScrolling)
                  );
                })
            );
            const result = await page.evaluate(
              (shouldScroll, withCtrlKey) => {
                const app = window.PDFViewerApplication;
                const zoom = () => {
                  if (withCtrlKey) {
                    // Don't use `page.keyboard.down/up`: the key must be
                    // pressed in the same task as the wheel event.
                    window.dispatchEvent(
                      new KeyboardEvent("keydown", { key: "Control" })
                    );
                  }
                  const { currentScale } = app.pdfViewer;
                  const isScrolling = app._isScrolling;
                  window.dispatchEvent(
                    new WheelEvent("wheel", {
                      // Use a full tick for Ctrl+wheel, less for pinching.
                      deltaY: withCtrlKey ? -30 : -3,
                      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
                      ctrlKey: true,
                      cancelable: true,
                    })
                  );
                  if (withCtrlKey) {
                    window.dispatchEvent(
                      new KeyboardEvent("keyup", { key: "Control" })
                    );
                  }
                  return {
                    isScrolling,
                    zoomed: app.pdfViewer.currentScale !== currentScale,
                  };
                };
                if (!shouldScroll) {
                  return zoom();
                }

                const container = document.getElementById("viewerContainer");
                return new Promise(resolve => {
                  // Dispatch within the scroll listener, after the viewer sets
                  // `_isScrolling`, so scrollend or its timeout can't reset it
                  // before the wheel event is handled.
                  container.addEventListener("scroll", () => resolve(zoom()), {
                    once: true,
                  });
                  container.scrollBy({ top: 1000 });
                });
              },
              scrolling,
              ctrlKeyDown
            );
            expect(result)
              .withContext(
                `In ${browserName}: scrolling=${scrolling}, ctrlKeyDown=${ctrlKeyDown}`
              )
              .toEqual({ isScrolling: scrolling, zoomed });
          }
        })
      );
    });
  });

  describe("Zoom commands", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that zoom commands don't scroll the document", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          for (let i = 0; i < 10; i++) {
            await page.evaluate(() => window.PDFViewerApplication.zoomIn());
            await page.evaluate(() => window.PDFViewerApplication.zoomReset());
            await page.waitForSelector(
              `.page[data-page-number="1"] .textLayer .endOfContent`
            );
            const scrollTop = await page.evaluate(
              () => document.getElementById("viewerContainer").scrollTop
            );
            expect(scrollTop < 100)
              .withContext(`In ${browserName}`)
              .toBeTrue();
          }
        })
      );
    });
  });

  describe("CSS-only zoom", () => {
    describe("triggers when going bigger than maxCanvasPixels", () => {
      let pages;

      const MAX_CANVAS_PIXELS = new Map();

      beforeEach(async () => {
        pages = await loadAndWait(
          "tracemonkey.pdf",
          ".textLayer .endOfContent",
          null,
          null,
          async (page, browserName) => {
            const ratio = await page.evaluate(() => window.devicePixelRatio);
            const maxCanvasPixels = 1_000_000 * ratio ** 2;
            MAX_CANVAS_PIXELS.set(browserName, maxCanvasPixels);

            return { maxCanvasPixels };
          }
        );

        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const handle = await waitForPageRendered(page);
            if (
              await page.evaluate(() => {
                if (
                  window.PDFViewerApplication.pdfViewer.currentScale !== 0.5
                ) {
                  window.PDFViewerApplication.pdfViewer.currentScale = 0.5;
                  return true;
                }
                return false;
              })
            ) {
              await awaitPromise(handle);
            }
          })
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      function getCanvasSize(page) {
        return page.evaluate(() => {
          const canvas = window.document.querySelector(".canvasWrapper canvas");
          return canvas.width * canvas.height;
        });
      }

      // MAX_CANVAS_PIXELS must be big enough that the originally rendered
      // canvas still has enough space to grow before triggering CSS-only zoom
      it("test correctly configured", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const canvasSize = await getCanvasSize(page);

            expect(canvasSize)
              .withContext(`In ${browserName}`)
              .toBeLessThan(MAX_CANVAS_PIXELS.get(browserName) / 4);
            expect(canvasSize)
              .withContext(`In ${browserName}`)
              .toBeGreaterThan(MAX_CANVAS_PIXELS.get(browserName) / 16);
          })
        );
      });

      it("does not trigger CSS-only zoom below maxCanvasPixels", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const originalCanvasSize = await getCanvasSize(page);
            const factor = 2;

            const handle = await waitForPageRendered(page, 1);
            await page.evaluate(scaleFactor => {
              window.PDFViewerApplication.pdfViewer.increaseScale({
                drawingDelay: 0,
                scaleFactor,
              });
            }, factor);
            await awaitPromise(handle);

            const canvasSize = await getCanvasSize(page);

            expect(canvasSize)
              .withContext(`In ${browserName}`)
              .toBe(originalCanvasSize * factor ** 2);

            expect(canvasSize)
              .withContext(`In ${browserName}, MAX_CANVAS_PIXELS`)
              .toBeLessThan(MAX_CANVAS_PIXELS.get(browserName));
          })
        );
      });

      it("triggers CSS-only zoom above maxCanvasPixels", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const originalCanvasSize = await getCanvasSize(page);
            const factor = 4;

            const handle = await waitForPageRendered(page, 1);
            await page.evaluate(scaleFactor => {
              window.PDFViewerApplication.pdfViewer.increaseScale({
                drawingDelay: 0,
                scaleFactor,
              });
            }, factor);
            await awaitPromise(handle);

            const canvasSize = await getCanvasSize(page);

            expect(canvasSize)
              .withContext(`In ${browserName}`)
              .toBeLessThan(originalCanvasSize * factor ** 2);

            expect(canvasSize)
              .withContext(`In ${browserName}, <= MAX_CANVAS_PIXELS / 4`)
              .toBeLessThanOrEqual(MAX_CANVAS_PIXELS.get(browserName) / 4);

            expect(canvasSize)
              .withContext(`In ${browserName}, > MAX_CANVAS_PIXELS / 4 * 0.95`)
              .toBeGreaterThan((MAX_CANVAS_PIXELS.get(browserName) / 4) * 0.95);
          })
        );
      });
    });
  });

  describe("Canvas fits the page", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "issue18694.pdf",
        ".textLayer .endOfContent",
        "page-width",
        null,
        { capCanvasAreaFactor: -1 }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that canvas perfectly fits the page whatever the zoom level is", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // The pdf has a single page with a red background.
          // We set the viewer background to red, because when screenshoting
          // some part of the viewer background can be visible.
          // But here we don't care about the viewer background: we only
          // care about the page background and the canvas default color.
          await page.evaluate(() => {
            document.body.style.background = "#ff0000";
          });

          for (let i = 0; ; i++) {
            const handle = await waitForPageRendered(page);
            await page.evaluate(() => window.PDFViewerApplication.zoomOut());
            await awaitPromise(handle);
            await scrollIntoView(page, `.page[data-page-number="1"]`);

            const element = await page.$(`.page[data-page-number="1"]`);
            const png = await element.screenshot({ type: "png" });
            const pageImage = await decodePNG(png);
            let buffer = new Uint32Array(pageImage.data.buffer);

            // Search for the first red pixel.
            const j = buffer.indexOf(0xff0000ff);
            buffer = buffer.slice(j);

            expect(buffer.every(x => x === 0xff0000ff))
              .withContext(`In ${browserName}, in the ${i}th zoom in`)
              .toBeTrue();

            const currentScale = await page.evaluate(
              () => window.PDFViewerApplication.pdfViewer.currentScale
            );
            if (currentScale <= 0.1) {
              break;
            }
          }
        })
      );
    });
  });

  describe("Canvas isn't cropped (bug 2094402)", () => {
    let pages;

    beforeEach(async () => {
      // At 60% zoom and DPR 1.5, the 489.6 x 633.6 viewport is rounded
      // down to 488 x 632 CSS pixels.
      pages = await loadAndWait(
        "bug2094402.pdf",
        ".textLayer .endOfContent",
        "60",
        {
          earlySetup: () => {
            Object.defineProperty(window, "devicePixelRatio", { value: 1.5 });
          },
        },
        { capCanvasAreaFactor: -1 },
        { width: 800, height: 1000 }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must render the page edges when the page dimensions are rounded", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const wrapper = await page.$(".canvasWrapper");
          const { data, width, height } = await decodePNG(
            await wrapper.screenshot({ type: "png" })
          );
          const redAt = (x, y) => data[4 * (y * width + x)];

          // The PDF has a black frame on a white background. Check each
          // midpoint away from the corners, where two edges meet.
          expect(redAt(Math.floor(width / 2), height - 1))
            .withContext(`In ${browserName}, bottom edge`)
            .toBeLessThan(0x40);
          expect(redAt(width - 1, Math.floor(height / 2)))
            .withContext(`In ${browserName}, right edge`)
            .toBeLessThan(0x40);
        })
      );
    });

    it("must keep the canvas dimensions when a page is redrawn", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const getCanvasSize = () =>
            page.$eval(".canvasWrapper canvas", ({ width, height }) => [
              width,
              height,
            ]);
          const size = await getCanvasSize();

          // Simulate the page being evicted from the cache and redrawn.
          const handle = await waitForPageRendered(page);
          await page.evaluate(() => {
            const { pdfViewer } = window.PDFViewerApplication;
            pdfViewer.getPageView(0).reset();
            pdfViewer.update();
          });
          await awaitPromise(handle);

          expect(await getCanvasSize())
            .withContext(`In ${browserName}`)
            .toEqual(size);
        })
      );
    });
  });

  it("centers the loading indicator in the visible part of the page (issue 19130)", async () => {
    await withPages(
      "tracemonkey.pdf",
      ".textLayer .endOfContent",
      async (browserName, page) => {
        const centers = await page.evaluate(() => {
          const view = window.PDFViewerApplication.pdfViewer.getPageView(0);
          view.reset();
          view.div.style.setProperty("--loading-icon-delay", "0s");
          // The viewer supplies the visible area before rendering starts.
          view.updateVisibleArea({ minX: 20, minY: 40, maxX: 180, maxY: 260 });
          view.renderingState = 1; // RenderingStates.RUNNING
          view.div.classList.add("loading");

          function getCenter() {
            const { left, top, width, height } = getComputedStyle(
              view.div,
              "::after"
            );
            return [
              parseFloat(left) + parseFloat(width) / 2,
              parseFloat(top) + parseFloat(height) / 2,
            ];
          }

          const first = getCenter();
          view.updateVisibleArea({ minX: 80, minY: 100, maxX: 240, maxY: 320 });
          const second = getCenter();
          view.updateVisibleArea(null);
          const full = getCenter();
          view.reset();
          return {
            first,
            second,
            full,
            size: [view.div.clientWidth, view.div.clientHeight],
          };
        });
        expect(centers.first).withContext(browserName).toEqual([100, 150]);
        expect(centers.second).withContext(browserName).toEqual([160, 210]);
        expect(centers.full)
          .withContext(browserName)
          .toEqual(centers.size.map(x => x / 2));
      }
    );
  });

  describe("Page background under the canvas (bug 2070624)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must only paint the page background when there's no main canvas", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const getBackgroundColor = pageNumber =>
            page.evaluate(
              n =>
                getComputedStyle(
                  document.querySelector(`.page[data-page-number="${n}"]`)
                ).backgroundColor,
              pageNumber
            );

          expect(await getBackgroundColor(1))
            .withContext(`In ${browserName}, rendered page`)
            .toEqual("rgba(0, 0, 0, 0)");
          expect(await getBackgroundColor(14))
            .withContext(`In ${browserName}, not rendered page`)
            .toEqual("rgb(255, 255, 255)");

          const handle = await waitForPageRendered(page, 1);
          await page.evaluate(() => window.PDFViewerApplication.zoomIn());
          await awaitPromise(handle);

          expect(await getBackgroundColor(1))
            .withContext(`In ${browserName}, re-rendered page`)
            .toEqual("rgba(0, 0, 0, 0)");

          const redrawHandle = await waitForPageRendered(page, 1);
          const backgroundAfterReset = await page.evaluate(() => {
            const { pdfViewer } = window.PDFViewerApplication;
            const pageView = pdfViewer.getPageView(0);
            pageView.reset();
            // Capture the placeholder before scheduling a redraw.
            const { backgroundColor } = getComputedStyle(pageView.div);
            pdfViewer.update();
            return backgroundColor;
          });
          await awaitPromise(redrawHandle);

          expect(backgroundAfterReset)
            .withContext(`In ${browserName}, reset page`)
            .toEqual("rgb(255, 255, 255)");
          expect(await getBackgroundColor(1))
            .withContext(`In ${browserName}, redrawn page`)
            .toEqual("rgba(0, 0, 0, 0)");
        })
      );
    });

    it("must paint the page background when a worker rendering is paused before any frame (issue 22229)", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.evaluate(() => {
            const { pdfViewer } = window.PDFViewerApplication;
            const { renderingQueue } = pdfViewer;
            // Pause at the first onContinue callback.
            renderingQueue.isHighestPriority = () => false;
            renderingQueue.renderHighestPriority = () => {};
            const pageView = pdfViewer.getPageView(0);
            pageView.reset();
            pageView.draw().catch(() => {});
          });
          await page.waitForFunction(
            () =>
              window.PDFViewerApplication.pdfViewer.getPageView(0)
                .renderingState === 2 /* RenderingStates.PAUSED */
          );

          const { isWorkerRendering, backgroundColor } = await page.evaluate(
            () => {
              const pageView =
                window.PDFViewerApplication.pdfViewer.getPageView(0);
              return {
                isWorkerRendering: pageView.renderTask.isWorkerRendering,
                backgroundColor: getComputedStyle(pageView.div).backgroundColor,
              };
            }
          );

          expect(isWorkerRendering).withContext(`In ${browserName}`).toBeTrue();
          expect(backgroundColor)
            .withContext(`In ${browserName}`)
            .toEqual("rgb(255, 255, 255)");
        })
      );
    });

    function checkBackgroundOnRenderFailure(keepCanvas) {
      return Promise.all(
        pages.map(async ([browserName, page]) => {
          const result = await page.evaluate(async keep => {
            const pageView =
              window.PDFViewerApplication.pdfViewer.getPageView(0);
            if (keep) {
              // Keep the canvas from the previous render.
              pageView.update({});
            } else {
              pageView.reset();
            }
            // Fail before graphics initialization.
            pageView._optionalContentConfigPromise = Promise.reject(
              new Error("Rendering failure")
            );
            await pageView.draw().catch(() => {});

            return {
              canvasCount: pageView.div.querySelectorAll(
                ".canvasWrapper > canvas"
              ).length,
              backgroundColor: getComputedStyle(pageView.div).backgroundColor,
            };
          }, keepCanvas);
          expect(result).withContext(`In ${browserName}`).toEqual({
            canvasCount: 0,
            backgroundColor: "rgb(255, 255, 255)",
          });
        })
      );
    }

    it("must paint the page background when rendering fails before drawing with a kept canvas (issue 22437)", async () => {
      await checkBackgroundOnRenderFailure(/* keepCanvas = */ true);
    });

    it("must paint the page background when rendering fails before drawing with a reset canvas (issue 22437)", async () => {
      await checkBackgroundOnRenderFailure(/* keepCanvas = */ false);
    });
  });

  describe("Detail view on zoom", () => {
    const BASE_MAX_CANVAS_PIXELS = 1e6;

    function setupPages(
      zoom,
      devicePixelRatio,
      capCanvasAreaFactor,
      setups = {}
    ) {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "colors.pdf",
          null,
          zoom,
          {
            // When running Firefox with Puppeteer, setting the
            // devicePixelRatio Puppeteer option does not properly set
            // the `window.devicePixelRatio` value. Set it manually.
            earlySetup: `() => {
              window.devicePixelRatio = ${devicePixelRatio};
            }`,
            ...setups,
          },
          {
            maxCanvasPixels: BASE_MAX_CANVAS_PIXELS * devicePixelRatio ** 2,
            capCanvasAreaFactor,
          },
          { height: 600, width: 800, devicePixelRatio }
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      return function forEachPage(fn) {
        return Promise.all(
          pages.map(([browserName, page]) => fn(browserName, page))
        );
      };
    }

    function extractCanvases(pageNumber) {
      const pageOne = document.querySelector(
        `.page[data-page-number='${pageNumber}']`
      );
      return Array.from(pageOne.querySelectorAll("canvas"), canvas => {
        const { width, height } = canvas;
        const ctx = canvas.getContext("2d");
        const topLeft = ctx.getImageData(2, 2, 1, 1).data;
        const bottomRight = ctx.getImageData(width - 3, height - 3, 1, 1).data;
        return {
          size: width * height,
          width,
          height,
          topLeft: globalThis.pdfjsLib.Util.makeHexColor(...topLeft),
          bottomRight: globalThis.pdfjsLib.Util.makeHexColor(...bottomRight),
        };
      });
    }

    function waitForDetailRendered(page) {
      return createPromise(page, resolve => {
        const controller = new AbortController();
        window.PDFViewerApplication.eventBus.on(
          "pagerendered",
          ({ isDetailView }) => {
            if (isDetailView) {
              resolve();
              controller.abort();
            }
          },
          { signal: controller.signal }
        );
      });
    }

    for (const pixelRatio of [1, 2]) {
      describe(`with pixel ratio ${pixelRatio}`, () => {
        describe("setupPages()", () => {
          const forEachPage = setupPages("100%", pixelRatio, -1);

          it("sets the proper devicePixelRatio", async () => {
            await forEachPage(async (browserName, page) => {
              const devicePixelRatio = await page.evaluate(
                () => window.devicePixelRatio
              );

              expect(devicePixelRatio)
                .withContext(`In ${browserName}`)
                .toBe(pixelRatio);
            });
          });
        });

        describe("when zooming with a cap on the canvas dimensions", () => {
          const forEachPage = setupPages("10%", pixelRatio, 0);

          it("must render the detail view", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] .textLayer"
              );

              const before = await page.evaluate(extractCanvases, 1);
              expect(before.length)
                .withContext(`In ${browserName}, before`)
                .toBe(1);

              const factor = 50;
              const handle = await waitForDetailRendered(page);
              await page.evaluate(scaleFactor => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: 0,
                  scaleFactor,
                });
              }, factor);
              await awaitPromise(handle);

              const after = await page.evaluate(extractCanvases, 1);
              // The page dimensions are 595x841, so the base canvas is a scale
              // version of that but the number of pixels is capped to
              // 800x600 = 480000.
              expect(after.length)
                .withContext(`In ${browserName}, after`)
                .toBe(2);
              expect(after[0].width)
                .withContext(`In ${browserName}`)
                .toBe(Math.floor(291 * pixelRatio));
              expect(after[0].height)
                .withContext(`In ${browserName}`)
                .toBe(Math.floor(411.5 * pixelRatio));

              // The dimensions of the detail canvas are capped to 800x600 but
              // it depends on the visible area which depends itself of the
              // scrollbars dimensions, hence we just check that the canvas
              // dimensions are capped.
              expect(after[1].width)
                .withContext(`In ${browserName}`)
                .toBeLessThan(810 * pixelRatio);
              expect(after[1].height)
                .withContext(`In ${browserName}`)
                .toBeLessThan(575 * pixelRatio);
              expect(after[1].size)
                .withContext(`In ${browserName}`)
                .toBeLessThan(800 * 600 * pixelRatio ** 2);
            });
          });
        });

        describe("when zooming in past max canvas size", () => {
          const forEachPage = setupPages("100%", pixelRatio, -1);

          it("must render the detail view", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] .textLayer"
              );

              const before = await page.evaluate(extractCanvases, 1);

              expect(before.length)
                .withContext(`In ${browserName}, before`)
                .toBe(1);
              expect(before[0].size)
                .withContext(`In ${browserName}, before`)
                .toBeLessThan(BASE_MAX_CANVAS_PIXELS * pixelRatio ** 2);
              expect(before[0])
                .withContext(`In ${browserName}, before`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#85200c", // dark berry
                    bottomRight: "#b6d7a8", // light green
                  })
                );

              const factor = 3;
              // Check that we are going to trigger CSS zoom.
              expect(before[0].size * factor ** 2)
                .withContext(`In ${browserName}`)
                .toBeGreaterThan(BASE_MAX_CANVAS_PIXELS * pixelRatio ** 2);

              const handle = await waitForDetailRendered(page);
              await page.evaluate(scaleFactor => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: 0,
                  scaleFactor,
                });
              }, factor);
              await awaitPromise(handle);

              const after = await page.evaluate(extractCanvases, 1);

              expect(after.length)
                .withContext(`In ${browserName}, after`)
                .toBe(2);
              expect(after[0].size)
                .withContext(`In ${browserName}, after (first)`)
                .toBeLessThan(4e6);
              expect(after[0])
                .withContext(`In ${browserName}, after (first)`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#85200c", // dark berry
                    bottomRight: "#b6d7a8", // light green
                  })
                );
              expect(after[1].size)
                .withContext(`In ${browserName}, after (second)`)
                .toBeLessThan(4e6);
              expect(after[1])
                .withContext(`In ${browserName}, after (second)`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#85200c", // dark berry
                    bottomRight: "#ff0000", // bright red
                  })
                );
            });
          });
        });

        describe("when starting already zoomed in past max canvas size", () => {
          const forEachPage = setupPages("300%", pixelRatio, -1);

          it("must render the detail view", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] canvas:nth-child(2)"
              );

              const canvases = await page.evaluate(extractCanvases, 1);

              expect(canvases.length).withContext(`In ${browserName}`).toBe(2);
              expect(canvases[0].size)
                .withContext(`In ${browserName} (first)`)
                .toBeLessThan(4e6);
              expect(canvases[0])
                .withContext(`In ${browserName} (first)`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#85200c", // dark berry
                    bottomRight: "#b6d7a8", // light green
                  })
                );
              expect(canvases[1].size)
                .withContext(`In ${browserName} (second)`)
                .toBeLessThan(4e6);
              expect(canvases[1])
                .withContext(`In ${browserName} (second)`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#85200c", // dark berry
                    bottomRight: "#ff0000", // bright red
                  })
                );
            });
          });

          it("must paint the page background when only the detail view is left (bug 2070624)", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] canvas:nth-child(2)"
              );

              const { canvasCount, backgroundColor } = await page.evaluate(
                () => {
                  const pageView =
                    window.PDFViewerApplication.pdfViewer.getPageView(0);
                  // Remove only the main canvas.
                  pageView._resetCanvas();
                  return {
                    canvasCount: pageView.div.querySelectorAll("canvas").length,
                    backgroundColor: getComputedStyle(pageView.div)
                      .backgroundColor,
                  };
                }
              );

              expect(canvasCount).withContext(`In ${browserName}`).toBe(1);
              expect(backgroundColor)
                .withContext(`In ${browserName}`)
                .toEqual("rgb(255, 255, 255)");
            });
          });
        });

        describe("when scrolling", () => {
          const forEachPage = setupPages("300%", pixelRatio, -1);

          it("must update the detail view", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] canvas:nth-child(2)"
              );

              const handle = await waitForDetailRendered(page);
              await page.evaluate(() => {
                const container = document.getElementById("viewerContainer");
                container.scrollTop += 1600;
                container.scrollLeft += 1100;
              });
              await awaitPromise(handle);

              const canvases = await page.evaluate(extractCanvases, 1);

              expect(canvases.length).withContext(`In ${browserName}`).toBe(2);
              expect(canvases[1].size)
                .withContext(`In ${browserName}`)
                .toBeLessThan(4e6);
              expect(canvases[1])
                .withContext(`In ${browserName}`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#ff9900", // bright orange
                    bottomRight: "#ffe599", // light yellow
                  })
                );
            });
          });
        });

        describe("when scrolling little enough that the existing detail covers the new viewport", () => {
          const forEachPage = setupPages("300%", pixelRatio, -1);

          it("must not re-create the detail canvas", async () => {
            await forEachPage(async (browserName, page) => {
              const detailCanvasSelector =
                ".page[data-page-number='1'] canvas:nth-child(2)";

              await page.waitForSelector(detailCanvasSelector);

              const detailCanvasHandle = await page.$(detailCanvasSelector);

              let rendered = false;
              const handle = await waitForDetailRendered(page);
              await page.evaluate(() => {
                const container = document.getElementById("viewerContainer");
                container.scrollTop += 10;
                container.scrollLeft += 10;
              });
              awaitPromise(handle)
                .then(() => {
                  rendered = true;
                })
                .catch(() => {});

              // Give some time to the page to re-render. If it re-renders it's
              // a bug, but without waiting we would never catch it.
              await new Promise(resolve => {
                setTimeout(resolve, 100);
              });

              const isSame = await page.evaluate(
                (prev, selector) => prev === document.querySelector(selector),
                detailCanvasHandle,
                detailCanvasSelector
              );

              expect(isSame).withContext(`In ${browserName}`).toBeTrue();
              expect(rendered).withContext(`In ${browserName}`).toBeFalse();
            });
          });
        });

        describe("when scrolling to have two visible pages", () => {
          const forEachPage = setupPages("300%", pixelRatio, -1);

          it("must update the detail view", async () => {
            await forEachPage(async (browserName, page) => {
              await page.waitForSelector(
                ".page[data-page-number='1'] canvas:nth-child(2)"
              );

              const handle = await createPromise(page, resolve => {
                // wait for two 'pagerendered' events for detail views
                let second = false;
                const { eventBus } = window.PDFViewerApplication;
                eventBus.on(
                  "pagerendered",
                  function onPageRendered({ isDetailView }) {
                    if (!isDetailView) {
                      return;
                    }
                    if (!second) {
                      second = true;
                      return;
                    }
                    eventBus.off("pagerendered", onPageRendered);
                    resolve();
                  }
                );
              });
              await page.evaluate(() => {
                const container = document.getElementById("viewerContainer");
                container.scrollLeft += 600;
                container.scrollTop += 3000;
              });
              await awaitPromise(handle);

              const [canvases1, canvases2] = await Promise.all([
                page.evaluate(extractCanvases, 1),
                page.evaluate(extractCanvases, 2),
              ]);

              expect(canvases1.length)
                .withContext(`In ${browserName}, first page`)
                .toBe(2);
              expect(canvases1[1].size)
                .withContext(`In ${browserName}, first page`)
                .toBeLessThan(4e6);
              expect(canvases1[1])
                .withContext(`In ${browserName}, first page`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#38761d", // dark green
                    bottomRight: "#b6d7a8", // light green
                  })
                );

              expect(canvases2.length)
                .withContext(`In ${browserName}, second page`)
                .toBe(2);
              expect(canvases2[1].size)
                .withContext(`In ${browserName}, second page`)
                .toBeLessThan(4e6);
              expect(canvases2[1])
                .withContext(`In ${browserName}, second page`)
                .toEqual(
                  jasmine.objectContaining({
                    topLeft: "#134f5c", // dark cyan
                    bottomRight: "#a2c4c9", // light cyan
                  })
                );
            });
          });
        });

        describe("pagerendered event", () => {
          const forEachPage = setupPages("100%", pixelRatio, -1, {
            eventBusSetup: eventBus => {
              globalThis.__pageRenderedEvents = [];

              eventBus.on(
                "pagerendered",
                ({ pageNumber, isDetailView, cssTransform }) => {
                  globalThis.__pageRenderedEvents.push({
                    pageNumber,
                    isDetailView,
                    cssTransform,
                  });
                }
              );
            },
          });

          it("is dispatched properly", async () => {
            await forEachPage(async (browserName, page) => {
              const getPageRenderedEvents = () =>
                page.evaluate(() => {
                  const events = globalThis.__pageRenderedEvents;
                  globalThis.__pageRenderedEvents = [];
                  return events;
                });
              const waitForPageRenderedEvent = filter =>
                page.waitForFunction(
                  filterStr =>
                    // eslint-disable-next-line no-eval
                    globalThis.__pageRenderedEvents.some(eval(filterStr)),
                  { polling: 50 },
                  String(filter)
                );

              // Initial render
              await waitForPageRenderedEvent(e => e.pageNumber === 2);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, initial render`)
                .toEqual([
                  { pageNumber: 1, isDetailView: false, cssTransform: false },
                  { pageNumber: 2, isDetailView: false, cssTransform: false },
                ]);

              // Zoom-in without triggering the detail view
              await page.evaluate(() => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: -1,
                  scaleFactor: 1.05,
                });
              });
              await waitForPageRenderedEvent(e => e.pageNumber === 2);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, first zoom`)
                .toEqual([
                  { pageNumber: 1, isDetailView: false, cssTransform: false },
                  { pageNumber: 2, isDetailView: false, cssTransform: false },
                ]);

              // Zoom-in on the first page, triggering the detail view
              await page.evaluate(() => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: -1,
                  scaleFactor: 2,
                });
              });
              await Promise.all([
                waitForPageRenderedEvent(
                  e => e.isDetailView && e.pageNumber === 1
                ),
                waitForPageRenderedEvent(e => e.pageNumber === 2),
              ]);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, second zoom`)
                .toEqual([
                  { pageNumber: 1, isDetailView: false, cssTransform: false },
                  { pageNumber: 1, isDetailView: true, cssTransform: false },
                  { pageNumber: 2, isDetailView: false, cssTransform: false },
                ]);

              // Zoom-in more
              await page.evaluate(() => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: -1,
                  scaleFactor: 2,
                });
              });
              await Promise.all([
                waitForPageRenderedEvent(
                  e => e.isDetailView && e.pageNumber === 1
                ),
                waitForPageRenderedEvent(e => e.pageNumber === 2),
              ]);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, third zoom`)
                .toEqual([
                  { pageNumber: 1, isDetailView: false, cssTransform: true },
                  { pageNumber: 2, isDetailView: false, cssTransform: true },
                  { pageNumber: 1, isDetailView: true, cssTransform: false },
                ]);

              // Scroll to another area of the first page
              await page.evaluate(() => {
                const container = document.getElementById("viewerContainer");
                container.scrollTop += 1600;
                container.scrollLeft += 1100;
              });
              await waitForPageRenderedEvent(e => e.isDetailView);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, first scroll`)
                .toEqual([
                  { pageNumber: 1, isDetailView: true, cssTransform: false },
                ]);

              // Scroll to the second page
              await page.evaluate(() => {
                const container = document.getElementById("viewerContainer");
                const pageElement = document.querySelector(".page");
                container.scrollTop +=
                  pageElement.getBoundingClientRect().height;
              });
              await waitForPageRenderedEvent(e => e.isDetailView);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, second scroll`)
                .toEqual([
                  { pageNumber: 2, isDetailView: true, cssTransform: false },
                ]);

              // Zoom-out, to not have the detail view anymore
              await page.evaluate(() => {
                window.PDFViewerApplication.pdfViewer.updateScale({
                  drawingDelay: -1,
                  scaleFactor: 0.25,
                });
              });
              await Promise.all([
                waitForPageRenderedEvent(e => e.pageNumber === 1),
                waitForPageRenderedEvent(e => e.pageNumber === 2),
              ]);
              expect(await getPageRenderedEvents())
                .withContext(`In ${browserName}, second zoom`)
                .toEqual([
                  { pageNumber: 2, isDetailView: false, cssTransform: false },
                  { pageNumber: 1, isDetailView: false, cssTransform: false },
                ]);

              const canvasesPerPage = await page.evaluate(() =>
                Array.from(
                  document.querySelectorAll(".canvasWrapper"),
                  wrapper => wrapper.childElementCount
                )
              );
              expect(canvasesPerPage)
                .withContext(`In ${browserName}, number of canvases`)
                .toEqual([1, 1]);
            });
          });
        });
      });
    }

    describe("when immediately cancelled and re-rendered", () => {
      const forEachPage = setupPages("100%", 1, -1, {
        eventBusSetup: eventBus => {
          globalThis.__pageRenderedEvents = [];
          eventBus.on("pagerendered", ({ pageNumber, isDetailView }) => {
            globalThis.__pageRenderedEvents.push({ pageNumber, isDetailView });
          });
        },
      });

      it("properly cleans up old canvases from the dom", async () => {
        await forEachPage(async (browserName, page) => {
          const waitForPageRenderedEvent = filter =>
            page.waitForFunction(
              filterStr => {
                // eslint-disable-next-line no-eval
                if (globalThis.__pageRenderedEvents.some(eval(filterStr))) {
                  globalThis.__pageRenderedEvents = [];
                  return true;
                }
                return false;
              },
              { polling: 50 },
              String(filter)
            );
          const getCanvasCount = () =>
            page.evaluate(
              () =>
                document.querySelector("[data-page-number='1'] .canvasWrapper")
                  .childElementCount
            );

          await waitForPageRenderedEvent(e => e.pageNumber === 1);

          await page.evaluate(() => {
            window.PDFViewerApplication.pdfViewer.updateScale({
              drawingDelay: -1,
              scaleFactor: 4,
            });
          });
          await waitForPageRenderedEvent(
            e => e.pageNumber === 1 && e.isDetailView
          );
          expect(await getCanvasCount())
            .withContext(`In ${browserName}, after the first zoom-in`)
            .toBe(2);

          await page.evaluate(() => {
            window.PDFViewerApplication.pdfViewer.updateScale({
              drawingDelay: -1,
              scaleFactor: 0.75,
            });
            window.PDFViewerApplication.pdfViewer.updateScale({
              drawingDelay: -1,
              scaleFactor: 0.25,
            });
          });
          await waitForPageRenderedEvent(e => e.pageNumber === 1);
          expect(await getCanvasCount())
            .withContext(`In ${browserName}, after the two zoom-out`)
            .toBe(1);
        });
      });
    });

    describe("when cancelled and re-rendered after 1 microtick", () => {
      const forEachPage = setupPages("100%", 1, -1, {
        eventBusSetup: eventBus => {
          globalThis.__pageRenderedEvents = [];
          eventBus.on("pagerendered", ({ pageNumber, isDetailView }) => {
            globalThis.__pageRenderedEvents.push({ pageNumber, isDetailView });
          });
        },
      });

      it("properly cleans up old canvases from the dom", async () => {
        await forEachPage(async (browserName, page) => {
          const waitForPageRenderedEvent = filter =>
            page.waitForFunction(
              filterStr => {
                // eslint-disable-next-line no-eval
                if (globalThis.__pageRenderedEvents.some(eval(filterStr))) {
                  globalThis.__pageRenderedEvents = [];
                  return true;
                }
                return false;
              },
              { polling: 50 },
              String(filter)
            );
          const getCanvasCount = () =>
            page.evaluate(
              () =>
                document.querySelector("[data-page-number='1'] .canvasWrapper")
                  .childElementCount
            );

          await waitForPageRenderedEvent(e => e.pageNumber === 1);

          await page.evaluate(() => {
            window.PDFViewerApplication.pdfViewer.updateScale({
              drawingDelay: -1,
              scaleFactor: 4,
            });
          });
          await waitForPageRenderedEvent(
            e => e.pageNumber === 1 && e.isDetailView
          );
          expect(await getCanvasCount())
            .withContext(`In ${browserName}, after the first zoom-in`)
            .toBe(2);

          await page.evaluate(() => {
            window.PDFViewerApplication.pdfViewer.updateScale({
              drawingDelay: -1,
              scaleFactor: 0.75,
            });
            Promise.resolve().then(() => {
              window.PDFViewerApplication.pdfViewer.updateScale({
                drawingDelay: -1,
                scaleFactor: 0.25,
              });
            });
          });
          await waitForPageRenderedEvent(e => e.pageNumber === 1);
          expect(await getCanvasCount())
            .withContext(`In ${browserName}, after the two zoom-out`)
            .toBe(1);
        });
      });
    });

    describe("when the detail view rendering is cancelled", () => {
      const forEachPage = setupPages("300%", 1, -1);

      it("must release the cancelled canvas", async () => {
        await forEachPage(async (browserName, page) => {
          await page.waitForFunction(
            () =>
              window.PDFViewerApplication.pdfViewer.getPageView(0)?.detailView
                ?.renderingState === /* RenderingStates.FINISHED = */ 3
          );

          const handle = await createPromise(page, resolve => {
            const removedCanvases = [];
            const { remove } = Element.prototype;
            Element.prototype.remove = function () {
              if (this instanceof HTMLCanvasElement) {
                removedCanvases.push(this);
              }
              remove.call(this);
            };
            const controller = new AbortController();
            window.PDFViewerApplication.eventBus.on(
              "pagerender",
              ({ source }) => {
                if (source.pageView?.detailView !== source) {
                  return;
                }
                controller.abort();
                source.reset({ keepCanvas: true });
                Element.prototype.remove = remove;
                resolve(removedCanvases.map(c => [c.width, c.height]));
              },
              { signal: controller.signal }
            );
            const container = document.getElementById("viewerContainer");
            container.scrollTop += 1600;
            container.scrollLeft += 1100;
          });
          const sizes = await awaitPromise(handle);

          expect(sizes.length)
            .withContext(`In ${browserName}`)
            .toBeGreaterThan(0);
          expect(sizes)
            .withContext(`In ${browserName}`)
            .toEqual(sizes.map(() => [0, 0]));
        });
      });
    });
  });

  describe("SecondaryToolbar", () => {
    let pages;

    function normalizeRotation(rotation) {
      return ((rotation % 360) + 360) % 360;
    }

    function waitForRotationChanging(page, pagesRotation) {
      return page.evaluateHandle(
        rotation => [
          new Promise(resolve => {
            const { eventBus } = window.PDFViewerApplication;
            eventBus.on("rotationchanging", function handler(e) {
              if (rotation === undefined || e.pagesRotation === rotation) {
                resolve();
                eventBus.off("rotationchanging", handler);
              }
            });
          }),
        ],
        normalizeRotation(pagesRotation)
      );
    }

    beforeEach(async () => {
      pages = await loadAndWait("issue18694.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that the SecondaryToolbar doesn't close between rotations", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.click("#secondaryToolbarToggleButton");
          await page.waitForSelector("#secondaryToolbar", { hidden: false });

          for (let i = 1; i <= 4; i++) {
            const secondaryToolbarIsOpen = await page.evaluate(
              () => window.PDFViewerApplication.secondaryToolbar.isOpen
            );
            expect(secondaryToolbarIsOpen)
              .withContext(`In ${browserName}`)
              .toBeTrue();

            const rotation = i * 90;
            const handle = await waitForRotationChanging(page, rotation);

            await page.click("#pageRotateCw");
            await awaitPromise(handle);

            const pagesRotation = await page.evaluate(
              () => window.PDFViewerApplication.pdfViewer.pagesRotation
            );
            expect(pagesRotation)
              .withContext(`In ${browserName}`)
              .toBe(normalizeRotation(rotation));
          }
        })
      );
    });
  });

  describe("Filename with a hash sign", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("empty%23hash.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must extract the filename correctly", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const filename = await page.evaluate(() => document.title);

          expect(filename)
            .withContext(`In ${browserName}`)
            .toBe("empty#hash.pdf");
        })
      );
    });
  });

  describe("File param with an URL", () => {
    let pages;

    beforeEach(async () => {
      const baseURL = new URL(global.integrationBaseUrl);
      const url = `${baseURL.origin}/build/generic/web/compressed.tracemonkey-pldi-09.pdf`;
      pages = await loadAndWait(
        encodeURIComponent(url),
        ".textLayer .endOfContent"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must load and extract the filename correctly", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const filename = await page.evaluate(() => document.title);

          expect(filename)
            .withContext(`In ${browserName}`)
            .toBe("compressed.tracemonkey-pldi-09.pdf");
        })
      );
    });
  });

  describe("File param with encoded characters (issue 20420)", () => {
    let pages;

    beforeEach(async () => {
      const baseURL = new URL(global.integrationBaseUrl);
      const url = `${baseURL.origin}/build/generic/web/compressed.tracemonkey-pldi-09.pdf?token=%2Ffoo`;
      pages = await loadAndWait(
        encodeURIComponent(url),
        ".textLayer .endOfContent"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must not double-decode the file param", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pdfUrl = await page.evaluate(
            () => window.PDFViewerApplication.url
          );

          expect(pdfUrl)
            .withContext(`In ${browserName}`)
            .toContain("token=%2Ffoo");
          expect(pdfUrl)
            .withContext(`In ${browserName}`)
            .not.toContain("token=/foo");
        })
      );
    });
  });

  describe("File param with a relative URL and a query string (issue 20137)", () => {
    let pages;

    beforeEach(async () => {
      // The `file` parameter is `/test/pdfs/basicapi.pdf?token=%2Ffoo`.
      pages = await loadAndWait(
        "basicapi.pdf%3Ftoken%3D%252Ffoo",
        ".textLayer .endOfContent"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must not re-encode the file param", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pdfUrl = await page.evaluate(
            () => window.PDFViewerApplication.url
          );

          expect(pdfUrl)
            .withContext(`In ${browserName}`)
            .toBe("/test/pdfs/basicapi.pdf?token=%2Ffoo");
        })
      );
    });
  });

  describe("Keyboard scrolling on startup (bug 843653)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that keyboard scrolling works without having to give the focus to the viewer", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pdfViewer = await page.evaluateHandle(
            () => window.PDFViewerApplication.pdfViewer
          );

          // The viewer should not have the focus.
          const hasFocus = await pdfViewer.evaluate(viewer =>
            viewer.container.contains(document.activeElement)
          );
          expect(hasFocus).withContext(`In ${browserName}`).toBeFalse();

          let currentPageNumber = await pdfViewer.evaluate(
            viewer => viewer.currentPageNumber
          );
          expect(currentPageNumber).withContext(`In ${browserName}`).toBe(1);

          // Press the 'PageDown' key to check that it works.
          const handle = await waitForPageChanging(page);
          await page.keyboard.press("PageDown");
          await awaitPromise(handle);

          // The second page should be displayed.
          currentPageNumber = await pdfViewer.evaluate(
            viewer => viewer.currentPageNumber
          );
          expect(currentPageNumber).withContext(`In ${browserName}`).toBe(2);
        })
      );
    });
  });

  describe("Printing can be disallowed for some pdfs (bug 1978985)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "print_protection.pdf",
        "#passwordDialog",
        null,
        null,
        { enablePermissions: true }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that printing is disallowed", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.waitForSelector("#printButton", { visible: true });

          const selector = "#passwordDialog input#password";
          await page.waitForSelector(selector, { visible: true });
          await page.type(selector, "1234");
          await page.click("#passwordDialog button#passwordSubmit");

          await page.waitForSelector(".textLayer .endOfContent");

          // The print button should be hidden.
          await page.waitForSelector("#printButton", { hidden: true });
          await page.waitForSelector("#secondaryPrint", { hidden: true });

          const hasThrown = await page.evaluate(() => {
            try {
              window.print();
            } catch {
              return true;
            }
            return false;
          });
          expect(hasThrown).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });

  describe("Save/download disabled when supportsDownloading is false", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".textLayer .endOfContent",
        null,
        null,
        { supportsDownloading: false }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must hide the download buttons and skip save/download", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.waitForSelector("#downloadButton", { hidden: true });
          await waitAndClick(page, "#secondaryToolbarToggleButton");
          await page.waitForSelector("#secondaryDownload", { hidden: true });

          const triggered = await page.evaluate(async () => {
            const app = window.PDFViewerApplication;
            const calls = [];
            const saveDocument = app.pdfDocument.saveDocument.bind(
              app.pdfDocument
            );
            app.pdfDocument.saveDocument = (...args) => {
              calls.push("saveDocument");
              return saveDocument(...args);
            };

            // Each bail-out path dispatches a TESTING-only "downloadskipped"
            // event, so we can deterministically wait for all four attempts to
            // run to completion.
            let skipped = 0;
            const allSkipped = new Promise(resolve => {
              app.eventBus.on("downloadskipped", function listener() {
                if (++skipped === 4) {
                  app.eventBus.off("downloadskipped", listener);
                  resolve();
                }
              });
            });

            await app.download();
            await app.save();
            await app.downloadOrSave();
            app.eventBus.dispatch("download", { source: null });
            await allSkipped;

            return { calls, skipped, downloadManager: app.downloadManager };
          });
          expect(triggered.downloadManager)
            .withContext(`In ${browserName}`)
            .toBeNull();
          expect(triggered.calls).withContext(`In ${browserName}`).toEqual([]);
          expect(triggered.skipped).withContext(`In ${browserName}`).toBe(4);
        })
      );
    });
  });

  describe("Pinch-zoom", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        `.page[data-page-number = "1"] .endOfContent`,
        // Pin the zoom: the drift checked below is proportional to the zoom
        // level reached at the end of the pinch, and the default `page-fit`
        // depends on the size of the window.
        50
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("keeps the content under the pinch center fixed on the screen", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const rect = await getSpanRectFromText(page, 1, "type-stable");
          const originX = rect.x + rect.width / 2;
          const originY = rect.y + rect.height / 2;
          const rendered = await createPromise(page, resolve => {
            const cb = e => {
              if (e.pageNumber === 1) {
                window.PDFViewerApplication.eventBus.off(
                  "textlayerrendered",
                  cb
                );
                resolve();
              }
            };
            window.PDFViewerApplication.eventBus.on("textlayerrendered", cb);
          });
          // Spread the two fingers from 50 to 200 pixels apart: the first
          // moves are swallowed until the distance between them changed by
          // more than 35 pixels, hence a zoom factor of about 200/85 = 2.4.
          await pinch(page, {
            centerX: originX,
            centerY: originY,
            startGap: 25,
            endGap: 100,
          });
          await awaitPromise(rendered);

          const spanHandle = await page.evaluateHandle(() =>
            Array.from(
              document.querySelectorAll(
                '.page[data-page-number="1"] .textLayer span'
              )
            ).find(span => span.textContent.includes("type-stable"))
          );
          expect(await spanHandle.isIntersectingViewport())
            .withContext(`In ${browserName}`)
            .toBeTrue();

          // The text which was under the fingers must still be at the same
          // height: only vertically because a page which is larger than its
          // container isn't centered in it anymore.
          // A few pixels are tolerated because the origin is preserved by
          // scrolling: Chrome snaps the scroll offsets to the device pixels and
          // the discarded fractions show up as a small drift. It's exact in
          // Firefox, which keeps them.
          const newRect = await getSpanRectFromText(page, 1, "type-stable");
          expect(Math.abs(newRect.y + newRect.height / 2 - originY))
            .withContext(`In ${browserName}`)
            .toBeLessThan(5);
        })
      );
    });

    it("keeps the content under the fingers when they also move", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const rect = await getSpanRectFromText(page, 1, "type-stable");
          const originX = rect.x + rect.width / 2;
          const originY = rect.y + rect.height / 2;
          const centerDeltaY = -100;
          const rendered = await createPromise(page, resolve => {
            const cb = e => {
              if (e.pageNumber === 1) {
                window.PDFViewerApplication.eventBus.off(
                  "textlayerrendered",
                  cb
                );
                resolve();
              }
            };
            window.PDFViewerApplication.eventBus.on("textlayerrendered", cb);
          });
          // Spread the fingers, like above, but move them up at the same time:
          // the zoom origin then follows the gesture instead of being fixed.
          await pinch(page, {
            centerX: originX,
            centerY: originY,
            centerDeltaY,
            startGap: 25,
            endGap: 100,
          });
          await awaitPromise(rendered);

          // The text which was under the fingers must have followed them, hence
          // the same tolerance as above applies.
          const newRect = await getSpanRectFromText(page, 1, "type-stable");
          expect(
            Math.abs(newRect.y + newRect.height / 2 - (originY + centerDeltaY))
          )
            .withContext(`In ${browserName}`)
            .toBeLessThan(5);
        })
      );
    });

    it("keeps the page under the pinch center far from the document start (bug 2100636)", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pageNumber = "12";
          await page.evaluate(n => {
            window.PDFViewerApplication.pdfViewer.currentPageNumber = Number(n);
          }, pageNumber);
          const selector = `.page[data-page-number = "${pageNumber}"]`;
          await page.waitForSelector(`${selector} .endOfContent`);

          const { x, y, width, height } = await getRect(page, selector);
          const centerX = x + width / 2;
          const centerY = y + height / 2;
          const getState = () =>
            page.evaluate(
              (cx, cy) => ({
                scale: window.PDFViewerApplication.pdfViewer.currentScale,
                pageNumber: document.elementFromPoint(cx, cy)?.closest(".page")
                  ?.dataset.pageNumber,
              }),
              centerX,
              centerY
            );

          let state = await getState();
          expect(state.pageNumber).withContext(browserName).toBe(pageNumber);
          for (const [startGap, endGap] of [
            [25, 100],
            [100, 25],
          ]) {
            await pinch(page, { centerX, centerY, startGap, endGap });
            const previousScale = state.scale;
            state = await getState();
            const context = `In ${browserName}, ${startGap} -> ${endGap}`;
            expect(state.scale).withContext(context).not.toBe(previousScale);
            expect(state.pageNumber).withContext(context).toBe(pageNumber);
          }
        })
      );
    });

    it("keeps pinching when going from three fingers back to two", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const getScale = () =>
            page.evaluate(
              () => window.PDFViewerApplication.pdfViewer.currentScale
            );
          const centerX = 300,
            centerY = 400;
          const initialScale = await getScale();
          const minDistance = await page.evaluate(
            () =>
              window.PDFViewerApplication._touchManager
                .MIN_TOUCH_DISTANCE_TO_PINCH
          );
          let scale;

          // Spread the two fingers well past the dead zone, which zooms in.
          await pinch(page, {
            centerX,
            centerY,
            startGap: 25,
            endGap: 100,
            beforeEnd: async ([finger0, finger1]) => {
              scale = await getScale();
              expect(scale)
                .withContext(`In ${browserName}`)
                .toBeGreaterThan(initialScale);

              // A third finger lands and is lifted right away: the pinch in
              // progress mustn't have to earn the dead zone all over again.
              const finger2 = await page.touchscreen.touchStart(
                centerX,
                centerY + 200
              );
              await finger2.end();

              // Hence this move, at half the dead-zone distance, still zooms.
              await finger1.move(centerX + 100 + minDistance / 2, centerY);
            },
          });

          expect(await getScale())
            .withContext(`In ${browserName}`)
            .toBeGreaterThan(scale);
        })
      );
    });
  });

  describe("Two-finger pan", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        `.page[data-page-number = "1"] .endOfContent`
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    const getScrollTop = page =>
      page.evaluate(() => document.querySelector("#viewerContainer").scrollTop);

    // Return the scroll delta for a two-finger translation without scaling.
    async function twoFingerDrag(page, dy) {
      const before = await getScrollTop(page);
      await pinch(page, {
        centerX: 200,
        centerY: 400,
        centerDeltaY: dy,
        startGap: 50,
      });
      return (await getScrollTop(page)) - before;
    }

    it("scrolls the viewer when two fingers move together", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const scale = await page.evaluate(
            () => window.PDFViewerApplication.pdfViewer.currentScale
          );

          const scrolled = await twoFingerDrag(page, -150);

          // A pure pan changes the scroll position, not the scale. The content
          // follows the fingers, hence the scrolling matches their movement: a
          // few pixels are tolerated because Chrome snaps the scroll offsets to
          // the device pixels.
          expect(scrolled)
            .withContext(`In ${browserName}`)
            .toBeGreaterThan(145);
          expect(scrolled).withContext(`In ${browserName}`).toBeLessThan(155);
          expect(
            await page.evaluate(
              () => window.PDFViewerApplication.pdfViewer.currentScale
            )
          )
            .withContext(`In ${browserName}`)
            .toEqual(scale);
        })
      );
    });

    it("scrolls the viewer in highlighting mode", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // The text layer sets `touch-action: none` in this mode, hence the
          // scrolling below can only come from this manager, not from the
          // browser.
          await switchToEditor("Highlight", page);
          await page.waitForSelector(".textLayer.highlighting");

          const scrolled = await twoFingerDrag(page, -150);
          expect(scrolled)
            .withContext(`In ${browserName}`)
            .toBeGreaterThan(145);
          expect(scrolled).withContext(`In ${browserName}`).toBeLessThan(155);
        })
      );
    });

    it("doesn't pan while a dialog is open", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.click("#secondaryToolbarToggleButton");
          await page.waitForSelector("#secondaryToolbar", { hidden: false });
          await page.click("#documentProperties");
          await page.waitForSelector("#documentPropertiesDialog", {
            hidden: false,
          });

          expect(await twoFingerDrag(page, -150))
            .withContext(`In ${browserName}`)
            .toEqual(0);
        })
      );
    });
  });

  describe("Outline tree shift-click toggle (PR 20740)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "nested_outline.pdf",
        "#viewsManagerToggleButton"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should only toggle the clicked item's subtree, not the whole outline", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Open the sidebar.
          await showViewsManager(page);

          // Switch to outline view.
          await page.click("#viewsManagerSelectorButton");
          await page.waitForSelector("#outlinesViewMenu", { visible: true });
          await page.click("#outlinesViewMenu");

          // Wait for the outline tree to render with nesting (toggle buttons).
          await page.waitForSelector("#outlinesView.withNesting");

          // Initially all three top-level togglers must be expanded.
          const initialHiddenCount = await page.$$eval(
            "#outlinesView > .treeItem > .treeItemToggler",
            togglers =>
              togglers.filter(t => t.classList.contains("treeItemsHidden"))
                .length
          );
          expect(initialHiddenCount).withContext(`In ${browserName}`).toBe(0);

          // Shift-click the first top-level toggler (section "1. Introduction")
          // to collapse only its subtree.
          // The toggler has width/height 0 (visual content via ::before), so
          // we dispatch the MouseEvent directly rather than using page.click().
          await page.evaluate(() => {
            const toggler = document.querySelector(
              "#outlinesView > .treeItem:nth-child(1) > .treeItemToggler"
            );
            toggler.dispatchEvent(
              new MouseEvent("click", {
                shiftKey: true,
                bubbles: true,
                cancelable: true,
              })
            );
          });

          // Section 1's toggler must now be collapsed.
          const section1Collapsed = await page.$eval(
            "#outlinesView > .treeItem:nth-child(1) > .treeItemToggler",
            t => t.classList.contains("treeItemsHidden")
          );
          expect(section1Collapsed).withContext(`In ${browserName}`).toBeTrue();

          // Sections 2 and 3 must remain expanded (the bug collapsed the whole
          // outline by passing `this.container` instead of
          // `target.parentNode`).
          const otherHiddenCount = await page.$$eval(
            "#outlinesView > .treeItem:nth-child(n+2) > .treeItemToggler",
            togglers =>
              togglers.filter(t => t.classList.contains("treeItemsHidden"))
                .length
          );
          expect(otherHiddenCount).withContext(`In ${browserName}`).toBe(0);
        })
      );
    });
  });

  describe("Find current outline item scrolls into view (PR 20742)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "freeculture.pdf",
        ".textLayer .endOfContent",
        null,
        null,
        null,
        { width: 1280, height: 600 }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must scroll the selected outline item into the visible sidebar area", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Open the sidebar.
          await showViewsManager(page);

          // Switch to outline view.
          await page.click("#viewsManagerSelectorButton");
          await waitAndClick(page, "#outlinesViewMenu");

          // Wait for the outline tree to render.
          await page.waitForSelector("#outlinesView .treeItem", {
            visible: true,
          });

          // Navigate to page 310, which maps to a nested outline item inside
          // a collapsed parent; _scrollToCurrentTreeItem will expand the parent
          // and scroll the item into view.
          await page.evaluate(() => {
            window.PDFViewerApplication.page = 310;
          });
          await page.waitForFunction(
            () => window.PDFViewerApplication.page === 310
          );
          await page.waitForSelector(
            ".page[data-page-number='310'] .textLayer .endOfContent"
          );

          await waitAndClick(
            page,
            "#viewsManagerCurrentOutlineButton:not(:disabled)"
          );

          // Wait for an outline item to receive the "selected" class.
          const itemSelector =
            "#outlinesView .treeItemToggler:not(.treeItemsHidden) + a + .treeItems > .treeItem.selected";
          const item = await page.waitForSelector(itemSelector, {
            visible: true,
          });
          const isVisible = await item.isIntersectingViewport();
          expect(isVisible).withContext(`In ${browserName}`).toBeTrue();
          await waitForTextToBe(page, itemSelector, "Fire Lots of Lawyers");
        })
      );
    });
  });

  describe("Scroll into view", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey_annotation_on_page_8.pdf",
        `.page[data-page-number = "1"] .endOfContent`
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("Check that the top right corner of the annotation is centered vertically", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const handle = await page.evaluateHandle(() => [
            new Promise(resolve => {
              const container = document.getElementById("viewerContainer");
              container.addEventListener("scrollend", resolve, {
                once: true,
              });
              window.PDFViewerApplication.pdfLinkService.goToXY(
                8,
                43.55,
                198.36,
                {
                  center: "vertical",
                }
              );
            }),
          ]);
          await awaitPromise(handle);
          const annotationSelector =
            ".page[data-page-number='8'] .stampAnnotation";
          await page.waitForSelector(annotationSelector, { visible: true });
          const rect = await getRect(page, annotationSelector);
          const containerRect = await getRect(page, "#viewerContainer");
          expect(
            Math.abs(
              2 * (Math.ceil(rect.y) - containerRect.y) - containerRect.height
            )
          )
            .withContext(`In ${browserName}`)
            .toBeLessThanOrEqual(1);
        })
      );
    });
  });

  describe("Outline with SE (Structure Element) entries", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "outlines_se.pdf",
        `.page[data-page-number="1"] .endOfContent`
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should navigate to the correct page when clicking an outline item with an SE entry", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Open the sidebar.
          await showViewsManager(page);

          // Switch to the outline view.
          await page.click("#viewsManagerSelectorButton");
          await page.waitForSelector("#outlinesViewMenu", { visible: true });
          await page.click("#outlinesViewMenu");

          for (let i = 2; i >= 1; i--) {
            await waitAndClick(
              page,
              `#outlinesView .treeItem .treeItem:nth-child(${i}) a`
            );
            await page.waitForFunction(
              pageNum => window.PDFViewerApplication.page === pageNum,
              {},
              i
            );
          }
        })
      );
    });
  });

  describe("Double-click on title collapses/expands all outline items", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "nested_outline.pdf",
        "#viewsManagerToggleButton"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should collapse all outline items on first double-click and expand them on second", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await showViewsManager(page);

          await page.click("#viewsManagerSelectorButton");
          await page.waitForSelector("#outlinesViewMenu", { visible: true });
          await page.click("#outlinesViewMenu");
          await page.waitForSelector("#outlinesView.withNesting");

          // Initially all togglers must be expanded (none hidden).
          const initialHiddenCount = await page.$$eval(
            "#outlinesView .treeItemToggler",
            togglers =>
              togglers.filter(t => t.classList.contains("treeItemsHidden"))
                .length
          );
          expect(initialHiddenCount).withContext(`In ${browserName}`).toBe(0);

          // Double-click the title label (not on a button) to collapse all.
          await page.click("#viewsManagerHeaderLabel", { count: 2 });
          await page.waitForFunction(
            () =>
              document.querySelectorAll(
                "#outlinesView .treeItemToggler:not(.treeItemsHidden)"
              ).length === 0
          );

          // Double-click again to expand all.
          await page.click("#viewsManagerHeaderLabel", { count: 2 });
          await page.waitForFunction(
            () =>
              document.querySelectorAll(
                "#outlinesView .treeItemToggler.treeItemsHidden"
              ).length === 0
          );
        })
      );
    });
  });

  describe("Double-click on title resets all layer checkboxes", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue17679.pdf", "#viewsManagerToggleButton");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("should restore all layer checkboxes to checked after unchecking them", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Uncheck all checkboxes.
          const checkboxes = await openLayersView(page);
          for (const checkbox of checkboxes) {
            await checkbox.click();
          }
          await page.waitForSelector("#layersView:not(:has(:checked))");

          // Double-click the title label to reset layers to their default
          // state.
          await page.click("#viewsManagerHeaderLabel", { count: 2 });

          await page.waitForSelector(
            `#layersView:not(:has(input[type="checkbox"]:not(:checked)))`
          );
        })
      );
    });
  });

  describe("Showing/hiding treeItems should work after reseting all layers", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("bug1737260.pdf", "#viewsManagerToggleButton");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("treeItemToggler should work after resetting all layers", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await openLayersView(page);

          // Check that the treeItems are visible initially.
          await page.waitForSelector(
            "#layersView .treeItemToggler:not(.treeItemsHidden)"
          );

          const handle = await createPromise(page, resolve => {
            window.PDFViewerApplication.eventBus.on("layersloaded", resolve, {
              once: true,
            });
          });
          // Double-click the title label to reset layers to their default
          // state.
          await page.click("#viewsManagerHeaderLabel", { count: 2 });
          await awaitPromise(handle);

          // Check that the treeItems are still visible after resetting.
          await page.waitForSelector(
            "#layersView .treeItemToggler:not(.treeItemsHidden)"
          );

          await page.$eval("#layersView .treeItemToggler", toggler =>
            toggler.click()
          );
          // Check that clicking on the treeItemToggler hides the treeItems.
          await page.waitForSelector(
            "#layersView .treeItemToggler.treeItemsHidden"
          );
        })
      );
    });
  });

  describe("PDFPrintService", () => {
    let pages;

    function loadPrintTest(filename, selector, setup) {
      return loadAndWait(filename, selector, null, {
        prePageSetup: page => page.evaluateOnNewDocument(setup),
        earlySetup: () => {
          window.print = () => {
            window._printResult = window._capturePrint();
          };
        },
      });
    }

    async function printAndCapture(page) {
      const result = await createPromise(page, resolve => {
        window.addEventListener(
          "afterprint",
          () => resolve(window._printResult),
          { once: true }
        );
      });
      await waitAndClick(page, "#printButton");
      return awaitPromise(result);
    }

    afterEach(async () => {
      if (pages) {
        await closePages(pages);
        pages = null;
      }
    });

    it("prints user-selected layer visibility and retains untouched print defaults (bug 2099520)", async () => {
      pages = await loadPrintTest("bug2099520.pdf", ".page canvas", () => {
        window._capturePrint = () => {
          const layerCount = 4;
          const image = document.querySelector("#printContainer img");
          const ctx = new OffscreenCanvas(layerCount, 1).getContext("2d");
          // Sample the centers of the four layer rectangles.
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(image, 0, 0, layerCount, 1);
          const { data } = ctx.getImageData(0, 0, layerCount, 1);
          return Array.from(data).filter((_, index) => index % 4 === 0);
        };
      });

      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const [shown, hidden] = await openLayersView(page);
          await shown.click();
          await hidden.click();

          // Hidden layers leave the paper white.
          expect(await printAndCapture(page))
            .withContext(`In ${browserName}`)
            .toEqual([255, 0, 255, 0]);
        })
      );
    });

    it("keeps print image blob URLs accessible until destroy() is called (issue #19988)", async () => {
      pages = await loadPrintTest(
        "basicapi.pdf",
        ".textLayer .endOfContent",
        () => {
          // Track blob URLs created after print rendering starts.
          let trackPrintURLs = false;
          const printURLs = [];
          const createObjectURL = URL.createObjectURL.bind(URL);
          URL.createObjectURL = blob => {
            const url = createObjectURL(blob);
            if (trackPrintURLs) {
              printURLs.push(url);
            }
            return url;
          };
          window.addEventListener("beforeprint", () => {
            trackPrintURLs = true;
          });

          window._capturePrint = () => {
            if (navigator.userAgent.includes("Firefox")) {
              // Firefox re-fetches blob URLs when rendering the preview.
              return Promise.allSettled(printURLs.map(url => fetch(url))).then(
                results => results.map(({ status }) => status === "fulfilled")
              );
            }
            // Chrome uses the images that were already decoded.
            return Array.from(
              document.querySelectorAll("#printContainer img"),
              img => img.complete && img.naturalWidth > 0
            );
          };
        }
      );

      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const accessible = await printAndCapture(page);
          expect(accessible.length)
            .withContext(`In ${browserName}: print pages were rendered`)
            .toBeGreaterThan(0);
          expect(accessible.every(Boolean))
            .withContext(`In ${browserName}: print images were accessible`)
            .toBeTrue();
        })
      );
    });

    // A constructable stylesheet lets the viewer apply the print page size
    // under viewer.html's Content Security Policy.
    it("applies the print @page rule under CSP", async () => {
      pages = await loadPrintTest(
        "basicapi.pdf",
        ".textLayer .endOfContent",
        () => {
          window._capturePrint = () =>
            document.adoptedStyleSheets.some(sheet =>
              Array.from(sheet.cssRules).some(rule =>
                rule.cssText.includes("@page")
              )
            );
        }
      );

      await Promise.all(
        pages.map(async ([browserName, page]) => {
          expect(await printAndCapture(page))
            .withContext(`In ${browserName}`)
            .toBeTrue();
        })
      );
    });
  });

  describe("Open a new PDF via the file input", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    // The "Open" input wraps the chosen file in a blob URL,
    // which the worker then fetches. `connect-src` in the production CSP must
    // therefore allow `blob:` — see web/viewer.html.
    it("must load a PDF picked through the file input (blob URL)", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const fileInput = await page.$("#fileInput");
          await fileInput.uploadFile(
            path.join(__dirname, "../pdfs/basicapi.pdf")
          );

          await page.waitForFunction(
            () => window.PDFViewerApplication.pdfDocument?.numPages === 3
          );
        })
      );
    });
  });

  describe("Editing stays disabled after opening another PDF (issue 21899)", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "tracemonkey.pdf",
        ".textLayer .endOfContent",
        undefined,
        undefined,
        { annotationEditorMode: -1 }
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must not enable editing for the new document", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const isEditingDisabled = () =>
            window.PDFViewerApplication.pdfViewer.annotationEditorMode === -1;

          expect(await page.evaluate(isEditingDisabled))
            .withContext(`In ${browserName}`)
            .toBeTrue();

          // Editor manager creation, if enabled, precedes "pagesinit".
          const handle = await createPromise(page, resolve => {
            window.PDFViewerApplication.eventBus.on("pagesinit", resolve, {
              once: true,
            });
          });
          const fileInput = await page.$("#fileInput");
          await fileInput.uploadFile(
            path.join(__dirname, "../pdfs/basicapi.pdf")
          );
          await awaitPromise(handle);

          expect(await page.evaluate(isEditingDisabled))
            .withContext(`In ${browserName}`)
            .toBeTrue();
        })
      );
    });
  });

  describe("Preferences", () => {
    describe('handles "updatedPreference" event correctly', () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait("empty.pdf", ".textLayer .endOfContent");
      });

      afterEach(async () => {
        await closePages(pages);
      });

      async function getToolbarState(page) {
        return page.evaluate(() => ({
          density: document
            .getElementsByTagName("html")[0]
            .getAttribute("data-toolbar-density"),
          height: document.getElementById("toolbarContainer").clientHeight,
        }));
      }

      it("changes the toolbar height", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const initial = await getToolbarState(page);
            expect(initial.density).toEqual("normal");
            expect(initial.height).toEqual(32);

            // Update the preference to change the toolbar height.
            await page.evaluate(() => {
              const event = new CustomEvent("updatedPreference", {
                bubbles: true,
                cancelable: true,
                detail: { name: "toolbarDensity", value: 2 },
              });
              window.dispatchEvent(event);
            });
            await page.waitForFunction(
              `document.getElementsByTagName("html")[0].getAttribute("data-toolbar-density") !== "normal"`
            );

            const changed = await getToolbarState(page);
            expect(changed.density).toEqual("touch");
            expect(changed.height).toEqual(44);
          })
        );
      });
    });
  });
});
