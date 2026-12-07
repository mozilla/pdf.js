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

import { AbortException, normalizeUnicode } from "../shared/util.js";
import {
  addLigature,
  getKerningKey,
  getTextAdvance,
  isZeroWidth,
  reserveFixedSpace,
  roundTextGap,
  TextLayerFonts,
} from "./text_layer_font.js";
import {
  bidi,
  getLogicalDirection,
  getVisualPositions,
  isLtrMarkBase,
  isRtlGlyph,
} from "./bidi.js";
import { stringToPDFString } from "./string_utils.js";

// Check printable ASCII before the larger Unicode set.
const SIMPLE_ASCII = /^[\x20-\x7e]+$/;
// Fit these scripts and script-independent characters using the generated
// font's advances. Emoji presentation and variation selectors can change the
// glyphs used by the browser.
const SIMPLE_TEXT =
  /^[[ \p{scx=Latin}\p{scx=Greek}\p{scx=Cyrillic}\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}[\p{scx=Common}&&[\p{L}\p{N}]]\p{Mn}\p{P}\p{S}]--[\p{Emoji_Presentation}\p{Variation_Selector}]]+$/v;
const SIMPLE_RTL_TEXT =
  /^[ \ufb50-\ufdff\ufe70-\ufefc\p{sc=Hebr}\p{Mn}\p{P}]+$/u;
const ARABIC_REGEXP = /\p{sc=Arabic}/u;
const MIN_SPACE_GAP = 30;
// Firefox rounds spacing below this size to zero at 100% zoom.
const MIN_CSS_SPACING = 1 / 160;
const MAX_GLYPH_OVERLAP = 200;
const MAX_INLINE_SPACE = 600; // thousandths of an em
const NON_SPACING_MARK = /^\p{Mn}+$/u;
// How far from the cursor a zero-advance letter can be drawn.
const MAX_ZERO_ADVANCE_SHIFT = 2000; // thousandths of an em
// In page units, how far the cursor can move back before the previous glyph's
// origin and stay in its run.
const POSITION_TOLERANCE = 0.75;
// The word space heuristics of the original text extraction: a gap narrower
// than 0.102 em is tracking, and a font space wider than 1/3 em is unreliable.
const MIN_SPACE_THRESHOLD = 102; // thousandths of an em
const MAX_SPACE_WIDTH = 333; // thousandths of an em
// For Type 3 fonts, a fraction of the narrower adjacent glyph.
const TYPE3_SPACE_FACTOR = 0.25;
// In page units, for the edges of adjacent items.
const EDGE_TOLERANCE = 1e-3;

// Offsets and advances along the baseline are in thousandths of an em.
function transformAt(transform, offset, vertical) {
  const result = new Float32Array(transform);
  result[4] += ((vertical ? -transform[2] : transform[0]) * offset) / 1000;
  result[5] += ((vertical ? -transform[3] : transform[1]) * offset) / 1000;
  return result;
}

function makeItem(str, dir, transform, length, fontName) {
  const vertical = dir === "ttb";
  return {
    str,
    dir,
    transform,
    width: vertical ? Math.hypot(transform[0], transform[1]) : length,
    height: vertical ? length : Math.hypot(transform[2], transform[3]),
    fontName,
    hasEOL: false,
  };
}

function makeSpaceItem(transform, advance, length, fontName, dir) {
  return makeItem(
    " ",
    dir,
    transformAt(transform, advance, dir === "ttb"),
    Math.max(0, length),
    fontName
  );
}

function getSpaceThreshold(spaceWidth, leftAdvance, rightAdvance) {
  if (spaceWidth === null) {
    // Type 3 glyph widths can be far outside the usual range of an em.
    const left = Math.abs(leftAdvance);
    const right = Math.abs(rightAdvance);
    return (
      TYPE3_SPACE_FACTOR * (Math.min(left, right) || left || right) ||
      MIN_SPACE_THRESHOLD
    );
  }
  // Half of the font space, between 0.102 and 0.1665 em.
  return Math.max(
    MIN_SPACE_THRESHOLD,
    Math.min(spaceWidth || 0, MAX_SPACE_WIDTH) / 2
  );
}

// A TJ can cancel a negative Tc, so the glyphs still touch.
function isVisibleSpace(gap, charSpacing) {
  return charSpacing >= 0 || gap > MIN_SPACE_THRESHOLD;
}

function hasSameAxes(left, right) {
  return (
    left[0] === right[0] &&
    left[1] === right[1] &&
    left[2] === right[2] &&
    left[3] === right[3]
  );
}

function hasReflectedBaseline({ transform, vertical }) {
  const d = transform[3];
  return (
    !vertical && d > 0 && transform[0] * d - transform[1] * transform[2] < 0
  );
}

// Project the distance between two origins onto a shared horizontal baseline.
function getBaselineDistance(from, to, tolerance, length) {
  const a = from[0],
    b = from[1];
  const dot = a * to[0] + b * to[1];
  if (dot <= 0 || Math.abs(a * to[1] - b * to[0]) > 1e-6 * dot) {
    return NaN;
  }
  const dx = to[4] - from[4],
    dy = to[5] - from[5];
  length ??= Math.hypot(a, b);
  return Math.abs(a * dy - b * dx) <= length * tolerance
    ? (a * dx + b * dy) / length
    : NaN;
}

function createGlyph(
  unicode,
  isUnicodeVisual,
  offset,
  advance,
  charSpacing,
  space,
  trackingStart
) {
  return {
    unicode,
    isUnicodeVisual,
    offset,
    advance,
    charSpacing,
    space,
    trackingStart,
    // A single PDF glyph can map to several Unicode characters. Keep this
    // separate from marks later attached to the glyph for bidi and kerning.
    ligature:
      unicode.length > 2 ||
      (unicode.length === 2 && unicode.codePointAt(0) <= 0xffff),
  };
}

// Whether a glyph is on the baseline of a held zero-advance letter and, when
// it has an advance, starts before the letter and ends after it.
function isNearZeroAdvance(zero, fontName, transform, advance) {
  const t = zero.transform;
  if (zero.fontName !== fontName || !hasSameAxes(t, transform)) {
    return false;
  }
  const length = Math.hypot(t[0], t[1]);
  const along = getBaselineDistance(
    t,
    transform,
    Math.hypot(t[2], t[3]),
    length
  );
  const em = length / 1000;
  if (!advance) {
    return Math.abs(along) <= MAX_ZERO_ADVANCE_SHIFT * em;
  }
  // After a word space, moving back to draw the base identifies a mark
  // positioned over that base.
  const maxAlong =
    zero.isMark && zero.space ? -POSITION_TOLERANCE : POSITION_TOLERANCE;
  return along <= maxAlong && along + advance * em >= -POSITION_TOLERANCE;
}

function unmirrorTransform(transform, width) {
  const a = transform[0];
  const b = transform[1];
  // Move the origin along the baseline, then reverse the baseline direction.
  const scale = width / Math.hypot(a, b);
  transform[0] = -a;
  transform[1] = -b;
  transform[4] += a * scale;
  transform[5] += b * scale;
}

