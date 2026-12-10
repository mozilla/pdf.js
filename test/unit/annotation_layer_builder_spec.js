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
import { EventBus } from "../../web/event_utils.js";
import { isNodeJS } from "../../src/shared/util.js";
import { PDFPageView } from "../../web/pdf_page_view.js";

// Regression test for issue 22699: zooming a page while its annotations
// are still being fetched re-requested them on every zoom step, because
// cancelRendering() discarded the annotation-layer builder while its div
// was still null, and a second render() issued a second getAnnotations()
// call. The builder must be kept, and the in-flight request shared.

describe("AnnotationLayerBuilder", function () {
  // A fake pdfPage whose getAnnotations() is a deferred promise, so the
  // test controls exactly when the worker "answers".
  function createFakePdfPage() {
    let resolveAnnotations;
    const annotationsPromise = new Promise(resolve => {
      resolveAnnotations = resolve;
    });
    return {
      calls: 0,
      resolve: annotations => resolveAnnotations(annotations),
      getAnnotations() {
        this.calls++;
        return annotationsPromise;
      },
    };
  }

  function createViewport() {
    const viewport = {
      width: 612,
      height: 792,
      rotation: 0,
      scale: 1,
      userUnit: 1,
      rawDims: { pageWidth: 612, pageHeight: 792 },
      clone: () => viewport,
    };
    return viewport;
  }

  function createBuilder(pdfPage) {
    return new AnnotationLayerBuilder({
      pdfPage,
      linkService: { eventBus: new EventBus() },
      onAppend: () => {},
    });
  }

  function createPageView(viewport) {
    const container = document.createElement("div");
    return new PDFPageView({
      container,
      id: 1,
      scale: 1,
      defaultViewport: viewport,
      eventBus: new EventBus(),
      renderingQueue: {},
      layerProperties: {},
      maxCanvasPixels: 16777216,
      maxCanvasDim: 32768,
      capCanvasAreaFactor: 2,
      l10n: null,
    });
  }

  it("reuses an in-flight getAnnotations() request when re-rendered", async function () {
    if (isNodeJS) {
      pending("DOM is not supported in Node.js.");
    }
    const pdfPage = createFakePdfPage();
    const builder = createBuilder(pdfPage);
    const viewport = createViewport();

    // First render: getAnnotations() is now pending (heavy page).
    const firstRender = builder.render({
      viewport,
      optionalContentConfigPromise: Promise.resolve(null),
    });
    await Promise.resolve();
    expect(pdfPage.calls).toEqual(1);
    expect(builder.div).toEqual(null);

    // A zoom step while the request is still pending renders again.
    const secondRender = builder.render({
      viewport,
      optionalContentConfigPromise: Promise.resolve(null),
    });
    await Promise.resolve();
    expect(pdfPage.calls).toEqual(1);

    // The worker answers; both renders complete with the same annotations.
    pdfPage.resolve([]);
    await firstRender;
    await secondRender;
    expect(builder.div).not.toEqual(null);
  });

  it("keeps a pending annotation layer when re-rendering a page", async function () {
    if (isNodeJS) {
      pending("DOM is not supported in Node.js.");
    }
    const pdfPage = createFakePdfPage();
    const builder = createBuilder(pdfPage);
    const viewport = createViewport();
    const pageView = createPageView(viewport);
    pageView.annotationLayer = builder;

    const firstRender = builder.render({
      viewport,
      optionalContentConfigPromise: Promise.resolve(null),
    });
    await Promise.resolve();
    expect(pdfPage.calls).toEqual(1);
    expect(builder.div).toEqual(null);

    // A zoom step while getAnnotations() is still pending.
    pageView.cancelRendering({ keepAnnotationLayer: true });
    expect(pageView.annotationLayer).toBe(builder);
    expect(builder._cancelled).toBe(false);

    // The next draw reuses the kept builder, without a second request.
    const secondRender = builder.render({
      viewport,
      optionalContentConfigPromise: Promise.resolve(null),
    });
    await Promise.resolve();
    expect(pdfPage.calls).toEqual(1);

    pdfPage.resolve([]);
    await firstRender;
    await secondRender;
    expect(builder.div).not.toEqual(null);
  });

  it("discards the annotation layer when it is not kept", function () {
    if (isNodeJS) {
      pending("DOM is not supported in Node.js.");
    }
    const pageView = createPageView(createViewport());
    let cancelled = false;
    pageView.annotationLayer = {
      div: null,
      cancel() {
        cancelled = true;
      },
    };

    pageView.cancelRendering();

    expect(pageView.annotationLayer).toEqual(null);
    expect(cancelled).toBe(true);
  });
});
