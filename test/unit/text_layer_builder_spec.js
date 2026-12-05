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

import { AbortException, isNodeJS } from "../../src/shared/util.js";
import { buildGetDocumentParams } from "./test_utils.js";
import { getDocument } from "../../src/display/api.js";
import { TextLayerBuilder } from "../../web/text_layer_builder.js";

describe("TextLayerBuilder", function () {
  let loadingTask, page;

  beforeAll(async function () {
    if (isNodeJS) {
      return;
    }
    loadingTask = getDocument(buildGetDocumentParams("basicapi.pdf"));
    page = await (await loadingTask.promise).getPage(1);
  });

  afterAll(async function () {
    await loadingTask?.destroy();
  });

  beforeEach(function () {
    if (isNodeJS) {
      pending("Document is not supported in Node.js.");
    }
  });

  it("doesn't restart a pending rendering, e.g. when zooming", async function () {
    spyOn(page, "streamTextContent").and.callThrough();
    const builder = new TextLayerBuilder({ pdfPage: page });

    const viewport = page.getViewport({ scale: 1 });
    const rotatedViewport = page.getViewport({ scale: 2, rotation: 90 });
    await Promise.all([
      builder.render({ viewport }),
      builder.render({ viewport: rotatedViewport }),
    ]);

    expect(page.streamTextContent).toHaveBeenCalledTimes(1);
    expect(builder.div.textContent).toContain("Table Of Content");
    // The latest viewport must have been applied.
    expect(builder.div.getAttribute("data-main-rotation")).toEqual("90");

    builder.cancel();
  });

  it("restarts the rendering once cancelled", async function () {
    spyOn(page, "streamTextContent").and.callThrough();
    const builder = new TextLayerBuilder({ pdfPage: page });
    const viewport = page.getViewport({ scale: 1 });

    const cancelledRendering = builder.render({ viewport });
    builder.cancel();
    await expectAsync(cancelledRendering).toBeRejectedWith(
      jasmine.any(AbortException)
    );

    await builder.render({ viewport });

    expect(page.streamTextContent).toHaveBeenCalledTimes(2);
    expect(builder.div.textContent).toContain("Table Of Content");

    builder.cancel();
  });
});
