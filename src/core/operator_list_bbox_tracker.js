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
  BBOX_INIT,
  FONT_IDENTITY_MATRIX,
  OPS,
  TextRenderingMode,
  Util,
  warn,
} from "../shared/util.js";
import { IDENTITY_MATRIX } from "./core_utils.js";

const EMPTY_BBOX = new Uint32Array(new Uint8Array([255, 255, 0, 0]).buffer)[0];

const LINE_WIDTH = 0;
const LINE_CAP = 1;
const LINE_JOIN = 2;
const MITER_LIMIT = 3;
const DASH = 4;
const FONT = 5;
const STROKE_ALPHA = 6;
const FILL_ALPHA = 7;
const BLEND_MODE = 8;
const SMASK = 9;
const FILTER = 10;
const STROKE_COLOR = 11;
const FILL_COLOR = 12;
const CHAR_SPACING = 13;
const WORD_SPACING = 14;
const H_SCALE = 15;
const LEADING = 16;
const TEXT_RENDERING_MODE = 17;
const TEXT_RISE = 18;
const TEXT_MATRIX = 19;
const SLOT_COUNT = 20;

const FILL_DEPENDENCIES = [FILTER, FILL_COLOR, FILL_ALPHA, BLEND_MODE, SMASK];
const IMAGE_DEPENDENCIES = [
  FILTER,
  FILL_ALPHA,
  STROKE_ALPHA,
  BLEND_MODE,
  SMASK,
];
const STROKE_DEPENDENCIES = [
  FILTER,
  STROKE_COLOR,
  STROKE_ALPHA,
  LINE_WIDTH,
  LINE_CAP,
  LINE_JOIN,
  MITER_LIMIT,
  DASH,
  BLEND_MODE,
  SMASK,
];
const TEXT_DEPENDENCIES = [
  LEADING,
  CHAR_SPACING,
  WORD_SPACING,
  H_SCALE,
  TEXT_RISE,
  TEXT_MATRIX,
  FONT,
  FILTER,
  FILL_COLOR,
  TEXT_RENDERING_MODE,
  SMASK,
  FILL_ALPHA,
  STROKE_ALPHA,
  BLEND_MODE,
];
const FILL_STROKE_DEPENDENCIES = [
  ...new Set([...FILL_DEPENDENCIES, ...STROKE_DEPENDENCIES]),
];
const TEXT_STROKE_DEPENDENCIES = [
  ...new Set([...TEXT_DEPENDENCIES, ...STROKE_DEPENDENCIES]),
];

const PATH_DEPENDENCIES = new Map([
  [OPS.stroke, STROKE_DEPENDENCIES],
  [OPS.closeStroke, STROKE_DEPENDENCIES],
  [OPS.fill, FILL_DEPENDENCIES],
  [OPS.eoFill, FILL_DEPENDENCIES],
  [OPS.rawFillPath, FILL_DEPENDENCIES],
  [OPS.fillStroke, FILL_STROKE_DEPENDENCIES],
  [OPS.eoFillStroke, FILL_STROKE_DEPENDENCIES],
  [OPS.closeFillStroke, FILL_STROKE_DEPENDENCIES],
  [OPS.closeEOFillStroke, FILL_STROKE_DEPENDENCIES],
]);

function isValidBBox(bbox) {
  return (
    !!bbox &&
    bbox[0] <= bbox[2] &&
    bbox[1] <= bbox[3] &&
    bbox[0] > -Infinity &&
    bbox[1] > -Infinity &&
    bbox[2] < Infinity &&
    bbox[3] < Infinity
  );
}

function unionBBox(boxes, target, source) {
  boxes[target] = Math.min(boxes[target], boxes[source]);
  boxes[target + 1] = Math.min(boxes[target + 1], boxes[source + 1]);
  boxes[target + 2] = Math.max(boxes[target + 2], boxes[source + 2]);
  boxes[target + 3] = Math.max(boxes[target + 3], boxes[source + 3]);
}

/**
 * Writes the transformed rectangle's axis-aligned bounds into `output`.
 * @returns {boolean} Whether the result is a valid box.
 */
function transformRect(x0, y0, x1, y1, matrix, output) {
  output[0] = output[1] = Infinity;
  output[2] = output[3] = -Infinity;
  Util.transformedRectBoundingBox(x0, y0, x1, y1, matrix, output);
  return isValidBBox(output);
}

function transformBBox(bbox, matrix) {
  if (!isValidBBox(bbox)) {
    return null;
  }
  const output = [0, 0, 0, 0];
  return transformRect(bbox[0], bbox[1], bbox[2], bbox[3], matrix, output)
    ? output
    : null;
}

class BoundingBoxState {
  constructor(clipBox = null, state = null) {
    if (state) {
      Object.assign(this, state);
      this.simple = state.simple.slice();
      return;
    }
    this.ctm = IDENTITY_MATRIX;
    this.clipBox = clipBox?.slice() || [
      -Infinity,
      -Infinity,
      Infinity,
      Infinity,
    ];
    this.lineWidth = 1;
    this.lineCap = 0;
    this.lineJoin = 0;
    this.miterLimit = 10;
    this.font = null;
    this.fontSize = 0;
    this.fontDirection = 1;
    this.charSpacing = 0;
    this.wordSpacing = 0;
    this.textHScale = 1;
    this.leading = 0;
    this.textRise = 0;
    this.textRenderingMode = TextRenderingMode.FILL;
    this.textMatrix = null;
    this.x = 0;
    this.y = 0;
    this.lineX = 0;
    this.lineY = 0;
    this.clipDependency = -1;
    this.simple = new Array(SLOT_COUNT).fill(-1);
    this.transform = -1;
    this.moveText = -1;
    this.sameLineText = -1;
    this.tilingFill = false;
    this.tilingPath = -1;
  }

