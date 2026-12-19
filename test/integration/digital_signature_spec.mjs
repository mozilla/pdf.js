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
  closePages,
  FSI,
  loadAndWait,
  PDI,
  waitForTextToBe,
} from "./test_utils.mjs";

describe("Digital signatures", () => {
  describe("Document without signatures", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("tracemonkey.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("check that the signatureProperties button is hidden", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const buttonHidden = await page.$eval(
            "#signatureProperties",
            el => el.hidden
          );
          expect(buttonHidden).withContext(`In ${browserName}`).toBeTrue();

          const separatorHidden = await page.$eval(
            "#signaturePropertiesSeparator",
            el => el.hidden
          );
          expect(separatorHidden).withContext(`In ${browserName}`).toBeTrue();
        })
      );
    });
  });

  describe("Document with signatures", () => {
    let pages;

    beforeEach(async () => {
      pages = await loadAndWait("issue20433.pdf", ".textLayer .endOfContent");
    });

    afterEach(async () => {
      await closePages(pages);
    });

    it("check that the signatureProperties button is visible", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          const buttonHidden = await page.$eval(
            "#signatureProperties",
            el => el.hidden
          );
          expect(buttonHidden).withContext(`In ${browserName}`).toBeFalse();

          const separatorHidden = await page.$eval(
            "#signaturePropertiesSeparator",
            el => el.hidden
          );
          expect(separatorHidden).withContext(`In ${browserName}`).toBeFalse();
        })
      );
    });

    it("check that the signatureProperties panel contains two signatures", async () => {
      await Promise.all(
        pages.map(async ([browserName, page]) => {
          await page.click("#signatureProperties");
          await page.waitForSelector("#signaturePropertiesPanel", {
            hidden: false,
          });

          await waitForTextToBe(
            page,
            "#signaturePropertiesBanner",
            `Document signed but ${FSI}2${PDI} digital signatures could not be verified`
          );

          await page.keyboard.press("Escape");
          await page.waitForSelector("#signaturePropertiesPanel", {
            hidden: true,
          });
        })
      );
    });
  });

  describe("Document with a verified signature", () => {
    // The default test verifier never reports a signature as verified.
    const setups = {
      appSetup: app => {
        app.externalServices.createSignatureVerifier = () => ({
          verify: async signature => ({
            status: "verified",
            errorCode: null,
            message: null,
            certificate: null,
            documentModifiedAfterSigning: !signature.coversWholeDocument,
            modificationsAfterSignature: signature.modificationsAfterSignature,
          }),
        });
      },
    };

    async function openPanel(page, buttonState) {
      await page.waitForSelector(`#signaturePropertiesButton.${buttonState}`);
      await page.click("#signaturePropertiesButton");
      await page.waitForSelector("#signaturePropertiesPanel:not(.hidden)");
    }

    describe("without later modifications", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "signed_verified.pdf",
          ".textLayer .endOfContent",
          null,
          setups
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must not warn about modifications", async () => {
        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await openPanel(page, "state-verified");
            await waitForTextToBe(
              page,
              "#signaturePropertiesBanner.verified",
              "Document was signed with a valid digital signature"
            );

            const rows = await page.$$(".sigCard .modified");
            expect(rows.length).withContext(`In ${browserName}`).toEqual(0);
          })
        );
      });
    });

    describe("with unsigned modifications (issue 21698)", () => {
      let pages;

      beforeEach(async () => {
        pages = await loadAndWait(
          "signed_modified.pdf",
          ".textLayer .endOfContent",
          null,
          setups
        );
      });

      afterEach(async () => {
        await closePages(pages);
      });

      it("must warn about the modifications", async () => {
        const text = "Document contains unsigned modifications";

        await Promise.all(
          pages.map(async ([browserName, page]) => {
            await openPanel(page, "state-warn");
            await waitForTextToBe(
              page,
              "#signaturePropertiesBanner.warn",
              text
            );
            await waitForTextToBe(page, ".sigCard .modified", text);
          })
        );
      });
    });
  });
});
