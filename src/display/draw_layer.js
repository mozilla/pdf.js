/* Copyright 2023 Mozilla Foundation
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

import { makeArr, shadow } from "../shared/util.js";
import { DOMSVGFactory } from "./svg_factory.js";
import { getAndDelete } from "../shared/proposals.js";

// The selection copies are filtered by tiles, only under the selection.
const SELECTION_TILE_SIZE = 256;

/**
 * @typedef DrawLayerOptions
 *   Configuration for {@linkcode DrawLayer}.
 * @property {object | null} [filterFactory]
 *   Filter factory used to style selections (optional).
 * @property {object | null} [pageColors]
 *   Page foreground/background colors for HCM (optional).
 * @property {number} pageIndex
 *   Zero-based page index.
 * @property {Element | null} [textLayer]
 *   Text layer element (optional).
 */

/**
 * @typedef EdgeBoundaryResult
 *   Result of {@linkcode normalizeEdgeBoundary}.
 * @property {Node} container
 *   Normalized container.
 * @property {number} offset
 *   Normalized offset.
 */

/**
 * @typedef {{x: number, y: number, width: number, height: number}} SelectionBox
 *   Rectangle relative to the page.
 */

/**
 * @typedef SelectionCopy
 *   Copy of a page canvas, filtered by tiles.
 * @property {HTMLCanvasElement} canvas
 * @property {SelectionBox | null} area
 *   Canvas area relative to the page, `null` if it's transformed.
 * @property {Uint8Array | null} drawn
 *   Filter state of each tile in row-major order (1 if filtered, 0 otherwise),
 *   `null` if the tiles haven't been filtered yet.
 */

/**
 * @typedef SelectionOverlay
 * @property {HTMLDivElement} div
 * @property {SVGPathElement} path
 * @property {Array<SelectionBox>} boxes
 *   Selected rectangles relative to the page.
 * @property {string} filter
 * @property {Map<HTMLCanvasElement, SelectionCopy> | null} copies
 *   Filtered copies keyed by their source canvas, in stacking order.
 * @property {boolean} visible
 *   Whether the page is visible, only then it has copies.
 */

/**
 * @param {DOMRect} rect
 * @param {DOMRect} page
 * @returns {SelectionBox}
 */
function getRelativeRect(rect, page) {
  return {
    x: (rect.x - page.x) / page.width,
    y: (rect.y - page.y) / page.height,
    width: rect.width / page.width,
    height: rect.height / page.height,
  };
}

/**
 * Compare the document position of two text layers.
 * @param {Element} a
 *   Text layer.
 * @param {Element} b
 *   Other text layer.
 * @returns {-1 | 0 | 1}
 *    `-1` if the `a` is before `b`, `1` if after, or `0`.
 */
function compareTextLayers(a, b) {
  if (a === b) {
    return 0;
  }
  return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
    ? -1
    : 1;
}

/**
 * Find the closest text layer upwards.
 * @param {Node | null} node
 *   Node.
 * @returns {Element | null}
 *   Closest ancestral text layer or `null`.
 */
function getTextLayer(node) {
  if (!node) {
    return null;
  }
  return node.nodeType === Node.ELEMENT_NODE
    ? node.closest(".textLayer")
    : node.parentElement?.closest(".textLayer") || null;
}

/**
 * Compare the position of two points in the document order.
 * @param {Node} nodeA
 *   Node.
 * @param {number} offsetA
 *   Offset.
 * @param {Node} nodeB
 *   Other node.
 * @param {number} offsetB
 *   Other offset.
 * @returns {boolean | null}
 *   Whether the first point is before the second one, or `null` if they are
 *   not comparable.
 */
function isPointBefore(nodeA, offsetA, nodeB, offsetB) {
  if (nodeA === nodeB) {
    return offsetA <= offsetB;
  }
  const relation = nodeA.compareDocumentPosition(nodeB);
  /* eslint-disable unicorn/prefer-ternary */
  if (relation & Node.DOCUMENT_POSITION_FOLLOWING) {
    return true;
  }
  if (relation & Node.DOCUMENT_POSITION_PRECEDING) {
    return false;
  }
  return null;
  /* eslint-enable unicorn/prefer-ternary */
}