  clone() {
    return new BoundingBoxState(null, this);
  }
}

/**
 * Computes operation bounds in page space, including dependent operations.
 * Stores four bytes per operation, quantized to 1/256 of the page box.
 */
class OperatorListBBoxTracker {
  #annotationStates = [];

  #baseTransform = [1, 0, 0, 1, 0, 0];

  #bbox = [0, 0, 0, 0];

  #boxes = new Uint8ClampedArray(0);

  #closedGroups = [];

  #edgeCount = 0;

  #edges = new Int32Array(1024);

  #edgeStart = new Int32Array(1);

  #fontInfo = new Map();

  #groupIndex = -1;

  #fonts;

  #index = 0;

  #keptIndices = [];

  #lastClosedSMaskGroup = null;

  #length = 0;

  #namedDependencies = new Map();

  #openGroups = [];

  // For a Type3 glyph, the outer transform when it can skew the strokes.
  #outerTransform = null;

  #pageBBox;

  #pendingClip = -1;

  #renderingOps = null;

  #scaleX;

  #scaleY;

  #state;

  #stateStack = [];

  #textClipBBox = null;

  #textClipOperations = null;

  #textClipOptional = false;

  #textClipPainted = false;

  // Bounds of all the drawn operations, when tracking a Type3 glyph.
  #union = null;

  #unbounded = false;

  #x0;

  #y0;

  /**
   * @param {Array<number>} pageBBox
   * @param {Map<string, object>} fonts - Fonts by loaded name.
   * @param {boolean} [recordDependencies] - Keep the dependency graph for the
   *   debugger.
   */
  constructor(pageBBox, fonts, recordDependencies = false) {
    this.#pageBBox = isValidBBox(pageBBox) ? pageBBox.slice() : null;
    this.#fonts = fonts;
    if (recordDependencies) {
      this.#renderingOps = new Uint8Array(0);
    }
    this.#state = new BoundingBoxState(this.#pageBBox);
    const [x0, y0, x1, y1] = this.#pageBBox || [0, 0, 1, 1];
    this.#x0 = x0;
    this.#y0 = y0;
    this.#scaleX = 256 / (x1 - x0 || 1);
    this.#scaleY = 256 / (y1 - y0 || 1);
  }