// The move across the baseline from the origin `from` to `to`, in page units,
// without the text rise change.
function getLineShift(from, fromRise, to, toRise, pa, pb, baselineLength) {
  const dx = to[4] - from[4] - (toRise[0] - fromRise[0]),
    dy = to[5] - from[5] - (toRise[1] - fromRise[1]);
  return (dy * pa - dx * pb) / baselineLength;
}

function createActualTextState() {
  return { emitted: false };
}

// The glyphs of a marked-content sequence with /ActualText are replaced by
// one glyph drawing the replacement text, which is already in logical order.
class ActualText {
  #first = null;

  #firstIsWhitespace = false;

  #positions;

  #start = 0;

  #end = 0;

  #state;

  constructor(text, level, collectCenters, state = null) {
    this.text = text;
    this.level = level;
    this.#state = state;
    this.#positions = collectCenters ? { chars: [...text], centers: [] } : null;
  }

  addGlyph(
    fontName,
    transform,
    rise,
    advance,
    charSpacing,
    spaceWidth,
    vertical,
    isWhitespace
  ) {
    const axis = vertical ? 2 : 0;
    const sign = vertical ? -1 : 1;
    const a = sign * transform[axis],
      b = sign * transform[axis + 1];
    if (
      (!a && !b) ||
      !Number.isFinite(a) ||
      !Number.isFinite(b) ||
      !Number.isFinite(advance)
    ) {
      return;
    }
    if (this.#positions?.centers) {
      const { chars, centers } = this.#positions;
      if (centers.length === 2 * chars.length) {
        this.#positions.centers = null;
      } else {
        // The middle of the glyph advance on its baseline, in page space.
        const middle = advance / 2000;
        centers.push(transform[4] + a * middle, transform[5] + b * middle);
      }
    }

    const first = this.#first;
    // Whitespace supplies a baseline until the first non-whitespace glyph.
    if (!first || (this.#firstIsWhitespace && !isWhitespace)) {
      this.#first = {
        fontName,
        transform: transform.slice(),
        rise,
        a,
        b,
        length: Math.hypot(a, b),
        lengthSquared: a * a + b * b,
        lineTolerance:
          0.5 * Math.hypot(transform[2 - axis], transform[3 - axis]),
        spaceWidth,
        vertical,
        charSpacing,
      };
      this.#firstIsWhitespace = isWhitespace;
      this.#start = 0;
      this.#end = Math.max(0, advance);
      return;
    }
    // A span has one baseline: only the glyphs on the line of the first one
    // give the extent of the replacement.
    const projection = a * first.a + b * first.b;
    if (
      first.vertical !== vertical ||
      projection <= 0 ||
      Math.abs(
        getLineShift(
          first.transform,
          first.rise,
          transform,
          rise,
          first.a,
          first.b,
          first.length
        )
      ) > first.lineTolerance
    ) {
      return;
    }
    const offset =
      (1000 *
        ((transform[4] - first.transform[4]) * first.a +
          (transform[5] - first.transform[5]) * first.b)) /
      first.lengthSquared;
    const scale = projection / first.lengthSquared;
    this.#start = Math.min(this.#start, offset);
    const end = offset + Math.max(0, advance * scale);
    if (end >= this.#end) {
      this.#end = end;
      first.charSpacing = charSpacing * scale;
    }
  }

  emit(textRuns) {
    if (!this.#first || this.#state?.emitted) {
      return;
    }
    // A whitespace replacement separates words like a whitespace glyph.
    if (/^\s+$/.test(this.text)) {
      textRuns.addSpace();
    } else {
      textRuns.addActualText(
        this.#first,
        this.text,
        this.#start,
        this.#end - this.#start,
        this.#positions
      );
    }
    if (this.#state) {
      this.#state.emitted = true;
    }
  }
}

// The evaluator walks each content stream in PDF drawing order. A run retains
// the cursor positions on one baseline and with one font and text transform.
class TextRuns {
  #emit;

  #textExtraction;

  #run = null;

  // The run of the last glyph, which may already be flushed.
  #prevRun = null;

  #prevGlyph = null;

  // Copied, since the caller reuses its transform for the next glyph.
  #prevTransform = new Float32Array(6);

  #prevTextRise = null;

  #space = false;

  #trackingStart = false;

  // A run followed by text below its line, which ends the line unless some
  // text comes back to its baseline.
  #pendingBreak = null;

  // Zero-advance RTL letters or a mark, held until the next glyph: some fonts
  // draw them ahead of the cursor, which then moves back to draw a glyph under
  // them.
  #zeroAdvance = [];

  constructor(emit, textExtraction) {
    this.#emit = emit;
    this.#textExtraction = textExtraction;
  }

  addSpace() {
    this.#space = true;
  }

  resetTracking() {
    this.#trackingStart = true;
  }

  addActualText(
    { fontName, transform, rise, charSpacing, spaceWidth, vertical },
    unicode,
    start,
    advance,
    positions
  ) {
    // The evaluator has already flushed the source run at the marked-content
    // boundary. Keep this replacement in its own run too.
    this.#replayZeroAdvance();
    this.addGlyph(
      fontName,
      start ? transformAt(transform, start, vertical) : transform,
      rise,
      unicode,
      /* isUnicodeVisual = */ false,
      advance,
      charSpacing,
      spaceWidth,
      vertical,
      /* lookAhead = */ false
    );
    const run = this.#run;
    if (run) {
      run.isActualText = true;
      if (positions) {
        run.actualTextPositions = positions;
      }
      // Single-character replacements can have their own advance too.
      run.glyphs[0].ligature = run.hasLigatures = true;
      this.flush();
    }
  }

