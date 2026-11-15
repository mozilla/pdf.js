/* Copyright 2017 Mozilla Foundation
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

import { DrawOPS, OPS } from "../../src/shared/util.js";
import { Name } from "../../src/core/primitives.js";
import { OperatorList } from "../../src/core/operator_list.js";

describe("operator list", function () {
  class StreamSinkMock {
    constructor() {
      this.chunks = [];
    }

    enqueue(chunk) {
      this.chunks.push(structuredClone(chunk));
    }
  }

  const BBOX_PAGE = 100;
  function getBBox(bboxes, index) {
    const offset = index * 4;
    if (bboxes[offset] > bboxes[offset + 2]) {
      return null;
    }
    const step = BBOX_PAGE / 256;
    return [
      bboxes[offset] * step,
      bboxes[offset + 1] * step,
      (bboxes[offset + 2] + 1) * step,
      (bboxes[offset + 3] + 1) * step,
    ];
  }

  function expectBBox(bboxes, index, expected) {
    const bbox = getBBox(bboxes, index);
    expect(bbox).withContext(`Operator ${index}`).not.toBeNull();
    if (!bbox) {
      return;
    }
    for (let i = 0; i < bbox.length; i++) {
      const padding = i < 2 ? expected[i] - bbox[i] : bbox[i] - expected[i];
      expect(padding).toBeGreaterThanOrEqual(0);
      expect(padding).toBeLessThan((2 * BBOX_PAGE) / 256);
    }
  }

  function createBBoxOperatorList(recordDependencies = false) {
    const operatorList = new OperatorList(0, new StreamSinkMock());
    operatorList.enableBBoxes([0, 0, BBOX_PAGE, BBOX_PAGE], recordDependencies);
    return operatorList;
  }

  // Returns the last chunk, which has the bounding boxes.
  function flushBBoxes(operatorList) {
    operatorList.flush(/* lastChunk = */ true);
    return operatorList._streamSink.chunks.at(-1);
  }

  // A font without file: its glyphs are bounded by their padded advances.
  const TEXT_FONT = {
    fontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    missingFile: true,
  };

  function createTextOperatorList(font = null) {
    const operatorList = createBBoxOperatorList();
    operatorList.addFont("font1", { ...TEXT_FONT, ...font });
    return operatorList;
  }

  // An embedded font whose glyph outlines are bounded by `getGlyphBBox`.
  function embeddedFont(getGlyphBBox) {
    return {
      data: new Uint8Array(1),
      missingFile: false,
      renderer: getGlyphBBox && { getGlyphBBox },
    };
  }

  function beginText(
    operatorList,
    { size = 10, matrix = [1, 0, 0, 1, 20, 30] } = {}
  ) {
    operatorList.addOp(OPS.beginText);
    operatorList.addOp(OPS.setFont, ["font1", size]);
    operatorList.addOp(OPS.setTextMatrix, [new Float32Array(matrix)]);
  }

  function addPath(operatorList, bbox, op = OPS.fill) {
    operatorList.addOp(OPS.constructPath, [
      op,
      [
        new Float32Array([
          DrawOPS.moveTo,
          bbox[0],
          bbox[1],
          DrawOPS.lineTo,
          bbox[2],
          bbox[3],
        ]),
      ],
      new Float32Array(bbox),
    ]);
  }

  // A glyph drawing `path`, with d1 if `bounds` are given.
  function createType3Glyph(path, { bounds = null, op = OPS.fill } = {}) {
    const operatorList = new OperatorList();
    operatorList.addOp(
      bounds ? OPS.setCharWidthAndBounds : OPS.setCharWidth,
      bounds ? [1000, 0, ...bounds] : [1000, 0]
    );
    addPath(operatorList, path, op);
    return operatorList.getIR();
  }

  function createType3Font(glyphs = { glyph1: [0, 0, 500, 700] }) {
    return {
      charProcOperatorList: new Map(
        Object.entries(glyphs).map(([id, path]) => [
          id,
          Array.isArray(path) ? createType3Glyph(path) : path,
        ])
      ),
      isType3Font: true,
      type3Dependencies: new Set(),
    };
  }

  it("should get correct length after flushing", function () {
    const operatorList = new OperatorList(null, new StreamSinkMock());
    operatorList.addOp(OPS.save, null);
    operatorList.addOp(OPS.restore, null);

    expect(operatorList.length).toEqual(2);

    operatorList.flush();

    expect(operatorList.length).toEqual(0);
  });

  it("should track a path after operator-list optimization", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.save);
    operatorList.addOp(OPS.transform, [2, 0, 0, 3, 10, 20]);
    addPath(operatorList, [0, 0, 5, 4]);
    operatorList.addOp(OPS.restore);
    const chunk = flushBBoxes(operatorList);
    expect(chunk.fnArray).toEqual([OPS.constructPath]);
    expect(chunk.argsArray[0][2]).toEqual(new Float32Array([10, 20, 20, 32]));
    expectBBox(chunk.bboxes, 0, [10, 20, 20, 32]);
  });

  it("should omit the dependency graph by default", function () {
    const operatorList = createBBoxOperatorList();
    addPath(operatorList, [10, 10, 20, 20]);
    expect(flushBBoxes(operatorList).bboxDependencies).toBeNull();
  });

  it("should send the dependency graph when requested", function () {
    const operatorList = createBBoxOperatorList(true);
    operatorList.addOp(OPS.save);
    operatorList.addOp(OPS.setFillRGBColor, [new Uint8ClampedArray(3)]);
    addPath(operatorList, [10, 10, 20, 20]);
    operatorList.addOp(OPS.restore);
    expect(flushBBoxes(operatorList).bboxDependencies).toEqual({
      offsets: new Int32Array([0, 0, 1, 3, 4]),
      dependencies: new Int32Array([0, 0, 1, 0]),
      renderingOps: new Uint8Array([0, 0, 1, 0]),
    });
  });

  it("should keep the bounds of a save scope across chunks", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.save);
    operatorList.flush();

    operatorList.addOp(OPS.transform, [2, 0, 0, 3, 10, 20]);
    operatorList.addOp(OPS.paintInlineImageXObject, [{ width: 1, height: 1 }]);
    operatorList.addOp(OPS.restore);
    const { bboxes } = flushBBoxes(operatorList);
    expect(operatorList._streamSink.chunks[0].bboxes).toBeNull();
    expect(bboxes.length).toEqual(16);
    for (let i = 0; i < 4; i++) {
      expectBBox(bboxes, i, [10, 20, 12, 23]);
    }
  });

  it("should track text and the operations it depends on", function () {
    const operatorList = createTextOperatorList();

    operatorList.addDependency("font1");
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [
      [
        { isSpace: false, width: 500 },
        { isSpace: false, width: 500 },
      ],
    ]);
    operatorList.addOp(OPS.endText);

    const { bboxes, length } = flushBBoxes(operatorList);
    expect(bboxes.length).toEqual(length * 4);
    // One em of padding around the advances, from -0.25 to 1 em vertically.
    for (let i = 0; i < length; i++) {
      expectBBox(bboxes, i, [10, 27.5, 40, 40]);
    }
  });

  it("should pad stroked text by the miter length", function () {
    const operatorList = createTextOperatorList();

    operatorList.addOp(OPS.setLineWidth, [2]);
    operatorList.addOp(OPS.setMiterLimit, [4]);
    operatorList.addOp(OPS.setTextRenderingMode, [1]);
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [[{ isSpace: false, width: 500 }]]);
    operatorList.addOp(OPS.endText);

    const { bboxes, length } = flushBBoxes(operatorList);
    for (let i = 0; i < length; i++) {
      expectBBox(bboxes, i, [6, 23.5, 39, 44]);
    }
  });

  it("should apply clipping to later operations", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.clip);
    addPath(operatorList, [2, 2, 6, 6], OPS.endPath);
    operatorList.addOp(OPS.transform, [10, 0, 0, 10, 0, 0]);
    operatorList.addOp(OPS.paintInlineImageXObject, [{ width: 1, height: 1 }]);

    const { bboxes } = flushBBoxes(operatorList);
    for (let i = 0; i < 4; i++) {
      expectBBox(bboxes, i, [2, 2, 6, 6]);
    }
  });

  it("should pad strokes by the miter length", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.setLineWidth, [2]);
    operatorList.addOp(OPS.setMiterLimit, [4]);
    addPath(operatorList, [10, 10, 20, 20], OPS.stroke);

    const { bboxes } = flushBBoxes(operatorList);
    // A miter tip is at most miterLimit * lineWidth / 2 from its vertex.
    for (let i = 0; i < 3; i++) {
      expectBBox(bboxes, i, [6, 6, 24, 24]);
    }
  });

  it("should retain nested tiling-pattern resources after changing colors", function () {
    const nestedPattern = new OperatorList();
    nestedPattern.addDependency("image1");
    nestedPattern.addOp(OPS.paintImageXObject, ["image1", 1, 1]);
    const pattern = new OperatorList();
    pattern.addDependencies(nestedPattern.dependencies);
    pattern.addOp(OPS.setFillColorN, [
      "TilingPattern",
      null,
      nestedPattern.getIR(),
    ]);

    const operatorList = createBBoxOperatorList();
    operatorList.addDependencies(pattern.dependencies);
    operatorList.flush();
    operatorList.addOp(OPS.setFillColorN, [
      "TilingPattern",
      null,
      pattern.getIR(),
    ]);
    const fill = [10, 20, 30, 40];
    addPath(operatorList, fill);
    operatorList.addOp(OPS.setFillRGBColor, ["#000000"]);
    addPath(operatorList, [60, 70, 80, 90]);
    const { bboxes } = flushBBoxes(operatorList);
    expectBBox(bboxes, 0, fill); // Image dependency from the first chunk.
    expectBBox(bboxes, 1, fill); // Pattern color.
  });

  it("should retain all the image resources of a grouped mask", function () {
    const operatorList = createBBoxOperatorList();
    operatorList.addDependency("mask1");
    operatorList.addDependency("mask2");
    operatorList.addOp(OPS.paintImageMaskXObjectGroup, [
      [
        { data: "mask1", transform: [10, 0, 0, 10, 20, 30] },
        { data: "mask2", transform: [10, 0, 0, 10, 30, 30] },
      ],
    ]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expect(fnArray).toEqual([
      OPS.dependency,
      OPS.dependency,
      OPS.paintImageMaskXObjectGroup,
    ]);
    for (let i = 0; i < fnArray.length; i++) {
      expectBBox(bboxes, i, [20, 30, 40, 40]);
    }
  });

  it("should ignore an empty clipping path", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.clip);
    operatorList.addOp(OPS.constructPath, [OPS.endPath, [null], null]);
    operatorList.addOp(OPS.transform, [10, 0, 0, 10, 20, 30]);
    operatorList.addOp(OPS.paintInlineImageXObject, [{ width: 1, height: 1 }]);

    const { bboxes } = flushBBoxes(operatorList);
    for (let i = 0; i < 4; i++) {
      expectBBox(bboxes, i, [20, 30, 30, 40]);
    }
  });

  it("should inherit the graphics state used to composite a group", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.setGState, [[["BM", "difference"]]]);
    operatorList.addOp(OPS.setGState, [[["TR", "transfer"]]]);
    operatorList.addOp(OPS.beginGroup, [{ bbox: [0, 0, 100, 100] }]);
    // The outer transfer function still applies to the group.
    operatorList.addOp(OPS.setGState, [[["TR", "identity"]]]);
    addPath(operatorList, [20, 30, 40, 50]);
    operatorList.addOp(OPS.endGroup, []);

    const { bboxes } = flushBBoxes(operatorList);
    for (let i = 0; i < 6; i++) {
      expectBBox(bboxes, i, [20, 30, 40, 50]);
    }
  });

  it("should bound TrueType text by its glyph outlines", function () {
    const operatorList = createTextOperatorList(
      embeddedFont(char =>
        char === " " ? null : [0, -0.1, char === "A" ? 0.4 : 10, 0.7]
      )
    );

    beginText(operatorList);
    operatorList.addOp(OPS.showText, [
      [
        { fontChar: "A", isInFont: true, isSpace: false, width: 500 },
        { fontChar: " ", isInFont: true, isSpace: true, width: 250 },
        // The canvas only draws the glyphs of the font file.
        { fontChar: "B", isInFont: false, isSpace: false, width: 500 },
      ],
    ]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const showTextIndex = fnArray.indexOf(OPS.showText);
    // Neither padded nor extended by the empty or undrawn glyphs.
    expectBBox(bboxes, showTextIndex, [20, 29, 24, 37]);
  });

  it("should bound text by the clip when glyph outlines are unavailable", function () {
    for (const getGlyphBBox of [null, () => false]) {
      const operatorList = createTextOperatorList(embeddedFont(getGlyphBBox));
      beginText(operatorList);
      operatorList.addOp(OPS.showText, [
        [{ fontChar: "A", isInFont: true, width: 500 }],
      ]);
      operatorList.addOp(OPS.endText);
      const { bboxes, fnArray } = flushBBoxes(operatorList);
      expectBBox(bboxes, fnArray.indexOf(OPS.showText), [0, 0, 100, 100]);
    }
  });

  it("should clip everything with text without ink", function () {
    const operatorList = createTextOperatorList(embeddedFont(() => null));

    operatorList.addOp(OPS.beginText);
    operatorList.addOp(OPS.setFont, ["font1", 10]);
    operatorList.addOp(OPS.setTextRenderingMode, [7]);
    operatorList.addOp(OPS.showText, [
      [{ fontChar: " ", isInFont: true, isSpace: true, width: 250 }],
    ]);
    operatorList.addOp(OPS.endText);
    addPath(operatorList, [0, 0, 100, 100]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expect(getBBox(bboxes, fnArray.indexOf(OPS.constructPath))).toBeNull();
  });

  it("should keep the whole soft-mask group alive for a masked draw", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.beginGroup, [
      { smask: { subtype: "Alpha" }, bbox: [0, 0, 100, 100] },
    ]);
    addPath(operatorList, [20, 30, 40, 50]);
    operatorList.addOp(OPS.endGroup, [{ smask: { subtype: "Alpha" } }]);
    operatorList.addOp(OPS.setGState, [[["BM", "difference"]]]);
    operatorList.addOp(OPS.setGState, [[["SMask", true]]]);
    operatorList.addOp(OPS.transform, [20, 0, 0, 20, 60, 70]);
    operatorList.addOp(OPS.paintSolidColorImageMask, []);

    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const beginGroupIndex = fnArray.indexOf(OPS.beginGroup);
    const endGroupIndex = fnArray.indexOf(OPS.endGroup);
    const blendModeIndex = fnArray.indexOf(OPS.setGState);
    const softMaskIndex = fnArray.lastIndexOf(OPS.setGState);
    const maskedDrawIndex = fnArray.indexOf(OPS.paintSolidColorImageMask);

    expectBBox(bboxes, maskedDrawIndex, [60, 70, 80, 90]);
    expectBBox(bboxes, blendModeIndex, [60, 70, 80, 90]);
    expectBBox(bboxes, softMaskIndex, [60, 70, 80, 90]);
    expectBBox(bboxes, beginGroupIndex, [20, 30, 80, 90]);
    expectBBox(bboxes, beginGroupIndex + 1, [20, 30, 80, 90]);
    expectBBox(bboxes, endGroupIndex, [20, 30, 80, 90]);
  });

  it("should keep the soft mask used to composite a group", function () {
    const operatorList = createBBoxOperatorList();

    operatorList.addOp(OPS.beginGroup, [
      { smask: { subtype: "Luminosity" }, bbox: [0, 0, 100, 100] },
    ]);
    addPath(operatorList, [0, 0, 50, 100]);
    operatorList.addOp(OPS.endGroup, [{ smask: { subtype: "Luminosity" } }]);
    operatorList.addOp(OPS.setGState, [[["SMask", true]]]);
    operatorList.addOp(OPS.beginGroup, [{ bbox: [0, 0, 100, 100] }]);
    // The mask removed inside the group still applies to the whole group.
    operatorList.addOp(OPS.setGState, [[["SMask", false]]]);
    addPath(operatorList, [0, 0, 100, 100]);
    operatorList.addOp(OPS.endGroup, [{}]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.setGState), [0, 0, 100, 100]);
  });

  it("should keep an earlier same-line run's state alive for a later run", function () {
    const operatorList = createTextOperatorList();
    operatorList.addFont("font2", TEXT_FONT);

    beginText(operatorList, { matrix: [1, 0, 0, 1, 10, 50] });
    operatorList.addOp(OPS.showText, [[{ isSpace: false, width: 1000 }]]);
    operatorList.addOp(OPS.setFont, ["font2", 10]);
    operatorList.addOp(OPS.showText, [[{ isSpace: false, width: 1000 }]]);
    operatorList.addOp(OPS.endText);

    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // The first run's font gives the position of the second run.
    expectBBox(bboxes, fnArray.indexOf(OPS.setFont), [0, 47.5, 40, 60]);
  });

  it("should retain the leading consumed by nextLine", function () {
    const operatorList = createTextOperatorList();

    beginText(operatorList, { matrix: [1, 0, 0, 1, 20, 60] });
    operatorList.addOp(OPS.setLeading, [10]);
    operatorList.addOp(OPS.nextLine, []);
    // nextLine must retain the previous leading.
    operatorList.addOp(OPS.setLeading, [20]);
    operatorList.addOp(OPS.showText, [[{ isSpace: false, width: 1000 }]]);
    operatorList.addOp(OPS.endText);

    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const firstLeading = fnArray.indexOf(OPS.setLeading);
    const showText = fnArray.indexOf(OPS.showText);
    expect(bboxes.slice(firstLeading * 4, firstLeading * 4 + 4)).toEqual(
      bboxes.slice(showText * 4, showText * 4 + 4)
    );
  });

  it("should draw the whole canvas of an annotation", function () {
    for (const hasOwnCanvas of [false, true]) {
      const operatorList = createBBoxOperatorList();
      operatorList.addOp(OPS.beginAnnotation, [
        "1R",
        [0, 0, BBOX_PAGE, BBOX_PAGE],
        [1, 0, 0, 1, 0, 0],
        [1, 0, 0, 1, 0, 0],
        hasOwnCanvas,
      ]);
      addPath(operatorList, [10, 10, 20, 20]);
      addPath(operatorList, [60, 60, 70, 70]);
      operatorList.addOp(OPS.endAnnotation, []);
      const { bboxes, fnArray } = flushBBoxes(operatorList);
      expectBBox(
        bboxes,
        fnArray.indexOf(OPS.constructPath),
        hasOwnCanvas ? [10, 10, 70, 70] : [10, 10, 20, 20]
      );
    }
  });

  it("should keep the previous paths filled with a tiling pattern", function () {
    const operatorList = createBBoxOperatorList();
    operatorList.addOp(OPS.setFillColorN, [
      "TilingPattern",
      null,
      new OperatorList().getIR(),
    ]);
    addPath(operatorList, [10, 10, 20, 20]);
    addPath(operatorList, [60, 60, 70, 70]);
    operatorList.addOp(OPS.setFillRGBColor, ["#000000"]);
    addPath(operatorList, [80, 80, 90, 90]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), [10, 10, 70, 70]);
    expectBBox(
      bboxes,
      fnArray.lastIndexOf(OPS.constructPath),
      [80, 80, 90, 90]
    );
  });

  it("should ignore the line styles and matrices ignored by the canvas", function () {
    const operatorList = createBBoxOperatorList();
    operatorList.addOp(OPS.setLineWidth, [10]);
    operatorList.addOp(OPS.setLineJoin, [1]);
    operatorList.addOp(OPS.setLineJoin, [5]);
    operatorList.addOp(OPS.setMiterLimit, [Name.get("X")]);
    operatorList.addOp(OPS.transform, [1, 0, 0, 1, 0, Name.get("X")]);
    addPath(operatorList, [40, 40, 60, 60], OPS.stroke);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // The round join of the first operator pads by half the line width.
    const stroke = [35, 35, 65, 65];
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), stroke);
    expectBBox(bboxes, fnArray.indexOf(OPS.setLineJoin), stroke);
    expect(getBBox(bboxes, fnArray.lastIndexOf(OPS.setLineJoin))).toBeNull();
    expect(getBBox(bboxes, fnArray.indexOf(OPS.setMiterLimit))).toBeNull();
    expect(getBBox(bboxes, fnArray.indexOf(OPS.transform))).toBeNull();
  });

  it("should convert the line styles and matrices like the canvas", function () {
    const operatorList = createBBoxOperatorList();
    operatorList.addOp(OPS.setLineWidth, [4]);
    operatorList.addOp(OPS.setLineJoin, [true]);
    operatorList.addOp(OPS.setLineJoin, ["1"]);
    operatorList.addOp(OPS.setMiterLimit, [null]);
    operatorList.addOp(OPS.transform, [true, 0, 0, 1, "10", null]);
    addPath(operatorList, [40, 40, 60, 60], OPS.stroke);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // Translated by 10, with the round join padding by half the line width.
    const stroke = [48, 38, 72, 62];
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), stroke);
    expectBBox(bboxes, fnArray.indexOf(OPS.transform), stroke);
    expectBBox(bboxes, fnArray.lastIndexOf(OPS.setLineJoin), stroke);
    expect(getBBox(bboxes, fnArray.indexOf(OPS.setLineJoin))).toBeNull();
    expect(getBBox(bboxes, fnArray.indexOf(OPS.setMiterLimit))).toBeNull();
  });

  it("should bound a path with non-finite bounds by the clip", function () {
    const operatorList = createBBoxOperatorList();
    operatorList.addOp(OPS.setLineWidth, [Infinity]);
    addPath(operatorList, [40, 40, 60, 60], OPS.stroke);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const page = [0, 0, BBOX_PAGE, BBOX_PAGE];
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), page);
  });

  it("should clip Type3 glyphs with a reversed d1 box", function () {
    const operatorList = createTextOperatorList(
      createType3Font({
        glyph1: createType3Glyph([0, 0, 2000, 700], {
          bounds: [500, 500, 0, 0],
        }),
      })
    );
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [
      [{ isSpace: false, operatorListId: "glyph1", width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [20, 30, 25, 35]);
  });
  it("should use the text matrix for stroked text bounds", function () {
    const operatorList = createTextOperatorList();
    operatorList.addOp(OPS.setLineWidth, [2]);
    operatorList.addOp(OPS.setLineJoin, [1]);
    operatorList.addOp(OPS.setTextRenderingMode, [1]);
    beginText(operatorList, { matrix: [1, 0, 0, 4, 20, 30] });
    operatorList.addOp(OPS.showText, [[{ isSpace: false, width: 500 }]]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [9, 16, 36, 74]);
  });

  it("should not clip with text in optional content", function () {
    const operatorList = createTextOperatorList();
    operatorList.addOp(OPS.beginMarkedContentProps, [
      "OC",
      { type: "OCG", id: "1R" },
    ]);
    beginText(operatorList);
    operatorList.addOp(OPS.setTextRenderingMode, [7]);
    operatorList.addOp(OPS.showText, [
      [{ isInFont: true, isSpace: false, width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    operatorList.addOp(OPS.endMarkedContent);
    addPath(operatorList, [60, 70, 80, 90]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), [60, 70, 80, 90]);
    const page = [0, 0, BBOX_PAGE, BBOX_PAGE];
    expectBBox(bboxes, fnArray.indexOf(OPS.beginMarkedContentProps), page);
    expectBBox(bboxes, fnArray.indexOf(OPS.endMarkedContent), page);
  });

  it("should only clip with drawn text", function () {
    const getFillBBox = isInFont => {
      const operatorList = createTextOperatorList(
        embeddedFont(() => [0, 0, 1, 1])
      );
      beginText(operatorList);
      operatorList.addOp(OPS.setTextRenderingMode, [7]);
      operatorList.addOp(OPS.showText, [
        [{ fontChar: "A", isInFont, isSpace: false, width: 500 }],
      ]);
      operatorList.addOp(OPS.endText);
      addPath(operatorList, [60, 70, 80, 90]);
      const { bboxes, fnArray } = flushBBoxes(operatorList);
      const offset = fnArray.indexOf(OPS.constructPath) * 4;
      return bboxes.slice(offset, offset + 4);
    };
    expect(getBBox(getFillBBox(true), 0)).toBeNull();
    expectBBox(getFillBBox(false), 0, [60, 70, 80, 90]);
  });

  it("should keep the save scope of a text clip", function () {
    const operatorList = createTextOperatorList();
    operatorList.addOp(OPS.beginText);
    operatorList.addOp(OPS.setFont, ["font1", 10]);
    operatorList.addOp(OPS.setTextRenderingMode, [7]);
    operatorList.addOp(OPS.save);
    operatorList.addOp(OPS.transform, [1, 0, 0, 1, 10, 0]);
    operatorList.addOp(OPS.setTextMatrix, [
      new Float32Array([1, 0, 0, 1, 20, 30]),
    ]);
    operatorList.addOp(OPS.showText, [
      [{ isInFont: true, isSpace: false, width: 500 }],
    ]);
    operatorList.addOp(OPS.restore);
    operatorList.addOp(OPS.endText);
    addPath(operatorList, [10, 10, 60, 60]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const fill = [20, 27.5, 45, 40];
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.save), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.transform), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.restore), fill);
  });

  it("should keep the restored clip when a text clipping outline is unknown", function () {
    const operatorList = createTextOperatorList(
      embeddedFont(char => (char === "A" ? false : [0, 0, 0.5, 0.5]))
    );

    operatorList.addOp(OPS.clip);
    addPath(operatorList, [30, 30, 90, 90], OPS.endPath);
    beginText(operatorList, { matrix: [1, 0, 0, 1, 60, 60] });
    operatorList.addOp(OPS.setTextRenderingMode, [7]);
    operatorList.addOp(OPS.save);
    operatorList.addOp(OPS.clip);
    addPath(operatorList, [40, 40, 50, 50], OPS.endPath);
    operatorList.addOp(OPS.showText, [
      [{ fontChar: "A", isInFont: true, width: 500 }],
    ]);
    operatorList.addOp(OPS.restore);
    operatorList.addOp(OPS.showText, [
      [{ fontChar: "B", isInFont: true, width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    addPath(operatorList, [60, 60, 95, 70]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    const fill = [60, 60, 90, 70];
    expectBBox(bboxes, fnArray.lastIndexOf(OPS.constructPath), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.endText), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), fill);
    expectBBox(bboxes, fnArray.indexOf(OPS.restore), fill);
  });

  it("should advance invisible Type3 text", function () {
    const operatorList = createTextOperatorList(createType3Font());
    const glyph = { isSpace: false, operatorListId: "glyph1", width: 500 };
    beginText(operatorList);
    operatorList.addOp(OPS.setTextRenderingMode, [3]);
    operatorList.addOp(OPS.showText, [[glyph, glyph, glyph, glyph]]);
    operatorList.addOp(OPS.setTextRenderingMode, [0]);
    operatorList.addOp(OPS.showText, [[glyph]]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.lastIndexOf(OPS.showText), [40, 30, 45, 37]);
  });

  it("should not advance Type3 text by the font matrix translation", function () {
    const operatorList = createTextOperatorList({
      fontMatrix: [0.001, 0, 0, 0.001, 0.5, 0],
      ...createType3Font(),
    });
    const glyph = { isSpace: false, operatorListId: "glyph1", width: 500 };
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [[glyph, glyph]]);
    operatorList.addOp(OPS.showText, [[glyph]]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // The glyph, not the advance, is moved by the translation.
    expectBBox(bboxes, fnArray.lastIndexOf(OPS.showText), [35, 30, 40, 37]);
  });

  it("should draw Type3 text in clipping mode without clipping", function () {
    const operatorList = createTextOperatorList(createType3Font());
    beginText(operatorList);
    operatorList.addOp(OPS.setTextRenderingMode, [7]);
    operatorList.addOp(OPS.showText, [
      [{ isSpace: false, operatorListId: "glyph1", width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    addPath(operatorList, [60, 70, 80, 90]);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [20, 30, 25, 37]);
    expectBBox(bboxes, fnArray.indexOf(OPS.constructPath), [60, 70, 80, 90]);
  });

  it("should advance Type3 text with a negative font size", function () {
    const operatorList = createTextOperatorList(createType3Font());
    const glyph = { isSpace: false, operatorListId: "glyph1", width: 1000 };
    operatorList.addOp(OPS.beginText);
    operatorList.addOp(OPS.setFont, ["font1", -10]);
    operatorList.addOp(OPS.setCharSpacing, [10]);
    operatorList.addOp(OPS.setTextMatrix, [
      new Float32Array([1, 0, 0, 1, 60, 50]),
    ]);
    operatorList.addOp(OPS.showText, [[glyph, glyph, glyph]]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // The char spacing cancels the advance, and the glyphs are flipped.
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [55, 43, 60, 50]);
  });

  it("should bound Type3 text by the glyph operations", function () {
    const operatorList = createTextOperatorList(
      createType3Font({
        // Larger than the font box.
        glyph1: [0, 0, 2000, 700],
        // Clipped by the d1 bounds.
        glyph2: createType3Glyph([0, 0, 2000, 700], {
          bounds: [0, 0, 500, 500],
        }),
      })
    );
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [
      [{ isSpace: false, operatorListId: "glyph1", width: 500 }],
    ]);
    operatorList.addOp(OPS.setTextMatrix, [
      new Float32Array([1, 0, 0, 1, 20, 60]),
    ]);
    operatorList.addOp(OPS.showText, [
      [{ isSpace: false, operatorListId: "glyph2", width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [20, 30, 40, 37]);
    expectBBox(bboxes, fnArray.lastIndexOf(OPS.showText), [20, 60, 25, 65]);
  });

  it("should bound Type3 glyphs drawing text by the clip", function () {
    const glyph = {
      fnArray: [
        OPS.setCharWidthAndBounds,
        OPS.beginText,
        OPS.setFont,
        OPS.setTextMatrix,
        OPS.showText,
        OPS.endText,
      ],
      argsArray: [
        [1000, 0, 0, 0, 1000, 1000],
        null,
        ["nested", 1000],
        [new Float32Array([1, 0, 0, 1, 0, 0])],
        [[{ fontChar: "A", width: 500 }]],
        null,
      ],
      length: 6,
    };
    const operatorList = createTextOperatorList(
      createType3Font({ glyph1: glyph })
    );
    // The nested text inherits the outer text state, e.g. the scaling.
    beginText(operatorList);
    operatorList.addOp(OPS.setHScale, [400]);
    operatorList.addOp(OPS.showText, [
      [{ operatorListId: "glyph1", width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), [0, 0, 100, 100]);
  });

  it("should bound Type3 strokes with the line style of the text", function () {
    const operatorList = createTextOperatorList(
      createType3Font({
        glyph1: createType3Glyph([0, 350, 500, 350], { op: OPS.stroke }),
      })
    );
    operatorList.addOp(OPS.setStrokeRGBColor, [new Uint8ClampedArray(3)]);
    operatorList.addOp(OPS.setLineWidth, [100]);
    operatorList.addOp(OPS.setLineJoin, [1]);
    beginText(operatorList);
    operatorList.addOp(OPS.showText, [
      [{ isSpace: false, operatorListId: "glyph1", width: 500 }],
    ]);
    operatorList.addOp(OPS.endText);
    const { bboxes, fnArray } = flushBBoxes(operatorList);
    // Half of the line width, in glyph space, around the line.
    const text = [19.5, 33, 25.5, 34];
    expectBBox(bboxes, fnArray.indexOf(OPS.showText), text);
    // The glyph strokes with the stroke state of the text.
    expectBBox(bboxes, fnArray.indexOf(OPS.setStrokeRGBColor), text);
    expectBBox(bboxes, fnArray.indexOf(OPS.setLineWidth), text);
  });
});