/**
 * Normalize the position of a boundary point when it's at the end of a text
 * layer.
 * In that case, we want to move it to the last valid position within
 * the text layer, which can be either the end of the last text node or the end
 * of the last text node before the endOfContent element if it exists.
 * @param {Node} container
 *   Container.
 * @param {number} offset
 *   Offset.
 * @param {Element} textLayer
 *   Text layer.
 * @returns {EdgeBoundaryResult | null}
 *   Normalized position or `null` if the position is not valid.
 */
function normalizeEdgeBoundary(container, offset, textLayer) {
  if (
    container.nodeType !== Node.ELEMENT_NODE ||
    !container.classList.contains("textLayer") ||
    offset !== container.childNodes.length
  ) {
    return { container, offset };
  }
  let lastNode = container.lastChild;
  if (
    lastNode?.nodeType === Node.ELEMENT_NODE &&
    lastNode.classList.contains("endOfContent")
  ) {
    lastNode = lastNode.previousSibling;
  }
  if (!lastNode || !textLayer.contains(lastNode)) {
    return null;
  }
  return lastNode.nodeType === Node.TEXT_NODE
    ? { container: lastNode, offset: lastNode.textContent.length }
    : { container: lastNode, offset: lastNode.childNodes.length };
}

/**
 * Manage the SVGs drawn on top of the page canvas.
 * It's important to have them directly on top of the canvas because we want to
 * be able to use mix-blend-mode for some of them.
 */
class DrawLayer {
  #parent = null;

  #mapping = new Map();

  /** @type {Element | null} */
  #textLayer = null;

  /** @type {object | null} */
  #filterFactory = null;

  /** @type {object | null} */
  #pageColors = null;

  /** @type {MutationObserver | null} */
  #textLayerObserver = null;

  /** @type {SelectionOverlay | null} */
  #selection = null;

  #toUpdate = new Map();

  static #id = 0;

  static #selectionId = 0;

  /** @type {AbortController | null} */
  static #selectionChangeAC = null;

  /** @type {Set<DrawLayer>} */
  static #selections = new Set();

  /** @type {IntersectionObserver | null} */
  static #selectionObserver = null;

  /** @type {boolean} */
  static #isSelecting = false;

  /** @type {Map<Element, DrawLayer>} */
  static #textLayers = new Map();

  /**
   * @param {DrawLayerOptions} options
   *   Configuration.
   */
  constructor({
    filterFactory = null,
    pageColors = null,
    pageIndex,
    textLayer = null,
  }) {
    this.pageIndex = pageIndex;
    this.#filterFactory = filterFactory;
    this.#pageColors = pageColors;
    if (textLayer) {
      const previous = DrawLayer.#textLayers.get(textLayer);
      if (previous) {
        previous.#clearSelection();
      }
      DrawLayer.#textLayers.set(textLayer, this);
      this.#textLayer = textLayer;
      this.#textLayerObserver = new MutationObserver(records => {
        if (
          !this.#parent ||
          !this.#textLayer?.isConnected ||
          !DrawLayer.#hasSelection()
        ) {
          return;
        }
        for (const { addedNodes } of records) {
          for (const node of addedNodes) {
            if (
              node.nodeType === Node.ELEMENT_NODE &&
              node.classList.contains("endOfContent")
            ) {
              DrawLayer.#selectionChange();
              return;
            }
          }
        }
      });
      this.#textLayerObserver.observe(textLayer, { childList: true });