  // Return the glyphs to attach, null to add the glyph on its own, or false
  // when it has been held for a later glyph.
  #handleZeroAdvance(
    fontName,
    transform,
    textRise,
    unicode,
    isUnicodeVisual,
    advance,
    charSpacing,
    spaceWidth,
    vertical
  ) {
    const held = this.#zeroAdvance;
    const zeroAdvance =
      !vertical &&
      advance === 0 &&
      transform[0] * transform[3] - transform[1] * transform[2] > 0;
    const holdLetter = zeroAdvance && isRtlGlyph(unicode);
    if (held.length) {
      const first = held[0];
      const last = held.at(-1);
      if (
        advance === 0 &&
        !this.#space &&
        isZeroWidth(unicode) &&
        isNearZeroAdvance(last, fontName, transform, 0)
      ) {
        // A mark on the last held letter.
        last.unicode += unicode;
        last.charSpacing += charSpacing;
        return false;
      }
      if (
        !vertical &&
        advance > 0 &&
        (!first.isMark ||
          (isRtlGlyph(unicode) && this.#isAfterPrevGlyph(transform))) &&
        held.every(zero =>
          isNearZeroAdvance(zero, fontName, transform, advance)
        )
      ) {
        this.#zeroAdvance = [];
        this.#space ||= first.space;
        this.#trackingStart ||= first.trackingStart;
        return held;
      }
      if (
        !holdLetter ||
        first.isMark ||
        !isNearZeroAdvance(first, fontName, transform, 0)
      ) {
        this.#replayZeroAdvance();
      }
    }
    // RTL text drawn from left to right can draw a mark before its base,
    // even when a word space precedes the mark.
    const isMark =
      zeroAdvance &&
      !holdLetter &&
      !this.#run?.logicalRTL &&
      NON_SPACING_MARK.test(unicode);
    if (!holdLetter && !isMark) {
      return null;
    }
    if (isMark && !this.#space && this.#isAfterLtrBase(fontName, transform)) {
      // Marks on the active run are attached by addGlyph.
      if (this.#run) {
        return null;
      }
      if (
        this.#textExtraction.attachMark(
          this.#prevRun,
          this.#prevGlyph,
          unicode,
          charSpacing
        )
      ) {
        return false;
      }
    }
    this.#zeroAdvance.push({
      isMark,
      fontName,
      transform: transform.slice(),
      textRise,
      unicode,
      isUnicodeVisual,
      charSpacing,
      spaceWidth,
      space: this.#space,
      trackingStart: this.#trackingStart,
    });
    this.#space = this.#trackingStart = false;
    return false;
  }

  // A marked-content boundary can flush the LTR base before its mark arrives.
  #isAfterLtrBase(fontName, transform) {
    const base = this.#prevGlyph;
    if (!base || !isLtrMarkBase(base.unicode.codePointAt(0))) {
      return false;
    }
    if (this.#run) {
      return true;
    }
    const run = this.#prevRun;
    if (
      run.vertical ||
      run.hasEOL ||
      run.isActualText ||
      run.fontName !== fontName ||
      !hasSameAxes(this.#prevTransform, transform)
    ) {
      return false;
    }
    const distance = getBaselineDistance(
      this.#prevTransform,
      transform,
      run.height / 2,
      1000 * run.scale
    );
    const end = (base.advance + Math.max(0, base.charSpacing)) * run.scale;
    return (
      distance >= -POSITION_TOLERANCE && distance <= end + POSITION_TOLERANCE
    );
  }

  // Whether a glyph isn't drawn on the left of the previous one on its line.
  #isAfterPrevGlyph(transform) {
    const t = this.#prevTransform;
    if (!this.#prevGlyph || !hasSameAxes(t, transform)) {
      return true;
    }
    const distance = getBaselineDistance(t, transform, Math.hypot(t[2], t[3]));
    return Number.isNaN(distance) || distance > 0;
  }

  // Add the held letters as drawn, without the next glyph.
  #replayZeroAdvance() {
    const held = this.#zeroAdvance;
    if (!held.length) {
      return;
    }
    this.#zeroAdvance = [];
    const space = this.#space,
      trackingStart = this.#trackingStart;
    for (const zero of held) {
      this.#space = zero.space;
      this.#trackingStart = zero.trackingStart;
      this.addGlyph(
        zero.fontName,
        zero.transform,
        zero.textRise,
        zero.unicode,
        zero.isUnicodeVisual,
        0,
        zero.charSpacing,
        zero.spaceWidth,
        /* vertical = */ false,
        /* lookAhead = */ false
      );
    }
    this.#space ||= space;
    this.#trackingStart ||= trackingStart;
  }

  addGlyph(
    fontName,
    transform,
    textRise,
    unicode,
    isUnicodeVisual,
    advance,
    charSpacing,
    spaceWidth,
    vertical,
    lookAhead = true
  ) {
    let held;
    if (
      (this.#zeroAdvance.length || (!vertical && advance === 0)) &&
      lookAhead
    ) {
      held = this.#handleZeroAdvance(
        fontName,
        transform,
        textRise,
        unicode,
        isUnicodeVisual,
        advance,
        charSpacing,
        spaceWidth,
        vertical
      );
      if (held === false) {
        return;
      }
    }

    // Project onto the writing axis: +x for horizontal text, -y for vertical.
    const axis = vertical ? 2 : 0;
    const sign = vertical ? -1 : 1;
    const a = sign * transform[axis],
      b = sign * transform[axis + 1],
      x = transform[4],
      y = transform[5];
    const prevRun = this.#prevRun;
    const prevTransform = this.#prevTransform;
    const sameAxes =
      prevRun?.vertical === vertical && hasSameAxes(transform, prevTransform);

    const scale = sameAxes ? prevRun.scale : Math.hypot(a, b) / 1000;
    if (!scale || !Number.isFinite(scale)) {
      return;
    }

    let leadingSpace = null,
      pendingTolerance = 0;
    if (prevRun && prevRun.vertical !== vertical) {
      this.reset();
    } else if (prevRun) {
      const base = this.#prevGlyph;
      const {
        scale: prevScale,
        spaceWidth: prevSpaceWidth,
        fontName: prevFontName,
        height,
      } = prevRun;
      const pa = sign * prevTransform[axis],
        pb = sign * prevTransform[axis + 1];
      const baselineLength = 1000 * prevScale;
      const along =
        ((x - prevTransform[4]) * pa + (y - prevTransform[5]) * pb) /
        baselineLength;
      const lineShift = getLineShift(
        prevTransform,
        this.#prevTextRise,
        transform,
        textRise,
        pa,
        pb,
        baselineLength
      );
      const shift = Math.abs(lineShift);
      const run = this.#run;
      const sameFontAndAxes = prevFontName === fontName && sameAxes;
      if (
        run &&
        sameFontAndAxes &&
        !this.#space &&
        shift <= height &&
        isZeroWidth(unicode)
      ) {
        // Keep the mark with its base for bidi and kerning. Preserve the
        // PDF advance and text-state spacing when the mark moves the cursor.
        base.unicode += unicode;
        base.advance += advance;
        base.charSpacing += charSpacing;
        return;
      }
      // Some PDFs position each RTL glyph to the left of the previous one.
      // Measure that gap from the new glyph's right edge.
      const rtl =
        along < 0 &&
        !vertical &&
        sameAxes &&
        a * transform[3] - b * transform[2] > 0 &&
        isRtlGlyph(unicode) &&
        isRtlGlyph(base.unicode);
      const leftAdvance = rtl ? advance : base.advance;
      const leftSpacing = rtl ? charSpacing : base.charSpacing;
      const gap = (rtl ? -along : along) / prevScale - leftAdvance;
      // The cursor can move back from the end of a glyph, e.g. when a
      // spacing accent is overprinted on the next glyph. Allow rounding
      // errors at the cutoff so a 200-unit TJ can still be kerning.
      const movesBack = along < -POSITION_TOLERANCE;
      const overlaps =
        gap + 1e-6 < Math.min(leftSpacing, 0) - MAX_GLYPH_OVERLAP;
      const pending = this.#pendingBreak;
      const returnsToLine =
        pending &&
        Math.abs(
          getLineShift(
            pending.transform,
            pending.textRise,
            transform,
            textRise,
            pending.transform[0],
            pending.transform[1],
            1000 * pending.before.scale
          )
        ) < pending.tolerance;
      if (returnsToLine) {
        this.#pendingBreak = null;
      }
      // Joining RTL letters on the same baseline can overlap more when the
      // cursor moves forward.
      const backwards =
        (!rtl && movesBack) ||
        (overlaps &&
          (movesBack || !isRtlGlyph(unicode) || !isRtlGlyph(base.unicode)));
      const farRTL = rtl && gap > MAX_INLINE_SPACE;
      if (
        !returnsToLine &&
        shift > height * (movesBack || overlaps ? 0.5 : 1)
      ) {
        this.#flushRun(true);
      } else if (
        !run ||
        !sameFontAndAxes ||
        (run.glyphs.length > 1 && run.logicalRTL !== rtl) ||
        farRTL ||
        backwards ||
        Math.abs((y - run.transform[5]) * pa - (x - run.transform[4]) * pb) >
          baselineLength * 0.25
      ) {
        this.#flushRun();
        // A lower run that does not reach the previous baseline may be inline
        // if later text returns to that baseline. The cross product tells us
        // which side is below, even for rotated or reflected text.
        if (
          !vertical &&
          !returnsToLine &&
          !backwards &&
          !prevRun.hasEOL &&
          lineShift * (pa * prevTransform[3] - pb * prevTransform[2]) < 0 &&
          shift > Math.hypot(transform[2], transform[3])
        ) {
          this.settlePendingBreak();
          pendingTolerance = shift / 2;
        }
        // A gap to a mirrored glyph isn't measured from its edge. Far on the
        // left, RTL text can be a word drawn before the one on its left.
        if (
          !backwards &&
          !farRTL &&
          a * pa + b * pb > 0 &&
          ((this.#space && gap > MIN_SPACE_GAP) ||
            (gap - leftSpacing >
              getSpaceThreshold(prevSpaceWidth, base.advance, advance) &&
              isVisibleSpace(gap, leftSpacing)))
        ) {
          leadingSpace = makeSpaceItem(
            rtl ? transform : prevTransform,
            leftAdvance,
            gap * prevScale,
            rtl ? fontName : prevFontName,
            vertical ? "ttb" : "ltr"
          );
        }
      } else if (rtl) {
        run.logicalRTL = true;
      }
    }

    this.#run ??= {
      fontName,
      transform: transform.slice(),
      scale,
      height: Math.hypot(transform[2 - axis], transform[3 - axis]),
      spaceWidth,
      vertical,
      leadingSpace,
      glyphs: [],
      hasLigatures: false,
      isActualText: false,
      logicalRTL: false,
      hasEOL: false,
    };
    if (pendingTolerance) {
      this.#pendingBreak = {
        before: prevRun,
        after: this.#run,
        transform: this.#prevTransform.slice(),
        textRise: this.#prevTextRise,
        tolerance: pendingTolerance,
      };
    }
    const run = this.#run;
    const { glyphs, transform: start } = run;
    const offset =
      ((x - start[4]) * a + (y - start[5]) * b) / (1000 * scale * scale);
    let space = glyphs.length > 0 && this.#space,
      trackingStart = this.#trackingStart;
    this.#space = this.#trackingStart = false;
    const mark = held?.[0].isMark ? held[0] : null;
    if (held && !mark) {
      // Place held letters between the previous glyph and the new base.
      const heldOffset = offset + (run.logicalRTL ? advance : 0);
      for (const zero of held) {
        const letter = createGlyph(
          zero.unicode,
          zero.isUnicodeVisual,
          heldOffset,
          0,
          zero.charSpacing,
          space,
          trackingStart
        );
        if (this.#textExtraction.isIntersecting) {
          letter.sourceTransform = zero.transform;
        }
        run.hasLigatures ||= letter.ligature;
        glyphs.push(letter);
        space = trackingStart = false;
      }
    }
    const glyph = createGlyph(
      unicode,
      isUnicodeVisual,
      offset,
      advance,
      charSpacing,
      space,
      trackingStart
    );
    if (mark) {
      glyph.unicode += mark.unicode;
      glyph.charSpacing += mark.charSpacing;
    }
    run.hasLigatures ||= glyph.ligature;
    glyphs.push(glyph);
    this.#prevRun = run;
    this.#prevGlyph = glyph;
    this.#prevTransform.set(transform);
    this.#prevTextRise = textRise;
  }

  // Text without glyphs, e.g. an empty line in a form field, can end a line.
  addEmptyText(transform, textRise, vertical) {
    this.#replayZeroAdvance();
    const prevRun = this.#prevRun;
    if (prevRun?.vertical !== vertical) {
      return;
    }
    const axis = vertical ? 2 : 0;
    const sign = vertical ? -1 : 1;
    const prevTransform = this.#prevTransform;
    const lineShift = getLineShift(
      prevTransform,
      this.#prevTextRise,
      transform,
      textRise,
      sign * prevTransform[axis],
      sign * prevTransform[axis + 1],
      1000 * prevRun.scale
    );
    // Nothing is drawn, hence half a line is enough, as when the cursor moves
    // back for a glyph.
    if (Math.abs(lineShift) > 0.5 * prevRun.height) {
      this.flush(true);
    }
  }

  settlePendingBreak() {
    const pending = this.#pendingBreak;
    if (pending) {
      pending.before.hasEOL = true;
      // The preceding run may already have been collected for layout.
      if (pending.before.bidiRun) {
        pending.before.bidiRun.hasEOL = true;
      }
      pending.after.leadingSpace = null;
      this.#pendingBreak = null;
    }
  }

  flush(hasEOL = false) {
    this.#replayZeroAdvance();
    this.#flushRun(hasEOL);
  }

  #flushRun(hasEOL = false) {
    if (hasEOL) {
      this.settlePendingBreak();
    }
    const run = this.#run;
    if (run) {
      if (run.logicalRTL) {
        // The fitter walks glyphs along the baseline, with each gap and
        // tracking boundary attached to the glyph on its right.
        const { glyphs } = run;
        const start = glyphs.at(-1).offset;
        run.transform = transformAt(run.transform, start, false);
        for (let i = 0; i < glyphs.length; i++) {
          glyphs[i].offset -= start;
          glyphs[i].space = glyphs[i + 1]?.space ?? false;
          glyphs[i].trackingStart = glyphs[i + 1]?.trackingStart ?? false;
        }
        glyphs.reverse();
      }
      run.hasEOL = hasEOL;
      this.#emit(run);
      this.#run = null;
    } else if (hasEOL && this.#prevRun) {
      const { vertical, fontName } = this.#prevRun;
      this.#emit({
        str: "",
        dir: vertical ? "ttb" : "ltr",
        transform: this.#prevTransform.slice(),
        fontName,
        width: 0,
        height: 0,
        hasEOL,
      });
    }
  }

  reset() {
    this.settlePendingBreak();
    this.flush();
    this.#prevRun = this.#prevGlyph = null;
    this.#space = false;
  }
}

