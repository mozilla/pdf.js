/* Copyright 2020 Mozilla Foundation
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
  closePages,
  getAnnotationSelector,
  getAnnotationStorage,
  getQuerySelector,
  getRect,
  getSelector,
  loadAndWait,
  switchToEditor,
  waitForEntryInStorage,
  waitForSandboxTrip,
  waitForScripting,
  waitForSelectedEditor,
  waitForTextToBe,
  waitForTooltipToBe,
  withPages,
} from "./test_utils.mjs";

describe("Annotation highlight", () => {
  describe("annotation-highlight.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "annotation-highlight.pdf",
        getAnnotationSelector("19R")
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check the popup position in the DOM", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const highlightSelector = getAnnotationSelector("19R");
          const popupSelector = getAnnotationSelector("21R");
          const areSiblings = await page.evaluate(
            (highlightSel, popupSel) => {
              const highlight = document.querySelector(highlightSel);
              const popup = document.querySelector(popupSel);
              return highlight.nextElementSibling === popup;
            },
            highlightSelector,
            popupSelector
          );
          expect(areSiblings).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });

    it("must show a popup on mouseover", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          let hidden = await page.$eval(
            getAnnotationSelector("21R"),
            el => el.hidden
          );
          expect(hidden).withContext(`In ${browserName}`).toBeTrue();
          await page.hover(getAnnotationSelector("19R"));
          await page.waitForSelector(getAnnotationSelector("21R"), {
            visible: true,
            timeout: 0,
          });
          hidden = await page.$eval(
            getAnnotationSelector("21R"),
            el => el.hidden
          );
          expect(hidden).withContext(`In ${browserName}`).toBeFalse();
        })
      );
    });
  });

  describe("Check that widget annotations are in front of highlight ones", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("bug1883609.pdf", getAnnotationSelector("23R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must click on widget annotations", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          for (const i of [23, 22, 14]) {
            await page.click(getAnnotationSelector(`${i}R`));
            await page.waitForSelector(`#pdfjs_internal_id_${i}R:focus-within`);
          }
        })
      );
    });
  });
});

describe("Checkbox annotation", () => {
  describe("issue12706.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue12706.pdf", getAnnotationSelector("63R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must let checkboxes with the same name behave like radio buttons", async () => {
      const selectors = [63, 70, 79].map(n => getAnnotationSelector(`${n}R`));
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          for (const selector of selectors) {
            await page.click(selector);
            await page.waitForFunction(
              `document.querySelector('${selector} input').checked`
            );

            for (const otherSelector of selectors) {
              const checked = await page.$eval(
                `${otherSelector} input`,
                el => el.checked
              );
              expect(checked)
                .withContext(`In ${browserName}`)
                .toBe(selector === otherSelector);
            }
          }
        })
      );
    });
  });

  describe("issue15597.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue15597.pdf", getAnnotationSelector("7R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check the checkbox", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const selector = getAnnotationSelector("7R");
          await page.click(selector);
          await page.waitForFunction(
            `document.querySelector('${selector} input').checked`
          );
          expect(true).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });

  describe("bug1847733.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("bug1847733.pdf", getAnnotationSelector("18R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check the checkbox", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const selectors = [18, 30, 42, 54].map(id =>
            getAnnotationSelector(`${id}R`)
          );
          for (const selector of selectors) {
            await page.click(selector);
            await page.waitForFunction(
              `document.querySelector('${selector} input').checked`
            );
          }
        })
      );
    });
  });
});

describe("Text widget", () => {
  describe("issue13271.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue13271.pdf", getAnnotationSelector("24R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must update all the fields with the same value", async () => {
      const base = "hello world";
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.type(getSelector("25R"), base);
          await page.waitForFunction(`${getQuerySelector("24R")}.value !== ""`);
          await page.waitForFunction(`${getQuerySelector("26R")}.value !== ""`);

          let text = await page.$eval(getSelector("24R"), el => el.value);
          expect(text).withContext(`In ${browserName}`).toEqual(base);

          text = await page.$eval(getSelector("26R"), el => el.value);
          expect(text).withContext(`In ${browserName}`).toEqual(base);
        })
      );
    });
  });

  describe("issue16473.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue16473.pdf", getAnnotationSelector("22R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must reset a formatted value after a change", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.type(getSelector("22R"), "a");
          await page.keyboard.press("Tab");
          await page.waitForFunction(
            `${getQuerySelector("22R")}.value !== "Hello world"`
          );

          const text = await page.$eval(getSelector("22R"), el => el.value);
          expect(text).withContext(`In ${browserName}`).toEqual("aHello World");
        })
      );
    });
  });
});

describe("Link annotations with internal destinations", () => {
  describe("bug1708041.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "bug1708041.pdf",
        ".page[data-page-number='1'] .annotationLayer"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must click on a link and check if it navigates to the correct page", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const pageOneSelector = ".page[data-page-number='1']";
          const linkSelector = `${pageOneSelector} #pdfjs_internal_id_42R`;
          await page.waitForSelector(linkSelector);
          await waitForTooltipToBe(page, linkSelector, "Go to the last page");
          await page.click(linkSelector);
          const pageSixTextLayerSelector =
            ".page[data-page-number='6'] .textLayer";
          await page.waitForSelector(pageSixTextLayerSelector, {
            visible: true,
          });
          await page.waitForFunction(
            sel => {
              const textLayer = document.querySelector(sel);
              return document.activeElement === textLayer;
            },
            {},
            pageSixTextLayerSelector
          );
        })
      );
    });
  });
});

describe("Annotation and storage", () => {
  describe("issue14023.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue14023.pdf", getAnnotationSelector("64R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must let checkboxes with the same name behave like radio buttons", async () => {
      const text1 = "hello world!";
      const text2 = "!dlrow olleh";
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // Text field.
          await page.type(getSelector("64R"), text1);
          // Checkbox.
          await page.click(getAnnotationSelector("65R"));
          // Radio.
          await page.click(getAnnotationSelector("67R"));

          for (const [pageNumber, textId, checkId, radio1Id, radio2Id] of [
            [2, "18R", "19R", "21R", "20R"],
            [5, "23R", "24R", "22R", "25R"],
          ]) {
            await page.evaluate(n => {
              window.document
                .querySelector(`[data-page-number="${n}"][class="page"]`)
                .scrollIntoView();
            }, pageNumber);

            // Need to wait to have a displayed text input.
            await page.waitForSelector(getSelector(textId), { timeout: 0 });

            const text = await page.$eval(getSelector(textId), el => el.value);
            expect(text).withContext(`In ${browserName}`).toEqual(text1);

            let checked = await page.$eval(
              getSelector(checkId),
              el => el.checked
            );
            expect(checked).toBeTrue();

            checked = await page.$eval(getSelector(radio1Id), el => el.checked);
            expect(checked).toBeFalse();

            checked = await page.$eval(getSelector(radio2Id), el => el.checked);
            expect(checked).toBeFalse();
          }

          // Change data on page 5 and check that other pages changed.
          // Text field.
          await page.type(getSelector("23R"), text2);
          // Checkbox.
          await page.click(getAnnotationSelector("24R"));
          // Radio.
          await page.click(getAnnotationSelector("25R"));

          for (const [pageNumber, textId, checkId, radio1Id, radio2Id] of [
            [1, "64R", "65R", "67R", "68R"],
            [2, "18R", "19R", "21R", "20R"],
          ]) {
            await page.evaluate(n => {
              window.document
                .querySelector(`[data-page-number="${n}"][class="page"]`)
                .scrollIntoView();
            }, pageNumber);

            // Need to wait to have a displayed text input.
            await page.waitForSelector(getSelector(textId), { timeout: 0 });

            const text = await page.$eval(getSelector(textId), el => el.value);
            expect(text)
              .withContext(`In ${browserName}`)
              .toEqual(text2 + text1);

            let checked = await page.$eval(
              getSelector(checkId),
              el => el.checked
            );
            expect(checked).toBeFalse();

            checked = await page.$eval(getSelector(radio1Id), el => el.checked);
            expect(checked).toBeFalse();

            checked = await page.$eval(getSelector(radio2Id), el => el.checked);
            expect(checked).toBeFalse();
          }
        })
      );
    });
  });
});

describe("Annotation clipping", () => {
  it("only hits the part of the stamp inside the page", async () => {
    const selector = getAnnotationSelector("14R");
    await withPages("red_stamp.pdf", selector, async (browserName, page) => {
      const { x, y, height } = await getRect(page, ".annotationLayer");
      const outsideX = x - 10;
      const rect = await getRect(page, selector);
      expect(rect.x).withContext(`In ${browserName}`).toBeLessThan(outsideX);

      const hits = await page.$eval(
        selector,
        (stamp, xs, midY) =>
          xs.map(pointX =>
            document.elementsFromPoint(pointX, midY).includes(stamp)
          ),
        [outsideX, x + 10],
        y + height / 2
      );
      expect(hits).withContext(`In ${browserName}`).toEqual([false, true]);
    });
  });

  it("clips form controls and separate comment buttons to the page bounds", async () => {
    for (const [file, selector] of [
      ["issue12706.pdf", `${getAnnotationSelector("63R")} input`],
      [
        "comments.pdf",
        `${getAnnotationSelector("612R")} + .annotationCommentButton`,
      ],
    ]) {
      await withPages(
        file,
        selector,
        async (browserName, page) => {
          const [boxEdge, clipEdge, overflow] = await page.$eval(
            selector,
            control => {
              const box = control.closest("section") || control;
              box.style.left = "auto";
              box.style.right = "0";
              const clip = control.closest(".annotationLayerContent");
              return [
                box.getBoundingClientRect().right,
                clip?.getBoundingClientRect().right,
                clip && getComputedStyle(clip).overflowX,
              ];
            }
          );
          const { x, width } = await getRect(page, ".annotationLayer");
          const context = `${file} in ${browserName}`;
          expect(boxEdge)
            .withContext(context)
            .toBeCloseTo(x + width, 2);
          expect(clipEdge)
            .withContext(context)
            .toBeCloseTo(x + width, 2);
          expect(overflow).withContext(context).toBe("clip");
        },
        { zoom: 25, options: { enableComment: true } }
      );
    }
  });

  it("keeps the open popup visible and scrollable outside its page", async () => {
    const annotation = getAnnotationSelector("612R");
    for (const [enableComment, trigger, popupSelector] of [
      [false, annotation, ".popupAnnotation:not([hidden])"],
      [true, `${annotation} + .annotationCommentButton`, "#commentPopup"],
    ]) {
      await withPages(
        "comments.pdf",
        trigger,
        async (browserName, page) => {
          await page.focus(trigger);
          await page.keyboard.press("Enter");
          const popup = await page.waitForSelector(popupSelector, {
            visible: true,
          });
          const [visible, scrollable] = await popup.evaluate(element => {
            const nextPage = document.querySelector(
              '.page[data-page-number="2"]'
            );
            // Put the popup over the next page, inside the browser viewport.
            element.style.left = "40%";
            element.style.top = "110%";
            const { x, y } = element.getBoundingClientRect();
            const hits = document.elementsFromPoint(x + 5, y + 5);
            const isVisible =
              element.contains(hits[0]) &&
              hits.some(hit => nextPage.contains(hit));

            // Make the popup extend below the last page.
            const container = document.getElementById("viewerContainer");
            const { scrollHeight } = container;
            element.style.height = `${scrollHeight}px`;
            return [isVisible, container.scrollHeight > scrollHeight];
          });
          const context = `${popupSelector} in ${browserName}`;
          expect(visible).withContext(context).toBeTrue();
          expect(scrollable).withContext(context).toBeTrue();
        },
        { zoom: 25, options: { enableComment } }
      );
    }
  });

  it("keeps a comment popup above a selected editor", async () => {
    const note = getAnnotationSelector("4R");
    await withPages(
      "annotation-text-without-popup.pdf",
      note,
      async (browserName, page) => {
        await switchToEditor("FreeText", page);
        const layer = await getRect(page, ".annotationEditorLayer");
        await page.mouse.click(layer.x + 100, layer.y + 100);
        await page.type(".freeTextEditor .internal", "Selected editor");
        await page.keyboard.press("Escape");

        await page.focus(note);
        await page.keyboard.press("Enter");
        const popup = await page.waitForSelector(
          ".annotationLayer #commentPopup",
          { visible: true }
        );
        const editor = await waitForSelectedEditor(page, ".freeTextEditor");
        const aboveEditor = await popup.evaluate((element, selected) => {
          element.style.left = selected.style.left;
          element.style.top = selected.style.top;
          const { x, y, width, height } = selected.getBoundingClientRect();
          const hits = document.elementsFromPoint(
            x + width / 2,
            y + height / 2
          );
          return element.contains(hits[0]) && hits.includes(selected);
        }, editor);
        expect(aboveEditor).withContext(`In ${browserName}`).toBeTrue();
      },
      { zoom: 100, options: { enableComment: true } }
    );
  });
});

describe("ResetForm action", () => {
  describe("resetform.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("resetform.pdf", getAnnotationSelector("63R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must reset all fields", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const base = "hello world";
          for (let i = 63; i <= 67; i++) {
            await page.type(getSelector(`${i}R`), base);
          }

          const selectors = [69, 71, 75].map(n =>
            getAnnotationSelector(`${n}R`)
          );
          for (const selector of selectors) {
            await page.click(selector);
          }

          await page.select(getSelector("78R"), "b");
          await page.select(getSelector("81R"), "f");

          await page.click(getAnnotationSelector("82R"));
          await page.waitForFunction(`${getQuerySelector("63R")}.value === ""`);

          for (let i = 63; i <= 68; i++) {
            const text = await page.$eval(getSelector(`${i}R`), el => el.value);
            expect(text).withContext(`In ${browserName}`).toEqual("");
          }

          const ids = [69, 71, 72, 73, 74, 75, 76, 77];
          for (const id of ids) {
            const checked = await page.$eval(
              getSelector(`${id}R`),
              el => el.checked
            );
            expect(checked).withContext(`In ${browserName}`).toBeFalse();
          }

          let selected = await page.$eval(
            `${getSelector("78R")} [value="a"]`,
            el => el.selected
          );
          expect(selected).withContext(`In ${browserName}`).toBeTrue();

          selected = await page.$eval(
            `${getSelector("81R")} [value="d"]`,
            el => el.selected
          );
          expect(selected).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });

    it("must reset some fields", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const base = "hello world";
          for (let i = 63; i <= 68; i++) {
            await page.type(getSelector(`${i}R`), base);
          }

          const selectors = [69, 71, 72, 73, 75].map(n =>
            getAnnotationSelector(`${n}R`)
          );
          for (const selector of selectors) {
            await page.click(selector);
          }

          await page.select(getSelector("78R"), "b");
          await page.select(getSelector("81R"), "f");

          await page.click(getAnnotationSelector("84R"));
          await page.waitForFunction(`${getQuerySelector("63R")}.value === ""`);

          for (let i = 63; i <= 68; i++) {
            const expected = (i - 3) % 2 === 0 ? "" : base;
            const text = await page.$eval(getSelector(`${i}R`), el => el.value);
            expect(text).withContext(`In ${browserName}`).toEqual(expected);
          }

          let ids = [69, 72, 73, 74, 76, 77];
          for (const id of ids) {
            const checked = await page.$eval(
              getSelector(`${id}R`),
              el => el.checked
            );
            expect(checked)
              .withContext(`In ${browserName + id}`)
              .toBeFalse();
          }

          ids = [71, 75];
          for (const id of ids) {
            const checked = await page.$eval(
              getSelector(`${id}R`),
              el => el.checked
            );
            expect(checked).withContext(`In ${browserName}`).toBeTrue();
          }

          let selected = await page.$eval(
            `${getSelector("78R")} [value="a"]`,
            el => el.selected
          );
          expect(selected).withContext(`In ${browserName}`).toBeTrue();

          selected = await page.$eval(
            `${getSelector("81R")} [value="f"]`,
            el => el.selected
          );
          expect(selected).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });

  describe("resetform_parent.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "resetform_parent.pdf",
        getAnnotationSelector("13R")
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    async function fillAll(page) {
      for (const id of ["7R", "9R", "12R"]) {
        await page.type(getSelector(id), "hello");
      }
    }

    async function getValues(page) {
      const values = [];
      for (const id of ["7R", "9R", "12R"]) {
        values.push(await page.$eval(getSelector(id), el => el.value));
      }
      return values;
    }

    it("must reset the kids of a field referenced in Fields", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await fillAll(page);
          await page.click(getAnnotationSelector("13R"));
          await page.waitForFunction(`${getQuerySelector("7R")}.value === ""`);

          expect(await getValues(page))
            .withContext(`In ${browserName}`)
            .toEqual(["", "hello", "hello"]);
        })
      );
    });

    it("must not reset the kids of an excluded field", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await fillAll(page);
          await page.click(getAnnotationSelector("14R"));
          await page.waitForFunction(`${getQuerySelector("9R")}.value === ""`);

          expect(await getValues(page))
            .withContext(`In ${browserName}`)
            .toEqual(["hello", "", ""]);
        })
      );
    });

    it("must reset the descendants of a non-terminal field name", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await fillAll(page);
          await page.click(getAnnotationSelector("15R"));
          await page.waitForFunction(`${getQuerySelector("12R")}.value === ""`);

          expect(await getValues(page))
            .withContext(`In ${browserName}`)
            .toEqual(["hello", "hello", ""]);
        })
      );
    });
  });

  describe("FreeText widget", () => {
    describe("issue14438.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "issue14438.pdf",
          getAnnotationSelector("10R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the FreeText annotation has a popup", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const selector = getAnnotationSelector("10R");
            await page.click(selector);
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden === false`
            );
          })
        );
      });
    });
  });

  describe("Ink widget and its popup after editing", () => {
    describe("annotation-caret-ink.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "annotation-caret-ink.pdf",
          getAnnotationSelector("25R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the Ink annotation has a popup", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const selector = getAnnotationSelector("25R");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden === false`
            );
            await page.click("#editorFreeText");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden === true`
            );
            await page.click("#editorFreeText");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden === false`
            );
          })
        );
      });
    });
  });

  describe("Don't use AP when /NeedAppearances is true", () => {
    describe("bug1844583.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "bug1844583.pdf",
          getAnnotationSelector("8R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check the content of the text field", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const text = await page.$eval(getSelector("8R"), el => el.value);
            expect(text)
              .withContext(`In ${browserName}`)
              .toEqual("Hello World");
          })
        );
      });
    });
  });

  describe("Toggle popup with keyboard", () => {
    describe("tagged_stamp.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "tagged_stamp.pdf",
          getAnnotationSelector("20R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the popup has the correct visibility", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const selector = getAnnotationSelector("21R");
            let hidden = await page.$eval(selector, el => el.hidden);
            expect(hidden).withContext(`In ${browserName}`).toBeTrue();

            await page.focus(getAnnotationSelector("20R"));
            await page.keyboard.press("Enter");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden !== true`
            );
            hidden = await page.$eval(selector, el => el.hidden);
            expect(hidden).withContext(`In ${browserName}`).toBeFalse();

            await page.keyboard.press("Enter");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden !== false`
            );
            hidden = await page.$eval(selector, el => el.hidden);
            expect(hidden).withContext(`In ${browserName}`).toBeTrue();

            await page.keyboard.press("Enter");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden !== true`
            );
            hidden = await page.$eval(selector, el => el.hidden);
            expect(hidden).withContext(`In ${browserName}`).toBeFalse();

            await page.keyboard.press("Escape");
            await page.waitForFunction(
              `document.querySelector('${selector}').hidden !== false`
            );
            hidden = await page.$eval(selector, el => el.hidden);
            expect(hidden).withContext(`In ${browserName}`).toBeTrue();
          })
        );
      });
    });
  });

  describe("Annotation with empty popup and aria", () => {
    describe("issue14438.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "highlights.pdf",
          getAnnotationSelector("693R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the highlight annotation has no popup and no aria-haspopup attribute", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const highlightSelector = getAnnotationSelector("693R");
            const popupSelector = getAnnotationSelector("694R");
            await page.waitForFunction(
              // No aria-haspopup attribute,
              `document.querySelector('${highlightSelector}').ariaHasPopup === null ` +
                // and no popup.
                `&& document.querySelector('${popupSelector}') === null`
            );
          })
        );
      });
    });
  });

  describe("Rotated annotation and its clickable area", () => {
    describe("rotated_ink.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "rotated_ink.pdf",
          getAnnotationSelector("18R")
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the clickable area has been rotated", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const rect = await getRect(page, getAnnotationSelector("18R"));
            const promisePopup = page.waitForSelector(
              getAnnotationSelector("19R"),
              { visible: true }
            );
            await page.mouse.move(
              rect.x + rect.width * 0.1,
              rect.y + rect.height * 0.9
            );
            await promisePopup;
          })
        );
      });
    });
  });

  describe("Text under some annotations", () => {
    describe("bug1885505.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "bug1885505.pdf",
          ":is(" +
            [56, 58, 60, 65]
              .map(id => getAnnotationSelector(`${id}R`))
              .join(", ") +
            ")"
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the text under a highlight annotation exist in the DOM", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await waitForTextToBe(
              page,
              `${getAnnotationSelector("56R")} mark`,
              "Languages"
            );
          })
        );
      });

      it("must check that the text under an underline annotation exist in the DOM", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await waitForTextToBe(
              page,
              `${getAnnotationSelector("58R")} u`,
              "machine"
            );
          })
        );
      });

      it("must check that the text under a squiggly annotation exist in the DOM", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await waitForTextToBe(
              page,
              `${getAnnotationSelector("60R")} u`,
              `paths through nested loops. We have implemented
a dynamic compiler for JavaScript based on our`
            );
          })
        );
      });

      it("must check that the text under a strikeout annotation exist in the DOM", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await waitForTextToBe(
              page,
              `${getAnnotationSelector("65R")} s`,
              "Experimentation,"
            );
          })
        );
      });
    });
  });

  describe("Annotation without popup and enableComment set to true", () => {
    describe("annotation-text-without-popup.pdf", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "annotation-text-without-popup.pdf",
          getAnnotationSelector("4R"),
          "page-fit",
          null,
          { enableComment: true }
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must check that the popup is shown", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            const rect = await getRect(page, getAnnotationSelector("4R"));

            // Hover the annotation, the popup should be visible.
            let promisePopup = page.waitForSelector("#commentPopup", {
              visible: true,
            });
            await page.mouse.move(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2
            );
            await promisePopup;

            // Move the mouse away, the popup should be hidden.
            promisePopup = page.waitForSelector("#commentPopup", {
              visible: false,
            });
            await page.mouse.move(
              rect.x - rect.width / 2,
              rect.y - rect.height / 2
            );
            await promisePopup;

            // Click the annotation, the popup should be visible.
            promisePopup = page.waitForSelector("#commentPopup", {
              visible: true,
            });
            await page.mouse.click(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2
            );
            await promisePopup;

            // Click again, the popup should be hidden.
            promisePopup = page.waitForSelector("#commentPopup", {
              visible: false,
            });
            await page.mouse.click(
              rect.x + rect.width / 2,
              rect.y + rect.height / 2
            );
            await promisePopup;
          })
        );
      });
    });
  });

  describe("Annotation order in the DOM", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "comments.pdf",
        ".page[data-page-number='1'] .annotationLayer #pdfjs_internal_id_661R"
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that annotations are in the visual order", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const sectionIds = await page.evaluate(() =>
            [
              ...document.querySelectorAll(
                ".page[data-page-number='1'] .annotationLayer section:not(.popupAnnotation)"
              ),
            ].map(el => el.id.split("_").pop())
          );
          expect(sectionIds)
            .withContext(`In ${browserName}`)
            .toEqual([
              "612R",
              "693R",
              "687R",
              "690R",
              "713R",
              "673R",
              "613R",
              "680R",
              "661R",
            ]);
        })
      );
    });
  });

  describe("bug 2026037", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("bug2026037.pdf", getAnnotationSelector("22R"));
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must check that spaces in a choice option display value are preserved", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          // The option's displayValue contains multiple consecutive spaces
          // ("A        B"). Browsers collapse spaces in textContent, so the
          // fix stores the original in a "display-value" attribute and uses
          // non-breaking spaces (\u00A0) in textContent.
          const displayAttr = await page.$eval(
            `${getSelector("22R")} option`,
            el => el.getAttribute("display-value")
          );
          expect(displayAttr)
            .withContext(`In ${browserName}`)
            .toEqual("A        B");

          const textContent = await page.$eval(
            `${getSelector("22R")} option`,
            el => el.textContent
          );
          expect(textContent)
            .withContext(`In ${browserName}`)
            .toEqual("A\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0\u00A0B");

          const exportValue = await page.$eval(
            `${getSelector("22R")} option`,
            el => el.value
          );
          expect(exportValue)
            .withContext(`In ${browserName}`)
            .toEqual("a        b");
        })
      );
    });
  });
});

describe("Choice widgets with duplicated export values (issue 22720)", () => {
  let pages;

  beforeEach(async () => {
    pages = await loadAndWait("issue22720.pdf", getAnnotationSelector("7R"));
  });

  afterEach(async () => {
    await closePages(pages);
  });

  const getSelectedIndices = (page, id) =>
    page.$eval(getSelector(id), el =>
      Array.from(el.selectedOptions, option => option.index)
    );

  it("must select the options from the indices or the first matching values", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        for (const [id, indices] of [
          ["7R", [1]],
          ["8R", [1]],
          ["9R", [3]],
          ["10R", [3]],
          ["11R", [1]],
          ["12R", [1, 3]],
          ["13R", [1]],
          ["14R", [2]],
          ["17R", [2]],
          ["20R", [3]],
          ["23R", [3]],
        ]) {
          expect(await getSelectedIndices(page, id))
            .withContext(`In ${browserName}, ${id}`)
            .toEqual(indices);
        }
      })
    );
  });

  it("must select the matching option on reset and from JS", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await waitForScripting(page);
        for (const [buttonId, choiceId, entry] of [
          ["15R", "14R", { value: "200" }],
          ["18R", "17R", { value: "200", indices: [1] }],
          ["21R", "20R", { value: "200" }],
        ]) {
          await page.click(getAnnotationSelector(buttonId));
          await waitForEntryInStorage(page, choiceId, entry);
          expect(await getSelectedIndices(page, choiceId))
            .withContext(`In ${browserName}, ${choiceId}`)
            .toEqual([1]);
        }
      })
    );
  });

  it("must keep the selected option among the duplicates with scripting", async () => {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        await waitForScripting(page);
        // 23R has a Keystroke script rejecting any change.
        for (const [id, picked] of [
          ["7R", 3],
          ["23R", 1],
        ]) {
          await page.$eval(
            getSelector(id),
            (el, index) => {
              el.selectedIndex = index;
              el.dispatchEvent(new Event("input"));
            },
            picked
          );
          await waitForSandboxTrip(page);

          expect(await getSelectedIndices(page, id))
            .withContext(`In ${browserName}, ${id}`)
            .toEqual([3]);
          const storage = await getAnnotationStorage(page);
          expect(storage[id])
            .withContext(`In ${browserName}, ${id}`)
            .toEqual({ value: "200", indices: [3] });
        }
      })
    );
  });
});

describe("RichMedia annotation", () => {
  describe("multimedia_annotations.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "multimedia_annotations.pdf",
        getAnnotationSelector("4R")
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must play the embedded video when clicking the play button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationSelector = getAnnotationSelector("4R");
          const buttonSelector = `${annotationSelector} .mediaPlayButton`;
          const videoSelector = `${annotationSelector} video.mediaContent`;

          // Initially only the play button (over the poster) is shown.
          await page.waitForSelector(buttonSelector, { timeout: 0 });
          await page.click(buttonSelector);

          // Clicking it loads the embedded media into a <video> element.
          await page.waitForSelector(videoSelector, { timeout: 0 });
          const hasSource = await page.$eval(videoSelector, el =>
            el.src.startsWith("blob:")
          );
          expect(hasSource).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });

    it("must play the embedded audio when clicking the play button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationSelector = getAnnotationSelector("5R");
          const buttonSelector = `${annotationSelector} .mediaPlayButton`;
          const audioSelector = `${annotationSelector} audio.mediaContent`;

          // Initially only the play button is shown.
          await page.waitForSelector(buttonSelector, { timeout: 0 });
          await page.click(buttonSelector);

          // Clicking it loads the embedded media into an <audio> element.
          await page.waitForSelector(audioSelector, { timeout: 0 });
          const hasSource = await page.$eval(audioSelector, el =>
            el.src.startsWith("blob:")
          );
          expect(hasSource).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });
});

describe("Screen annotation (rendition)", () => {
  describe("multimedia_annotations.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "multimedia_annotations.pdf",
        getAnnotationSelector("30R")
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must play the rendition video when clicking the play button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationSelector = getAnnotationSelector("30R");
          const buttonSelector = `${annotationSelector} .mediaPlayButton`;
          const videoSelector = `${annotationSelector} video.mediaContent`;

          await page.waitForSelector(buttonSelector, { visible: true });
          await page.click(buttonSelector);

          await page.waitForSelector(videoSelector, { visible: true });
          const hasSource = await page.$eval(videoSelector, el =>
            el.src.startsWith("blob:")
          );
          expect(hasSource).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });

    it("must play the rendition audio when clicking the play button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationSelector = getAnnotationSelector("6R");
          const buttonSelector = `${annotationSelector} .mediaPlayButton`;
          const audioSelector = `${annotationSelector} audio.mediaContent`;

          await page.waitForSelector(buttonSelector, { visible: true });
          await page.click(buttonSelector);

          await page.waitForSelector(audioSelector, { visible: true });
          const hasSource = await page.$eval(audioSelector, el =>
            el.src.startsWith("blob:")
          );
          expect(hasSource).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });
});

describe("Sound annotation", () => {
  describe("multimedia_annotations.pdf", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait(
        "multimedia_annotations.pdf",
        getAnnotationSelector("7R")
      );
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("must play the embedded sound when clicking the play button", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const annotationSelector = getAnnotationSelector("7R");
          const buttonSelector = `${annotationSelector} .mediaPlayButton`;
          const audioSelector = `${annotationSelector} audio.mediaContent`;

          await page.waitForSelector(buttonSelector, { visible: true });
          await page.click(buttonSelector);

          await page.waitForSelector(audioSelector, { visible: true });
          const hasSource = await page.$eval(audioSelector, el =>
            el.src.startsWith("blob:")
          );
          expect(hasSource).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });
});
