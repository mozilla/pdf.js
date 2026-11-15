/* Copyright 2012 Mozilla Foundation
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
  AbortException,
  assert,
  createPromiseCapability,
  isNodeJS,
  noopFn,
  PasswordException,
  setVerbosityLevel,
  warn,
} from "../shared/util.js";
import {
  arrayBuffersToBytes,
  getNewAnnotationsMap,
  XRefParseException,
} from "./core_utils.js";
import { Dict, isDict, Ref, RefMap } from "./primitives.js";
import { LocalPdfManager, NetworkPdfManager } from "./pdf_manager.js";
import { MessageHandler, wrapReason } from "../shared/message_handler.js";
import { AnnotationFactory } from "./annotation.js";
import { clearGlobalCaches } from "./cleanup_helper.js";
import { PDFWorkerStream } from "./worker_stream.js";
import { stringToPDFString } from "./string_utils.js";
import { StructTreeRoot } from "./struct_tree.js";

class WorkerTask {
  #capability = createPromiseCapability();

  terminated = false;

  constructor(name) {
    this.name = name;
  }

  get finished() {
    return this.#capability.promise;
  }

  finish() {
    this.#capability.resolve();
  }

  terminate() {
    this.terminated = true;
  }

  ensureNotTerminated() {
    if (this.terminated) {
      throw new Error("Worker task was terminated");
    }
  }
}

class WorkerMessageHandler {
  static {
    // Worker thread (and not Node.js)?
    if (
      typeof window === "undefined" &&
      !isNodeJS &&
      typeof self !== "undefined" &&
      /* isMessagePort = */
      typeof self.postMessage === "function" &&
      "onmessage" in self
    ) {
      this.initializeFromPort(self);
    }
  }

  static setup(handler, port) {
    handler.on("configure", data => {
      setVerbosityLevel(data.verbosity);
    });

    handler.on("GetDocRequest", data => this.createDocumentHandler(data, port));

    if (typeof PDFJSDev === "undefined" || PDFJSDev.test("TESTING")) {
      handler.on("GetWorkerCoverage", function () {
        return globalThis.__coverage__ ?? {};
      });
    }
  }

  static createDocumentHandler(docParams, port) {
    // This context is actually holds references on pdfManager and handler,
    // until the latter is destroyed.
    let pdfManager;
    let terminated = false;
    let cancelXHRs = null;
    const WorkerTasks = new Set();

    const { docId, apiVersion } = docParams;
    const workerVersion =
      typeof PDFJSDev !== "undefined" && !PDFJSDev.test("TESTING")
        ? PDFJSDev.eval("BUNDLE_VERSION")
        : null;
    if (apiVersion !== workerVersion) {
      throw new Error(
        `The API version "${apiVersion}" does not match the Worker version "${workerVersion}".`
      );
    }

    if (typeof PDFJSDev === "undefined" || PDFJSDev.test("GENERIC")) {
      // Fail early, and predictably, rather than having (some) fonts fail to
      // load/render with slightly cryptic error messages in environments where
      // the `{Object, Array}.prototype` has been *incorrectly* extended.
      //
      // PLEASE NOTE: We do *not* want to slow down font parsing by adding
      //              `Object.hasOwn` checks all over the code-base.
      const buildMsg = (type, prop) =>
        `The \`${type}.prototype\` contains unexpected enumerable property ` +
        `"${prop}", thus breaking e.g. \`for...in\` iteration of ${type}s.`;

      for (const prop in {}) {
        throw new Error(buildMsg("Object", prop));
      }
      for (const prop in []) {
        throw new Error(buildMsg("Array", prop));
      }
    }
    const workerHandlerName = docId + "_worker";
    let handler = new MessageHandler(workerHandlerName, docId, port);

    function ensureNotTerminated() {
      if (terminated) {
        throw new Error("Worker was terminated");
      }
    }

    function startWorkerTask(task) {
      WorkerTasks.add(task);
    }

    function finishWorkerTask(task) {
      task.finish();
      WorkerTasks.delete(task);
    }

    async function runPageTask(manager, pageIndex, name, callback) {
      const page = await manager.getPage(pageIndex);
      const task = new WorkerTask(`${name}: page ${pageIndex}`);
      startWorkerTask(task);
      try {
        return await callback(page, task);
      } finally {
        finishWorkerTask(task);
      }
    }

    async function loadDocument(recoveryMode) {
      await pdfManager.initDocument(recoveryMode);

      const isPureXfa = await pdfManager.ensureDoc("isPureXfa");
      if (isPureXfa) {
        const task = new WorkerTask("loadXfaResources");
        startWorkerTask(task);

        await pdfManager.ensureDoc("loadXfaResources", [handler, task]);
        finishWorkerTask(task);
      }

      const [numPages, fingerprints] = await Promise.all([
        pdfManager.ensureDoc("numPages"),
        pdfManager.ensureDoc("fingerprints"),
      ]);

      // Get htmlForXfa after numPages to avoid to create HTML twice.
      const htmlForXfa = isPureXfa
        ? await pdfManager.ensureDoc("htmlForXfa")
        : null;

      return { numPages, fingerprints, htmlForXfa };
    }

    async function getPdfManager({
      data,
      password,
      disableAutoFetch,
      rangeChunkSize,
      docBaseUrl,
      enableXfa,
      evaluatorOptions,
    }) {
      const pdfManagerArgs = {
        source: null,
        disableAutoFetch,
        docBaseUrl,
        docId,
        enableXfa,
        evaluatorOptions,
        handler,
        length: 0,
        password,
        rangeChunkSize,
      };

      if (data) {
        pdfManagerArgs.source = data;

        return new LocalPdfManager(pdfManagerArgs);
      }
      const pdfStream = new PDFWorkerStream({ msgHandler: handler }),
        fullReader = pdfStream.getFullReader();

      const { promise, resolve, reject } = createPromiseCapability();
      let newPdfManager,
        cachedChunks = [];
      cancelXHRs = reason => pdfStream.cancelAllRequests(reason);

      fullReader.headersReady
        .then(() => {
          if (!fullReader.isRangeSupported) {
            return;
          }
          pdfManagerArgs.source = pdfStream;
          pdfManagerArgs.length = fullReader.contentLength;
          // We don't need auto-fetch when streaming is enabled.
          pdfManagerArgs.disableAutoFetch ||= fullReader.isStreamingSupported;

          newPdfManager = new NetworkPdfManager(pdfManagerArgs);
          // There may be a chance that `newPdfManager` is not initialized for
          // the first few iterations of the `readData` code. Be sure to send
          // all cached chunks, if any, to chunked_stream via pdf_manager.
          for (const chunk of cachedChunks) {
            newPdfManager.sendProgressiveData(chunk);
          }
          cachedChunks = null;

          resolve(newPdfManager);
          cancelXHRs = null;
        })
        .catch(reason => {
          reject(reason);
          cancelXHRs = null;
        });

      async function readData() {
        let loaded = 0;

        while (true) {
          const { value, done } = await fullReader.read();
          ensureNotTerminated();

          if (done) {
            break;
          }
          if (typeof PDFJSDev === "undefined" || PDFJSDev.test("TESTING")) {
            assert(
              value instanceof ArrayBuffer,
              "readData (getPdfManager) - expected an ArrayBuffer."
            );
          }
          loaded += value.byteLength;

          if (!fullReader.isStreamingSupported) {
            handler.send("DocProgress", {
              loaded,
              total: fullReader.contentLength,
            });
          }

          if (newPdfManager) {
            newPdfManager.sendProgressiveData(value);
          } else {
            cachedChunks.push(value);
          }
        }

        if (!newPdfManager) {
          pdfManagerArgs.source = arrayBuffersToBytes(cachedChunks);
          cachedChunks = null;

          newPdfManager = new LocalPdfManager(pdfManagerArgs);
          resolve(newPdfManager);
        }
        cancelXHRs = null;
      }
      readData().catch(reason => {
        reject(reason);
        cancelXHRs = null;
      });

      return promise;
    }

    async function getPassword(ex) {
      if (typeof PDFJSDev === "undefined" || PDFJSDev.test("TESTING")) {
        assert(
          ex instanceof PasswordException,
          "getPassword - must be a `PasswordException`."
        );
      }
      const task = new WorkerTask(`PasswordException: response ${ex.code}`);
      startWorkerTask(task);

      try {
        const res = await handler.sendWithPromise("PasswordRequest", ex);
        return res.password;
      } finally {
        // Ensure that any `catch` handler runs *before* removing the task.
        Promise.resolve().then(() => {
          finishWorkerTask(task);
        });
      }
    }

    function setupDoc(data) {
      function onSuccess(doc) {
        ensureNotTerminated();
        handler.send("GetDoc", { pdfInfo: doc });
      }

      function onFailure(ex) {
        if (terminated) {
          return;
        }

        if (ex instanceof PasswordException) {
          getPassword(ex)
            .then(password => {
              pdfManager.updatePassword(password);
              pdfManagerReady();
            })
            .catch(() => {
              handler.send("DocException", ex);
            });
        } else {
          // Ensure that we always fallback to `UnknownErrorException`.
          handler.send("DocException", wrapReason(ex));
        }
      }

      function pdfManagerReady() {
        ensureNotTerminated();

        loadDocument(false).then(onSuccess, function (reason) {
          ensureNotTerminated();

          // Try again with recoveryMode == true
          if (!(reason instanceof XRefParseException)) {
            onFailure(reason);
            return;
          }
          pdfManager.requestLoadedStream().then(function () {
            ensureNotTerminated();

            loadDocument(true).then(onSuccess, onFailure);
          }, onFailure);
        });
      }

      ensureNotTerminated();

      getPdfManager(data)
        .then(function (newPdfManager) {
          if (terminated) {
            // We were in a process of setting up the manager, but it got
            // terminated in the middle.
            newPdfManager.terminate(
              new AbortException("Worker was terminated.")
            );
            throw new Error("Worker was terminated");
          }
          pdfManager = newPdfManager;

          pdfManager.requestLoadedStream(/* noFetch = */ true).then(stream => {
            handler.send("DataLoaded", { length: stream.bytes.byteLength });
          }, noopFn); // Avoid errors if document loading was terminated.
        })
        .then(pdfManagerReady, onFailure);
    }

    handler.on("GetPage", async function ({ pageIndex }) {
      const page = await pdfManager.getPage(pageIndex);

      const [rotate, ref, userUnit, view] = await Promise.all([
        pdfManager.ensure(page, "rotate"),
        pdfManager.ensure(page, "ref"),
        pdfManager.ensure(page, "userUnit"),
        pdfManager.ensure(page, "view"),
      ]);
      return {
        rotate,
        ref,
        refStr: ref?.toString() ?? null,
        userUnit,
        view,
      };
    });

    handler.on("GetPageIndex", function ({ num, gen }) {
      return pdfManager.ensureCatalog("getPageIndex", [Ref.get(num, gen)]);
    });

    handler.on("GetDestinations", function () {
      return pdfManager.ensureCatalog("destinations");
    });

    handler.on("GetDestination", function ({ id }) {
      return pdfManager.ensureCatalog("getDestination", [id]);
    });

    handler.on("GetPageLabels", function () {
      return pdfManager.ensureCatalog("pageLabels");
    });

    handler.on("GetPageLayout", function () {
      return pdfManager.ensureCatalog("pageLayout");
    });

    handler.on("GetPageMode", function () {
      return pdfManager.ensureCatalog("pageMode");
    });

    handler.on("GetViewerPreferences", function () {
      return pdfManager.ensureCatalog("viewerPreferences");
    });

    handler.on("GetOpenAction", function () {
      return pdfManager.ensureCatalog("openAction");
    });

    handler.on("GetAttachments", function () {
      return pdfManager.ensureCatalog("attachments");
    });

    handler.on("GetAttachmentContent", async function (id) {
      let passwordEx;

      // Loop to prompt again after an incorrect password.
      while (true) {
        const password = passwordEx ? await getPassword(passwordEx) : null;

        try {
          if (password) {
            pdfManager.updatePassword(password);
          }
          return await pdfManager.ensureCatalog("attachmentContent", [id]);
        } catch (ex) {
          if (ex instanceof PasswordException) {
            passwordEx = ex;
            continue;
          }
          throw ex;
        }
      }
    });

    handler.on("GetDocJSActions", function () {
      return pdfManager.ensureCatalog("jsActions");
    });

    handler.on("GetPageJSActions", async function ({ pageIndex }) {
      const page = await pdfManager.getPage(pageIndex);
      return pdfManager.ensure(page, "jsActions");
    });

    handler.on(
      "GetAnnotationsByType",
      async function ({ types, pageIndexesToSkip }) {
        const [numPages, annotationGlobals] = await Promise.all([
          pdfManager.ensureDoc("numPages"),
          pdfManager.ensureDoc("annotationGlobals"),
        ]);

        if (!annotationGlobals) {
          return null;
        }
        const pagePromises = [];
        const annotationPromises = [];
        let task = null;
        try {
          for (let i = 0; i < numPages; i++) {
            if (pageIndexesToSkip?.has(i)) {
              continue;
            }
            if (!task) {
              task = new WorkerTask("GetAnnotationsByType");
              startWorkerTask(task);
            }
            pagePromises.push(
              pdfManager
                .getPage(i)
                .then(page =>
                  page.collectAnnotationsByType(
                    handler,
                    task,
                    types,
                    annotationPromises,
                    annotationGlobals
                  )
                )
            );
          }
          await Promise.all(pagePromises);
          const annotations = await Promise.all(annotationPromises);
          return annotations.filter(Boolean);
        } finally {
          if (task) {
            finishWorkerTask(task);
          }
        }
      }
    );

    handler.on("GetOutline", function () {
      return pdfManager.ensureCatalog("documentOutline");
    });

    handler.on("GetOptionalContentConfig", function () {
      return pdfManager.ensureCatalog("optionalContentConfig");
    });

    handler.on("GetPermissions", function () {
      return pdfManager.ensureCatalog("permissions");
    });

    handler.on("GetMetadata", function () {
      return Promise.all([
        pdfManager.ensureDoc("documentInfo"),
        pdfManager.ensureCatalog("metadata"),
        pdfManager.ensureCatalog("hasStructTree"),
      ]);
    });

    handler.on("GetMarkInfo", function () {
      return pdfManager.ensureCatalog("markInfo");
    });

    handler.on("GetData", async function () {
      const stream = await pdfManager.requestLoadedStream();
      return stream.bytes;
    });

    handler.on("GetAnnotations", function ({ pageIndex, intent }) {
      return runPageTask(
        pdfManager,
        pageIndex,
        "GetAnnotations",
        (page, task) => page.getAnnotationsData(handler, task, intent)
      );
    });

    handler.on("GetFieldObjects", async function () {
      const fieldObjects = await pdfManager.ensureDoc("fieldObjects");
      return fieldObjects?.allFields || null;
    });

    handler.on("GetSignatures", function () {
      return pdfManager.ensureDoc("signatures");
    });

    handler.on("GetSignatureData", function (id) {
      return pdfManager.ensureDoc("getSignatureData", [id]);
    });

    handler.on("HasJSActions", function () {
      return pdfManager.ensureDoc("hasJSActions");
    });

    handler.on("GetCalculationOrderIds", function () {
      return pdfManager.ensureDoc("calculationOrderIds");
    });

    handler.on(
      "ExtractPages",
      async function ({
        pageInfos,
        annotationStorage,
        printToPDFId,
        flatten,
        intent,
      }) {
        if (!pageInfos) {
          warn("extractPages: nothing to extract.");
          return null;
        }
        if (!Array.isArray(pageInfos)) {
          pageInfos = [pageInfos];
        }
        let managers = null,
          newDocumentId = 0;
        for (const pageInfo of pageInfos) {
          if (pageInfo.image) {
            continue;
          }
          if (pageInfo.document === null) {
            pageInfo.document = pdfManager.pdfDocument;
          } else if (ArrayBuffer.isView(pageInfo.document)) {
            const manager = new LocalPdfManager({
              source: pageInfo.document,
              docId: `${docId}_extractPages_${newDocumentId++}`,
              handler,
              password: pageInfo.password ?? null,
              evaluatorOptions: Object.assign({}, pdfManager.evaluatorOptions),
            });
            (managers ??= []).push(manager);

            let recoveryMode = false;
            let isValid = true;
            while (true) {
              try {
                await manager.requestLoadedStream();
                await manager.initDocument(recoveryMode);
                break;
              } catch (e) {
                if (e instanceof XRefParseException) {
                  if (recoveryMode === false) {
                    recoveryMode = true;
                    continue;
                  } else {
                    isValid = false;
                    warn("extractPages: XRefParseException.");
                  }
                } else if (e instanceof PasswordException) {
                  try {
                    const password = await getPassword(e);
                    manager.updatePassword(password);
                  } catch {
                    isValid = false;
                    warn("extractPages: invalid password.");
                  }
                } else {
                  isValid = false;
                  warn("extractPages: invalid document.");
                }
                if (!isValid) {
                  break;
                }
              }
            }
            if (!isValid) {
              pageInfo.document = null;
            } else if (await manager.ensureDoc("hasOnlyXfa")) {
              pageInfo.document = null;
              warn("extractPages does not support pure XFA documents.");
            } else {
              pageInfo.document = manager.pdfDocument;
            }
          } else {
            pageInfo.document = null;
            warn("extractPages: invalid document.");
          }
        }
        let task;
        try {
          const { PDFEditor } = await import(
            /* webpackChunkName: "editor" */ "./editor/pdf_editor.js"
          );
          const pdfEditor = new PDFEditor();
          task = new WorkerTask(`ExtractPages: ${pageInfos.length} page(s)`);
          startWorkerTask(task);

          const generateAnnotationAppearances =
            (typeof PDFJSDev === "undefined" ||
              PDFJSDev.test("TESTING || MOZCENTRAL")) &&
            printToPDFId
              ? generateAppearances.bind(null, printToPDFId)
              : null;
          const data = await pdfEditor.extractPages(
            pageInfos,
            annotationStorage,
            pdfManager.pdfDocument,
            handler,
            task,
            generateAnnotationAppearances
          );
          if (!data || !flatten) {
            return data;
          }
          // Remap pending form edits to the extracted annotations.
          return await flattenData({
            data,
            password: pdfEditor.password,
            annotationStorage:
              pdfEditor.getCopiedAnnotationStorage(annotationStorage),
            flatten,
            intent,
            task,
          });
        } catch (reason) {
          warn(`extractPages: "${reason}".`);
          return null;
        } finally {
          if (task) {
            finishWorkerTask(task);
          }
          managers?.forEach(manager =>
            manager.terminate(new AbortException("ExtractPages was finished."))
          );
        }
      }
    );

    let savedDocumentId = 0;

    // Flatten the PDF produced by extractPages.
    async function flattenData({
      data,
      password,
      annotationStorage,
      flatten,
      intent,
      task,
    }) {
      const managers = [];
      const load = async source => {
        const manager = new LocalPdfManager({
          source,
          docId: `${docId}_saved_${savedDocumentId++}`,
          handler,
          password,
          evaluatorOptions: { ...pdfManager.evaluatorOptions },
        });
        managers.push(manager);
        await manager.requestLoadedStream();
        await manager.initDocument(false);
        return manager;
      };
      try {
        let manager = await load(data);
        const flattenedData = await saveDocument(manager, {
          isPureXfa: false,
          numPages: await manager.ensureDoc("numPages"),
          annotationStorage,
          filename: null,
          flatten,
          intent,
        });
        if (flattenedData === data) {
          return data;
        }
        // Rebuild the PDF to discard the unflattened incremental revision.
        manager = await load(flattenedData);
        const { PDFEditor } = await import(
          /* webpackChunkName: "editor" */ "./editor/pdf_editor.js"
        );
        return await new PDFEditor().extractPages(
          [{ document: manager.pdfDocument }],
          null,
          manager.pdfDocument,
          handler,
          task
        );
      } finally {
        for (const manager of managers) {
          manager.terminate(new AbortException("ExtractPages was finished."));
        }
      }
    }

    // Returns the AcroForm dictionary to write, unless it's removed.
    async function flattenDocument({
      manager,
      numPages,
      annotationStorage,
      acroForm,
      acroFormRef,
      catalogRef,
      changes,
      xref,
      flattenForms,
      intent,
    }) {
      const { finalizeFlattening, StructTreeFlattener } = await import(
        /* webpackChunkName: "flatten" */ "./flattener.js"
      );
      const structTree = StructTreeFlattener.create({
        catalogRef,
        changes,
        xref,
      });
      const promises = [];
      for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
        promises.push(
          runPageTask(manager, pageIndex, "Flatten", async (page, task) => {
            try {
              const result = await page.flattenAnnotations(handler, task, {
                annotationStorage,
                changes,
                flattenForms,
                intent,
                structTree,
              });
              return { ...result, pageRef: page.ref };
            } catch (reason) {
              // Continue saving and retain the form if flattening fails.
              warn(
                `flattenDocument - ignoring page ${pageIndex}: "${reason}".`
              );
              return { hadWidgets: true, hasWidgets: true };
            }
          })
        );
      }
      const results = await Promise.all(promises);
      return finalizeFlattening({
        results,
        structTree,
        manager,
        acroForm,
        acroFormRef,
        catalogRef,
        changes,
        xref,
        flattenForms,
      });
    }

    // Import platform-rendered appearances before saving annotations.
    async function generateAppearances(printToPDFId, annotations, xref) {
      try {
        const entries = [];
        for (const annotation of annotations) {
          if (annotation?.deleted) {
            continue;
          }
          const entry = await pdfManager.ensure(
            AnnotationFactory,
            "getPrintData",
            [annotation, pdfManager.pdfDocument.xref]
          );
          if (entry) {
            entries.push({ annotation, ...entry });
          }
        }
        if (entries.length === 0) {
          return null;
        }

        // One PDF lets the appearances share fonts and other resources.
        const buffer = await handler.sendWithPromise("PrintToPDF", {
          id: printToPDFId,
          entries: entries.map(({ data }) => ({ data })),
        });
        if (!buffer) {
          return null;
        }
        const { importPrintedAppearances } = await import(
          /* webpackChunkName: "print-appearances" */ "./editor/print_appearances.js"
        );
        const changes = new RefMap();
        const appearances = await importPrintedAppearances({
          buffer,
          changes,
          docId,
          entries,
          // BasePdfManager mutates and freezes these options.
          evaluatorOptions: { ...pdfManager.evaluatorOptions },
          handler,
          xref,
        });
        for (const [annotation, ref] of appearances) {
          annotation.appearanceRef = ref;
        }
        return changes;
      } catch (reason) {
        warn(`generateAppearances: "${reason}".`);
        return null;
      }
    }

    async function saveDocument(
      manager,
      {
        isPureXfa,
        numPages,
        annotationStorage,
        printToPDFId,
        filename,
        flatten,
        intent,
      }
    ) {
      if (isPureXfa) {
        flatten = false;
      }
      const globalPromises = [
        manager.requestLoadedStream(),
        manager.ensureCatalog("acroForm"),
        manager.ensureCatalog("acroFormRef"),
        manager.ensureDoc("startXRef"),
        manager.ensureDoc("xref"),
        manager.ensureCatalog("structTreeRoot"),
      ];
      const promises = [];

      const newAnnotationsByPage = !isPureXfa
        ? getNewAnnotationsMap(annotationStorage)
        : null;
      const [stream, acroForm, acroFormRef, startXRef, xref, _structTreeRoot] =
        await Promise.all(globalPromises);

      let changes;
      if (
        (typeof PDFJSDev === "undefined" ||
          PDFJSDev.test("TESTING || MOZCENTRAL")) &&
        !isPureXfa &&
        printToPDFId
      ) {
        changes = await generateAppearances(
          printToPDFId,
          annotationStorage.values(),
          xref
        );
      }
      changes ||= new RefMap();

      const catalogRef = xref.trailer.getRaw("Root") || null;
      let structTreeRoot;

      if (newAnnotationsByPage) {
        // Create annotation tags before flattening updates their references.
        if (!_structTreeRoot) {
          if (
            await StructTreeRoot.canCreateStructureTree({
              catalogRef,
              pdfManager: manager,
              newAnnotationsByPage,
            })
          ) {
            structTreeRoot = null;
          }
        } else if (
          await _structTreeRoot.canUpdateStructTree({
            pdfManager: manager,
            newAnnotationsByPage,
          })
        ) {
          structTreeRoot = _structTreeRoot;
        }

        const imagePromises = AnnotationFactory.generateImages(
          annotationStorage.values(),
          xref,
          manager.evaluatorOptions.isOffscreenCanvasSupported
        );
        const newAnnotationPromises =
          structTreeRoot === undefined ? promises : [];
        for (const [pageIndex, annotations] of newAnnotationsByPage) {
          newAnnotationPromises.push(
            runPageTask(manager, pageIndex, "Save (editor)", (page, task) =>
              page.saveNewAnnotations(
                handler,
                task,
                annotations,
                imagePromises,
                changes
              )
            )
          );
        }
        if (structTreeRoot === null) {
          promises.push(
            Promise.all(newAnnotationPromises).then(() =>
              StructTreeRoot.createStructureTree({
                newAnnotationsByPage,
                xref,
                catalogRef,
                pdfManager: manager,
                changes,
              })
            )
          );
        } else if (structTreeRoot) {
          promises.push(
            Promise.all(newAnnotationPromises).then(() =>
              structTreeRoot.updateStructureTree({
                newAnnotationsByPage,
                pdfManager: manager,
                changes,
              })
            )
          );
        }
      }

      if (isPureXfa) {
        promises.push(
          manager.ensureDoc("serializeXfaData", [annotationStorage])
        );
      } else {
        for (let pageIndex = 0; pageIndex < numPages; pageIndex++) {
          promises.push(
            runPageTask(manager, pageIndex, "Save", (page, task) =>
              page.save(handler, task, annotationStorage, changes)
            )
          );
        }
      }
      const refs = await Promise.all(promises);

      const keptAcroForm = flatten
        ? await flattenDocument({
            manager,
            numPages,
            annotationStorage,
            acroForm,
            acroFormRef,
            catalogRef,
            changes,
            xref,
            flattenForms: flatten !== "non-forms",
            intent,
          })
        : acroForm;

      let xfaData = null;
      if (isPureXfa) {
        xfaData = refs[0];
        if (!xfaData) {
          return stream.bytes;
        }
      } else if (changes.size === 0) {
        return stream.bytes;
      }

      const { incrementalUpdate } = await import(
        /* webpackChunkName: "writer" */ "./writer.js"
      );
      const hasAcroForm = keptAcroForm instanceof Dict;
      const needAppearances =
        acroFormRef &&
        hasAcroForm &&
        changes.values().some(ref => ref.needAppearances);

      const xfa = (hasAcroForm && keptAcroForm.get("XFA")) || null;
      let xfaDatasetsRef = null;
      let hasXfaDatasetsEntry = false;
      if (Array.isArray(xfa)) {
        for (let i = 0, ii = xfa.length; i < ii; i += 2) {
          if (xfa[i] === "datasets") {
            xfaDatasetsRef = xfa[i + 1];
            hasXfaDatasetsEntry = true;
          }
        }
        if (xfaDatasetsRef === null) {
          xfaDatasetsRef = xref.getNewTemporaryRef();
        }
      } else if (xfa) {
        // TODO: Support XFA streams.
        warn("Unsupported XFA type.");
      }

      let newXrefInfo = Object.create(null);
      if (xref.trailer) {
        // Include document information in the updated file ID.
        const infoMap = new Map();
        const xrefInfo = xref.trailer.get("Info") || null;
        if (xrefInfo instanceof Dict) {
          for (const [key, value] of xrefInfo) {
            if (typeof value === "string") {
              infoMap.set(key, stringToPDFString(value));
            }
          }
        }

        newXrefInfo = {
          rootRef: catalogRef,
          encryptRef: xref.trailer.getRaw("Encrypt") || null,
          newRef: xref.getNewTemporaryRef(),
          infoRef: xref.trailer.getRaw("Info") || null,
          infoMap,
          fileIds: xref.trailer.get("ID") || null,
          startXRef,
          filename,
        };
      }

      return incrementalUpdate({
        originalData: stream.bytes,
        xrefInfo: newXrefInfo,
        changes,
        xref,
        hasXfa: !!xfa,
        xfaDatasetsRef,
        hasXfaDatasetsEntry,
        needAppearances,
        acroFormRef,
        acroForm: keptAcroForm,
        xfaData,
        // Preserve the XRef table/stream format.
        useXrefStream: isDict(xref.topDict, "XRef"),
      }).finally(() => {
        xref.resetNewTemporaryRef();
      });
    }

    handler.on("SaveDocument", data => saveDocument(pdfManager, data));

    handler.on(
      "GetOperatorList",
      function (
        {
          pageId,
          pageIndex,
          pageProxyId,
          intent,
          cacheKey,
          annotationStorage,
          modifiedIds,
          recordOperations,
          recordDependencies,
        },
        sink
      ) {
        pdfManager.getPage(pageId).then(function (page) {
          const task = new WorkerTask(`GetOperatorList: page ${pageIndex}`);
          startWorkerTask(task);

          page
            .getOperatorList({
              handler,
              sink,
              task,
              intent,
              cacheKey,
              annotationStorage,
              modifiedIds,
              pageIndex,
              pageProxyId,
              recordOperations,
              recordDependencies,
            })
            .then(
              () => {
                sink.close();
              },
              reason => {
                if (task.terminated) {
                  return; // ignoring errors from the terminated thread
                }
                sink.error(reason);
              }
            )
            .finally(() => {
              finishWorkerTask(task);
            });
        });
      }
    );

    handler.on(
      "GetTextContent",
      function ({ pageId, pageIndex, ...params }, sink) {
        pdfManager.getPage(pageId).then(function (page) {
          const task = new WorkerTask("GetTextContent: page " + pageIndex);
          startWorkerTask(task);

          page
            .extractTextContent({
              ...params,
              handler,
              task,
              sink,
            })
            .then(
              () => {
                sink.close();
              },
              reason => {
                if (task.terminated) {
                  return; // ignoring errors from the terminated thread
                }
                sink.error(reason);
              }
            )
            .finally(() => {
              finishWorkerTask(task);
            });
        });
      }
    );

    handler.on("GetStructTree", async function ({ pageIndex }) {
      const page = await pdfManager.getPage(pageIndex);
      return pdfManager.ensure(page, "getStructTree");
    });

    handler.on("FontFallback", function ({ id }) {
      return pdfManager.ensureDoc("fontFallback", [id, handler]);
    });

    if (
      typeof PDFJSDev === "undefined" ||
      PDFJSDev.test("TESTING || INTERNAL_VIEWER")
    ) {
      handler.on("GetRawData", async function ({ ref, page }) {
        let value = null;
        if (page >= 1) {
          value = (
            await pdfManager.ensureCatalog("getPageDict", [page - 1])
          )[1];
        } else if (ref) {
          value =
            typeof ref === "string"
              ? Ref.fromString(ref)
              : Ref.get(ref.num, ref.gen);
        }
        return pdfManager.ensureDoc("toJSObject", [value]);
      });
    }

    handler.on("Cleanup", function () {
      return pdfManager.cleanup(/* manuallyTriggered = */ true);
    });

    handler.on("CleanupPage", async function ({ pageProxyId }) {
      const globalImageCache =
        await pdfManager.ensureCatalog("globalImageCache");
      globalImageCache.cleanupPage(pageProxyId);
    });

    handler.on("Terminate", async function () {
      terminated = true;

      const waitOn = [];
      if (pdfManager) {
        // While `terminate` itself isn't asynchronous we need to allow some
        // time for any pending `ChunkedStreamManager` request-Promises to be
        // rejected *before* tearing down the document, since otherwise various
        // API-methods may remain pending indefinitely. (Without this,
        // the unit-test for issue 22051 hangs with Workers enabled.)
        await pdfManager.terminate(
          new AbortException("Worker was terminated.")
        );

        waitOn.push(pdfManager.cleanup());

        pdfManager = null;
      } else {
        clearGlobalCaches();
      }
      cancelXHRs?.(new AbortException("Worker was terminated."));

      for (const task of WorkerTasks) {
        waitOn.push(task.finished);
        task.terminate();
      }

      await Promise.all(waitOn);
      // Notice that even if we destroying handler, resolved response promise
      // must be sent back.
      handler.destroy();
      handler = null;
    });

    handler.on("Ready", function () {
      setupDoc(docParams);
      docParams = null; // we don't need docParams anymore -- saving memory.
    });

    if (typeof PDFJSDev === "undefined" || PDFJSDev.test("TESTING")) {
      handler.on("GetXFADatasets", function () {
        return pdfManager.ensureDoc("xfaDatasets");
      });
      handler.on("GetStartXRefPos", function () {
        return pdfManager.ensureDoc("startXRef");
      });
      handler.on("GetAnnotArray", async function ({ pageIndex }) {
        const page = await pdfManager.getPage(pageIndex);
        return page.annotations.map(a => a.toString());
      });
      handler.on("GetWorkerCoverage", function () {
        return globalThis.__coverage__ ?? {};
      });
    }

    return workerHandlerName;
  }

  static initializeFromPort(port) {
    const handler = new MessageHandler("worker", "main", port);
    this.setup(handler, port);

    const testObj = new Uint8Array();
    // Ensure that we can use `postMessage` transfers.
    handler.send("ready", testObj, [testObj.buffer]);
  }
}

export { WorkerMessageHandler, WorkerTask };
