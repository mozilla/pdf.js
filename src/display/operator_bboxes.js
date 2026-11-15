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

/** @typedef {import("./page_viewport").PageViewport} PageViewport */

import { BBOX_INIT, Util } from "../shared/util.js";

const BBOX_EPSILON = 1e-6;

// Anti-aliasing and hinting can draw glyphs slightly past their outlines.
const AREA_PADDING = 2;

// The recordedBBoxes API exposes packed bounds normalized to the canvas.
class BBoxReader {
  #data;

  constructor(data) {
    this.#data = data;
  }

  get buffer() {
    return this.#data.buffer;
  }

  get length() {
    return this.#data.length / 4;
  }

  isEmpty(index) {
    const offset = index * 4;
    return this.#data[offset] > this.#data[offset + 2];
  }

  minX(index) {
    return this.#data[index * 4] / 256;
  }

  minY(index) {
    return this.#data[index * 4 + 1] / 256;
  }

  maxX(index) {
    return (this.#data[index * 4 + 2] + 1) / 256;
  }

  maxY(index) {
    return (this.#data[index * 4 + 3] + 1) / 256;
  }
}

/**
 * Operation bounds stored as `[minX, minY, maxX, maxY]` bytes in 1/256 of the
 * page view box. Decoding adds one unit to the upper bounds.
 */
class OperatorBBoxes {
  #data;

  #view;

  /**
   * Dependency graph for the debugger, only recorded with `pdfBug`.
   * @type {object | null}
   */
  dependencies;

  /**
   * @param {Uint8ClampedArray} data
   * @param {Array<number>} view
   * @param {object | null} [dependencies]
   */
  constructor(data, view, dependencies = null) {
    this.#data = data;
    this.#view = view;
    this.dependencies = dependencies;
  }

  get length() {
    return this.#data.length >> 2;
  }

  /**
   * @param {number} index
   * @param {PageViewport} viewport
   * @returns {Array<number> | null} `[minX, minY, maxX, maxY]` in viewport
   *   coordinates.
   */
  getViewportBBox(index, viewport) {
    return this.#getBBox(index, viewport.transform);
  }

  #getBBox(index, transform) {
    const data = this.#data;
    const offset = index * 4;
    if (!(data[offset] <= data[offset + 2])) {
      return null;
    }
    const [x0, y0, x1, y1] = this.#view;
    const scaleX = (x1 - x0 || 1) / 256;
    const scaleY = (y1 - y0 || 1) / 256;
    const bbox = BBOX_INIT.slice();
    Util.transformedRectBoundingBox(
      x0 + data[offset] * scaleX,
      y0 + data[offset + 1] * scaleY,
      x0 + (data[offset + 2] + 1) * scaleX,
      y0 + (data[offset + 3] + 1) * scaleY,
      transform,
      bbox
    );
    return bbox;
  }

  getCanvasBBoxes(transform, width, height, skippedOperations) {
    const data = new Uint8ClampedArray(this.#data.length);
    const scaleX = 256 / width;
    const scaleY = 256 / height;
    for (let i = 0, ii = this.length; i < ii; i++) {
      const offset = i * 4;
      const bbox = !skippedOperations?.has(i) && this.#getBBox(i, transform);
      if (
        !bbox ||
        bbox[0] > width ||
        bbox[1] > height ||
        bbox[2] < 0 ||
        bbox[3] < 0
      ) {
        data[offset] = data[offset + 1] = 255;
        continue;
      }
      const minX = Math.floor(bbox[0] * scaleX);
      const minY = Math.floor(bbox[1] * scaleY);
      data[offset] = minX;
      data[offset + 1] = minY;
      data[offset + 2] = Math.max(minX, Math.ceil(bbox[2] * scaleX) - 1);
      data[offset + 3] = Math.max(minY, Math.ceil(bbox[3] * scaleY) - 1);
    }
    return new BBoxReader(data);
  }

  /**
   * @param {PageViewport} viewport
   * @param {Array<number>} rect - `[minX, minY, maxX, maxY]` in viewport
   *   coordinates, padded by two units.
   * @returns {function(number): boolean} Filter retaining operations whose
   *   bounds intersect `rect`, including dependencies.
   */
  getFilter(viewport, rect) {
    const bbox = BBOX_INIT.slice();
    Util.transformedRectBoundingBox(
      rect[0] - AREA_PADDING,
      rect[1] - AREA_PADDING,
      rect[2] + AREA_PADDING,
      rect[3] + AREA_PADDING,
      Util.inverseTransform(viewport.transform),
      bbox
    );
    const [x0, y0, x1, y1] = this.#view;
    const scaleX = 256 / (x1 - x0 || 1);
    const scaleY = 256 / (y1 - y0 || 1);
    const maxMinX = Math.floor((bbox[2] - x0) * scaleX + BBOX_EPSILON);
    const maxMinY = Math.floor((bbox[3] - y0) * scaleY + BBOX_EPSILON);
    const minMaxX = Math.ceil((bbox[0] - x0) * scaleX - BBOX_EPSILON) - 1;
    const minMaxY = Math.ceil((bbox[1] - y0) * scaleY - BBOX_EPSILON) - 1;
    const data = this.#data;
    return index => {
      const offset = index * 4;
      const minX = data[offset];
      const maxX = data[offset + 2];
      return (
        minX <= maxX &&
        minX <= maxMinX &&
        maxX >= minMaxX &&
        data[offset + 1] <= maxMinY &&
        data[offset + 3] >= minMaxY
      );
    };
  }
}

export { OperatorBBoxes };