function getGap(left, right) {
  return right.offset - left.offset - left.advance;
}

function inferTracking(glyphs, start, end, threshold) {
  const bins = new Map();
  let samples = 0;
  for (let i = start + 1; i < end; i++) {
    const left = glyphs[i - 1],
      right = glyphs[i];
    if (right.space) {
      continue;
    }
    const gap = getGap(left, right) - left.charSpacing;
    const value = roundTextGap(gap);
    const bin = bins.get(value);
    if (bin) {
      bin.count++;
      bin.differentPairs ||=
        left.unicode !== bin.left || right.unicode !== bin.right;
    } else {
      bins.set(value, {
        left: left.unicode,
        right: right.unicode,
        count: 1,
        differentPairs: false,
      });
    }
    samples++;
  }

  // Prefer the gap closest to zero when two bins are equally frequent.
  let value = 0,
    count = 0;
  for (const [gap, { count: frequency }] of bins) {
    if (
      frequency > count ||
      (frequency === count && Math.abs(gap) < Math.abs(value))
    ) {
      value = gap;
      count = frequency;
    }
  }
  // A repeated pair alone is evidence of kerning. Repeated narrow gaps
  // between different pairs are tracking.
  if (!value || count < 2 || !bins.get(value).differentPairs) {
    return 0;
  }
  if (Math.abs(value) <= threshold) {
    return value;
  }
  // For wider gaps, look for a separate group of even wider word spaces.
  const maxTracking = bins.keys().some(gap => gap > value + threshold)
    ? 2.5 * threshold
    : 1.5 * threshold;
  return value > 0 && value < maxTracking && 2 * count >= samples ? value : 0;
}

