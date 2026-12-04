/* Copyright 2018 Mozilla Foundation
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

import { FindState, PDFFindController } from "../../web/pdf_find_controller.js";
import { buildGetDocumentParams } from "./test_utils.js";
import { EventBus } from "../../web/event_utils.js";
import { getDocument } from "../../src/display/api.js";
import { isNodeJS } from "../../src/shared/util.js";
import { SimpleLinkService } from "../../web/pdf_link_service.js";

const tracemonkeyFileName = "tracemonkey.pdf";

const CMAP_URL = isNodeJS ? "./external/bcmaps/" : "../../../external/bcmaps/";

class MockLinkService extends SimpleLinkService {
  constructor() {
    super();

    this._page = 1;
    this._pdfDocument = null;
  }

  setDocument(pdfDocument) {
    this._pdfDocument = pdfDocument;
  }

  get pagesCount() {
    return this._pdfDocument.numPages;
  }

  get page() {
    return this._page;
  }

  set page(value) {
    this._page = value;
  }
}

async function initPdfFindController(
  filename,
  updateMatchesCountOnProgress = true,
  matcher = undefined
) {
  const loadingTask = getDocument(
    buildGetDocumentParams(filename || tracemonkeyFileName, {
      cMapUrl: CMAP_URL,
    })
  );
  const pdfDocument = await loadingTask.promise;

  const eventBus = new EventBus();

  const linkService = new MockLinkService();
  linkService.setDocument(pdfDocument);

  let FindControllerClass = PDFFindController;
  if (matcher !== undefined) {
    FindControllerClass = class extends PDFFindController {};
    FindControllerClass.prototype.match = matcher;
  }

  // Note that in the unit tests we dispatch the `find` event with the complete
  // query ourselves, so we can safely disable the delay option as there is no
  // user interaction involved for typing the query (for which the delay option
  // is intended), which provides a significant reduction in unit test runtime.
  const pdfFindController = new FindControllerClass({
    linkService,
    eventBus,
    updateMatchesCountOnProgress,
    delay: 0,
  });
  pdfFindController.setDocument(pdfDocument); // Enable searching.

  return { eventBus, loadingTask, pdfFindController };
}

function testSearch({
  eventBus,
  pdfFindController,
  state,
  matchesPerPage,
  selectedMatch,
  pageMatches = null,
  pageMatchesLength = null,
  updateFindMatchesCount = null,
  updateFindControlState = null,
}) {
  return new Promise(function (resolve) {
    const eventState = Object.assign(
      Object.create(null),
      {
        source: this,
        type: "",
        query: null,
        caseSensitive: false,
        entireWord: false,
        findPrevious: false,
        matchDiacritics: false,
      },
      state
    );
    eventBus.dispatch("find", eventState);

    // The `updatefindmatchescount` event is only emitted if the page contains
    // at least one match for the query, so the last non-zero item in the
    // matches per page array corresponds to the page for which the final
    // `updatefindmatchescount` event is emitted. If this happens, we know
    // that any subsequent pages won't trigger the event anymore and we
    // can start comparing the matches per page. This logic is necessary
    // because we call the `pdfFindController.pageMatches` getter directly
    // after receiving the event and the underlying `_pageMatches` array
    // is only extended when a page is processed, so it will only contain
    // entries for the pages processed until the time when the final event
    // was emitted.
    let totalPages = matchesPerPage.length;
    for (let i = totalPages - 1; i >= 0; i--) {
      if (matchesPerPage[i] > 0) {
        totalPages = i + 1;
        break;
      }
    }

    const totalMatches = Math.sumPrecise(matchesPerPage);

    if (updateFindControlState) {
      eventBus.on(
        "updatefindcontrolstate",
        function onUpdateFindControlState(evt) {
          updateFindControlState[0] += 1;
        }
      );
    }

    eventBus.on(
      "updatefindmatchescount",
      function onUpdateFindMatchesCount(evt) {
        if (updateFindMatchesCount) {
          updateFindMatchesCount[0] += 1;
        }
        if (pdfFindController.pageMatches.length !== totalPages) {
          return;
        }
        eventBus.off("updatefindmatchescount", onUpdateFindMatchesCount);

        expect(evt.matchesCount.total).toBe(totalMatches);
        for (let i = 0; i < totalPages; i++) {
          expect(pdfFindController.pageMatches[i].length).toEqual(
            matchesPerPage[i]
          );
        }
        expect(pdfFindController.selected.pageIdx).toEqual(
          selectedMatch.pageIndex
        );
        expect(pdfFindController.selected.matchIdx).toEqual(
          selectedMatch.matchIndex
        );

        if (pageMatches) {
          expect(pdfFindController.pageMatches).toEqual(pageMatches);
          expect(pdfFindController.pageMatchesLength).toEqual(
            pageMatchesLength
          );
        }

        resolve();
      }
    );
  });
}

function testEmptySearch({ eventBus, pdfFindController, state }) {
  return new Promise(function (resolve) {
    const eventState = Object.assign(
      Object.create(null),
      {
        source: this,
        type: "",
        query: null,
        caseSensitive: false,
        entireWord: false,
        findPrevious: false,
        matchDiacritics: false,
      },
      state
    );
    eventBus.dispatch("find", eventState);

    eventBus.on(
      "updatefindcontrolstate",
      function onUpdatefindcontrolstate(evt) {
        if (evt.state !== FindState.NOT_FOUND) {
          return;
        }
        eventBus.off("updatefindcontrolstate", onUpdatefindcontrolstate);
        expect(evt.matchesCount.total).toBe(0);
        resolve();
      }
    );
  });
}

describe("pdf_find_controller", function () {
  it("performs a normal search", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();
    const updateFindMatchesCount = [0];

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "Dynamic",
      },
      matchesPerPage: [11, 5, 0, 3, 0, 0, 0, 1, 1, 1, 0, 3, 4, 4],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      updateFindMatchesCount,
    });

    expect(updateFindMatchesCount[0]).toBe(9);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("reports a word on the first page before the next page's text arrives", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();
    const pdfDocument = await loadingTask.promise;
    const secondPage = await pdfDocument.getPage(2);
    const getTextContent = secondPage.getTextContent.bind(secondPage);
    const beforeSecondPage = Promise.withResolvers();

    spyOn(secondPage, "getTextContent").and.callFake(async options => {
      const content = await getTextContent(options);
      beforeSecondPage.resolve(pdfFindController.pageMatches[0]?.length);
      return content;
    });
    eventBus.dispatch("find", { type: "again", query: "Dynamic" });

    expect(await beforeSecondPage.promise).toBe(11);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a normal search but the total counts is only updated one time", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController(null, false);
    const updateFindMatchesCount = [0];
    const updateFindControlState = [0];

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "Dynamic",
      },
      matchesPerPage: [11, 5, 0, 3, 0, 0, 0, 1, 1, 1, 0, 3, 4, 4],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      updateFindMatchesCount,
      updateFindControlState,
    });

    expect(updateFindMatchesCount[0]).toBe(1);
    expect(updateFindControlState[0]).toBe(0);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a normal search and finds the previous result", async function () {
    // Page 14 (with page index 13) contains five results. By default, the
    // first result (match index 0) is selected, so the previous result
    // should be the fifth result (match index 4).
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "conference",
        findPrevious: true,
      },
      matchesPerPage: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5],
      selectedMatch: {
        pageIndex: 13,
        matchIndex: 4,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("finds a word hyphenated across two pages (issue 10620)", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("find_across_pages.pdf", false);

    for (const query of ["representation", "rep-resentation"]) {
      const result = new Promise(resolve => {
        eventBus.on("updatefindmatchescount", resolve, { once: true });
      });
      eventBus.dispatch("find", { query, entireWord: true, type: "" });

      expect((await result).matchesCount)
        .withContext(query)
        .toEqual({
          current: 1,
          total: 1,
        });
      expect(pdfFindController.selected).withContext(query).toEqual({
        pageIdx: 0,
        matchIdx: 0,
      });
    }

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("restores a split match when a page deletion is undone", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("find_across_pages.pdf", false);
    const doc = await loadingTask.promise;
    const { pagesMapper } = doc;
    spyOnProperty(doc, "numPages").and.callFake(() => pagesMapper.pagesNumber);

    function nextCount() {
      return new Promise(resolve => {
        eventBus.on(
          "updatefindmatchescount",
          ({ matchesCount }) => resolve(matchesCount.total),
          { once: true }
        );
      });
    }

    let count = nextCount();
    eventBus.dispatch("find", { query: "representation", type: "again" });
    expect(await count).toBe(1);

    count = nextCount();
    pagesMapper.deletePages([2]);
    eventBus.dispatch("pagesedited", {
      pagesMapper,
      type: "delete",
      pageNumbers: [2],
    });
    expect(await count).toBe(0);

    count = nextCount();
    pagesMapper.cancelDelete();
    eventBus.dispatch("pagesedited", { pagesMapper, type: "cancelDelete" });
    expect(await count).toBe(1);
    expect(pdfFindController.getMatchContinuation(1).index).toBe(0);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  describe("text normalization at a page break", function () {
    let eventBus, loadingTask, pdfFindController, pageTexts, hasEOL;

    beforeEach(async function () {
      hasEOL = true;
      ({ eventBus, loadingTask, pdfFindController } =
        await initPdfFindController("find_across_pages.pdf", false));
      const pdfDocument = await loadingTask.promise;
      for (let i = 0; i < pdfDocument.numPages; i++) {
        const page = await pdfDocument.getPage(i + 1);
        spyOn(page, "getTextContent").and.callFake(async () => ({
          items: [{ str: pageTexts[i], hasEOL }],
        }));
      }
    });

    afterEach(async function () {
      pdfFindController.setDocument(null);
      await loadingTask.destroy();
    });

    async function find(query) {
      const result = new Promise(resolve => {
        eventBus.on("updatefindmatchescount", resolve, { once: true });
      });
      eventBus.dispatch("find", { query, type: "" });
      return (await result).matchesCount.total;
    }

    it("includes the printed hyphen after an accented letter in the highlight", async function () {
      pageTexts = ["résumé-", "test", "last page"];

      for (const query of ["résumétest", "résumé-test"]) {
        expect(await find(query))
          .withContext(query)
          .toBe(1);
        expect(pdfFindController.pageMatchesLength).toEqual([[7], [], []]);
        expect(pdfFindController.getMatchContinuation(1)).toEqual(
          jasmine.objectContaining({ index: 0, length: 4 })
        );
      }
    });

    it("keeps a space printed after the hyphen", async function () {
      pageTexts = ["pre- ", "view", "last page"];

      expect(await find("preview")).toBe(0);
    });

    it("highlights a printed trailing space without counting the extracted line break", async function () {
      pageTexts = ["A missing ", "passage; another", "word"];

      expect(await find("missing passage")).toBe(1);
      expect(pdfFindController.pageMatches).toEqual([[2], [], []]);
      expect(pdfFindController.pageMatchesLength).toEqual([[8], [], []]);

      expect(await find("another word")).toBe(1);
      expect(pdfFindController.pageMatches).toEqual([[], [9], []]);
      expect(pdfFindController.pageMatchesLength).toEqual([[], [7], []]);
    });

    for (const endsWithEOL of [true, false]) {
      it(`preserves a Unicode hyphen when hasEOL is ${endsWithEOL}`, async function () {
        pageTexts = ["A re\u2010", "enter here", "last page"];
        hasEOL = endsWithEOL;

        expect(await find("reenter")).toBe(0);
        expect(await find("re- enter")).toBe(1);
        expect(pdfFindController.pageMatches).toEqual([[2], [], []]);
        expect(pdfFindController.pageMatchesLength).toEqual([[3], [], []]);
        expect(pdfFindController.getMatchContinuation(1)).toEqual(
          jasmine.objectContaining({ index: 0, length: 5 })
        );
      });
    }

    it("joins Japanese text after an ideograph or a voiced kana", async function () {
      pageTexts = ["日", "本のガ", "ラス"];

      expect(await find("日本")).toBe(1);
      expect(pdfFindController.pageMatchesLength).toEqual([[1], [], []]);
      expect(pdfFindController.getMatchContinuation(1)).toEqual(
        jasmine.objectContaining({ index: 0, length: 1 })
      );

      expect(await find("ガラス")).toBe(1);
      expect(pdfFindController.pageMatches).toEqual([[], [2], []]);
      expect(pdfFindController.pageMatchesLength).toEqual([[], [1], []]);
      expect(pdfFindController.getMatchContinuation(2)).toEqual(
        jasmine.objectContaining({ index: 0, length: 2 })
      );
    });
  });

  it("performs a case sensitive search", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "Dynamic",
        caseSensitive: true,
      },
      matchesPerPage: [3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs an entire word search", async function () {
    // Page 13 contains both 'Government' and 'Governmental', so the latter
    // should not be found with entire word search.
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "Government",
        entireWord: true,
      },
      matchesPerPage: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0],
      selectedMatch: {
        pageIndex: 12,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a multiple term (no phrase) search", async function () {
    // Page 9 contains 'alternate' and pages 6 and 9 contain 'solution'.
    // Both should be found for multiple term (no phrase) search.
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: ["alternate", "solution"],
      },
      matchesPerPage: [0, 0, 0, 0, 0, 1, 0, 0, 4, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 5,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a multiple term (no phrase) search with a stripped term", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: ["alternate", "\u0301", "solution"],
      },
      matchesPerPage: [0, 0, 0, 0, 0, 1, 0, 0, 4, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 5,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a multiple term (phrase) search", async function () {
    // Page 9 contains 'alternate solution' and pages 6 and 9 contain
    // 'solution'. Both should be found for multiple term (phrase) search.
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: ["alternate solution", "solution"],
      },
      matchesPerPage: [0, 0, 0, 0, 0, 1, 0, 0, 3, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 5,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a normal search, where the text is normalized", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("fraction-highlight.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "fraction",
      },
      matchesPerPage: [3],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[19, 46, 62]],
      pageMatchesLength: [[8, 8, 8]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "1/2",
      },
      matchesPerPage: [2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[27, 54]],
      pageMatchesLength: [[1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "½",
      },
      matchesPerPage: [2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[27, 54]],
      pageMatchesLength: [[1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "1",
      },
      matchesPerPage: [3],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[27, 54, 55]],
      pageMatchesLength: [[1, 1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "2",
      },
      matchesPerPage: [2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[27, 54]],
      pageMatchesLength: [[1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "1/",
      },
      matchesPerPage: [3],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[27, 54, 55]],
      pageMatchesLength: [[1, 1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "1/21",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[54]],
      pageMatchesLength: [[2]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a normal search, where the text with diacritics is normalized", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("french_diacritics.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "a",
      },
      matchesPerPage: [6],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[0, 2, 4, 6, 8, 10]],
      pageMatchesLength: [[1, 1, 1, 1, 1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "u",
      },
      matchesPerPage: [6],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[44, 46, 48, 50, 52, 54]],
      pageMatchesLength: [[1, 1, 1, 1, 1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "ë",
        matchDiacritics: true,
      },
      matchesPerPage: [2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[28, 30]],
      pageMatchesLength: [[1, 1]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search where one of the results contains an hyphen", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "optimiz",
      },
      matchesPerPage: [1, 4, 2, 3, 3, 0, 2, 9, 1, 0, 0, 6, 3, 4],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search where the result is on two lines", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "user experience",
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[2731]],
      pageMatchesLength: [[14]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search where the result is on two lines with a punctuation at eol", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "version.the",
      },
      matchesPerPage: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 1,
        matchIndex: 0,
      },
      pageMatches: [[], [1486]],
      pageMatchesLength: [[], [11]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a minus sign in the query", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "trace-based  just-in-time",
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [
        [0],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [2081],
      ],
      pageMatchesLength: [
        [24],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [24],
      ],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with square brackets in the query", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "[Programming Languages]",
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[1498]],
      pageMatchesLength: [[24]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with parenthesis in the query", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "\t   (checks)",
      },
      matchesPerPage: [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 1,
        matchIndex: 0,
      },
      pageMatches: [[], [201]],
      pageMatchesLength: [[], [9]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a final dot in the query", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    // The whitespace after the dot mustn't be matched.
    const query = "complex applications.";

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query,
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[1941]],
      pageMatchesLength: [[21]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a dot in the query and a missing whitespace", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    // The whitespace after the dot must be matched.
    const query = "complex applications.J";

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query,
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[1941]],
      pageMatchesLength: [[23]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a dot followed by a whitespace in the query", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();
    const query = "complex applications. j";

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query,
      },
      matchesPerPage: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[1941]],
      pageMatchesLength: [[23]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text containing diacritics before -\\n", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue14562.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "ä",
        matchDiacritics: true,
      },
      matchesPerPage: [80],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [
        [
          302, 340, 418, 481, 628, 802, 983, 989, 1015, 1057, 1078, 1143, 1151,
          1272, 1340, 1388, 1396, 1418, 1494, 1518, 1524, 1680, 1770, 1782,
          1853, 1875, 1905, 1942, 2060, 2070, 2157, 2174, 2209, 2223, 2268,
          2318, 2354, 2396, 2407, 2418, 2457, 2526, 2532, 2547, 2556, 2570,
          2596, 2607, 2632, 2662, 2786, 2799, 2830, 2841, 2852, 2889, 2895,
          2909, 2933, 2953, 3083, 3230, 3240, 3330, 3378, 3385, 3459, 3468,
          3476, 3493, 3681, 3687, 3702, 3749, 3780, 3856, 3968, 4043, 4049,
          4062,
        ],
      ],
      pageMatchesLength: [
        [
          1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
          1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
          1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
          1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
        ],
      ],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text containing some Hangul syllables", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("bug1771477.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "안녕하세요 세계",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[138]],
      pageMatchesLength: [[8]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text containing an ideographic at the end of a line", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue15340.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "検知機構",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[29]],
      pageMatchesLength: [[4]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text containing fullwidth chars", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue15690.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "o",
      },
      matchesPerPage: [13],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[0, 10, 13, 30, 39, 41, 55, 60, 66, 84, 102, 117, 134]],
      pageMatchesLength: [[1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some Katakana at the end of a line", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue15759.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "ソレノイド",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[6]],
      pageMatchesLength: [[5]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a single diacritic", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testEmptySearch({
      eventBus,
      pdfFindController,
      state: {
        query: "\u064E",
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text containing combining diacritics", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue12909.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "הספר",
        matchDiacritics: true,
      },
      matchesPerPage: [0, 0, 0, 0, 0, 0, 0, 0, 1],
      selectedMatch: {
        pageIndex: 8,
        matchIndex: 0,
      },
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "הספר",
        matchDiacritics: false,
      },
      matchesPerPage: [0, 1, 0, 0, 0, 0, 0, 0, 1],
      selectedMatch: {
        pageIndex: 8,
        matchIndex: 0,
      },
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some Hiragana diacritics at the end of a line", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue16063.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "行うことができる速結端子",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[63]],
      pageMatchesLength: [[12]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "デュプレックス",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[205]],
      pageMatchesLength: [[7]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some UTF-32 chars", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("bug1820909.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "31350",
      },
      matchesPerPage: [1, 2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[41], [131, 1359]],
      pageMatchesLength: [[5], [5, 5]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some UTF-32 chars followed by a dash at the end of a line", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("bug1820909.1.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "abcde",
      },
      matchesPerPage: [2],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[42, 95]],
      pageMatchesLength: [[5, 5]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some arabic chars in different unicode ranges but with same normalized form", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("ArabicCIDTrueType.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "\u0629",
      },
      matchesPerPage: [4],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[18, 37, 56, 75]],
      pageMatchesLength: [[1, 1, 1, 1]],
    });

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "\ufe94",
      },
      matchesPerPage: [4],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[18, 37, 56, 75]],
      pageMatchesLength: [[1, 1, 1, 1]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with some f ligatures", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("copy_paste_ligatures.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "f",
      },
      matchesPerPage: [9],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[5, 6, 6, 7, 8, 9, 9, 10, 10]],
      pageMatchesLength: [[1, 1, 1, 1, 1, 1, 1, 1, 1]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("dispatches updatefindcontrolstate with correct properties", async function () {
    const testOnFind = ({ eventBus }) =>
      new Promise(function (resolve) {
        const eventState = {
          source: this,
          type: "",
          query: "Foo",
          caseSensitive: true,
          entireWord: true,
          findPrevious: false,
          matchDiacritics: false,
        };
        eventBus.dispatch("find", eventState);

        eventBus.on("updatefindcontrolstate", function (evt) {
          expect(evt).toEqual(
            jasmine.objectContaining({
              state: FindState.NOT_FOUND,
              previous: false,
              entireWord: true,
              matchesCount: { current: 0, total: 0 },
              rawQuery: "Foo",
            })
          );
          resolve();
        });
      });

    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();
    await testOnFind({ eventBus });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search in a text with a compound word on two lines", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue18693.pdf");

    const query = "hel-Lo";
    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query,
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[6]],
      pageMatchesLength: [[query.length]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search after a compound word on two lines", async function () {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue19120.pdf");

    const query = "a";
    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query,
      },
      matchesPerPage: [3],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[0, 4, 15]],
      pageMatchesLength: [[query.length, query.length, query.length]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a dash between two digits", async () => {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "2008-02",
      },
      matchesPerPage: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
      selectedMatch: {
        pageIndex: 13,
        matchIndex: 0,
      },
      pageMatches: [[], [], [], [], [], [], [], [], [], [], [], [], [], [314]],
      pageMatchesLength: [
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [],
        [7],
      ],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a group of punctuation signs", async () => {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue20225.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: "....",
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[8]],
      pageMatchesLength: [[4]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with a group of punctuation signs to escape", async () => {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue20516.pdf");

    await testSearch({
      eventBus,
      pdfFindController,
      state: {
        query: `("client")`,
      },
      matchesPerPage: [1],
      selectedMatch: {
        pageIndex: 0,
        matchIndex: 0,
      },
      pageMatches: [[6]],
      pageMatchesLength: [[10]],
    });

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with whitespaces around punctuation signs", async () => {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController();

    await testEmptySearch({
      eventBus,
      pdfFindController,
      state: { query: ". ," },
    });

    expect(pdfFindController.match(". ,", "a.   ,b", 0)).toEqual([
      { index: 1, length: 5 },
    ]);
    expect(pdfFindController.match("a . b", "a.b a  .  b", 0)).toEqual([
      { index: 4, length: 7 },
    ]);
    expect(pdfFindController.match(" \u0301 b", "a  b a b", 0)).toEqual([
      { index: 1, length: 3 },
    ]);
    expect(pdfFindController.match(" y", "a   y y  y", 0)).toEqual([
      { index: 1, length: 4 },
      { index: 5, length: 2 },
      { index: 7, length: 3 },
    ]);
    expect(pdfFindController.match("\u0301, y", "a, y  , y,  y", 0)).toEqual([
      { index: 1, length: 3 },
      { index: 4, length: 5 },
      { index: 9, length: 4 },
    ]);

    const startTime = performance.now();
    for (const [query, pageContent] of [
      [". ,", `.${" ".repeat(3000)}x`],
      ["a .", `a${" ".repeat(3000)}x`],
      [", .", `,${" ".repeat(3000)}x`],
      [" y", `.${" ".repeat(100000)}x`],
      ["\u0301, y", `.${" ".repeat(100000)}x`],
    ]) {
      expect(pdfFindController.match(query, pageContent, 0)).toEqual([]);
    }
    expect(performance.now() - startTime).toBeLessThan(1000);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  it("performs a search with whitespaces around a diacritic", async () => {
    const { eventBus, loadingTask, pdfFindController } =
      await initPdfFindController("issue12909.pdf");

    await testEmptySearch({
      eventBus,
      pdfFindController,
      state: { query: "\u00b4 ", matchDiacritics: true },
    });

    expect(pdfFindController.match(" \u0301 ", " \u0301  \u0301 ", 1)).toEqual([
      { index: 0, length: 3 },
      { index: 3, length: 3 },
    ]);

    const startTime = performance.now();
    expect(
      pdfFindController.match(" \u0301 ", `.${" ".repeat(100000)}x`, 1)
    ).toEqual([]);
    expect(performance.now() - startTime).toBeLessThan(1000);

    pdfFindController.setDocument(null);
    await loadingTask.destroy();
  });

  describe("custom matcher", () => {
    it("respects a replacement on the prototype at a page break", async () => {
      const matcher = spyOn(
        PDFFindController.prototype,
        "match"
      ).and.returnValue([]);
      const { eventBus, loadingTask, pdfFindController } =
        await initPdfFindController("find_across_pages.pdf", false);
      const result = new Promise(resolve => {
        eventBus.on("updatefindmatchescount", resolve, { once: true });
      });

      eventBus.dispatch("find", { query: "Cross page", type: "again" });

      expect((await result).matchesCount.total).toBe(0);
      expect(matcher.calls.allArgs().map(args => args[2])).toEqual([0, 1, 2]);

      pdfFindController.setDocument(null);
      await loadingTask.destroy();
    });

    it("calls to the matcher with the right arguments", async () => {
      const QUERY = "Foo  bar";

      const spy = jasmine
        .createSpy("custom find matcher")
        .and.callFake(() => [{ index: 0, length: 1 }]);

      const { eventBus, loadingTask, pdfFindController } =
        await initPdfFindController(null, false, spy);

      const PAGES_COUNT = 14;

      await testSearch({
        eventBus,
        pdfFindController,
        state: { query: QUERY },
        selectedMatch: { pageIndex: 0, matchIndex: 0 },
        matchesPerPage: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
      });

      expect(spy).toHaveBeenCalledTimes(PAGES_COUNT);

      for (let i = 0; i < PAGES_COUNT; i++) {
        const args = spy.calls.argsFor(i);
        expect(args[0]).withContext(`page ${i}`).toBe(QUERY);
        expect(args[2]).withContext(`page ${i}`).toBe(i);
      }

      expect(spy.calls.argsFor(0)[1]).toMatch(/^Trace-based /);
      expect(spy.calls.argsFor(1)[1]).toMatch(/^Hence, recording and /);
      expect(spy.calls.argsFor(12)[1]).toMatch(/Figure 12. Fraction of time /);
      expect(spy.calls.argsFor(13)[1]).toMatch(/^not be interpreted as /);

      pdfFindController.setDocument(null);
      await loadingTask.destroy();
    });

    it("uses the results returned by the custom matcher", async () => {
      const QUERY = "Foo  bar";

      // prettier-ignore
      const spy = jasmine.createSpy("custom find matcher")
        .and.returnValue(undefined)
        .withArgs(QUERY, jasmine.anything(), 0)
          .and.returnValue([
            { index: 20, length: 3 },
            { index: 50, length: 8 },
          ])
        .withArgs(QUERY, jasmine.anything(), 2)
          .and.returnValue([
            { index: 7, length: 19 }
          ])
        .withArgs(QUERY, jasmine.anything(), 13)
          .and.returnValue([
            { index: 50, length: 2 },
            { index: 54, length: 9 },
            { index: 80, length: 4 },
          ]);

      const { eventBus, loadingTask, pdfFindController } =
        await initPdfFindController(null, false, spy);

      await testSearch({
        eventBus,
        pdfFindController,
        state: { query: QUERY },
        selectedMatch: { pageIndex: 0, matchIndex: 0 },
        matchesPerPage: [2, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3],
      });

      pdfFindController.setDocument(null);
      await loadingTask.destroy();
    });
  });

  describe("navigation while the next page is loading", function () {
    let eventBus, loadingTask, pdfFindController, secondPageRequested, release;
    let allResults;

    beforeEach(async function () {
      ({ eventBus, loadingTask, pdfFindController } =
        await initPdfFindController("find_across_pages.pdf"));
      const doc = await loadingTask.promise;
      const texts = ["word pair. word", "pair. word pair", "word pair"];
      secondPageRequested = Promise.withResolvers();
      release = Promise.withResolvers();
      for (let i = 0; i < texts.length; i++) {
        const page = await doc.getPage(i + 1);
        spyOn(page, "getTextContent").and.callFake(async () => {
          if (i === 1) {
            secondPageRequested.resolve();
            await release.promise;
          }
          return { items: [{ str: texts[i], hasEOL: false }] };
        });
      }
      allResults = new Promise(resolve => {
        eventBus.on("updatefindmatchescount", ({ matchesCount }) => {
          if (matchesCount.total === 4) {
            resolve();
          }
        });
      });
    });

    afterEach(async function () {
      release.resolve();
      pdfFindController.setDocument(null);
      await loadingTask.destroy();
    });

    function find(previous = false) {
      eventBus.dispatch("find", {
        query: "word pair",
        type: "again",
        findPrevious: previous,
        highlightAll: true,
      });
    }

    it("shows a local phrase immediately and keeps the next result in order", async function () {
      find();
      await secondPageRequested.promise;
      expect(pdfFindController.selected).toEqual({ pageIdx: 0, matchIdx: 0 });

      find();
      release.resolve();
      await allResults;
      expect(pdfFindController.selected).toEqual({ pageIdx: 0, matchIdx: 1 });
    });

    it("waits for the last match on the current page when searching backwards", async function () {
      find(true);
      await secondPageRequested.promise;
      expect(pdfFindController.selected).toEqual({ pageIdx: -1, matchIdx: -1 });

      release.resolve();
      await allResults;
      expect(pdfFindController.selected).toEqual({ pageIdx: 0, matchIdx: 1 });
    });

    it("cancels a pending next result when the find bar closes", async function () {
      find();
      await secondPageRequested.promise;
      find();
      const closed = new Promise(resolve => {
        eventBus.on("updatetextlayermatches", resolve, { once: true });
      });
      eventBus.dispatch("findbarclose", {});
      await closed;

      const update = jasmine.createSpy("update text layer");
      eventBus.on("updatetextlayermatches", update);
      release.resolve();
      await allResults;
      expect(update).not.toHaveBeenCalled();
      expect(pdfFindController.highlightMatches).toBeFalse();
      expect(pdfFindController.selected).toEqual({ pageIdx: 0, matchIdx: 0 });
    });
  });
});