  #ensureLength(length) {
    if (this.#boxes.length >= length * 4) {
      return;
    }
    const capacity = Math.max(length, 2 * (this.#boxes.length >> 2), 256);
    const boxes = new Uint8ClampedArray(capacity * 4);
    new Uint32Array(boxes.buffer).fill(EMPTY_BBOX);
    boxes.set(this.#boxes);
    this.#boxes = boxes;
    const edgeStart = new Int32Array(capacity + 1);
    edgeStart.set(this.#edgeStart);
    this.#edgeStart = edgeStart;
    if (this.#renderingOps) {
      const renderingOps = new Uint8Array(capacity);
      renderingOps.set(this.#renderingOps);
      this.#renderingOps = renderingOps;
    }
  }

  #expandIndex(index, minX, minY, maxX, maxY) {
    const boxes = this.#boxes;
    const offset = index * 4;
    boxes[offset] = Math.min(
      boxes[offset],
      Math.floor((minX - this.#x0) * this.#scaleX)
    );
    boxes[offset + 1] = Math.min(
      boxes[offset + 1],
      Math.floor((minY - this.#y0) * this.#scaleY)
    );
    boxes[offset + 2] = Math.max(
      boxes[offset + 2],
      Math.ceil((maxX - this.#x0) * this.#scaleX)
    );
    boxes[offset + 3] = Math.max(
      boxes[offset + 3],
      Math.ceil((maxY - this.#y0) * this.#scaleY)
    );
  }

  #addDependency(dependency) {
    if (dependency < 0 || dependency >= this.#index) {
      return;
    }
    if (this.#edgeCount === this.#edges.length) {
      const edges = new Int32Array(this.#edges.length * 2);
      edges.set(this.#edges);
      this.#edges = edges;
    }
    this.#edges[this.#edgeCount++] = dependency;
  }

  #addNamedDependency(name) {
    this.#addDependency(this.#namedDependencies.get(name) ?? -1);
  }

  #recordIncrementalData(name, index) {
    const state = this.#state;
    this.#addDependency(state[name]);
    state[name] = index;
  }

  #recordOperation(index, bbox, slots, isText = false) {
    const state = this.#state;
    const { simple } = state;
    for (const slot of slots) {
      this.#addDependency(simple[slot]);
    }
    this.#addDependency(state.transform);
    if (isText) {
      this.#addDependency(state.moveText);
      this.#addDependency(state.sameLineText);
    }
    this.#addDependency(state.clipDependency);
    if (this.#renderingOps) {
      this.#renderingOps[index] = 1;
    }

    if (!isValidBBox(bbox)) {
      return;
    }
    const { clipBox } = state;
    const minX = Math.max(bbox[0], clipBox[0]);
    const minY = Math.max(bbox[1], clipBox[1]);
    const maxX = Math.min(bbox[2], clipBox[2]);
    const maxY = Math.min(bbox[3], clipBox[3]);
    if (!(minX <= maxX && minY <= maxY)) {
      return;
    }
    if (this.#union) {
      Util.rectBoundingBox(minX, minY, maxX, maxY, this.#union);
      return;
    }
    this.#expandIndex(index, minX, minY, maxX, maxY);
  }

  #updateClip(bbox) {
    const { clipBox } = this.#state;
    this.#state.clipBox =
      (clipBox[0] !== Infinity &&
        isValidBBox(bbox) &&
        Util.intersect(clipBox, bbox)) ||
      BBOX_INIT.slice();
  }

  #openGroup(type, index) {
    const group = {
      index,
      type,
      smask: false,
      optional: false,
      ownCanvas: false,
    };
    this.#openGroups.push(group);
    this.#groupIndex = index;
    return group;
  }

  #closeGroup(type, index) {
    const position = this.#openGroups.findLastIndex(
      group => group.type === type
    );
    if (position < 0) {
      return;
    }
    const [group] = this.#openGroups.splice(position, 1);
    this.#groupIndex = this.#openGroups.at(-1)?.index ?? -1;
    if (group.smask) {
      this.#lastClosedSMaskGroup = { begin: group.index, end: index };
    }
    if (group.optional) {
      this.#keptIndices.push(index);
    }
    group.end = index;
    this.#closedGroups.push(group);
  }

  #save(index, type) {
    this.#stateStack.push(this.#state);
    this.#state = this.#state.clone();
    return this.#openGroup(type, index);
  }

  #restore(index, type) {
    this.#pendingClip = -1;
    this.#closeGroup(type, index);
    this.#state = this.#stateStack.pop() || this.#state;
  }

  #recordPatternDependencies(args) {
    if (args[0] !== "TilingPattern") {
      this.#addNamedDependency(args[1]);
      return;
    }
    // The evaluator hoists nested patterns' dependencies into this list.
    const { fnArray, argsArray } = args[2];
    for (let i = 0, ii = fnArray.length; i < ii; i++) {
      if (fnArray[i] === OPS.dependency) {
        for (const name of argsArray[i]) {
          this.#addNamedDependency(name);
        }
      }
    }
  }

  #setFont(index, loadedName, size) {
    const state = this.#state;
    state.font = this.#fonts.get(loadedName) || null;
    state.fontDirection = size < 0 ? -1 : 1;
    state.fontSize = Math.abs(size);
    state.simple[FONT] = index;
    this.#addNamedDependency(loadedName);
    if (state.font?.isType3Font) {
      // The glyphs can use resources loaded with the font.
      for (const name of state.font.type3Dependencies) {
        this.#addNamedDependency(name);
      }
    }
  }

  #setTextMatrix(textMatrix) {
    const state = this.#state;
    state.textMatrix = textMatrix;
    state.x = state.lineX = state.y = state.lineY = 0;
    state.sameLineText = state.moveText = -1;
  }

  #setLineStyle(index, value, name, slot) {
    // Like the canvas, look up caps and joins by key and ignore unknown ones.
    const key = String(value);
    if (key === "0" || key === "1" || key === "2") {
      this.#state[name] = +key;
      this.#state.simple[slot] = index;
    }
  }