function inferSpaces({ glyphs, spaceWidth }, fonts, font, unmirrored) {
  if (glyphs.length < 2) {
    return;
  }
  for (let start = 0, end; start < glyphs.length; start = end) {
    end = start + 1;
    while (end < glyphs.length && !glyphs[end].trackingStart) {
      end++;
    }
    const tracking =
      spaceWidth === null
        ? 0
        : inferTracking(glyphs, start, end, getSpaceThreshold(spaceWidth));
    for (let i = Math.max(1, start); i < end; i++) {
      const left = glyphs[i - 1],
        right = glyphs[i];
      const gap = getGap(left, right);
      // A line-positioning operator starts a new tracking measurement. There
      // is no inferred tracking across the boundary between measurements.
      const pairTracking = i === start ? 0 : tracking;
      const adjustedGap = gap - left.charSpacing - pairTracking;
      const threshold = getSpaceThreshold(
        spaceWidth,
        left.advance,
        right.advance
      );
      // Tracking also increases word spacing, but can occupy part of a word
      // gap already encoded by the author.
      right.space = right.space
        ? gap > MIN_SPACE_GAP
        : adjustedGap > (pairTracking > 0 ? 0.8 : 1) * threshold &&
          isVisibleSpace(gap, left.charSpacing);
      if (!fonts) {
        continue;
      }
      if (right.space) {
        if (adjustedGap > 0) {
          fonts.addSpaceGap(font, adjustedGap);
        }
      } else if (!left.ligature && !right.ligature) {
        // A gap beside a ligature applies to the whole glyph.
        fonts.addKerning(
          font,
          (unmirrored ? right : left).unicode,
          (unmirrored ? left : right).unicode,
          adjustedGap
        );
      }
    }
  }
}

function makeTextItem(
  run,
  first,
  last,
  str,
  dir = run.vertical ? "ttb" : "ltr"
) {
  const { glyphs, scale, fontName } = run;
  const start = glyphs[first].offset;
  const { offset, advance } = glyphs[last];
  const end = offset + advance;
  return makeItem(
    str,
    dir,
    transformAt(run.transform, start, run.vertical),
    Math.abs(end - start) * scale,
    fontName
  );
}

function getSpanText(glyphs, first, last, rtl, fixedSpaces) {
  let text = glyphs[first].unicode;
  for (let i = first + 1; i <= last; i++) {
    const { space, unicode } = glyphs[i];
    if (space) {
      const gap = fixedSpaces?.get(i)?.char ?? " ";
      text = rtl ? gap + text : text + gap;
    }
    text = rtl ? unicode + text : text + unicode;
  }
  return text;
}

function isReversedText(str, parts) {
  let offset = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i].unicode ?? parts[i];
    if (!str.startsWith(part, offset)) {
      return false;
    }
    offset += part.length;
  }
  return offset === str.length;
}

function widthFittedItem(item, metrics, visualText) {
  const { str } = item;
  // Even with simple glyph order, mirroring, variation selectors or NFC
  // composition can change which glyphs the browser measures.
  if (
    str.length > 1 &&
    /\S/.test(str) &&
    (item.dir !== "rtl" || !/\p{Bidi_Mirrored}/u.test(visualText)) &&
    !/\p{Variation_Selector}/u.test(visualText) &&
    visualText === visualText.normalize("NFC")
  ) {
    const width = getTextAdvance(visualText, metrics);
    if (width > 0) {
      item.textLayerAdvance = width / 1000;
    }
  }
  return item;
}

// Check every glyph origin since many small gaps can add up.
function spacingFits(
  { glyphs, first, last, tolerance },
  { letterSpacing, spaceWidth, fixedSpaces }
) {
  let error = 0;
  for (let i = first + 1; i <= last; i++) {
    const { space, delta, letterCount } = glyphs[i];
    const gapError =
      letterCount * letterSpacing +
      (space ? (fixedSpaces?.get(i)?.advance ?? spaceWidth) : 0) -
      delta;
    // Averaging an unusual word gap across the line shifts the next word,
    // even when later gaps bring the accumulated error back within tolerance.
    // Give it a fixed-width space when it differs by more than half the budget.
    if (space && Math.abs(gapError) > tolerance / 2) {
      return false;
    }
    error += gapError;
    if (Math.abs(error) > tolerance) {
      return false;
    }
  }
  return true;
}

function fitSpacing(span, minSpacing, font) {
  const { glyphs, first, last } = span;
  const { spaceAdvance } = font;
  let letters = 0,
    spaces = 0,
    letterDelta = 0,
    wordDelta = 0,
    wordLetters = 0;
  for (let i = first + 1; i <= last; i++) {
    const { space, delta, letterCount } = glyphs[i];
    if (space) {
      spaces++;
      wordDelta += delta;
      wordLetters += letterCount;
    } else {
      letters += letterCount;
      letterDelta += delta;
    }
  }
  const letterSpacing = letters ? letterDelta / letters : 0;
  const spaceWidth = spaces
    ? (wordDelta - wordLetters * letterSpacing) / spaces
    : spaceAdvance;
  const exact = { letterSpacing, spaceWidth };
  const rounded = {
    letterSpacing: Math.abs(letterSpacing) < minSpacing ? 0 : letterSpacing,
    spaceWidth:
      Math.abs(spaceWidth - spaceAdvance) < minSpacing
        ? spaceAdvance
        : spaceWidth,
  };
  if (spacingFits(span, rounded)) {
    return rounded;
  }
  if (
    (rounded.letterSpacing !== letterSpacing ||
      rounded.spaceWidth !== spaceWidth) &&
    spacingFits(span, exact)
  ) {
    return exact;
  }
  if (spaces <= 1) {
    return null;
  }
  return (
    (rounded.letterSpacing !== letterSpacing &&
      fitUnevenSpaces(span, rounded.letterSpacing, minSpacing, font)) ||
    fitUnevenSpaces(span, letterSpacing, minSpacing, font)
  );
}

