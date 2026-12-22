/* Copyright 2015 Mozilla Foundation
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
/** @typedef {import("./api").TextContent} TextContent */
/** @typedef {import("./api").TextStyle} TextStyle */
/** @typedef {import("./text_layer_images").TextLayerImages} TextLayerImages */

import {
  AbortException,
  createPromiseCapability,
  FeatureTest,
  makeMap,
  noopFn,
  shadow,
  Util,
  warn,
} from "../shared/util.js";
import { FontLoader } from "./font_loader.js";
import { OutputScale } from "./output_scale.js";
import { setLayerDimensions } from "./dom_utils.js";
import { yieldToEventLoop } from "./display_utils.js";

/**
 * @typedef {object} TextLayerParameters
 * @property {ReadableStream | TextContent} textContentSource - Text content to
 *   render, i.e. the value returned by the page's `streamTextContent` or
 *   `getTextContent` method. Pass `{ includeTextLayerFonts: true }` to them
 *   for the text to match the PDF glyphs.
 * @property {HTMLElement} container - The DOM node that will contain the text
 *   runs.
 * @property {PageViewport} viewport - The target viewport to properly layout
 *   the text runs.
 * @property {TextLayerImages} [images] - An optional TextLayerImages instance
 *  that handles right clicking on images.
 */

/**
 * @typedef {object} TextLayerUpdateParameters
 * @property {PageViewport} viewport - The target viewport to properly layout
 *   the text runs.
 */

const MAX_TEXT_DIVS_TO_RENDER = 100000;
// The time spent processing the text items before yielding to the event loop.
const PROCESSING_TIME = 15; // ms
// The number of text items processed before checking the processing time.
const PROCESSING_STEPS = 10;
const DEFAULT_FONT_SIZE = 30;
const SPACING_PROPERTIES = ["letterSpacing", "wordSpacing"];

// Used in the `#appendText` method.
const TX = new Float32Array(6);

class TextLayer {
  #capability = createPromiseCapability();

  #container = null;

  #ctx = null;

  #disableProcessItems = false;

  #fontInspectorEnabled = !!globalThis.FontInspector?.enabled;

  #fonts = new Map();

  #imagesHandler = null;

  #lang = null;

  #lastTextDiv = null;

  #hasTextLayerFonts = false;

  #markedContent = [];

  #ownerDocument;

  #pageHeight = 0;

  #pageWidth = 0;

  #pixelRatio = OutputScale.pixelRatio;

  #reader = null;

  #rotation = 0;

  #scale = 0;

  #styleCache = Object.create(null);

  #textContentItemsStr = [];

  #textContentSource = null;

  #textDivs = [];

  #transform = null;

  static #canvasContexts = new Map();

  static #canvasCtxFonts = new WeakMap();

  // Text layers in the same document share fonts by name.
  static #fontCache = new WeakMap();

  static #minFontSize = null;

  static #pendingTextLayers = new Set();