      if (DrawLayer.#selectionChangeAC === null) {
        DrawLayer.#selectionChangeAC = new AbortController();
        const { signal } = DrawLayer.#selectionChangeAC;
        document.addEventListener(
          "selectionchange",
          DrawLayer.#selectionChange.bind(DrawLayer),
          { signal }
        );
        // Track pointer selection state to preserve selections during
        // cross-boundary drags.
        document.addEventListener(
          "pointerdown",
          () => {
            DrawLayer.#isSelecting = true;
          },
          { signal }
        );
        document.addEventListener(
          "pointerup",
          () => {
            DrawLayer.#isSelecting = false;
          },
          { signal }
        );
        // If the pointer is released outside the window, we may not get a
        // corresponding `pointerup` event.
        window.addEventListener(
          "blur",
          () => {
            DrawLayer.#isSelecting = false;
          },
          { signal }
        );
      }
    }
  }

  setParent(parent) {
    const previousParent = this.#parent;
    if (previousParent === parent) {
      return;
    }
    this.#parent = parent;
    for (const root of this.#mapping.values()) {
      parent.append(root);
    }

    if (previousParent) {
      this.refreshSelection();
    } else if (this.#textLayer?.isConnected && DrawLayer.#hasSelection()) {
      // Extend the current selection onto the newly rendered text layer.
      DrawLayer.#selectionChange();
    }
  }

  #clearSelection() {
    if (!this.#selection) {
      return;
    }
    const { div, copies } = this.#selection;
    div.remove();
    DrawLayer.#selectionObserver?.unobserve(div);
    DrawLayer.#releaseCopies(copies);
    this.#selection = null;
    DrawLayer.#selections.delete(this);
  }

  /**
   * @param {Map<HTMLCanvasElement, SelectionCopy> | null} copies
   */
  static #releaseCopies(copies) {
    for (const { canvas } of copies?.values() ?? []) {
      canvas.remove();
      canvas.width = canvas.height = 0;
    }
  }

  /**
   * Make copies for the visible pages only, so that selecting a whole document
   * doesn't copy every rendered page.
   * @param {Array<IntersectionObserverEntry>} entries
   *   Visibility changes.
   */
  static #onSelectionVisibility(entries) {
    const visibility = new Map(
      entries.map(({ target, isIntersecting }) => [target, isIntersecting])
    );
    for (const drawLayer of this.#selections) {
      const selection = drawLayer.#selection;
      const visible = visibility.get(selection.div) ?? selection.visible;
      if (visible !== selection.visible) {
        selection.visible = visible;
        drawLayer.refreshSelection();
      }
    }
  }

  /**
   * @returns {boolean}
   *   Whether there is a non-collapsed document selection.
   */
  static #hasSelection() {
    const selection = document.getSelection();
    return !!selection && !selection.isCollapsed;
  }

  /**
   * @returns {Array<Element>}
   *   Connected text layers sorted in document order.
   */
  static #getOrderedTextLayers() {
    return this.#textLayers
      .keys()
      .filter(textLayer => textLayer.isConnected)
      .toArray()
      .sort(compareTextLayers);
  }

  /**
   * Handle `selectionchange` to update the selection display for text layers.
   * We want to display the selection in a separate layer on top of the text
   * layer because the text layer has `mix-blend-mode: multiply` and we want
   * the selection to have a different blend mode.
   * @returns {undefined}
   *   Nothing.
   */
  static #selectionChange() {
    const selection = document.getSelection();
    if (!selection || selection.isCollapsed) {
      for (const drawLayer of this.#selections) {
        drawLayer.#clearSelection();
      }
      return;
    }
    let orderedTextLayers;
    // Firefox can have multiple disjoint ranges sharing one page overlay.
    const rangesByLayer = new Map();
    for (let i = 0, ii = selection.rangeCount; i < ii; i++) {
      const range = selection.getRangeAt(i);
      if (range.collapsed) {
        continue;
      }
      let { startContainer, startOffset, endContainer, endOffset } = range;
      let startTextLayer = getTextLayer(startContainer);
      let endTextLayer = getTextLayer(endContainer);
      const startMissing = startTextLayer === null;
      const endMissing = endTextLayer === null;

      // XOR case: exactly one boundary is outside tracked text layers.
      // In Firefox/Safari this can happen transiently while dragging outside
      // the page. Preserve the current overlay and exit early.
      if (this.#isSelecting && startMissing !== endMissing) {
        return;
      }

      if (selection.rangeCount === 1) {
        const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
        const anchorLayer = getTextLayer(anchorNode);
        const focusLayer = getTextLayer(focusNode);
        const anchorBeforeFocus = isPointBefore(
          anchorNode,
          anchorOffset,
          focusNode,
          focusOffset
        );
        if (anchorLayer && focusLayer && anchorBeforeFocus !== null) {
          if (anchorBeforeFocus) {
            startContainer = anchorNode;
            startOffset = anchorOffset;
            startTextLayer = anchorLayer;
            endContainer = focusNode;
            endOffset = focusOffset;
            endTextLayer = focusLayer;
          } else {
            startContainer = focusNode;
            startOffset = focusOffset;
            startTextLayer = focusLayer;
            endContainer = anchorNode;
            endOffset = anchorOffset;
            endTextLayer = anchorLayer;
          }
        }
      }

      if (startTextLayer && startTextLayer === endTextLayer) {
        rangesByLayer.getOrInsertComputed(startTextLayer, makeArr).push(range);
        continue;
      }

      orderedTextLayers ??= this.#getOrderedTextLayers();
      const activeTextLayers = orderedTextLayers.filter(textLayer =>
        range.intersectsNode(textLayer)
      );
      if (activeTextLayers.length === 0) {
        continue;
      }

      // If a boundary is outside any text layer, use the selected live text
      // layers as the range edges. This handles Select All, whose DOM range can
      // span ancestors of the text layers.
      if (!startTextLayer) {
        startTextLayer = activeTextLayers[0];
        startContainer = startTextLayer;
        startOffset = 0;
      }
      if (!endTextLayer) {
        endTextLayer = activeTextLayers.at(-1);
        endContainer = endTextLayer;
        endOffset = endTextLayer.childNodes.length;
      }

      if (endContainer.nodeType === Node.ELEMENT_NODE) {
        if (endContainer.classList.contains("endOfContent")) {
          const previousNode = endContainer.previousSibling;
          if (!previousNode) {
            continue;
          }
          endContainer = previousNode;
          endOffset =
            previousNode.nodeType === Node.TEXT_NODE
              ? previousNode.textContent.length
              : previousNode.childNodes.length;
        } else if (
          endContainer.classList.contains("textLayer") &&
          endContainer.childNodes.length === endOffset
        ) {
          const normalizedEnd = normalizeEdgeBoundary(
            endContainer,
            endOffset,
            endTextLayer
          );
          if (!normalizedEnd) {
            continue;
          }
          endContainer = normalizedEnd.container;
          endOffset = normalizedEnd.offset;
        }
      }

      if (startContainer.nodeType === Node.ELEMENT_NODE) {
        const normalizedStart = normalizeEdgeBoundary(
          startContainer,
          startOffset,
          startTextLayer
        );
        if (!normalizedStart) {
          continue;
        }
        startContainer = normalizedStart.container;
        startOffset = normalizedStart.offset;
      }

      for (const textLayer of activeTextLayers) {
        const firstNode = textLayer.firstChild;
        if (!firstNode) {
          continue;
        }
        const subRange = document.createRange();
        if (textLayer === startTextLayer) {
          subRange.setStart(startContainer, startOffset);
        } else {
          subRange.setStartBefore(firstNode);
        }

        if (textLayer === endTextLayer) {
          subRange.setEnd(endContainer, endOffset);
        } else {
          const lastNode = textLayer.lastChild;
          if (!lastNode) {
            continue;
          }
          if (
            lastNode.nodeType === Node.ELEMENT_NODE &&
            lastNode.classList.contains("endOfContent")
          ) {
            const lastTextNode = lastNode.previousSibling;
            if (!lastTextNode) {
              continue;
            }
            subRange.setEndAfter(lastTextNode);
          } else {
            subRange.setEndAfter(lastNode);
          }
        }

        if (!subRange.collapsed) {
          rangesByLayer.getOrInsertComputed(textLayer, makeArr).push(subRange);
        }
      }
    }

    for (const drawLayer of this.#selections) {
      if (!rangesByLayer.has(drawLayer.#textLayer)) {
        drawLayer.#clearSelection();
      }
    }

    for (const [textLayer, ranges] of rangesByLayer) {
      const drawLayer = this.#textLayers.get(textLayer);
      if (!drawLayer || !drawLayer.#parent) {
        continue;
      }

      const clientRect = textLayer.getBoundingClientRect();
      const boxes = [];
      for (const range of ranges) {
        for (const rect of range.getClientRects()) {
          if (
            rect.width === 0 ||
            rect.height === 0 ||
            // The entire page is selected.
            (rect.width === clientRect.width &&
              rect.height === clientRect.height)
          ) {
            continue;
          }
          boxes.push(getRelativeRect(rect, clientRect));
        }
      }
      if (boxes.length === 0) {
        continue;
      }
      let overlay = drawLayer.#selection;
      if (!overlay) {
        const clipPathId = `clip_selection_${DrawLayer.#selectionId++}`;

        const div = document.createElement("div");
        div.className = "selection";
        div.style.clipPath = `url(#${clipPathId})`;
        div.ariaHidden = true;

        const svg = DrawLayer._svgFactory.create(
          1,
          1,
          /* skipDimensions = */ true
        );
        svg.setAttribute("width", "100%");
        svg.setAttribute("height", "100%");

        const clipPath = DrawLayer._svgFactory.createElement("clipPath");
        clipPath.setAttribute("id", clipPathId);
        clipPath.setAttribute("clipPathUnits", "objectBoundingBox");

        const path = DrawLayer._svgFactory.createElement("path");

        clipPath.append(path);
        svg.append(clipPath);
        div.append(svg);

        // Filtered copies of the page canvases, so that changing the clip path
        // only repaints the selection (bug 2051662).
        const filter =
          drawLayer.#filterFactory?.getSelectionFilter(drawLayer.#pageColors) ??
          "none";
        const copies = filter === "none" ? null : new Map();
        // Until the observer reports it, guess the visibility from the window.
        const { top, right, bottom, left } = clientRect;
        const visible =
          bottom > 0 &&
          right > 0 &&
          top < window.innerHeight &&
          left < window.innerWidth;

        overlay = drawLayer.#selection = {
          div,
          path,
          boxes,
          filter,
          copies,
          visible,
        };
        this.#selections.add(drawLayer);
        if (copies) {
          this.#selectionObserver ||= new IntersectionObserver(
            this.#onSelectionVisibility.bind(this)
          );
          this.#selectionObserver.observe(div);
        }
        drawLayer.refreshSelection();
      } else {
        overlay.boxes = boxes;
        drawLayer.#filterSelectedTiles();
      }

      overlay.path.setAttribute(
        "d",
        boxes
          .map(
            ({ x, y, width, height }) =>
              `M${x} ${y} h${width} v${height} h-${width} Z`
          )
          .join(" ")
      );
    }
  }

  /**
   * Sync the selection overlay with the page canvases.
   * @param {HTMLCanvasElement | null} [updatedCanvas]
   *   Canvas whose pixels have changed.
   */
  refreshSelection(updatedCanvas = null) {
    const selection = this.#selection;
    if (!selection) {
      return;
    }
    const parent = this.#parent;
    const { div, copies: oldCopies } = selection;
    if (div.parentNode !== parent) {
      // Keep the selection above the page canvases and below the drawings.
      parent.insertBefore(div, parent.querySelector(":scope > :not(canvas)"));
    }
    if (!oldCopies) {
      return;
    }

    const copies = (selection.copies = new Map());
    if (selection.visible) {
      const parentRect = parent.getBoundingClientRect();
      for (const source of parent.querySelectorAll(":scope > canvas")) {
        const { width, height } = source;
        let copy = oldCopies.get(source);
        if (copy?.canvas.width === width && copy.canvas.height === height) {
          oldCopies.delete(source);
          if (source === updatedCanvas) {
            copy.drawn = null;
          }
        } else {
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          copy = { canvas, drawn: null };
        }
        copy.area =
          getComputedStyle(source).transform === "none"
            ? getRelativeRect(source.getBoundingClientRect(), parentRect)
            : null;
        copies.set(source, copy);

        const { canvas } = copy;
        canvas.className = source.className;
        canvas.style.cssText = source.style.cssText;
        div.append(canvas);
      }
    }
    DrawLayer.#releaseCopies(oldCopies);
    div.style.backgroundColor = copies.size ? "transparent" : "";
    this.#filterSelectedTiles();
  }

  /**
   * Filter the tiles under the selection, so that the cost depends on the
   * selected area rather than on the canvas size.
   */
  #filterSelectedTiles() {
    const { boxes, copies, filter } = this.#selection;
    for (const [source, copy] of copies ?? []) {
      const { canvas, area } = copy;
      const { width, height } = canvas;
      const columns = Math.ceil(width / SELECTION_TILE_SIZE);
      const rows = Math.ceil(height / SELECTION_TILE_SIZE);
      const drawn = (copy.drawn ??= new Uint8Array(columns * rows));
      // Add a pixel for the antialiased edges of the clip path, and filter the
      // whole canvas when its area is unknown.
      const rects = area
        ? boxes.map(({ x, y, width: w, height: h }) => [
            ((x - area.x) * width) / area.width - 1,
            ((y - area.y) * height) / area.height - 1,
            ((x + w - area.x) * width) / area.width + 1,
            ((y + h - area.y) * height) / area.height + 1,
          ])
        : [[0, 0, width, height]];

      let ctx = null;
      for (const [x0, y0, x1, y1] of rects) {
        const tx0 = Math.max(0, Math.floor(x0 / SELECTION_TILE_SIZE));
        const ty0 = Math.max(0, Math.floor(y0 / SELECTION_TILE_SIZE));
        const tx1 = Math.min(columns - 1, Math.floor(x1 / SELECTION_TILE_SIZE));
        const ty1 = Math.min(rows - 1, Math.floor(y1 / SELECTION_TILE_SIZE));
        for (let ty = ty0; ty <= ty1; ty++) {
          for (let tx = tx0; tx <= tx1; tx++) {
            const index = ty * columns + tx;
            if (drawn[index]) {
              continue;
            }
            drawn[index] = 1;
            if (!ctx) {
              ctx = canvas.getContext("2d");
              ctx.filter = filter;
            }
            const x = tx * SELECTION_TILE_SIZE;
            const y = ty * SELECTION_TILE_SIZE;
            const w = Math.min(SELECTION_TILE_SIZE, width - x);
            const h = Math.min(SELECTION_TILE_SIZE, height - y);
            ctx.clearRect(x, y, w, h);
            ctx.drawImage(source, x, y, w, h, x, y, w, h);
          }
        }
      }
    }
  }

  static get _svgFactory() {
    return shadow(this, "_svgFactory", new DOMSVGFactory());
  }

  static #setBox(element, [x, y, width, height]) {
    const { style } = element;
    style.top = `${100 * y}%`;
    style.left = `${100 * x}%`;
    style.width = `${100 * width}%`;
    style.height = `${100 * height}%`;
  }

  #createSVG() {
    const svg = DrawLayer._svgFactory.create(1, 1, /* skipDimensions = */ true);
    this.#parent.append(svg);
    svg.setAttribute("aria-hidden", "true");

    return svg;
  }

  #createClipPath(defs, pathId) {
    const clipPath = DrawLayer._svgFactory.createElement("clipPath");
    defs.append(clipPath);
    const clipPathId = `clip_${pathId}`;
    clipPath.setAttribute("id", clipPathId);
    clipPath.setAttribute("clipPathUnits", "objectBoundingBox");
    const clipPathUse = DrawLayer._svgFactory.createElement("use");
    clipPath.append(clipPathUse);
    clipPathUse.setAttribute("href", `#${pathId}`);
    clipPathUse.classList.add("clip");

    return clipPathId;
  }

  #updateProperties(element, properties) {
    for (const [key, value] of Object.entries(properties)) {
      if (value === null) {
        element.removeAttribute(key);
      } else {
        element.setAttribute(key, value);
      }
    }
  }

  draw(properties, isPathUpdatable = false, hasClip = false) {
    const id = DrawLayer.#id++;
    const root = this.#createSVG();

    const defs = DrawLayer._svgFactory.createElement("defs");
    root.append(defs);
    const path = DrawLayer._svgFactory.createElement("path");
    defs.append(path);
    const pathId = `path_${id}`;
    path.setAttribute("id", pathId);
    path.setAttribute("vector-effect", "non-scaling-stroke");

    if (isPathUpdatable) {
      this.#toUpdate.set(id, path);
    }

    // Create the clipping path for the editor div.
    const clipPathId = hasClip ? this.#createClipPath(defs, pathId) : null;

    const use = DrawLayer._svgFactory.createElement("use");
    root.append(use);
    use.setAttribute("href", `#${pathId}`);
    this.updateProperties(root, properties);

    this.#mapping.set(id, root);

    return { id, clipPathId: `url(#${clipPathId})` };
  }

  drawOutline(properties, mustRemoveSelfIntersections) {
    // We cannot draw the outline directly in the SVG for highlights because
    // it composes with its parent with mix-blend-mode: multiply.
    // But the outline has a different mix-blend-mode, so we need to draw it in
    // its own SVG.
    const id = DrawLayer.#id++;
    const root = this.#createSVG();
    const defs = DrawLayer._svgFactory.createElement("defs");
    root.append(defs);
    const path = DrawLayer._svgFactory.createElement("path");
    defs.append(path);
    const pathId = `path_${id}`;
    path.setAttribute("id", pathId);
    path.setAttribute("vector-effect", "non-scaling-stroke");

    let maskId;
    if (mustRemoveSelfIntersections) {
      const mask = DrawLayer._svgFactory.createElement("mask");
      defs.append(mask);
      maskId = `mask_${id}`;
      mask.setAttribute("id", maskId);
      mask.setAttribute("maskUnits", "objectBoundingBox");
      const rect = DrawLayer._svgFactory.createElement("rect");
      mask.append(rect);
      rect.setAttribute("width", "1");
      rect.setAttribute("height", "1");
      rect.setAttribute("fill", "white");
      const use = DrawLayer._svgFactory.createElement("use");
      mask.append(use);
      use.setAttribute("href", `#${pathId}`);
      use.setAttribute("stroke", "none");
      use.setAttribute("fill", "black");
      use.setAttribute("fill-rule", "nonzero");
      use.classList.add("mask");
    }

    const use1 = DrawLayer._svgFactory.createElement("use");
    root.append(use1);
    use1.setAttribute("href", `#${pathId}`);
    if (maskId) {
      use1.setAttribute("mask", `url(#${maskId})`);
    }
    const use2 = use1.cloneNode();
    root.append(use2);
    use1.classList.add("mainOutline");
    use2.classList.add("secondaryOutline");

    this.updateProperties(root, properties);

    this.#mapping.set(id, root);

    return id;
  }

  finalizeDraw(id, properties) {
    this.#toUpdate.delete(id);
    this.updateProperties(id, properties);
  }

  updateProperties(elementOrId, properties) {
    if (!properties) {
      return;
    }
    const { root, bbox, rootClass, path } = properties;
    const element =
      typeof elementOrId === "number"
        ? this.#mapping.get(elementOrId)
        : elementOrId;
    if (!element) {
      return;
    }
    if (root) {
      this.#updateProperties(element, root);
    }
    if (bbox) {
      DrawLayer.#setBox(element, bbox);
    }
    if (rootClass) {
      const { classList } = element;
      for (const [className, value] of Object.entries(rootClass)) {
        classList.toggle(className, value);
      }
    }
    if (path) {
      const defs = element.firstElementChild;
      const pathElement = defs.firstElementChild;
      this.#updateProperties(pathElement, path);
    }
  }

  updateParent(id, layer) {
    if (layer === this) {
      return;
    }
    const root = this.#mapping.get(id);
    if (!root) {
      return;
    }
    layer.#parent.append(root);
    this.#mapping.delete(id);
    layer.#mapping.set(id, root);
  }

  remove(id) {
    this.#toUpdate.delete(id);
    if (this.#parent === null) {
      return;
    }
    getAndDelete(this.#mapping, id).remove();
  }

  destroy() {
    this.#parent = null;
    for (const root of this.#mapping.values()) {
      root.remove();
    }
    this.#mapping.clear();
    this.#toUpdate.clear();
    this.#textLayerObserver?.disconnect();
    this.#textLayerObserver = null;
    if (this.#textLayer) {
      if (DrawLayer.#textLayers.get(this.#textLayer) === this) {
        this.#clearSelection();
        DrawLayer.#textLayers.delete(this.#textLayer);
        if (DrawLayer.#textLayers.size === 0) {
          DrawLayer.#selectionChangeAC?.abort();
          DrawLayer.#selectionChangeAC = null;
          DrawLayer.#selectionObserver?.disconnect();
          DrawLayer.#selectionObserver = null;
          DrawLayer.#isSelecting = false;
        }
      }
      this.#textLayer = null;
    }
  }
}

export { DrawLayer };