function fitUnevenSpaces(span, letterSpacing, minSpacing, font) {
  const { glyphs, first, last, tolerance } = span;
  const { spaceAdvance } = font;
  const gaps = [];
  for (let i = first + 1; i <= last; i++) {
    const { space, delta, letterCount } = glyphs[i];
    if (space) {
      gaps.push(delta - letterCount * letterSpacing);
    }
  }
  gaps.sort((a, b) => a - b);
  let spaceWidth = gaps[Math.floor(gaps.length / 2)];
  if (Math.abs(spaceWidth - spaceAdvance) < minSpacing) {
    spaceWidth = spaceAdvance;
  }
  const fixedSpaces = new Map();
  const addedAdvances = new Map();
  const spaceTolerance = tolerance / 2;
  for (let i = first + 1; i <= last; i++) {
    const { space, delta, letterCount } = glyphs[i];
    if (!space) {
      continue;
    }
    const gap = delta - letterCount * letterSpacing;
    if (Math.abs(gap - spaceWidth) <= spaceTolerance) {
      continue;
    }
    const fixed = reserveFixedSpace(gap, font, spaceTolerance, addedAdvances);
    if (!fixed) {
      return null;
    }
    fixedSpaces.set(i, fixed);
  }
  const spacing = { letterSpacing, spaceWidth, fixedSpaces };
  return spacingFits(span, spacing) ? spacing : null;
}

// Compute the spacing the browser needs on top of the generated font's
// advances to reach each glyph's position in the PDF.
function measureGlyphGaps(glyphs, first, last, font, tolerance) {
  const { kerning } = font;
  const codePoints = [];
  let previous, previousWidth, previousLastCodePoint, previousLength;
  for (let i = first; i <= last; i++) {
    const glyph = glyphs[i];
    const { space, unicode } = glyph;
    codePoints.length = 0;
    const width = getTextAdvance(unicode, font, codePoints);
    if (
      !codePoints.length ||
      !Number.isFinite(width) ||
      unicode.includes(" ")
    ) {
      return false;
    }
    // A PDF font may draw the same character with two different widths.
    // Letter spacing can fit the next origin but cannot size the glyph itself.
    if (
      codePoints.length === 1 &&
      width > 0 &&
      Math.abs(width - glyph.advance) > tolerance
    ) {
      glyph.textLayerAdvance = width / 1000;
    }
    if (previous) {
      const kern = space
        ? 0
        : (kerning.get(getKerningKey(previousLastCodePoint, codePoints[0])) ??
          0);
      glyph.delta = glyph.offset - previous.offset - previousWidth - kern;
      glyph.letterCount = previousLength + Number(space);
    }
    previous = glyph;
    previousWidth = width;
    previousLastCodePoint = codePoints.at(-1);
    previousLength = codePoints.length;
  }
  return true;
}

function getBidiRun(run, unmirrored, fonts, font) {
  const { glyphs, vertical } = run;
  const item = makeTextItem(run, 0, glyphs.length - 1, "");
  if (unmirrored) {
    unmirrorTransform(item.transform, item.width);
  }
  if (run.isActualText) {
    const { unicode } = glyphs[0];
    item.str = unicode;
    item.dir = vertical ? "ttb" : getLogicalDirection(unicode);
  } else {
    // The glyphs tell bidi whether their Unicode is the shape to mirror.
    const parts = [];
    for (const glyph of glyphs) {
      if (glyph.space) {
        parts.push(" ");
      }
      parts.push(glyph);
    }
    if (unmirrored) {
      parts.reverse();
    }
    // The generated font also needs the logical forms of mirrored glyphs.
    const onMirror =
      fonts &&
      ((glyph, unicode) => fonts.addGlyph(font, unicode, glyph.advance));
    Object.assign(item, bidi(parts, -1, vertical, onMirror));
    if (
      fonts &&
      item.dir === "rtl" &&
      ARABIC_REGEXP.test(item.str) &&
      isReversedText(item.str, parts)
    ) {
      fonts.addJoiningForms(font, parts.toReversed());
    }
  }
  // Only the fitter needs the original run.
  return {
    item,
    leadingSpace: run.leadingSpace,
    hasEOL: run.hasEOL,
    run: fonts ? run : null,
    unmirrored,
  };
}

function appendTextItem(run, first, item, items) {
  // Emit the measured gap at the start of each span after a split.
  const { glyphs, scale } = run;
  if (first > 0 && glyphs[first].space) {
    const left = glyphs[first - 1];
    items.push(
      makeSpaceItem(
        run.transform,
        left.offset + left.advance,
        getGap(left, glyphs[first]) * scale,
        run.fontName,
        item.dir
      )
    );
  }
  items.push(item);
}

function layoutRun(entry, font, items) {
  const { run, item, unmirrored } = entry;
  const { glyphs, hasLigatures } = run;
  const last = glyphs.length - 1;
  const visualText = getSpanText(glyphs, 0, last, unmirrored);
  if (
    !hasLigatures ||
    unmirrored ||
    item.dir !== "ltr" ||
    item.str !== visualText
  ) {
    layoutSpan(entry, font, items, 0, last, visualText);
    return;
  }

  // Keep the feature local to the PDF glyph. The same text can also be
  // drawn by other glyphs with different advances.
  let first = 0;
  for (let i = 0; i <= last; i++) {
    const glyph = glyphs[i];
    if (!glyph.ligature) {
      continue;
    }
    if (first < i) {
      layoutPlainSpan(first, i - 1);
    }
    const span = last === 0 ? item : makeTextItem(run, i, i, glyph.unicode);
    const rule = addLigature(font, span.str, glyph.advance);
    if (rule) {
      span.textLayerLigature = rule.feature;
      span.textLayerAdvance = rule.advance;
    }
    appendTextItem(run, i, span, items);
    first = i + 1;
  }
  if (first <= last) {
    layoutPlainSpan(first, last);
  }

  function layoutPlainSpan(start, end) {
    const str = getSpanText(glyphs, start, end, false);
    const span = makeTextItem(run, start, end, str);
    layoutSpan({ run, item: span }, font, items, start, end, str);
  }
}

