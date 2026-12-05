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

import { AnnotationLayerBuilder } from "../../web/annotation_layer_builder.js";
import { isNodeJS } from "../../src/shared/util.js";
import { PageViewport } from "../../src/display/page_viewport.js";

describe("AnnotationLayerBuilder", function () {
  function createViewport(rotation) {
    return new PageViewport({
      viewBox: [0, 0, 612, 792],
      scale: 1,
      rotation,
    });
  }

  function createBuilder(getAnnotations) {
    const pdfPage = {
      getAnnotationsCalls: 0,
      getAnnotations() {
        this.getAnnotationsCalls++;
        return getAnnotations(this.getAnnotationsCalls);
      },
    };
    const builder = new AnnotationLayerBuilder({
      pdfPage,
      linkService: { eventBus: null },
    });
    return { builder, pdfPage };
  }

  beforeEach(function () {
    if (isNodeJS) {
      pending("Document is not supported in Node.js.");
    }
  });

  it("doesn't fetch the annotations again while rendering, e.g. when zooming", async function () {
    const annotations = Promise.withResolvers();
    const { builder, pdfPage } = createBuilder(() => annotations.promise);

    const firstRendering = builder.render({ viewport: createViewport(0) });
    const secondRendering = builder.render({ viewport: createViewport(90) });
    expect(builder.isRendering).toBeTrue();

    annotations.resolve([]);
    await Promise.all([firstRendering, secondRendering]);

    expect(pdfPage.getAnnotationsCalls).toEqual(1);
    expect(builder.isRendering).toBeFalse();
    // The latest viewport must have been applied.
    expect(builder.div.getAttribute("data-main-rotation")).toEqual("90");
  });

  it("doesn't reuse a cancelled rendering", async function () {
    const annotations = Promise.withResolvers();
    const { builder, pdfPage } = createBuilder(() => annotations.promise);

    const firstRendering = builder.render({ viewport: createViewport(0) });
    const secondRendering = builder.render({ viewport: createViewport(90) });
    builder.cancel();

    annotations.resolve([]);
    await Promise.all([firstRendering, secondRendering]);

    expect(pdfPage.getAnnotationsCalls).toEqual(1);
    expect(builder.isRendering).toBeFalse();
    expect(builder.div).toBeNull();
  });

  it("fetches the annotations again when the pending rendering failed", async function () {
    const { builder, pdfPage } = createBuilder(calls =>
      calls === 1 ? Promise.reject(new Error("Fetch failed")) : []
    );

    const firstRendering = builder.render({ viewport: createViewport(0) });
    const secondRendering = builder.render({ viewport: createViewport(90) });

    await expectAsync(firstRendering).toBeRejectedWithError("Fetch failed");
    await secondRendering;

    expect(pdfPage.getAnnotationsCalls).toEqual(2);
    expect(builder.div.getAttribute("data-main-rotation")).toEqual("90");
  });
});