  /**
   * @param {TextLayerParameters} options
   */
  constructor({ textContentSource, images, container, viewport }) {
    if (textContentSource instanceof ReadableStream) {
      this.#textContentSource = textContentSource;
    } else if (
      (typeof PDFJSDev === "undefined" || PDFJSDev.test("GENERIC")) &&
      typeof textContentSource === "object"
    ) {
      this.#textContentSource = new ReadableStream({
        start(controller) {
          controller.enqueue(textContentSource);
          controller.close();
        },
      });
    } else {
      throw new Error('No "textContentSource" parameter specified.');
    }
    this.#container = container;
    this.#ownerDocument = container.ownerDocument || globalThis.document;

    this.#imagesHandler = images;

    this.#scale = viewport.scale * viewport.userUnit;
    this.#rotation = viewport.rotation;
    const { pageWidth, pageHeight, pageX, pageY } = viewport.rawDims;
    this.#transform = new Float32Array([
      1,
      0,
      0,
      -1,
      -pageX,
      pageY + pageHeight,
    ]);
    this.#pageWidth = pageWidth;
    this.#pageHeight = pageHeight;

    TextLayer.#ensureMinFontSizeComputed();

    setLayerDimensions(container, viewport);

    // Always clean-up the temporary canvas once rendering is no longer pending.
    this.#capability.promise
      .finally(() => {
        TextLayer.#pendingTextLayers.delete(this);
        this.#ctx = null;
        this.#styleCache = null;
      })
      .catch(noopFn);

    if (typeof PDFJSDev === "undefined" || PDFJSDev.test("TESTING")) {
      // For testing purposes.
      Object.defineProperty(this, "pageWidth", {
        get() {
          return this.#pageWidth;
        },
      });
      Object.defineProperty(this, "pageHeight", {
        get() {
          return this.#pageHeight;
        },
      });
    }
  }

  static get fontFamilyMap() {
    const { isWindows, isFirefox } = FeatureTest.platform;
    return shadow(
      this,
      "fontFamilyMap",
      new Map([
        [
          "sans-serif",
          `${isWindows && isFirefox ? "Calibri, " : ""}sans-serif`,
        ],
        [
          "monospace",
          `${isWindows && isFirefox ? "Lucida Console, " : ""}monospace`,
        ],
      ])
    );
  }

  /**
   * Render the textLayer.
   * @returns {Promise}
   */
  async render() {
    if (this.#imagesHandler) {
      this.#container.append(this.#imagesHandler.render());
    }

    this.#reader = this.#textContentSource.getReader();
    TextLayer.#pendingTextLayers.add(this);

    try {
      while (this.#reader) {
        const { value, done } = await this.#reader.read();
        if (!this.#reader) {
          break; // Cancelled.
        }
        if (done) {
          // Rendering can stop in the middle of a marked-content sequence
          // when the text div limit is reached.
          while (this.#markedContent.length) {
            this.#endMarkedContent();
          }
          this.#capability.resolve();
          break;
        }
        this.#lang ??= value.lang;
        Object.assign(this.#styleCache, value.styles);
        const fontsPromise = this.#loadFonts(value.styles);
        if (fontsPromise) {
          // Cancellation should also interrupt the wait for fonts.
          await Promise.race([fontsPromise, this.#capability.promise]);
          if (!this.#reader) {
            break;
          }
          if (
            !this.#hasTextLayerFonts &&
            this.#fonts
              .values()
              .some(({ fontFace }) => fontFace.status === "loaded")
          ) {
            this.#hasTextLayerFonts = true;
            this.#container.classList.add("textLayerFonts");
          }
        }
        await this.#processItems(value.items);
      }
    } catch (reason) {
      this.#capability.reject(reason);
    }

    return this.#capability.promise;
  }

  /**
   * Update a previously rendered textLayer, if necessary.
   * @param {TextLayerUpdateParameters} options
   * @returns {undefined}
   */
  update({ viewport }) {
    const rotation = viewport.rotation;

    if (rotation !== this.#rotation) {
      this.#rotation = rotation;
      setLayerDimensions(this.#container, { rotation });
    }
    this.#scale = viewport.scale * viewport.userUnit;
    this.#pixelRatio = OutputScale.pixelRatio;
  }

  /**
   * Cancel rendering of the textLayer, and release its fonts.
   * @returns {undefined}
   */
  cancel() {
    const abortEx = new AbortException("TextLayer task cancelled.");

    this.#reader?.cancel(abortEx).catch(noopFn);
    this.#reader = null;

    this.#capability.reject(abortEx);

    const fontSet = this.#ownerDocument.fonts;
    const fontCache = TextLayer.#fontCache.get(fontSet);
    for (const [name, font] of this.#fonts) {
      if (--font.count === 0) {
        fontSet.delete(font.fontFace);
        fontCache.delete(name);
      }
    }
    this.#fonts.clear();
    this.#container.classList.remove("textLayerFonts");
  }

  /**
   * @param {Record<string, TextStyle>} styles
   * @returns {Promise|null} Resolved when the fonts are loaded, or failed to.
   */
  #loadFonts(styles) {
    const fontSet = this.#ownerDocument.fonts;
    if (!fontSet || typeof FontFace === "undefined") {
      return null;
    }
    const promises = [];
    let fontCache;
    for (const { textLayerFont } of Object.values(styles)) {
      if (!textLayerFont || this.#fonts.has(textLayerFont.name)) {
        continue;
      }
      fontCache ??= TextLayer.#fontCache.getOrInsertComputed(fontSet, makeMap);
      const { name, data } = textLayerFont;
      const font = fontCache.getOrInsertComputed(name, () => {
        const fontFace = new FontFace(name, data);
        return {
          fontFace,
          count: 0,
          promise: FontLoader.loadBinaryFontFace(fontSet, fontFace).catch(
            reason => {
              warn(`Cannot load the text layer font "${name}": "${reason}".`);
            }
          ),
        };
      });
      this.#fonts.set(name, font);
      font.count++;
      promises.push(font.promise);
    }
    return promises.length ? Promise.all(promises) : null;
  }

  /**
   * @type {Array<HTMLElement>} HTML elements that correspond to the text items
   *   of the textContent input.
   *   This is output and will initially be set to an empty array.
   */
  get textDivs() {
    return this.#textDivs;
  }

  /**
   * @type {Array<string>} Strings for the text items of the textContent input,
   *   excluding the line breaks added for hasEOL.
   *   This is output and will initially be set to an empty array
   */
  get textContentItemsStr() {
    return this.#textContentItemsStr;
  }

  async #processItems(items) {
    if (this.#disableProcessItems) {
      return;
    }
    let endTime = Date.now() + PROCESSING_TIME;
    let steps = 0;
    for (const item of items) {
      if (++steps > PROCESSING_STEPS) {
        steps = 0;
        if (Date.now() > endTime) {
          await yieldToEventLoop();
          if (!this.#reader) {
            return; // Cancelled.
          }
          endTime = Date.now() + PROCESSING_TIME;
        }
      }
      // No point in rendering many divs as it would make the browser
      // unusable even after the divs are rendered.
      if (this.#textDivs.length > MAX_TEXT_DIVS_TO_RENDER) {
        warn("Ignoring additional textDivs for performance reasons.");

        this.#disableProcessItems = true; // Avoid multiple warnings for one page.
        return;
      }

      if (item.str !== undefined) {
        this.#appendText(item);
      } else if (item.type === "endMarkedContent") {
        this.#endMarkedContent();
      } else {
        this.#markedContent.push({
          id: item.id,
          isArtifact: item.tag === "Artifact",
          first: null,
          wrapper: null,
        });
      }
    }
  }

  #appendElement(element) {
    const parent = this.#markedContent.at(-1);
    if (!parent) {
      this.#container.append(element);
    } else if (!parent.first) {
      // A single run may be able to carry the MCID itself.
      parent.first = element;
    } else {
      parent.wrapper ??= this.#createMarkedContent(parent.first);
      parent.wrapper.append(element);
    }
  }

  #createMarkedContent(first) {
    const span = this.#ownerDocument.createElement("span");
    span.className = "markedContent";
    if (first) {
      span.append(first);
    }
    return span;
  }

  #endMarkedContent() {
    const { id, isArtifact, first, wrapper } = this.#markedContent.pop();
    // An empty MCID can still refer to an image in the structure tree.
    if (!id && isArtifact && !first) {
      return;
    }
    const canReuse = id && first && !first.id;
    const span =
      wrapper ?? (canReuse ? first : this.#createMarkedContent(first));
    if (id) {
      span.id = id;
    }
    if (isArtifact) {
      span.ariaHidden = "true";
    }
    this.#appendElement(span);
  }

  #appendText(geom) {
    const textDiv = this.#ownerDocument.createElement("span");
    this.#textDivs.push(textDiv);

    const { str: extractedText, fontName } = geom;
    const style = this.#styleCache[fontName];
    const { textLayerFont, vertical } = style;
    let fontFamily,
      ascent,
      advanceScale = 1;
    const hasTextLayerFont =
      textLayerFont &&
      this.#fonts.get(textLayerFont.name)?.fontFace.status === "loaded";
    if (hasTextLayerFont) {
      fontFamily = textLayerFont.name;
      ascent = textLayerFont.ascent;
      advanceScale = textLayerFont.advanceScale;
    } else {
      fontFamily =
        (this.#fontInspectorEnabled && style.fontSubstitution) ||
        style.fontFamily;
      // Workaround for bug 1922063.
      fontFamily = TextLayer.fontFamilyMap.get(fontFamily) || fontFamily;
    }
    Util.transform(this.#transform, geom.transform, TX);
    const baselineLength = Math.hypot(TX[0], TX[1]);
    // The vertical spans are columns of sideways glyphs, which use the
    // horizontal metrics of the generated font, i.e. the PDF advances.
    const nativeColumn = vertical && hasTextLayerFont && baselineLength > 0;
    const useGlyphSpacing =
      (vertical ? nativeColumn : hasTextLayerFont) &&
      geom.letterSpacing !== undefined;
    const fontHeight = nativeColumn ? baselineLength : Math.hypot(TX[2], TX[3]);
    const baselineX = baselineLength ? TX[0] / baselineLength : 1;
    const baselineY = baselineLength ? TX[1] / baselineLength : 0;
    const rotate = vertical && !nativeColumn;
    const a = rotate ? -baselineY : baselineX;
    const b = rotate ? baselineX : baselineY;
    let c = -b,
      d = a;
    // Horizontal spans use the second axis when it gives a non-mirrored basis.
    if (nativeColumn || (!vertical && TX[0] * TX[3] < TX[1] * TX[2])) {
      c = -TX[2] / fontHeight;
      d = -TX[3] / fontHeight;
    }

    const fontAscent =
      fontHeight *
      (ascent ?? TextLayer.#getAscent(fontFamily, style, this.#getCtx()));

    const left = TX[4] - fontAscent * (nativeColumn ? a : c);
    const top = TX[5] - fontAscent * (nativeColumn ? b : d);

    const divStyle = textDiv.style;
    // Percentages align span origins with the rounded canvas box.
    divStyle.left = `${((100 * left) / this.#pageWidth).toFixed(3)}%`;
    divStyle.top = `${((100 * top) / this.#pageHeight).toFixed(3)}%`;
    // Keep the relative precision of small fitted spans.
    const fontSize =
      useGlyphSpacing || nativeColumn
        ? Number(fontHeight.toPrecision(5))
        : Math.round(fontHeight * 100) / 100;
    // Increase the CSS font size to compensate for the browser minimum and
    // undo the multiplier in the span transform.
    const fontSizeScale = TextLayer.#minFontSize;
    divStyle.fontSize = `${fontSize * fontSizeScale}px`;
    divStyle.fontFamily = fontFamily;
    if (hasTextLayerFont && geom.textLayerLigature) {
      divStyle.fontFeatureSettings = `"${geom.textLayerLigature}"`;
    }
    if (useGlyphSpacing) {
      // Round in page units before compensating for the font advance scale.
      const spacingScale = fontSizeScale / (1000 * advanceScale);
      for (const property of SPACING_PROPERTIES) {
        const spacing = Math.round((geom[property] ?? 0) * fontSize * 1000);
        if (spacing) {
          divStyle[property] = `${spacing * spacingScale}px`;
        }
      }
    }

    // Keeps screen readers from pausing on every new text span.
    textDiv.setAttribute("role", "presentation");

    // Each substituted space is one code unit, so find offsets still match
    // the extracted text.
    const str = useGlyphSpacing
      ? (geom.textLayerStr ?? extractedText)
      : extractedText;
    this.#textContentItemsStr.push(str);
    textDiv.textContent = str;
    if (nativeColumn) {
      textDiv.setAttribute("data-vertical", "");
    }
    textDiv.dir = nativeColumn ? "ltr" : geom.dir;

    // `fontName` is only used by the FontInspector, and we only use `dataset`
    // here to make the font name available in the debugger.
    if (this.#fontInspectorEnabled) {
      textDiv.dataset.fontName = style.fontSubstitutionLoadedName || fontName;
    }
    if (str) {
      // Different PDF glyphs can map to one character in the generated font
      // and share a single advance.
      // Also fit single non-space glyphs when horizontal and vertical scaling
      // differ significantly, to improve highlighting (see issue11713.pdf).
      let inlineScale = 1;
      if (useGlyphSpacing) {
        if (fontHeight > 0) {
          inlineScale = (baselineLength / fontHeight) * advanceScale;
        }
      } else if (
        nativeColumn ||
        str.length > 1 ||
        (str === " "
          ? advanceScale !== 1
          : hasTextLayerFont ||
            Math.max(baselineLength, fontHeight) >
              1.5 * Math.min(baselineLength, fontHeight))
      ) {
        const axisScale = nativeColumn ? Math.hypot(c, d) : 1;
        if (axisScale) {
          // Measure the target in the span's own coordinate system.
          const extent = vertical ? geom.height : geom.width;
          inlineScale = this.#getWidthScale(
            str,
            fontFamily,
            fontSize,
            extent / axisScale,
            hasTextLayerFont ? (geom.textLayerAdvance ?? 0) / advanceScale : 0
          );
        }
      }
      if (
        a !== 1 ||
        b !== 0 ||
        c !== 0 ||
        d !== 1 ||
        inlineScale !== 1 ||
        fontSizeScale !== 1
      ) {
        const inline = inlineScale / fontSizeScale;
        const block = 1 / fontSizeScale;
        const sx = nativeColumn ? block : inline;
        const sy = nativeColumn ? inline : block;
        divStyle.transform = `matrix(${a * sx},${b * sx},${c * sy},${d * sy},0,0)`;
      }
      this.#appendElement(textDiv);
      this.#lastTextDiv = textDiv;
    }
    if (geom.hasEOL) {
      // Empty items aren't rendered, hence the line break ends the last text.
      this.#lastTextDiv?.firstChild.appendData("\n");
    }
  }

  #getWidthScale(text, fontFamily, fontSize, targetWidth, fontAdvance) {
    if (targetWidth === 0) {
      return fontAdvance > 0 ? 0 : 1;
    }
    if (fontSize === 0) {
      return 1;
    }

    let width = fontAdvance * fontSize;
    if (!width) {
      // Firefox quantizes canvas font sizes in CSS pixels.
      const measuredSize =
        TextLayer.#quantizeFontSize(fontSize * this.#scale) * this.#pixelRatio;
      const ctx = this.#getCtx();
      // Text layers sharing this canvas can use different kerning modes.
      const kerning = this.#hasTextLayerFonts ? "normal" : "auto";
      if (ctx.fontKerning !== kerning) {
        ctx.fontKerning = kerning;
      }
      TextLayer.#ensureCtxFont(ctx, measuredSize, fontFamily);
      width = (ctx.measureText(text).width * fontSize) / measuredSize;
    }

    // The endpoint tolerance is an absolute distance in page units.
    return width > 0 && Math.abs(targetWidth - width) > 0.01
      ? targetWidth / width
      : 1;
  }

  /**
   * Clean-up global textLayer data.
   * @returns {undefined}
   */
  static cleanup() {
    if (this.#pendingTextLayers.size > 0) {
      return;
    }
    for (const contexts of this.#canvasContexts.values()) {
      for (const { canvas } of contexts.values()) {
        canvas.remove();
      }
    }
    this.#canvasContexts.clear();
  }

  #getCtx() {
    if (this.#ctx) {
      return this.#ctx;
    }
    const ownerDocument = this.#ownerDocument;
    const lang = this.#lang || "";
    const contexts = TextLayer.#canvasContexts.getOrInsertComputed(
      ownerDocument,
      makeMap
    );
    let ctx = contexts.get(lang);
    if (!ctx) {
      // We don't use an OffscreenCanvas here because we use serif/sans serif
      // fonts with it and they depends on the locale.
      // In Firefox, the <html> element get a lang attribute that depends on
      // what Fluent returns for the locale and the OffscreenCanvas uses
      // the OS locale.
      // Those two locales can be different and consequently the used fonts will
      // be different (see bug 1869001).
      // Ideally, we should use in the text layer the fonts we've in the pdf (or
      // their replacements when they aren't embedded) and then we can use an
      // OffscreenCanvas.
      const canvas = ownerDocument.createElement("canvas");
      canvas.style.cssText =
        "position:absolute;top:0;left:0;width:0;height:0;display:none;" +
        "letter-spacing:normal;word-spacing:normal";
      canvas.lang = lang;
      ownerDocument.body.append(canvas);
      ctx = canvas.getContext("2d", {
        alpha: false,
        willReadFrequently: true,
      });
      contexts.set(lang, ctx);

      // Also, initialize state for the `#ensureCtxFont` method.
      // Resizing the canvas resets ctx.font but leaves this cache stale.
      TextLayer.#canvasCtxFonts.set(ctx, {
        size: 0,
        family: "",
        ascents: new Map(),
      });
    }
    return (this.#ctx = ctx);
  }

  // Match Firefox's 7-bit `QuantizeFontSize` implementation:
  // https://searchfox.org/firefox-main/rev/04b29f9c2d2dbf5639c3f45ea812bb4c21dc81c6/dom/canvas/CanvasRenderingContext2D.cpp#4205-4215
  static #quantizeFontSize(size) {
    size = Math.fround(size);
    const d = Math.fround(size * ((1 << 17) + 1));
    return Math.fround(d - Math.fround(d - size));
  }

  static #ensureCtxFont(ctx, size, family) {
    const cached = this.#canvasCtxFonts.get(ctx);
    if (size === cached.size && family === cached.family) {
      return; // The font is already set.
    }
    ctx.font = `${size}px ${family}`;
    cached.size = size;
    cached.family = family;
  }

  /**
   * Compute the minimum font size enforced by the browser.
   */
  static #ensureMinFontSizeComputed() {
    if (this.#minFontSize !== null) {
      return;
    }
    const div = document.createElement("div");
    div.style.opacity = 0;
    div.style.lineHeight = 1;
    div.style.fontSize = "1px";
    div.style.position = "absolute";
    div.textContent = "X";
    document.body.append(div);
    // In `display:block` elements contain a single line of text,
    // the height matches the line height (which, when set to 1,
    // matches the actual font size).
    this.#minFontSize = div.getBoundingClientRect().height;
    div.remove();
  }

  static #getAscent(fontFamily, style, ctx) {
    const { ascents } = this.#canvasCtxFonts.get(ctx);
    const cachedAscent = ascents.get(fontFamily);
    if (cachedAscent) {
      return cachedAscent;
    }
    this.#ensureCtxFont(ctx, DEFAULT_FONT_SIZE, fontFamily);
    const metrics = ctx.measureText("");

    const ascent = metrics.fontBoundingBoxAscent;
    const descent = Math.abs(metrics.fontBoundingBoxDescent);

    let ratio = 0.8; // DEFAULT_FONT_ASCENT

    if (ascent) {
      ratio = ascent / (ascent + descent);
    } else {
      if (
        (typeof PDFJSDev !== "undefined" && PDFJSDev.test("MOZCENTRAL")) ||
        FeatureTest.platform.isFirefox
      ) {
        warn(
          "Enable the `dom.textMetrics.fontBoundingBox.enabled` preference " +
            "in `about:config` to improve TextLayer rendering."
        );
      }
      if (style.ascent) {
        ratio = style.ascent;
      } else if (style.descent) {
        ratio = 1 + style.descent;
      }
    }

    ascents.set(fontFamily, ratio);
    return ratio;
  }
}

export { DEFAULT_FONT_SIZE, TextLayer };
