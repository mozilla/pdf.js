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

describe("WebGPU mesh rendering", () => {
  let pages;

  beforeEach(async () => {
    pages = [];
    const url = new URL("/test/components/", global.integrationBaseUrl).href;
    await Promise.all(
      global.integrationSessions.map(async ({ browser, name }) => {
        const page = await browser.newPage();
        pages.push([name, page]);
        await page.goto(url);
      })
    );
  });

  afterEach(async () => {
    await Promise.all(pages.map(([, page]) => page.close()));
  });

  async function checkLazyInitialization(useWorker) {
    await Promise.all(
      pages.map(async ([browserName, page]) => {
        const result = await page.evaluate(async workerRendering => {
          const { getDocument, GlobalWorkerOptions } =
            // eslint-disable-next-line import/no-unresolved
            await import("/build/generic/build/pdf.mjs");
          GlobalWorkerOptions.workerSrc = "/build/generic/build/pdf.worker.mjs";
          const requests = [];
          function mockGPU(notify) {
            Object.defineProperty(navigator, "gpu", {
              value: {
                requestAdapter() {
                  notify();
                  return new Promise(() => {});
                },
              },
            });
          }

          mockGPU(() => requests.push("main"));
          if (workerRendering) {
            const renderer = new URL(
              "/build/generic/build/pdf.renderer.mjs",
              location
            );
            const url = URL.createObjectURL(
              new Blob(
                [
                  `(${mockGPU})(() => postMessage("gpuRequested"));`,
                  `import ${JSON.stringify(renderer.href)};`,
                ],
                { type: "text/javascript" }
              )
            );
            const worker = new Worker(url, { type: "module" });
            URL.revokeObjectURL(url);
            worker.addEventListener("message", ({ data }) => {
              if (data === "gpuRequested") {
                requests.push("worker");
              }
            });
            GlobalWorkerOptions.rendererPorts = [worker];
          }

          async function withPage(filename, action, enableWebGPU = true) {
            const loadingTask = getDocument({
              url: `/test/pdfs/${filename}`,
              disableWorkerRendering: !workerRendering,
              enableWebGPU,
            });
            try {
              return await action(await (await loadingTask.promise).getPage(1));
            } finally {
              await loadingTask.destroy();
            }
          }

          async function render(pdfPage, operationsFilter) {
            const viewport = pdfPage.getViewport({ scale: 0.25 });
            const canvas = document.createElement("canvas");
            canvas.width = viewport.width;
            canvas.height = viewport.height;
            const task = pdfPage.render({ canvas, viewport, operationsFilter });
            if (task.isWorkerRendering !== workerRendering) {
              throw new Error("Unexpected rendering mode");
            }
            await task.promise;
            return canvas;
          }

          await withPage("mesh_shading_empty.pdf", render);
          const requestsForEmptyMesh = requests.length;
          const filename = "perf_shadings_mesh_triangles.pdf";
          const software = await withPage(filename, render, false);
          const requestsWhileDisabled = requests.length;
          return withPage(filename, async pdfPage => {
            await pdfPage.getOperatorList();
            // Let the renderer receive the patterns without drawing them.
            await render(pdfPage, () => false);
            const requestsBeforeDrawing = requests.length;
            const canvas = await render(pdfPage);
            return {
              requestsForEmptyMesh,
              requestsWhileDisabled,
              requestsBeforeDrawing,
              requests,
              samePixels: canvas.toDataURL() === software.toDataURL(),
            };
          });
        }, useWorker);

        expect(result)
          .withContext(`In ${browserName}`)
          .toEqual({
            requestsForEmptyMesh: 0,
            requestsWhileDisabled: 0,
            requestsBeforeDrawing: 0,
            requests: [useWorker ? "worker" : "main"],
            samePixels: true,
          });
      })
    );
  }

  it("initializes WebGPU lazily on the main thread and renders while it is pending", async () => {
    await checkLazyInitialization(/* useWorker = */ false);
  });

  it("initializes WebGPU lazily in the renderer worker and renders while it is pending", async () => {
    await checkLazyInitialization(/* useWorker = */ true);
  });
});
