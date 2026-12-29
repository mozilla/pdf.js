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

import { awaitPromise, waitForPageRendered, withPages } from "./test_utils.mjs";

async function isStructTreeVisible(page) {
  const tree = await page.waitForSelector(".structTree");
  return tree.evaluate(el => !el.closest('[aria-hidden="true"]'));
}

describe("accessibility", () => {
  describe("checkbox accessible name", () => {
    it("must use the field tooltip on the input", async () => {
      await withPages(
        "bug1883609.pdf",
        "[data-annotation-id='14R'] input",
        async (browserName, page) => {
          const title = await page.$eval(
            "[data-annotation-id='14R'] input",
            el => el.title
          );
          expect(title)
            .withContext("In " + browserName)
            .toEqual("Car driving license");
        }
      );
    });
  });

  describe("structure tree", () => {
    it("maps headings and paragraphs to text runs", async () => {
      await withPages(
        "structure_simple.pdf",
        ".structTree",
        async (browserName, page) => {
          expect(await isStructTreeVisible(page))
            .withContext(`In ${browserName}`)
            .toBeTrue();

          // Check the headings match up.
          const head1 = await page.$eval(
            ".structTree [role='heading'][aria-level='1'] [aria-owns]",
            el =>
              document.getElementById(el.getAttribute("aria-owns")).textContent
          );
          expect(head1).withContext(`In ${browserName}`).toEqual("Heading 1\n");
          const head2 = await page.$eval(
            ".structTree [role='heading'][aria-level='2'] [aria-owns]",
            el =>
              document.getElementById(el.getAttribute("aria-owns")).textContent
          );
          expect(head2).withContext(`In ${browserName}`).toEqual("Heading 2\n");

          // Check the order of the content.
          const texts = await page.$$eval(".structTree [aria-owns]", nodes =>
            nodes.map(
              el =>
                document.getElementById(el.getAttribute("aria-owns"))
                  .textContent
            )
          );
          expect(texts)
            .withContext(`In ${browserName}`)
            .toEqual([
              "Heading 1\n",
              "This paragraph 1.\n",
              "Heading 2\n",
              "This paragraph 2.",
            ]);
        }
      );
    });

    it("keeps the structure tree visible after zooming", async () => {
      await withPages(
        "structure_simple.pdf",
        ".structTree",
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
      await withPages(
        "bug2014080.pdf",
        ".structTree",
        async (browserName, page) => {
          const roles = await page.$eval(
            '.structTree [role="table"]',
            table => {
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
            }
          );
          expect(roles)
            .withContext(browserName)
            .toEqual([
              ["rowgroup", "rowgroup"],
              ["row"],
              ["columnheader", "columnheader", "columnheader"],
              ["row", "row", "row", "row", "row"],
              ["rowheader", "cell", "cell"],
            ]);
        }
      );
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
      await withPages(
        "bug1708040.pdf",
        ".structTree",
        async (browserName, page) => {
          expect(await isStructTreeVisible(page))
            .withContext(`In ${browserName}`)
            .toBeTrue();

          const spanId = await page.evaluate(() => {
            const el = document.querySelector(
              `.structTree span[role="figure"]`
            );
            return el.getAttribute("aria-owns") || null;
          });

          expect(spanId).withContext(`In ${browserName}`).not.toBeNull();

          const { ariaLabel, bounds } = await page.$eval(
            `#${spanId} > span[role="img"]`,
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
    it("inserts embedded MathML from a LaTeX associated file", async () => {
      await withPages(
        "bug1937438_af_from_latex.pdf",
        ".structTree",
        async (browserName, page) => {
          const mathML = await page.$eval(
            "span.structTree span[aria-owns='p58R_mc13'] > math",
            el => el?.innerHTML ?? ""
          );
          expect(mathML)
            .withContext(`In ${browserName}`)
            .toEqual(
              ` <msqrt><msup><mi>x</mi><mn>2</mn></msup></msqrt> <mo>=</mo> <mrow intent="absolute-value($x)"><mo>|</mo><mi arg="x">x</mi><mo>|</mo></mrow> `
            );

          // Check that the math corresponding element is hidden in the text
          // layer.
          const ariaHidden = await page.$eval("span#p58R_mc13", el =>
            el.getAttribute("aria-hidden")
          );
          expect(ariaHidden).withContext(`In ${browserName}`).toEqual("true");
        }
      );
    });

    it("preserves attributes on embedded MathML", async () => {
      await withPages(
        "bug1997343.pdf",
        ".page[data-page-number='1'] .structTree",
        async (browserName, page) => {
          const mathML = await page.$eval(
            "span.structTree span[aria-owns='p21R_mc64']",
            el => el?.innerHTML ?? ""
          );
          expect(mathML)
            .withContext(`In ${browserName}`)
            .toEqual(
              '<math display="block"> <msup> <mi>𝑛</mi> <mi>𝑝</mi> </msup> <mo lspace="0.278em" rspace="0.278em">=</mo> <mi>𝑛</mi> <mspace width="1.000em"></mspace> <mi> mod </mi> <mspace width="0.167em"></mspace> <mspace width="0.167em"></mspace> <mi>𝑝</mi> </math>'
            );
        }
      );
    });

    it("builds MathML from tags in the structure tree", async () => {
      await withPages(
        "bug1937438_mml_from_latex.pdf",
        ".structTree",
        async (browserName, page) => {
          const mathML = await page.$eval(
            "span.structTree span[role='group'] span[role='group']:last-child > span math",
            el => el?.innerHTML ?? ""
          );
          expect(mathML)
            .withContext(`In ${browserName}`)
            .toEqual(
              `<mi aria-owns="p76R_mc16">𝑐</mi><mo aria-owns="p76R_mc17">=</mo><msqrt><mrow><msup><mi aria-owns="p76R_mc18">𝑎</mi><mn aria-owns="p76R_mc19">2</mn></msup><mo aria-owns="p76R_mc20">+</mo><msup><mi aria-owns="p76R_mc21">𝑏</mi><mn aria-owns="p76R_mc22">2</mn></msup></mrow></msqrt>`
            );
          const ariaHidden = await page.$eval("span#p76R_mc16", el =>
            el.getAttribute("aria-hidden")
          );
          expect(ariaHidden).withContext(`In ${browserName}`).toEqual("true");
        }
      );
    });

    it("must check that some artifacts are aria-hidden", async () => {
      await withPages(
        "bug1937438_mml_from_latex.pdf",
        ".textLayer",
        async (browserName, page) => {
          const parentSquareRootHidden = await page.evaluate(() => {
            for (const span of document.querySelectorAll(
              ".textLayer span:not(.markedContent)"
            )) {
              if (span.textContent === "√") {
                return span.parentElement.getAttribute("aria-hidden");
              }
            }
            return false;
          });
          expect(parentSquareRootHidden)
            .withContext(`In ${browserName}`)
            .toEqual("true");
        }
      );
    });

    it("must check that there's no alt-text on the MathML node", async () => {
      await withPages(
        "bug2004951.pdf",
        ".structTree",
        async (browserName, page) => {
          const ariaLabel = await page.$eval(
            "span[aria-owns='p3R_mc2']",
            el => el.getAttribute("aria-label") || ""
          );
          expect(ariaLabel).withContext(`In ${browserName}`).toEqual("");
        }
      );
    });

    it("must check that the text in text layer is aria-hidden", async () => {
      await withPages(
        "bug2009627.pdf",
        ".structTree",
        async (browserName, page) => {
          const ariaHidden = await page.evaluate(() =>
            Array.from(
              document.querySelectorAll(".structTree :has(> math)"),
              el =>
                document
                  .getElementById(el.getAttribute("aria-owns"))
                  .getAttribute("aria-hidden")
            )
          );
          expect(ariaHidden)
            .withContext(`In ${browserName}`)
            .toEqual(["true", "true", "true"]);
        }
      );
    });

    it("must check that the MathML is not duplicated in the struct tree", async () => {
      await withPages(
        "bug2025674.pdf",
        ".structTree",
        async (browserName, page) => {
          // The Formula node has both AF MathML and struct tree children.
          // When AF MathML is present, children must not be walked to avoid
          // rendering the math content twice in the accessibility tree.
          const mathCount = await page.evaluate(
            () => document.querySelectorAll(".structTree math").length
          );
          expect(mathCount).withContext(`In ${browserName}`).toBe(1);

          // All text layer elements referenced by the formula subtree must
          // be aria-hidden so screen readers don't read both the MathML and
          // the underlying text content.
          const allHidden = await page.evaluate(() => {
            const ids = [];
            for (const el of document.querySelectorAll(
              ".structTree [aria-owns]"
            )) {
              if (el.closest("math")) {
                ids.push(el.getAttribute("aria-owns"));
              }
            }
            // Also collect ids from the formula span itself.
            for (const el of document.querySelectorAll(
              ".structTree span:has(> math)"
            )) {
              const owned = el.getAttribute("aria-owns");
              if (owned) {
                ids.push(owned);
              }
            }
            return ids.every(
              id =>
                document.getElementById(id)?.getAttribute("aria-hidden") ===
                "true"
            );
          });
          expect(allHidden).withContext(`In ${browserName}`).toBeTrue();
        }
      );
    });
  });
});