  #setMiterLimit(index, value) {
    // Like the canvas, convert the limit and ignore it unless positive.
    const limit = Number(value);
    if (limit > 0 && limit < Infinity) {
      this.#state.miterLimit = limit;
      this.#state.simple[MITER_LIMIT] = index;
    }
  }

  #setGState(index, entries) {
    const state = this.#state;
    const { simple } = state;
    for (const [key, value] of entries || []) {
      switch (key) {
        case "LW":
          state.lineWidth = value;
          simple[LINE_WIDTH] = index;
          break;
        case "LC":
          this.#setLineStyle(index, value, "lineCap", LINE_CAP);
          break;
        case "LJ":
          this.#setLineStyle(index, value, "lineJoin", LINE_JOIN);
          break;
        case "ML":
          this.#setMiterLimit(index, value);
          break;
        case "D":
          simple[DASH] = index;
          break;
        case "Font":
          this.#setFont(index, value[0], value[1]);
          break;
        case "CA":
          simple[STROKE_ALPHA] = index;
          break;
        case "ca":
          simple[FILL_ALPHA] = index;
          break;
        case "BM":
          simple[BLEND_MODE] = index;
          break;
        case "SMask":
          simple[SMASK] = index;
          if (value && this.#lastClosedSMaskGroup) {
            const { begin, end } = this.#lastClosedSMaskGroup;
            for (let i = begin; i <= end; i++) {
              this.#addDependency(i);
            }
            this.#lastClosedSMaskGroup = null;
          }
          break;
        case "TR":
          simple[FILTER] = index;
          break;
      }
    }
  }

  #getStrokeExtra() {
    const { lineCap, lineJoin, lineWidth, miterLimit } = this.#state;
    const width = Math.abs(lineWidth);
    const halfWidth = width / 2;
    // A miter tip is at most miterLimit * lineWidth / 2 from its vertex.
    const joinExtra =
      lineJoin === 0 ? halfWidth * Math.max(miterLimit, 1) : halfWidth;
    const capExtra = lineCap === 2 ? halfWidth * Math.SQRT2 : halfWidth;
    return Math.max(joinExtra, capExtra);
  }

  // Bounds of an operation which can draw anywhere in the clip.
  #getClipBBox() {
    const { clipBox } = this.#state;
    if (clipBox[0] > clipBox[2] || clipBox[1] > clipBox[3]) {
      return null;
    }
    if (isValidBBox(clipBox)) {
      return clipBox;
    }
    this.#unbounded ||= !this.#pageBBox;
    return this.#pageBBox;
  }

  #recordPath(index, args) {
    const op = args?.[0];
    const minMax = args?.[2];
    const state = this.#state;
    if (state.tilingFill && op !== OPS.stroke && op !== OPS.closeStroke) {
      // Until a path disables it, the canvas draws a small tiling pattern
      // directly, so the result depends on the previous paths.
      this.#addDependency(state.tilingPath);
      state.tilingPath = index;
    }
    const slots = PATH_DEPENDENCIES.get(op);
    if (slots) {
      let bbox = null;
      if (minMax && !(minMax[0] > minMax[2] || minMax[1] > minMax[3])) {
        const isStroke =
          slots === STROKE_DEPENDENCIES || slots === FILL_STROKE_DEPENDENCIES;
        const [a, b, c, d] = this.#outerTransform
          ? Util.transform(this.#outerTransform, state.ctm)
          : state.ctm;
        if (isStroke && (state.lineWidth === 0 || a * c + b * d !== 0)) {
          // The canvas enforces a one-pixel minimum even for nonzero widths.
          // With non-orthogonal axes this can extend caps and joins arbitrarily
          // far beyond the path, depending on the rendering scale.
          bbox = this.#getClipBBox();
        } else {
          const extra = isStroke ? this.#getStrokeExtra() : 0;
          // Use the clip if the path has non-finite bounds.
          bbox = transformRect(
            minMax[0] - extra,
            minMax[1] - extra,
            minMax[2] + extra,
            minMax[3] + extra,
            state.ctm,
            this.#bbox
          )
            ? this.#bbox
            : this.#getClipBBox();
        }
      }
      this.#recordOperation(index, bbox, slots);
    }

    if (this.#pendingClip !== -1) {
      const clipBBox = transformBBox(minMax, state.ctm);
      this.#addDependency(this.#pendingClip);
      this.#addDependency(state.clipDependency);
      this.#addDependency(state.transform);
      state.clipDependency = index;
      if (clipBBox) {
        this.#updateClip(clipBBox);
      }
      this.#pendingClip = -1;
    }
  }

  #getFontInfo(font) {
    let info = this.#fontInfo.get(font);
    if (info) {
      return info;
    }
    info = {
      fontMatrix: font?.fontMatrix || FONT_IDENTITY_MATRIX,
      type3BBoxes: font?.isType3Font ? new Map() : null,
      renderer: undefined,
      ascent: Number.isFinite(font?.ascent) ? Math.max(font.ascent, 1) : 1,
      descent: Number.isFinite(font?.descent)
        ? Math.min(font.descent, -0.25)
        : -0.25,
    };
    this.#fontInfo.set(font, info);
    return info;
  }

  /**
   * Tracks the glyph operations, which the canvas clips to the d1 bounds.
   * @param {object} font
   * @param {object} info
   * @param {string} id
   * @param {object} cache - See `#getType3Cache`.
   * @returns {Array<number> | null | false} Bounds in text space, null for a
   *   glyph without ink, or false when unknown.
   */
  #getType3GlyphBBox(font, info, id, cache) {
    const operatorList = font.charProcOperatorList?.get(id);
    if (!operatorList) {
      return font.charProcOperatorList ? null : false;
    }
    return cache.bboxes.getOrInsertComputed(id, () => {
      if (operatorList.fnArray.includes(OPS.showText)) {
        // Nested text inherits the outer text state, not just the line style.
        // Use the current clip instead of caching bounds without that state.
        return false;
      }
      const tracker = new OperatorListBBoxTracker(null, this.#fonts);
      tracker.#union = BBOX_INIT.slice();
      tracker.#outerTransform = cache.outerTransform;
      Object.assign(tracker.#state, cache.lineStyle);
      tracker.process(operatorList.fnArray, operatorList.argsArray);
      return tracker.#unbounded
        ? false
        : transformBBox(tracker.#union, info.fontMatrix);
    });
  }

  #getType3Cache(info, textTransform) {
    // All glyphs in the run inherit the same line style. Keep glyph names
    // separate since they can contain the separators used in the key.
    const { lineCap, lineJoin, lineWidth, miterLimit } = this.#state;
    let key = `${lineWidth}_${lineCap}_${lineJoin}_${miterLimit}`;
    const transform = Util.transform(textTransform, info.fontMatrix);
    const [a, b, c, d] = transform;
    // Uniform scaling preserves orthogonality, and translation has no effect.
    const preservesAngles =
      a * c + b * d === 0 && a * a + b * b === c * c + d * d;
    if (!preservesAngles) {
      key += `_${a}_${b}_${c}_${d}`;
    }
    return info.type3BBoxes.getOrInsertComputed(key, () => ({
      bboxes: new Map(),
      lineStyle: { lineCap, lineJoin, lineWidth, miterLimit },
      outerTransform: preservesAngles ? null : transform,
    }));
  }

  #getRenderer(font, info) {
    if (info.renderer === undefined) {
      info.renderer = null;
      if (font && !font.missingFile && font.data) {
        try {
          info.renderer = font.renderer;
        } catch (ex) {
          warn(`Cannot compile the outlines of "${font.loadedName}": "${ex}".`);
        }
      }
    }
    return info.renderer;
  }

  /**
   * @returns {Array<number> | null | false} Bounds in text space, null for a
   *   glyph without ink, or false when unknown. The box must not be modified.
   */
  #getGlyphBBox(font, info, glyph, fontChar, type3Cache) {
    const renderer = fontChar && this.#getRenderer(font, info);
    if (renderer) {
      // The canvas only draws the glyphs of the font file.
      return glyph.isInFont ? renderer.getGlyphBBox(fontChar) : null;
    }
    if (type3Cache) {
      return this.#getType3GlyphBBox(
        font,
        info,
        glyph.operatorListId,
        type3Cache
      );
    }
    if (!font?.missingFile) {
      // A native font can draw outlines unsupported by the font renderer.
      // Its declared box and advances need not bound the actual glyphs.
      return false;
    }
    // The substitute font is unknown (e.g. accents can exceed the ascent),
    // so pad the advance box on all sides.
    const advance =
      (glyph.width || font.defaultWidth || 0) * info.fontMatrix[0];
    const width = Math.abs(advance) || 0;
    return width < Infinity
      ? [-1, info.descent - 1, width + 1, info.ascent + 1]
      : false;
  }

  #showText(index, glyphs) {
    const state = this.#state;
    const { font, fontSize, textRenderingMode } = state;
    const isType3 = !!font?.isType3Font;
    const fillStrokeMode =
      textRenderingMode & TextRenderingMode.FILL_STROKE_MASK;
    const isStroke =
      !isType3 &&
      (fillStrokeMode === TextRenderingMode.STROKE ||
        fillStrokeMode === TextRenderingMode.FILL_STROKE);
    if (!isType3 && font?.isInvalidPDFjsFont && fontSize !== 0) {
      // The browser shapes and paints one string using its own font metrics.
      // The PDF widths are only used to advance the text position.
      let width = 0;
      let hasText = false;
      for (const glyph of glyphs) {
        if (typeof glyph !== "number") {
          width += glyph.width;
          hasText ||= !!glyph.unicode;
        }
      }
      state.x +=
        width *
        (fontSize * (font.fontMatrix || FONT_IDENTITY_MATRIX)[0]) *
        (state.textHScale * state.fontDirection);
      this.#recordOperation(
        index,
        hasText ? this.#getClipBBox() : null,
        isStroke ? TEXT_STROKE_DEPENDENCIES : TEXT_DEPENDENCIES,
        /* isText = */ true
      );
      state.sameLineText = index;
      return;
    }
    const isVisible = isType3
      ? textRenderingMode !== TextRenderingMode.INVISIBLE
      : fillStrokeMode !== TextRenderingMode.INVISIBLE;
    const isClip =
      !isType3 &&
      (textRenderingMode & TextRenderingMode.ADD_TO_PATH_FLAG) !== 0;
    const runBBox =
      fontSize === 0 ? null : this.#getTextRunBBox(glyphs, isType3);
    if (isClip) {
      this.#recordTextClip(index, runBBox, glyphs);
    }

    let paintBBox = runBBox === false ? this.#getClipBBox() : runBBox;
    if (isVisible && isStroke && runBBox) {
      const t = state.textMatrix;
      const scale = t ? Math.hypot(t[0], t[1]) : 1;
      if (state.lineWidth === 0 || scale === 0) {
        paintBBox = this.#getClipBBox();
      } else {
        const extra = this.#getStrokeExtra() / scale;
        const m = this.#baseTransform;
        const paddingX = extra * (Math.abs(m[0]) + Math.abs(m[2]));
        const paddingY = extra * (Math.abs(m[1]) + Math.abs(m[3]));
        runBBox[0] -= paddingX;
        runBBox[1] -= paddingY;
        runBBox[2] += paddingX;
        runBBox[3] += paddingY;
      }
    }

    this.#recordOperation(
      index,
      isVisible ? paintBBox : null,
      isType3 || isStroke ? TEXT_STROKE_DEPENDENCIES : TEXT_DEPENDENCIES,
      /* isText = */ true
    );
    state.sameLineText = index;
  }

  // Advances the text position and returns its bounds, or false if unknown.
  #getTextRunBBox(glyphs, isType3) {
    const state = this.#state;
    const { font, fontSize } = state;
    const info = this.#getFontInfo(font);
    const vertical = !!font?.vertical;
    const spacingDirection = vertical ? 1 : -1;
    const baseTransform = Util.transform(
      state.ctm,
      state.textMatrix || IDENTITY_MATRIX,
      this.#baseTransform
    );
    const tx = state.x;
    const ty = state.y + state.textRise;
    baseTransform[4] += baseTransform[0] * tx + baseTransform[2] * ty;
    baseTransform[5] += baseTransform[1] * tx + baseTransform[3] * ty;
    const sx = state.textHScale * state.fontDirection;
    const sy = isType3 ? state.fontDirection : -state.fontDirection;
    baseTransform[0] *= sx;
    baseTransform[1] *= sx;
    baseTransform[2] *= sy;
    baseTransform[3] *= sy;
    const axisAligned = baseTransform[1] === 0 && baseTransform[2] === 0;
    const type3Cache = isType3
      ? this.#getType3Cache(info, baseTransform)
      : null;

    const widthAdvanceScale = fontSize * info.fontMatrix[0];
    const glyphScaleY = isType3 ? fontSize : -fontSize;
    const runBBox = BBOX_INIT.slice();
    let hasGlyphBBox = false;
    let advance = 0;
    let untrusted = false;
    for (const glyph of glyphs || []) {
      if (typeof glyph === "number") {
        advance += (spacingDirection * glyph * fontSize) / 1000;
        continue;
      }

      const spacing =
        (glyph.isSpace ? state.wordSpacing : 0) + state.charSpacing;
      let glyphWidth = glyph.width;
      let x = advance;
      let y = 0;
      if (vertical) {
        const vmetric = glyph.vmetric || font?.defaultVMetrics;
        x = -(glyph.vmetric ? vmetric[1] : glyphWidth * 0.5);
        x *= widthAdvanceScale;
        y = advance + (vmetric ? vmetric[2] : 0) * widthAdvanceScale;
        glyphWidth = -(vmetric ? vmetric[0] : glyphWidth);
      }

      // The canvas positions rotated glyphs using measured text metrics.
      untrusted ||= glyph.isRotated === true;
      if (!untrusted) {
        const { accent } = glyph;
        for (let i = 0, ii = accent ? 2 : 1; i < ii; i++) {
          const glyphBBox = this.#getGlyphBBox(
            font,
            info,
            glyph,
            i === 0 ? glyph.fontChar : accent.fontChar,
            type3Cache
          );
          if (glyphBBox === false) {
            untrusted = true;
            break;
          }
          if (!glyphBBox) {
            continue;
          }
          hasGlyphBBox = true;
          if (i !== 0) {
            x += fontSize * accent.offset.x;
            y -= fontSize * accent.offset.y;
          }
          const x0 = glyphBBox[0] * fontSize + x;
          const y0 = glyphBBox[1] * glyphScaleY + y;
          const x1 = glyphBBox[2] * fontSize + x;
          const y1 = glyphBBox[3] * glyphScaleY + y;
          if (axisAligned) {
            Util.rectBoundingBox(x0, y0, x1, y1, runBBox);
          } else {
            Util.transformedRectBoundingBox(
              x0,
              y0,
              x1,
              y1,
              baseTransform,
              runBBox
            );
          }
        }
      }

      advance += vertical
        ? glyphWidth * widthAdvanceScale - spacing * state.fontDirection
        : glyphWidth * widthAdvanceScale + spacing * state.fontDirection;
    }

    if (vertical) {
      state.y -= advance;
    } else {
      state.x += advance * state.textHScale * state.fontDirection;
    }

    if (untrusted) {
      return false;
    }
    if (!hasGlyphBBox) {
      return null;
    }
    const valid = axisAligned
      ? transformRect(
          runBBox[0],
          runBBox[1],
          runBBox[2],
          runBBox[3],
          baseTransform,
          runBBox
        )
      : isValidBBox(runBBox);
    return valid ? runBBox : false;
  }

  #recordTextClip(index, bbox, glyphs) {
    if (bbox === false) {
      // The graphics state may restore a larger clip before endText.
      this.#textClipBBox = false;
    } else if (bbox && this.#textClipBBox !== false) {
      this.#textClipBBox ??= BBOX_INIT.slice();
      Util.rectBoundingBox(
        bbox[0],
        bbox[1],
        bbox[2],
        bbox[3],
        this.#textClipBBox
      );
    }
    (this.#textClipOperations ||= []).push(index);
    this.#textClipOptional ||= this.#openGroups.some(group => group.optional);
    const { font, fontSize } = this.#state;
    // Glyphs without ink still clip.
    this.#textClipPainted ||=
      fontSize !== 0 &&
      !!glyphs?.some(
        glyph =>
          typeof glyph !== "number" && (glyph.isInFont || font?.missingFile)
      );
  }

  #endText(index) {
    const state = this.#state;
    if (this.#textClipOperations) {
      for (const dependency of this.#textClipOperations) {
        this.#addDependency(dependency);
      }
      this.#addDependency(state.clipDependency);
      state.clipDependency = index;
      if (
        this.#textClipPainted &&
        !this.#textClipOptional &&
        this.#textClipBBox !== false
      ) {
        // An empty box clips everything.
        this.#updateClip(this.#textClipBBox);
      }
    }
    this.#textClipBBox = this.#textClipOperations = null;
    this.#textClipOptional = this.#textClipPainted = false;
    this.#closeGroup("text", index);
  }

  #recordImage(index, bbox, slots, args) {
    const arg = args?.[0];
    this.#addNamedDependency(typeof arg === "string" ? arg : arg?.data);
    this.#recordOperation(index, bbox, slots);
  }

  #getUnitSquareBBox() {
    return transformRect(0, 0, 1, 1, this.#state.ctm, this.#bbox)
      ? this.#bbox
      : null;
  }

  #getImageGroupBBox(images) {
    const { ctm } = this.#state;
    const bbox = BBOX_INIT.slice();
    for (const { transform } of images || []) {
      Util.transformedRectBoundingBox(
        0,
        0,
        1,
        1,
        Util.transform(ctm, transform),
        bbox
      );
    }
    return isValidBBox(bbox) ? bbox : null;
  }

  #getRepeatBBox(a, b, c, d, positions) {
    const { ctm } = this.#state;
    const transform = Util.transform(ctm, [a, b, c, d, 0, 0]);
    const bbox = BBOX_INIT.slice();
    for (let i = 0, ii = positions.length; i < ii; i += 2) {
      const x = positions[i];
      const y = positions[i + 1];
      transform[4] = ctm[0] * x + ctm[2] * y + ctm[4];
      transform[5] = ctm[1] * x + ctm[3] * y + ctm[5];
      Util.transformedRectBoundingBox(0, 0, 1, 1, transform, bbox);
    }
    return isValidBBox(bbox) ? bbox : null;
  }

  #processOperation(fn, args, index) {
    const state = this.#state;
    const { simple } = state;
    switch (fn) {
      case OPS.dependency:
        for (const name of args || []) {
          this.#namedDependencies.set(name, index);
        }
        break;
      case OPS.setLineWidth:
        state.lineWidth = args[0];
        simple[LINE_WIDTH] = index;
        break;
      case OPS.setLineCap:
        this.#setLineStyle(index, args[0], "lineCap", LINE_CAP);
        break;
      case OPS.setLineJoin:
        this.#setLineStyle(index, args[0], "lineJoin", LINE_JOIN);
        break;
      case OPS.setMiterLimit:
        this.#setMiterLimit(index, args[0]);
        break;
      case OPS.setDash:
        simple[DASH] = index;
        break;
      case OPS.setGState:
        this.#setGState(index, args?.[0]);
        break;
      case OPS.save:
        this.#save(index, "save");
        break;
      case OPS.restore:
        this.#restore(index, "save");
        break;
      case OPS.transform: {
        // Like the canvas, convert the entries and ignore a non-finite matrix.
        const matrix = args.map(Number);
        if (matrix.every(Number.isFinite)) {
          state.ctm = Util.transform(state.ctm, matrix);
          this.#recordIncrementalData("transform", index);
        }
        break;
      }
      case OPS.constructPath:
        this.#recordPath(index, args);
        break;
      case OPS.clip:
      case OPS.eoClip:
        this.#pendingClip = index;
        break;
      case OPS.beginText:
        this.#setTextMatrix(null);
        this.#openGroup("text", index);
        break;
      case OPS.endText:
        this.#endText(index);
        break;
      case OPS.setCharSpacing:
        state.charSpacing = args[0];
        simple[CHAR_SPACING] = index;
        break;
      case OPS.setWordSpacing:
        state.wordSpacing = args[0];
        simple[WORD_SPACING] = index;
        break;
      case OPS.setHScale:
        state.textHScale = args[0] / 100;
        simple[H_SCALE] = index;
        break;
      case OPS.setLeading:
        state.leading = -args[0];
        simple[LEADING] = index;
        break;
      case OPS.setFont:
        this.#setFont(index, args[0], args[1]);
        break;
      case OPS.setTextRenderingMode:
        state.textRenderingMode = args[0];
        simple[TEXT_RENDERING_MODE] = index;
        break;
      case OPS.setTextRise:
        state.textRise = args[0];
        simple[TEXT_RISE] = index;
        break;
      case OPS.setLeadingMoveText:
        state.leading = args[1];
        simple[LEADING] = index;
      // falls through
      case OPS.moveText:
        state.x = state.lineX += args[0];
        state.y = state.lineY += args[1];
        state.sameLineText = -1;
        this.#recordIncrementalData("moveText", index);
        break;
      case OPS.setTextMatrix:
        this.#setTextMatrix(args[0].slice());
        simple[TEXT_MATRIX] = index;
        break;
      case OPS.nextLine:
        state.x = state.lineX;
        state.y = state.lineY += state.leading;
        state.sameLineText = -1;
        this.#addDependency(simple[LEADING]);
        this.#recordIncrementalData("moveText", index);
        break;
      case OPS.showText:
        this.#showText(index, args[0]);
        break;
      case OPS.setStrokeRGBColor:
      case OPS.setStrokeTransparent:
        simple[STROKE_COLOR] = index;
        break;
      case OPS.setStrokeColorN:
        simple[STROKE_COLOR] = index;
        this.#recordPatternDependencies(args);
        break;
      case OPS.setFillRGBColor:
      case OPS.setFillTransparent:
        simple[FILL_COLOR] = index;
        state.tilingFill = false;
        break;
      case OPS.setFillColorN:
        simple[FILL_COLOR] = index;
        state.tilingFill = args[0] === "TilingPattern";
        state.tilingPath = -1;
        this.#recordPatternDependencies(args);
        break;
      case OPS.shadingFill:
        this.#recordImage(index, this.#getClipBBox(), FILL_DEPENDENCIES, args);
        break;
      case OPS.paintFormXObjectBegin:
        this.#save(index, "form");
        if (args?.[0]) {
          this.#state.ctm = Util.transform(this.#state.ctm, args[0]);
        }
        if (args?.[1]) {
          this.#updateClip(transformBBox(args[1], this.#state.ctm));
        }
        break;
      case OPS.paintFormXObjectEnd:
        this.#restore(index, "form");
        break;
      case OPS.beginGroup: {
        const group = args[0];
        const trackerGroup = this.#save(index, "group");
        trackerGroup.smask = !!group?.smask;
        // A group is composited like an image.
        for (const slot of IMAGE_DEPENDENCIES) {
          this.#addDependency(simple[slot]);
        }
        if (group?.bbox) {
          const matrix = group.matrix
            ? Util.transform(this.#state.ctm, group.matrix)
            : this.#state.ctm;
          this.#updateClip(transformBBox(group.bbox, matrix));
        }
        break;
      }
      case OPS.endGroup:
        this.#restore(index, "group");
        break;
      case OPS.beginAnnotation:
        this.#annotationStates.push(state);
        this.#openGroup("annotation", index).ownCanvas = !!args[4];
        this.#state = new BoundingBoxState(this.#pageBBox);
        if (args[1]) {
          this.#updateClip(args[1]);
        }
        this.#state.ctm = Util.transform(
          args[2] || IDENTITY_MATRIX,
          args[3] || IDENTITY_MATRIX
        );
        break;
      case OPS.endAnnotation:
        this.#closeGroup("annotation", index);
        this.#state = this.#annotationStates.pop() || this.#state;
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
        this.#recordImage(
          index,
          this.#getUnitSquareBBox(),
          IMAGE_DEPENDENCIES,
          args
        );
        break;
      case OPS.paintImageMaskXObject:
      case OPS.paintSolidColorImageMask:
        this.#recordImage(
          index,
          this.#getUnitSquareBBox(),
          FILL_DEPENDENCIES,
          args
        );
        break;
      case OPS.paintInlineImageXObjectGroup:
        this.#recordImage(
          index,
          this.#getImageGroupBBox(args[1]),
          IMAGE_DEPENDENCIES,
          args
        );
        break;
      case OPS.paintImageMaskXObjectGroup:
        for (const { data } of args[0]) {
          if (typeof data === "string") {
            this.#addNamedDependency(data);
          }
        }
        this.#recordOperation(
          index,
          this.#getImageGroupBBox(args[0]),
          FILL_DEPENDENCIES
        );
        break;
      case OPS.paintImageXObjectRepeat: {
        const [, scaleX, scaleY, positions] = args;
        this.#recordImage(
          index,
          this.#getRepeatBBox(scaleX, 0, 0, scaleY, positions),
          IMAGE_DEPENDENCIES,
          args
        );
        break;
      }
      case OPS.paintImageMaskXObjectRepeat: {
        const [, a, b, c, d, positions] = args;
        this.#recordImage(
          index,
          this.#getRepeatBBox(a, b, c, d, positions),
          FILL_DEPENDENCIES,
          args
        );
        break;
      }
      case OPS.beginMarkedContent:
      case OPS.beginMarkedContentProps: {
        const group = this.#openGroup("markedContent", index);
        if (fn === OPS.beginMarkedContentProps && args?.[0] === "OC") {
          group.optional = true;
          this.#keptIndices.push(index);
        }
        break;
      }
      case OPS.endMarkedContent:
        this.#closeGroup("markedContent", index);
        break;
      case OPS.setCharWidthAndBounds:
        // The canvas clips to the rectangle, whatever its corner order.
        this.#addDependency(state.clipDependency);
        this.#addDependency(state.transform);
        state.clipDependency = index;
        this.#updateClip(
          transformBBox(Util.normalizeRect(args.slice(2, 6)), state.ctm)
        );
        break;
    }
  }

  /**
   * Tracks the next operator-list chunk.
   * @param {Array<number>} fnArray
   * @param {Array<any>} argsArray
   */
  process(fnArray, argsArray) {
    const start = this.#length;
    const end = start + fnArray.length;
    this.#ensureLength(end);
    for (let i = 0, ii = fnArray.length; i < ii; i++) {
      const index = start + i;
      this.#index = index;
      this.#edgeStart[index] = this.#edgeCount;
      const group = this.#groupIndex;
      if (fnArray[i] !== OPS.dependency) {
        this.#addDependency(group);
      }
      this.#processOperation(fnArray[i], argsArray[i], index);
    }
    this.#length = end;
    this.#edgeStart[end] = this.#edgeCount;
  }

  /**
   * @returns {Uint8ClampedArray} Packed `[minX, minY, maxX, maxY]` bounds,
   *   expanded to include dependent operations.
   */
  finish() {
    const length = this.#length;
    const boxes = this.#boxes.slice(0, length * 4);
    const edgeStart = this.#edgeStart;
    const edges = this.#edges;
    for (let index = length - 1; index >= 0; index--) {
      const offset = index * 4;
      const minX = boxes[offset];
      const maxX = boxes[offset + 2];
      if (minX > maxX) {
        continue;
      }
      for (let i = edgeStart[index], ii = edgeStart[index + 1]; i < ii; i++) {
        unionBBox(boxes, edges[i] * 4, offset);
      }
    }
    for (const group of this.#closedGroups) {
      const begin = group.index * 4;
      const end = group.end * 4;
      if (group.ownCanvas) {
        // The whole annotation canvas is replaced, so keep all its operations.
        for (let i = begin + 4; i <= end; i += 4) {
          boxes.copyWithin(i, begin, begin + 4);
        }
      } else {
        unionBBox(boxes, end, begin);
      }
    }
    for (const index of this.#keptIndices) {
      const offset = index * 4;
      boxes[offset] = boxes[offset + 1] = 0;
      boxes[offset + 2] = boxes[offset + 3] = 255;
    }
    return boxes;
  }

  /**
   * @returns {object | null} Direct dependencies of operation `i`, stored in
   *   `dependencies[offsets[i]]` to `dependencies[offsets[i + 1] - 1]`, and
   *   the operations that draw, or null when not recorded.
   */
  getDependencies() {
    if (!this.#renderingOps) {
      return null;
    }
    const length = this.#length;
    return {
      offsets: this.#edgeStart.slice(0, length + 1),
      dependencies: this.#edges.slice(0, this.#edgeCount),
      renderingOps: this.#renderingOps.slice(0, length),
    };
  }
}

export { OperatorListBBoxTracker };
