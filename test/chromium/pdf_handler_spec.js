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

import fs from "fs";
import vm from "vm";

const PDF_HANDLER_PATH = "extensions/chromium/pdfHandler.js";
const pdfHandlerScript = new vm.Script(
  fs.readFileSync(
    new URL(`../../${PDF_HANDLER_PATH}`, import.meta.url),
    "utf8"
  ),
  { filename: PDF_HANDLER_PATH, displayErrors: true }
);

const EXTENSION_ID = "oemmndcbldboiebfnladdacbdfmadadm";

// Evaluate pdfHandler.js in a minimal mock of the extension environment and
// return its runtime.onMessage listener.
function loadPdfHandler() {
  let onMessageListener = null;
  const noop = () => {};
  const sandbox = {
    console: { error: noop, log: noop },
    chrome: {
      runtime: {
        getURL: path => `chrome-extension://${EXTENSION_ID}/${path}`,
        onMessage: {
          addListener(listener) {
            onMessageListener = listener;
          },
        },
      },
      storage: {
        session: {
          // Report the redirect rules as already registered for this session,
          // which keeps the asynchronous initialization a no-op.
          get: (defaults, callback) => callback({ hasPdfRedirector: true }),
        },
      },
      webNavigation: { onBeforeNavigate: { addListener: noop } },
    },
  };
  pdfHandlerScript.runInNewContext(sandbox);
  return onMessageListener;
}

function getParentOrigin(sender) {
  let response;
  loadPdfHandler()({ action: "getParentOrigin" }, sender, value => {
    response = value;
  });
  return response;
}

describe("pdfHandler", function () {
  describe("getParentOrigin", function () {
    // `web/chromecom.js` compares this reply against `file:` and
    // `chrome-extension:` before embedding a local PDF, so a reply of
    // `undefined` silently disables that check.
    it("returns the origin of a remote tab", function () {
      expect(
        getParentOrigin({ tab: { url: "https://example.com/a/b.pdf" } })
      ).toEqual("https://example.com");
      expect(
        getParentOrigin({ tab: { url: "http://example.com:8080/b.pdf" } })
      ).toEqual("http://example.com:8080");
    });

    it("returns the origin of an extension tab", function () {
      expect(
        getParentOrigin({
          tab: { url: `chrome-extension://${EXTENSION_ID}/content/web/v.html` },
        })
      ).toEqual(`chrome-extension://${EXTENSION_ID}`);
    });

    it("returns the file scheme for a local tab", function () {
      expect(getParentOrigin({ tab: { url: "file:///tmp/a.pdf" } })).toEqual(
        "file://"
      );
    });

    it("returns the full URL when there is no authority", function () {
      expect(
        getParentOrigin({ tab: { url: "data:application/pdf,%25PDF-1.7" } })
      ).toEqual("data:application/pdf,%25PDF-1.7");
    });

    it("returns an empty string when the tab URL is unavailable", function () {
      expect(getParentOrigin({})).toEqual("");
      expect(getParentOrigin({ tab: {} })).toEqual("");
    });
  });
});