function layoutSpan(
  { run, item: fullItem, unmirrored },
  font,
  items,
  start,
  last,
  visualText
) {
  const { glyphs, scale, vertical } = run;
  const { str, dir } = fullItem;
  const rtl = dir === "rtl";
  // Contextual shaping and mixed bidi need browser measurement.
  const simpleOrder = rtl
    ? SIMPLE_RTL_TEXT.test(str) &&
      str === getSpanText(glyphs, start, last, !unmirrored)
    : (SIMPLE_ASCII.test(str) || SIMPLE_TEXT.test(str)) && str === visualText;
  if (!simpleOrder) {
    appendTextItem(run, start, fullItem, items);
    return;
  }
  const fontSize = vertical ? fullItem.width : fullItem.height;
  if (unmirrored || (vertical && !fontSize)) {
    appendTextItem(
      run,
      start,
      widthFittedItem(fullItem, font, visualText),
      items
    );
    return;
  }
  // If a glyph cannot be measured, only split at the wide gaps.
  const tolerance = POSITION_TOLERANCE / scale;
  const fit = measureGlyphGaps(glyphs, start, last, font, tolerance);

  const firstItem = items.length;
  const minSpacing = (1000 * MIN_CSS_SPACING) / fontSize;

  const getSpacing = (first, end) =>
    fitSpacing({ glyphs, first, last: end, tolerance }, minSpacing, font);

  // Find a fitting prefix of what remains, preferably ending at a word
  // boundary. Galloping and a loop keep many short spans cheap and shallow.
  function appendFitted(first, end) {
    let fails = end;
    while (first <= end) {
      let fits = first;
      for (let step = 1; fits + step < fails; step *= 2) {
        if (!getSpacing(first, fits + step)) {
          fails = fits + step;
          break;
        }
        fits += step;
      }
      while (fails - fits > 1) {
        const middle = (fits + fails) >> 1;
        if (getSpacing(first, middle)) {
          fits = middle;
        } else {
          fails = middle;
        }
      }
      let split = fits;
      for (let i = fits; fits < end && i >= first; i--) {
        if (glyphs[i + 1].space) {
          if (i === fits || getSpacing(first, i)) {
            split = i;
          }
          break;
        }
      }
      emit(first, split, getSpacing(first, split));
      first = split + 1;
      fails = end + 1;
    }
  }

  function append(first, end) {
    const advance = fit && first === end && glyphs[first].textLayerAdvance;
    const spacing = fit && !advance ? getSpacing(first, end) : undefined;
    if (spacing === null) {
      appendFitted(first, end);
    } else {
      emit(first, end, spacing, advance);
    }
  }

  function emit(first, end, spacing, advance) {
    const item =
      first === start && end === last
        ? fullItem
        : makeTextItem(
            run,
            first,
            end,
            getSpanText(glyphs, first, end, rtl),
            dir
          );
    if (spacing) {
      const { letterSpacing, spaceWidth, fixedSpaces } = spacing;
      item.letterSpacing = letterSpacing / 1000;
      item.wordSpacing = (spaceWidth - font.spaceAdvance) / 1000;
      if (fixedSpaces?.size) {
        for (const { char, advance: width } of fixedSpaces.values()) {
          font.advances.set(char.charCodeAt(0), width);
        }
        item.textLayerStr = getSpanText(glyphs, first, end, rtl, fixedSpaces);
      }
    } else if (advance) {
      item.textLayerAdvance = advance;
    } else {
      widthFittedItem(
        item,
        font,
        item === fullItem ? visualText : getSpanText(glyphs, first, end, false)
      );
    }

    appendTextItem(run, first, item, items);
  }
  let first = start;
  for (let i = start + 1; i <= last; i++) {
    const left = glyphs[i - 1],
      right = glyphs[i];
    if (
      (fit && (left.textLayerAdvance || right.textLayerAdvance)) ||
      (right.space && getGap(left, right) > MAX_INLINE_SPACE)
    ) {
      append(first, i - 1);
      first = i;
    }
  }
  append(first, last);
  if (rtl) {
    // Only reverse the items contributed by this run.
    let end = items.length - 1;
    for (let i = firstItem; i < end; i++, end--) {
      const item = items[i];
      items[i] = items[end];
      items[end] = item;
    }
  }
}

// The intersector gets the glyphs, and the spaces and line breaks between them,
// in drawing order.
function intersectRun(intersector, run) {
  const { glyphs, transform, vertical } = run;
  if (run.leadingSpace) {
    intersector.addExtraChar(" ");
  }
  const a = vertical ? -transform[2] : transform[0],
    b = vertical ? -transform[3] : transform[1];
  if (run.isActualText) {
    const { unicode, offset, advance } = glyphs[0];
    const { chars, centers } = run.actualTextPositions;
    // Use source centers when there is one for each replacement character.
    const useCenters = centers?.length === 2 * chars.length;
    const positions =
      vertical || chars.length === 1 ? null : getVisualPositions(unicode);
    const step = advance / (1000 * chars.length);
    const start = offset / 1000 + step / 2;
    for (let i = 0, ii = chars.length; i < ii; i++) {
      const j = positions?.[i] ?? i;
      const middle = start + step * j;
      intersector.addGlyph(
        useCenters ? centers[2 * j] : transform[4] + a * middle,
        useCenters ? centers[2 * j + 1] : transform[5] + b * middle,
        chars[i]
      );
    }
  } else {
    const step = run.logicalRTL ? -1 : 1;
    const end = run.logicalRTL ? -1 : glyphs.length;
    for (let i = run.logicalRTL ? glyphs.length - 1 : 0; i !== end; i += step) {
      const { unicode, offset, advance, space, sourceTransform } = glyphs[i];
      if (run.logicalRTL ? glyphs[i + 1]?.space : space) {
        intersector.addExtraChar(" ");
      }
      const middle = (offset + advance / 2) / 1000;
      intersector.addGlyph(
        sourceTransform?.[4] ?? transform[4] + a * middle,
        sourceTransform?.[5] ?? transform[5] + b * middle,
        unicode
      );
    }
  }
  if (run.hasEOL) {
    intersector.addExtraChar("\n");
  }
}

function appendItem(entry, getMetrics, items) {
  const metrics = entry.run && getMetrics?.(entry.item.fontName);
  if (metrics) {
    layoutRun(entry, metrics, items);
  } else {
    items.push(entry.item ?? entry);
  }
}

function appendUnorderedItem(entry, getMetrics, items) {
  if (entry.leadingSpace) {
    items.push(entry.leadingSpace);
  }
  appendItem(entry, getMetrics, items);
  if (entry.hasEOL) {
    items.at(-1).hasEOL = true;
  }
}

function attachSpace(space, span, suffix, getMetrics) {
  if (
    span?.dir !== space.dir ||
    span.letterSpacing === undefined ||
    (suffix && span.hasEOL) ||
    !hasSameAxes(space.transform, span.transform)
  ) {
    return false;
  }
  const atRight = suffix !== (space.dir === "rtl");
  const left = atRight ? span : space;
  const right = atRight ? space : span;
  const transform = left.transform;
  const a = transform[0],
    b = transform[1];
  const scale = Math.hypot(a, b);
  const width = left.width / scale;
  if (
    Math.hypot(
      right.transform[4] - transform[4] - a * width,
      right.transform[5] - transform[5] - b * width
    ) > EDGE_TOLERANCE
  ) {
    return false;
  }
  // A trailing gap includes the spacing after the last glyph and the space.
  const gap =
    1000 * (space.width / scale - (atRight ? 2 : 1) * span.letterSpacing);
  if (gap < 0) {
    return false;
  }
  const font = getMetrics(span.fontName);
  const wordSpacing = (gap - font.spaceAdvance) / 1000;
  const rendered = span.textLayerStr ?? span.str;
  let renderedSpace = " ";
  if (!rendered.includes(" ")) {
    span.wordSpacing = wordSpacing;
  } else if (
    Math.abs(wordSpacing - span.wordSpacing) * scale >
    MIN_CSS_SPACING
  ) {
    const fixed = reserveFixedSpace(
      gap,
      font,
      (1000 * POSITION_TOLERANCE) / scale
    );
    if (!fixed) {
      return false;
    }
    renderedSpace = fixed.char;
  }
  span.str = suffix ? span.str + " " : " " + span.str;
  if (span.textLayerStr || renderedSpace !== " ") {
    span.textLayerStr = suffix
      ? rendered + renderedSpace
      : renderedSpace + rendered;
  }
  if (!atRight) {
    span.transform = space.transform;
  }
  span.width += space.width;
  return true;
}

