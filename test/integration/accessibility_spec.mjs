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
  awaitPromise,
  getTextLayerSelection,
  waitForPageRendered,
  withPages,
  withStructTree,
} from "./test_utils.mjs";

function countRoles(node, role) {
  let total = node.role === role ? 1 : 0;
  for (const child of node.children || []) {
    total += countRoles(child, role);
  }
  return total;
}

async function isStructTreeVisible(page) {
  const tree = await page.waitForSelector(".structTree");
  return tree.evaluate(el => !el.closest('[aria-hidden="true"]'));
}

// Puppeteer's accessibility snapshots require the Chrome DevTools protocol.
const describeChromeOnly = global.integrationSessions.some(
  session => session.browserType === "chrome"
)
  ? describe
  : xdescribe;

describe("accessibility", () => {
  describeChromeOnly("accessibility tree", () => {
    it("exposes merged headings, tables, links and formulas", async () => {
      for (const [file, role, count] of [
        ["structure_simple.pdf", "heading", 2],
        ["issue20324.pdf", "columnheader", 4],
        ["annotation-link-text-popup.pdf", "link", 1],
        ["bug2004951.pdf", "MathMLMath", 1],
      ]) {
        await withStructTree(
          file,
          async (browserName, page) => {
            if (role === "link") {
              await page.waitForSelector(".annotationLayer a[aria-owns]");
            }
            const snapshot = await page.accessibility.snapshot({
              root: await page.$(".textLayer"),
              interestingOnly: false,
            });
            expect(countRoles(snapshot, role)).withContext(file).toEqual(count);
          },
          { browserType: "chrome" }
        );
      }
    });
  });

  describe("structure tree", () => {
    it("maps headings and paragraphs to text runs", async () => {
      await withStructTree(
        "structure_simple.pdf",
        async (browserName, page) => {
          expect(await isStructTreeVisible(page))
            .withContext(`In ${browserName}`)
            .toBeTrue();

          expect(await page.$(".structTree [aria-owns]")).toBeNull();
          const runs = await page.$$eval(".structTree span[id][dir]", nodes =>
            nodes.map(el => [el.role, el.ariaLevel, el.textContent])
          );
          expect(runs)
            .withContext(`In ${browserName}`)
            .toEqual([
              ["heading", "1", "Heading 1\n"],
              ["paragraph", null, "This paragraph 1.\n"],
              ["heading", "2", "Heading 2\n"],
              ["paragraph", null, "This paragraph 2."],
            ]);
        }
      );
    });

    it("keeps the structure tree visible after zooming", async () => {
      await withStructTree(
        "structure_simple.pdf",
        async (browserName, page) => {
          for (let i = 0; i < 8; i++) {
            const handle = await waitForPageRendered(page);
            await page.click(`#zoom${i < 4 ? "In" : "Out"}Button`);
            await awaitPromise(handle);
            expect(await isStructTreeVisible(page))
              .withContext(`In ${browserName}`)
              .toBeTrue();
          }
        }
      );
    });

    it("uses a rowheader for a TH in a table body", async () => {
      await withStructTree("bug2014080.pdf", async (browserName, page) => {
        const roles = await page.$eval('.structTree [role="table"]', table => {
          const childRoles = node =>
            Array.from(node.children, child => child.role);
          const [head, body] = table.children;
          return [
            childRoles(table),
            childRoles(head),
            childRoles(head.firstElementChild),
            childRoles(body),
            childRoles(body.firstElementChild),
          ];
        });
        expect(roles)
          .withContext(browserName)
          .toEqual([
            ["rowgroup", "rowgroup"],
            ["row"],
            ["columnheader", "columnheader", "columnheader"],
            ["row", "row", "row", "row", "row"],
            ["rowheader", "cell", "cell"],
          ]);
      });
    });
  });

  describe("annotations", () => {
    it("links text spans to annotations with aria-owns", async () => {
      await withPages(
        "tracemonkey_a11y.pdf",
        ".textLayer .endOfContent",
        async (browserName, page) => {
          const spanContents = await page.$$eval(
            '.textLayer span[aria-owns]:not([role="presentation"])',
            spans => spans.map(span => span.innerText)
          );

          expect(spanContents)
            .withContext(`In ${browserName}`)
            .toEqual([
              "Languages\n",
              "{mohammad.r.haghighat}@intel.com\n",
              "Abstract\n",
              "Introduction\n",
            ]);
        }
      );
    });

    it("keeps text fields in visual order", async () => {
      await withPages(
        "fields_order.pdf",
        ".annotationLayer",
        async (browserName, page) => {
          const ids = await page.$$eval(
            ".annotationLayer .textWidgetAnnotation",
            fields => fields.map(field => field.dataset.annotationId)
          );

          expect(ids)
            .withContext(`In ${browserName}`)
            .toEqual(["32R", "30R", "31R", "34R", "29R", "33R"]);
        }
      );
    });

    it("links a tagged stamp to its label, structure tree and popup", async () => {
      const stampId = "pdfjs_internal_id_20R";
      const popupId = "pdfjs_internal_id_21R";
      await withPages(
        "tagged_stamp.pdf",
        `#${popupId}`,
        async (browserName, page) => {
          await page.waitForSelector(".structTree");
          const label = await page.$eval(
            ".annotationLayer section[role='img']",
            el => el.ariaLabel
          );
          expect(label)
            .withContext(browserName)
            .toEqual("Secondary text for stamp");

          const owners = await page.$$eval(
            `[aria-owns~="${stampId}"]`,
            elements =>
              elements.map(element => !!element.closest(".structTree"))
          );
          expect(owners).withContext(browserName).toEqual([true]);

          await page.click(`#${stampId}`);
          const controlledId = await page.$eval(`#${popupId}`, el =>
            el.getAttribute("aria-controls")
          );
          expect(controlledId).withContext(browserName).toEqual(stampId);
        }
      );
    });
  });

  describe("text layer", () => {
    it("positions a tagged image in the text layer", async () => {
      await withStructTree(
        "bug1708040.pdf",
        async (browserName, page) => {
          expect(await isStructTreeVisible(page))
            .withContext(`In ${browserName}`)
            .toBeTrue();

          const { ariaLabel, bounds } = await page.$eval(
            '.structTree [role="figure"] > [role="img"][id]',
            img => {
              const rect = img.getBoundingClientRect();
              const { canvas, viewport } =
                window.PDFViewerApplication.pdfViewer.getPageView(0);
              const { left, top, width, height } =
                canvas.getBoundingClientRect();
              // The displayed canvas dimensions are rounded.
              const toPdfPoint = (x, y) =>
                viewport.convertToPdfPoint(
                  ((x - left) * viewport.width) / width,
                  ((y - top) * viewport.height) / height
                );
              return {
                ariaLabel: img.getAttribute("aria-label"),
                bounds: [
                  ...toPdfPoint(rect.left, rect.bottom),
                  ...toPdfPoint(rect.right, rect.top),
                ],
              };
            }
          );

          expect(ariaLabel)
            .withContext(`In ${browserName}`)
            .toEqual("A logo of a fox and a globe");
          const bbox = [72, 287.782, 456, 695.032];
          for (const [i, edge] of bounds.entries()) {
            expect(edge)
              .withContext(`In ${browserName}`)
              .toBeCloseTo(bbox[i], 1);
          }
        },
        { zoom: 150 }
      );
    });

    it("omits marked-content spans for unstructured text", async () => {
      await withPages(
        "issue20102.pdf",
        ".textLayer .endOfContent",
        async (browserName, page) => {
          expect(await page.$(".textLayer .markedContent"))
            .withContext(`In ${browserName}`)
            .toBeNull();
        }
      );
    });
  });

  describe("MathML", () => {
    async function checkMathML(filename, id, expected) {
      await withStructTree(filename, async (browserName, page) => {
        const { hidden, markup } = await page.$eval(
          `.structTree #${id}`,
          span => ({
            hidden: span.ariaHidden,
            markup: span.parentElement.querySelector(":scope > math").outerHTML,
          })
        );
        expect(hidden).withContext(browserName).toEqual("true");
        expect(markup).withContext(browserName).toEqual(expected);
      });
    }

    it("inserts embedded MathML from a LaTeX associated file", async () => {
      await checkMathML(
        "bug1937438_af_from_latex.pdf",
        "p58R_mc13",
        `<math> <msqrt><msup><mi>x</mi><mn>2</mn></msup></msqrt> <mo>=</mo> <mrow intent="absolute-value($x)"><mo>|</mo><mi arg="x">x</mi><mo>|</mo></mrow> </math>`
      );
    });

    it("preserves attributes on embedded MathML", async () => {
      await checkMathML(
        "bug1997343.pdf",
        "p21R_mc64",
        '<math display="block"> <msup> <mi>𝑛</mi> <mi>𝑝</mi> </msup> <mo lspace="0.278em" rspace="0.278em">=</mo> <mi>𝑛</mi> <mspace width="1.000em"></mspace> <mi> mod </mi> <mspace width="0.167em"></mspace> <mspace width="0.167em"></mspace> <mi>𝑝</mi> </math>'
      );
    });

    it("builds MathML from tags in the structure tree", async () => {
      await checkMathML(
        "bug1937438_mml_from_latex.pdf",
        "p76R_mc16",
        `<math><mi>𝑐</mi><mo>=</mo><msqrt><mrow><msup><mi>𝑎</mi><mn>2</mn></msup><mo>+</mo><msup><mi>𝑏</mi><mn>2</mn></msup></mrow></msqrt></math>`
      );
    });

    it("drops the empty formula placeholder and keeps the square root artifact hidden", async () => {
      await withStructTree(
        "bug1937438_mml_from_latex.pdf",
        async (browserName, page) => {
          expect(await page.$(".textLayer span:empty"))
            .withContext(browserName)
            .toBeNull();
          const hidden = await page.$$eval(
            ".textLayer span[dir]",
            spans =>
              spans.find(span => span.textContent === "√").parentElement
                .ariaHidden
          );
          expect(hidden).withContext(browserName).toEqual("true");
        }
      );
    });

    it("exposes MathML without an alt label and excludes it from selection", async () => {
      await withStructTree("bug2004951.pdf", async (browserName, page) => {
        const selected = await getTextLayerSelection(page);
        expect(selected.replaceAll(/\s/g, ""))
          .withContext(browserName)
          .toEqual("1ExampleSometext√𝑥+𝑦3");
        const label = await page.$eval(
          ".structTree #p3R_mc2",
          span => span.parentElement.ariaLabel
        );
        expect(label).withContext(browserName).toBeNull();
      });
    });

    it("hides the original text of annotated formulas", async () => {
      await withStructTree("bug2009627.pdf", async (browserName, page) => {
        const hidden = await page.$$eval(".structTree math", formulas =>
          formulas.map(
            math => math.parentElement.querySelector("span[id]").ariaHidden
          )
        );
        expect(hidden)
          .withContext(browserName)
          .toEqual(["true", "true", "true"]);
      });
    });

    it("uses embedded MathML only once when a formula also has tagged children", async () => {
      await withStructTree("bug2025674.pdf", async (browserName, page) => {
        const count = await page.$$eval(
          ".structTree math",
          formulas => formulas.length
        );
        expect(count).withContext(browserName).toBe(1);

        const allHidden = await page.$$eval(
          ".structTree math ~ span[id]",
          spans =>
            spans.length > 0 && spans.every(span => span.ariaHidden === "true")
        );
        expect(allHidden).withContext(browserName).toBeTrue();
      });
    });
  });
});