// Merge each lone space into an adjacent fitted span of the same direction,
// preferably in the same marked content as the space.
function compactSpaces(items, getMetrics) {
  let previous, previousText;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const { str } = item;
    if (str === " " && item.dir === "ttb") {
      // The native columns fit the space advance to the gap.
      const spaceAdvance = getMetrics(item.fontName)?.spaceAdvance;
      if (spaceAdvance > 0) {
        item.textLayerAdvance = spaceAdvance / 1000;
      }
    } else if (str === " " && !item.hasEOL) {
      const next = items[i + 1];
      const rtl = item.dir === "rtl";
      const attach = (before, after) =>
        rtl
          ? attachSpace(item, after, false, getMetrics) ||
            attachSpace(item, before, true, getMetrics)
          : attachSpace(item, before, true, getMetrics) ||
            attachSpace(item, after, false, getMetrics);
      let attached = attach(previous, next);
      if (!attached) {
        // Marked-content boundaries can fall between a span and its space.
        let j = i + 1;
        while (j < items.length && items[j].str === undefined) {
          j++;
        }
        attached = attach(
          previous === previousText ? null : previousText,
          j === i + 1 ? null : items[j]
        );
      }
      if (attached) {
        items[i] = null;
        continue;
      }
    }
    previous = item;
    if (str !== undefined) {
      previousText = item;
    }
  }
}

/**
 * Buffers runs until send, inferring word spaces. With the text layer fonts,
 * also infers kerning and fits spans to the generated fonts.
 */
class TextExtraction {
  #content = null;

  #fonts = new Map();

  #actualTextStates = null;

  #intersector;

  #sink;

  // The number of chunks collected during evaluation.
  chunkCount = 0;

  /**
   * @param {object | null} sink - Receives the text content, if any.
   * @param {object} [options]
   * @param {object} [options.idFactory] - To generate the text layer fonts.
   * @param {boolean} [options.debugFonts]
   * @param {Intersector} [options.intersector] - Gets the glyphs instead of the
   *   sink.
   * @param {Function} [options.loadStructActualText] - Calls a StructTreeRoot
   *   ActualText getter with a /StructParents or /StructParent key.
   */
  constructor(
    sink,
    {
      idFactory = null,
      debugFonts = false,
      intersector = null,
      loadStructActualText = null,
    } = {}
  ) {
    this.#sink = sink;
    this.#intersector = intersector;
    this.loadStructActualText = loadStructActualText;
    this.fonts = idFactory ? new TextLayerFonts(idFactory, debugFonts) : null;
  }

  get isIntersecting() {
    return this.#intersector !== null;
  }

  ensureNotCancelled() {
    if (this.#sink?.isCancelled) {
      throw new AbortException("Text content stream cancelled.");
    }
  }

  createActualText(
    replacement,
    level,
    enableNormalization,
    structEntry = null
  ) {
    if (typeof replacement !== "string") {
      return null;
    }
    // All sequences belonging to the same structure element share its state.
    const state = structEntry
      ? (this.#actualTextStates ??= new Map()).getOrInsertComputed(
          structEntry,
          createActualTextState
        )
      : null;
    if (state?.emitted) {
      return new ActualText("", level, false);
    }
    // Fit the replacement on one line and drop non-printing controls.
    const text = stringToPDFString(replacement)
      .replaceAll(/[\t\n\v\f\r\u0085\p{Zl}\p{Zp}]+/gu, " ")
      .replaceAll(/\p{Cc}/gu, "");
    // Preserve the drawn text for format-only replacements, e.g. a
    // discretionary hyphen needed by Find.
    return /^\p{Cf}+$/u.test(text)
      ? null
      : new ActualText(
          enableNormalization ? normalizeUnicode(text) : text,
          level,
          !!this.#intersector,
          state
        );
  }

  collect(chunk) {
    this.chunkCount++;
    const { fonts } = this;
    const intersector = this.#intersector;
    const { items, styles, lang } = chunk;
    for (let i = 0, ii = items.length; i < ii; i++) {
      const run = items[i];
      if (!run.glyphs) {
        if (run.hasEOL) {
          intersector?.addExtraChar("\n");
        }
        continue;
      }
      const font = this.#fonts.get(run.fontName);
      if (fonts && run.isActualText) {
        // Like a glyph drawing several characters.
        const { unicode, advance } = run.glyphs[0];
        fonts.addGlyph(font, unicode, advance);
      }
      const unmirrored = hasReflectedBaseline(run);
      inferSpaces(run, fonts, font, unmirrored);
      if (intersector) {
        intersectRun(intersector, run);
        continue;
      }
      const entry = getBidiRun(run, unmirrored, fonts, font);
      run.bidiRun = entry;
      items[i] = entry;
    }
    if (intersector) {
      return;
    }
    const content = this.#content;
    if (!content) {
      this.#content = { items, styles, lang };
      return;
    }
    for (const item of items) {
      content.items.push(item);
    }
    Object.assign(content.styles, styles);
  }

  attachMark(run, glyph, unicode, charSpacing) {
    if (this.#intersector) {
      return false;
    }
    glyph.unicode += unicode;
    glyph.charSpacing += charSpacing;
    const entry = run.bidiRun;
    if (entry) {
      // The evaluator may have yielded after emitting the base. Refresh its
      // bidi text while keeping the spacing measurements and glyph positions.
      const font = this.#fonts.get(run.fontName);
      Object.assign(entry, getBidiRun(run, entry.unmirrored, this.fonts, font));
    }
    return true;
  }

  #layoutItems(entries, getMetrics) {
    const items = [];
    for (const entry of entries) {
      appendUnorderedItem(entry, getMetrics, items);
    }
    return items;
  }

  addFont(name, font, heightScaled = false) {
    this.#fonts.set(name, font);
    if (heightScaled) {
      this.fonts?.addHeightScaledFont(font);
    }
  }

  send() {
    const content = this.#content;
    if (!content || this.#sink?.isCancelled) {
      return;
    }
    this.#content = null;
    content.items = this.fonts
      ? this.#fitItems(content.items, content.styles)
      : this.#layoutItems(content.items);
    this.#sink?.enqueue(content, content.items.length);
  }

  #fitItems(entries, styles) {
    const { fonts } = this;
    // Fit all spans before serializing the fonts, since fitting can add
    // fixed-width space glyphs to their advances.
    const metrics = new Map();
    const computeMetrics = font => fonts.getMetrics(font);
    const getFontMetrics = font =>
      metrics.getOrInsertComputed(font, computeMetrics);
    const getMetrics = name => getFontMetrics(this.#fonts.get(name));
    const items = this.#layoutItems(entries, getMetrics);
    compactSpaces(items, getMetrics);

    const textLayerFonts = new Map();
    const build = font => fonts.build(font, getFontMetrics(font));
    for (const name of Object.keys(styles)) {
      const textLayerFont = textLayerFonts.getOrInsertComputed(
        this.#fonts.get(name),
        build
      );
      if (textLayerFont) {
        styles[name].textLayerFont = textLayerFont;
      }
    }
    return items.filter(Boolean);
  }
}

export { TextExtraction, TextRuns };
