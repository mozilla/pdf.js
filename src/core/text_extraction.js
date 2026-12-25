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

import { AbortException, normalizeUnicode, Util } from "../shared/util.js";
import {
  addLigature,
  getAdvanceCodePoints,
  getJoinedAdvances,
  getKerningKey,
  getTextAdvance,
  isZeroWidth,
  mergeTextAdvances,
  reserveFixedSpace,
  roundTextGap,
  TextLayerFonts,
} from "./text_layer_font.js";
import {
  bidi,
  getBidiRunContext,
  getLogicalDirection,
  getRunBidiType,
  getSpaceBidiDir,
  getVisualPositions,
  hasBidiBoundaryTypes,
  isLtrMarkBase,
  isRtlGlyph,
  isStrongBidiType,
  reorderBidiRuns,
} from "./bidi.js";
import { reverseRange } from "./core_utils.js";
import { SpacingAccents } from "./accent_tables.js";
import { stringToPDFString } from "./string_utils.js";

// Check printable ASCII before the larger Unicode set.
const SIMPLE_ASCII = /^[\x20-\x7e]+$/;
// Fit these scripts and script-independent characters using the generated
// font's advances. Emoji presentation and variation selectors can change the
// glyphs used by the browser.
const SIMPLE_TEXT =
  /^[[ \p{scx=Latin}\p{scx=Greek}\p{scx=Cyrillic}\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}[\p{scx=Common}&&[\p{L}\p{N}]]\p{Mn}\p{P}\p{S}]--[\p{Emoji_Presentation}\p{Variation_Selector}]]+$/v;
// Arabic uses the contextual forms of the generated font.
const SIMPLE_RTL_TEXT =
  /^[[ \p{sc=Hebr}\p{sc=Arab}\p{Mn}\p{P}]--[\p{Nd}\p{Cf}]]+$/v;
// The Arabic letters joined by the browser, unlike the presentation forms.
const CURSIVE_REGEXP =
  /[[\p{sc=Arabic}&&\p{L}]--[\ufb50-\ufdff\ufe70-\ufefc]]/v;
const FORMAT_ONLY_ACTUAL_TEXT = Symbol("format-only ActualText");
// Firefox rounds spacing below this size to zero at 100% zoom.
const MIN_CSS_SPACING = 1 / 160;
const MAX_GLYPH_OVERLAP = 200;
const MAX_INLINE_SPACE = 600; // thousandths of an em
// Wider gaps can separate columns or leave room for text drawn out of order.
const MAX_LINE_GAP = 2; // font heights
// The runs of a line which the next run can be drawn next to.
const MAX_LINE_RUNS = 32;
const NON_SPACING_MARK = /^\p{Mn}+$/u;
// A letter, but not a modifier letter such as the spacing accent "ˆ".
const ACCENT_BASE = /^(?!\p{Lm})\p{L}\p{M}*$/u;
// The slant of the letter can shift a raised accent sideways.
const MAX_ACCENT_SLANT = 0.5;
// The shift of a copy drawn over a glyph, e.g. to make it look bold.
const MAX_OVERPRINT_SHIFT = 100; // thousandths of an em
// Ends the line in the reading order of `layoutBidiLines`.
const LINE_END = Symbol("line end");
// The nested marked content reordered as one entry of a line.
const MAX_LINE_GROUP_DEPTH = 8;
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
// One-em spans shifted by up to 1/9 em overlap by at least 80% of their union.
const MAX_ASCENT_SHIFT = 1 / 9; // em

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

function isSpaceGap(
  gap,
  charSpacing,
  explicit,
  spaceWidth,
  leftAdvance,
  rightAdvance,
  tracking = 0
) {
  // A whitespace glyph separates words even when the next glyph is moved
  // back over it (ISO 32000-2, 14.8.2.6.2).
  if (explicit) {
    return true;
  }
  // Tracking can occupy part of a word gap already encoded by the author.
  const threshold =
    (tracking > 0 ? 0.8 : 1) *
    getSpaceThreshold(spaceWidth, leftAdvance, rightAdvance);
  // A TJ can cancel a negative Tc, so the glyphs still touch.
  return (
    gap - charSpacing - tracking > threshold &&
    (charSpacing >= 0 || gap > MIN_SPACE_THRESHOLD)
  );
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

// Project the distance between two origins onto a shared baseline.
function getBaselineDistance(from, to, tolerance, length, vertical = false) {
  const axis = vertical ? 2 : 0;
  const a = from[axis],
    b = from[axis + 1],
    c = to[axis],
    d = to[axis + 1];
  const dot = a * c + b * d;
  if (dot <= 0 || Math.abs(a * d - b * c) > 1e-6 * dot) {
    return NaN;
  }
  const dx = to[4] - from[4],
    dy = to[5] - from[5];
  length ??= b === 0 ? Math.abs(a) : Math.hypot(a, b);
  return Math.abs(a * dy - b * dx) <= length * tolerance
    ? (a * dx + b * dy) / (vertical ? -length : length)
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

// A TJ can move the text over a preceding space. Measure from the center
// of the completed run to find the nearer edge. NaN, i.e. no space or not
// on the baseline, fails both the `> 0` and `<= 0` checks.
function getSpaceOffsetFromCenter(run) {
  const { pendingSpace, transform, height, scale, glyphs } = run;
  if (!pendingSpace) {
    return NaN;
  }
  const { offset, advance } = glyphs.at(-1);
  return (
    getBaselineDistance(transform, pendingSpace, height / 2, 1000 * scale) -
    ((offset + advance) * scale) / 2
  );
}

// The space between a run and the nearest run on its right on its line, drawn
// before it. With RTL text, e.g. a number following an Arabic word, they're
// read in that order.
function getSpaceOnRight(run, lineRuns) {
  if (!lineRuns.length || hasReflectedBaseline(run)) {
    return null;
  }
  const { transform, scale, height } = run;
  const axisLength = 1000 * scale;
  let right = null,
    nearest = Infinity;
  for (const other of lineRuns) {
    const r = other.transform;
    const distance = getBaselineDistance(
      transform,
      r,
      Math.min(height, other.height) / 2,
      axisLength
    );
    // An overlapping run on the right is the nearest one too.
    if (distance > 0 && distance < nearest && !hasReflectedBaseline(other)) {
      right = other;
      nearest = distance;
    }
  }
  if (!right || !(hasRtlGlyph(run) || hasRtlGlyph(right))) {
    return null;
  }
  const last = run.glyphs.at(-1);
  return getRunSpace(
    run,
    right,
    nearest - (last.offset + last.advance) * scale,
    getSpaceOffsetFromCenter(run) > 0 || getSpaceOffsetFromCenter(right) <= 0
  );
}

function getRunSpace(run, right, length, explicit) {
  const { glyphs, transform, scale } = run;
  const last = glyphs.at(-1);
  const end = last.offset + last.advance;
  // In the units of the right run, which can have another font size.
  const ratio = scale / right.scale;
  if (
    isSpaceGap(
      length / right.scale,
      last.charSpacing * ratio,
      explicit,
      right.spaceWidth,
      last.advance * ratio,
      right.glyphs[0].advance
    )
  ) {
    return makeSpaceItem(transform, end, length, run.fontName, "ltr");
  }
  return null;
}

// A TJ can leave gaps for text drawn in another pass. Project individual
// glyphs and explicit spaces onto the first run's baseline.
function getLtrLineParts(line) {
  const first = line[0];
  // Only a backwards move within this line calls for reordering. The first
  // run may refer to text outside a marked-content boundary.
  if (
    line.length < 2 ||
    first.checkRightGap ||
    first.leadingSpace ||
    !line.some(run => run.checkRightGap)
  ) {
    return null;
  }
  const axisLength = 1000 * first.scale;
  const positions = [],
    spaces = [];
  for (const run of line) {
    if (
      run.isActualText ||
      run.rtlOverride ||
      run.isArtifact !== first.isArtifact ||
      hasReflectedBaseline(run) ||
      hasRtlGlyph(run)
    ) {
      return null;
    }
    const origin = getBaselineDistance(
      first.transform,
      run.transform,
      POSITION_TOLERANCE,
      axisLength
    );
    if (!Number.isFinite(origin)) {
      return null;
    }
    let previousOffset = -Infinity;
    for (const glyph of run.glyphs) {
      const { offset, advance, charSpacing, spaceOffset } = glyph;
      // Negative character spacing can intentionally reverse the cursor.
      if (charSpacing < -advance || offset < previousOffset) {
        return null;
      }
      previousOffset = offset;
      if (Number.isFinite(spaceOffset)) {
        spaces.push(origin + spaceOffset);
      }
      positions.push({ run, glyph, x: origin + offset * run.scale });
    }
  }

  positions.sort((a, b) => a.x - b.x);
  spaces.sort((a, b) => b - a);
  const parts = [];
  for (let i = 0; i < positions.length; i++) {
    const { run, glyph, x } = positions[i];
    const left = positions[i - 1];
    if (left?.run === run) {
      // Keep consecutive glyphs together for tracking, kerning and fitting.
      parts.at(-1).glyphs.push(glyph);
      continue;
    }
    const part = { run, glyphs: [glyph] };
    parts.push(part);
    if (!left) {
      continue;
    }

    // Reject overlaps and separate columns. In small print even the
    // position tolerance can exceed a whole glyph.
    const leftWidth = left.glyph.advance * left.run.scale;
    const end = left.x + leftWidth;
    const gap = x - end;
    const tolerance = Math.min(
      POSITION_TOLERANCE,
      leftWidth / 4,
      (glyph.advance * run.scale) / 4
    );
    if (gap < -tolerance || gap >= Math.min(left.run.height, run.height)) {
      return null;
    }
    const spaceIndex = spaces.findLastIndex(s => s >= end - tolerance);
    spaces.length = spaceIndex + 1;
    part.gap = gap;
    part.explicit = spaceIndex >= 0 && spaces[spaceIndex] <= x + tolerance;
  }
  return parts;
}

function orderLtrLine(line) {
  const parts = getLtrLineParts(line);
  if (!parts) {
    return line;
  }

  // Commit only after validating the whole line. A later mark belongs to
  // the last fragment of its source run, whereas a pending break from the
  // page or a form ends the whole line.
  const ordered = [];
  for (const { run, glyphs, gap, explicit } of parts) {
    const part = { ...run, glyphs, leadingSpace: null, hasEOL: false };
    const left = ordered.at(-1);
    if (left) {
      glyphs[0].space = false;
      part.leadingSpace = getRunSpace(left, part, gap, explicit);
    }
    ordered.push(part);
    if (glyphs.at(-1) === run.glyphs.at(-1)) {
      run.tailPart = part;
    }
  }
  const lineEnd = ordered.at(-1);
  lineEnd.hasEOL = line.at(-1).hasEOL;
  for (const run of line) {
    run.lineEndPart = lineEnd;
  }
  return ordered;
}

function hasRtlGlyph(run) {
  return (run.hasRtlGlyph ??=
    run.logicalRTL || run.glyphs.some(({ unicode }) => isRtlGlyph(unicode)));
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

  #glyphCount = 0;

  #positions;

  #start = 0;

  #end = 0;

  #state;

  constructor(text, level, collectCenters, state = null, drawnRuns = null) {
    this.text = text;
    this.level = level;
    this.#state = state;
    this.#positions = collectCenters ? { chars: [...text], centers: [] } : null;
    // The drawn glyphs only give their metrics to the text layer font.
    this.drawnRuns = drawnRuns;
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
    this.#glyphCount++;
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
    this.drawnRuns?.flush();
    if (!this.#first || this.#state?.emitted) {
      return;
    }
    // A whitespace replacement separates words like a whitespace glyph.
    if (/^\s+$/.test(this.text)) {
      textRuns.addSpace(this.#first.transform);
    } else {
      textRuns.addActualText(
        this.#first,
        this.text,
        this.#start,
        this.#end - this.#start,
        this.#positions,
        // One glyph replaced by one code point is drawn like a plain glyph.
        this.#glyphCount === 1 && /^.$/su.test(this.text)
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

  // Most spaces are consumed by the next glyph. Only held glyphs and
  // new runs need to keep a copy of the position.
  #spaceTransform = new Float32Array(6);

  #space = null;

  #trackingStart = false;

  // A run followed by text below its line, which ends the line unless some
  // text comes back to its baseline.
  #pendingBreak = null;

  // The last horizontal runs flushed on the current line.
  #lineRuns = [];

  // Zero-advance RTL letters or a mark, held until the next glyph: some fonts
  // draw them ahead of the cursor, which then moves back to draw a glyph under
  // them.
  #zeroAdvance = [];

  // The original of the last dropped glyph, used to find the rest of a copy.
  #overprinted = null;

  // A run doesn't mix glyphs with and without the override.
  rtlOverride = false;

  // Open artifact sequences hide their glyphs from assistive technology.
  artifactDepth = 0;

  constructor(emit, textExtraction) {
    this.#emit = emit;
    this.#textExtraction = textExtraction;
  }

  addSpace(transform) {
    this.#spaceTransform.set(transform);
    this.#space = this.#spaceTransform;
  }

  #clearSpacing() {
    this.#space = null;
    this.#trackingStart = false;
  }

  resetTracking() {
    this.#trackingStart = true;
  }

  addActualText(
    { fontName, transform, rise, charSpacing, spaceWidth, vertical },
    unicode,
    start,
    advance,
    positions,
    singleGlyph
  ) {
    if (!singleGlyph) {
      // Keep the replacement in one item with its own fitting.
      this.flush();
    }
    // No word break between consecutive replacements (ISO 32000-1, 14.9.4).
    const joined = !this.#space && !!this.#prevRun?.isActualText;
    this.#textExtraction.addReplacementGlyph(fontName, unicode, advance);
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
      /* lookAhead = */ singleGlyph,
      /* isActualText = */ true
    );
    const run = this.#run;
    if (run && !singleGlyph) {
      run.isActualText = true;
      if (joined) {
        run.leadingSpace = null;
        run.checkRightGap = false;
      }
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
    vertical,
    isActualText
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
      isActualText,
      charSpacing,
      spaceWidth,
      space: this.#space?.slice(),
      trackingStart: this.#trackingStart,
    });
    this.#clearSpacing();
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
        /* lookAhead = */ false,
        zero.isActualText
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
    lookAhead = true,
    isActualText = false
  ) {
    const overprinted = this.#overprinted;
    if (
      overprinted &&
      advance === 0 &&
      !isActualText &&
      isZeroWidth(unicode) &&
      overprinted.run.glyphs[overprinted.index].unicode.includes(unicode)
    ) {
      // A mark of the copy.
      return;
    }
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
        vertical,
        isActualText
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
      checkRightGap = false,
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
      // The cursor can move back from the end of a glyph, e.g. to draw a
      // spacing accent or a copy over a glyph.
      const movesBack = along < -POSITION_TOLERANCE;
      this.#overprinted =
        !held && !isActualText && advance > 0
          ? this.#findOverprint(
              fontName,
              transform,
              unicode,
              advance,
              movesBack
            )
          : null;
      if (this.#overprinted) {
        // Keep the first drawn glyph, and the cursor after it.
        this.#clearSpacing();
        return;
      }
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
      const canAttach = run && sameFontAndAxes && !this.#space;
      if (canAttach && shift <= height && isZeroWidth(unicode)) {
        // Keep the mark with its base for bidi and kerning. Preserve the
        // PDF advance and text-state spacing when the mark moves the cursor.
        base.unicode += unicode;
        base.advance += advance;
        base.charSpacing += charSpacing;
        return;
      }
      if (
        canAttach &&
        !vertical &&
        !held &&
        !isActualText &&
        !base.isActualText &&
        this.#composeSpacingAccent(
          transform,
          textRise,
          unicode,
          isUnicodeVisual,
          advance,
          charSpacing,
          along
        )
      ) {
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
      // Allow rounding errors at the cutoff so a 200-unit TJ can still be
      // kerning.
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
        run.rtlOverride !== (this.rtlOverride && !vertical) ||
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
        // A whitespace glyph still separates the words when the next one
        // overlaps the previous glyph but starts after its origin.
        if (
          (!backwards || (this.#space && !rtl && !movesBack)) &&
          !farRTL &&
          a * pa + b * pb > 0 &&
          isSpaceGap(
            gap,
            // Flushing the previous run can drop a Type 3 word space Tc.
            rtl ? charSpacing : base.charSpacing,
            this.#space,
            prevSpaceWidth,
            base.advance,
            advance
          )
        ) {
          leadingSpace = makeSpaceItem(
            rtl ? transform : prevTransform,
            leftAdvance,
            gap * prevScale,
            rtl ? fontName : prevFontName,
            vertical ? "ttb" : "ltr"
          );
        } else if ((backwards || farRTL) && !vertical) {
          // The gap is known once the new run ends.
          checkRightGap = true;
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
      rtlOverride: this.rtlOverride && !vertical,
      isArtifact: this.artifactDepth > 0,
      leadingSpace,
      checkRightGap,
      pendingSpace: leadingSpace ? null : this.#space?.slice(),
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
    let space = glyphs.length > 0 && !!this.#space,
      trackingStart = this.#trackingStart;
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
    if (this.#space && !vertical) {
      // If another run fills this gap, the space can end up beside a
      // different glyph. Keep its position along the run in page units.
      glyph.spaceOffset = getBaselineDistance(
        start,
        this.#space,
        POSITION_TOLERANCE,
        1000 * scale
      );
    }
    this.#clearSpacing();
    if (isActualText) {
      glyph.isActualText = true;
    }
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

  // Find the original of a glyph drawn again to fake bold text or a shadow.
  #findOverprint(fontName, transform, unicode, advance, movesBack) {
    const tolerance = Math.min(MAX_OVERPRINT_SHIFT, advance / 4);
    // A copy can repeat the last matched glyph or advance in either direction
    // through the run.
    const overprinted = this.#overprinted;
    const match =
      (overprinted &&
        this.#findOverprintInRun(
          overprinted.run,
          fontName,
          transform,
          unicode,
          advance,
          tolerance,
          overprinted.index
        )) ??
      this.#findOverprintInRun(
        this.#run,
        fontName,
        transform,
        unicode,
        advance,
        tolerance
      );
    // The original can be in a run flushed at a marked-content boundary. Look
    // for it when the glyph moves back or starts a run.
    if (match || (!movesBack && this.#run)) {
      return match;
    }
    const lineRuns = this.#lineRuns;
    for (let i = lineRuns.length - 1; i >= 0; i--) {
      const original = this.#findOverprintInRun(
        lineRuns[i],
        fontName,
        transform,
        unicode,
        advance,
        tolerance
      );
      if (original) {
        return original;
      }
    }
    return null;
  }

  // Only the glyphs next to `previousIndex` are checked, when it's defined.
  #findOverprintInRun(
    run,
    fontName,
    transform,
    unicode,
    advance,
    tolerance,
    previousIndex
  ) {
    if (
      !run ||
      run.fontName !== fontName ||
      run.isActualText ||
      // Keep the visible text drawn over an artifact shadow.
      (run.isArtifact && this.artifactDepth === 0) ||
      !hasSameAxes(run.transform, transform)
    ) {
      return null;
    }
    const { glyphs, scale } = run;
    const offset =
      getBaselineDistance(
        run.transform,
        transform,
        tolerance * scale,
        1000 * scale,
        run.vertical
      ) / scale;
    const first = glyphs[0].offset;
    const last = glyphs.at(-1).offset;
    if (
      Number.isNaN(offset) ||
      offset < Math.min(first, last) - tolerance ||
      offset > Math.max(first, last) + tolerance
    ) {
      return null;
    }
    let start = 0,
      end = glyphs.length;
    if (previousIndex !== undefined) {
      start = Math.max(0, previousIndex - 1);
      end = Math.min(end, previousIndex + 2);
    }
    for (let index = end - 1; index >= start; index--) {
      const glyph = glyphs[index];
      if (
        Math.abs(glyph.offset - offset) <= tolerance &&
        Math.abs(glyph.advance - advance) < 1 &&
        !glyph.isActualText &&
        glyph.unicode.startsWith(unicode)
      ) {
        return { run, index };
      }
    }
    return null;
  }

  // Compose a spacing accent with the letter it's painted over, in either draw
  // order.
  #composeSpacingAccent(
    transform,
    textRise,
    unicode,
    isUnicodeVisual,
    advance,
    charSpacing,
    along
  ) {
    const run = this.#run;
    const previous = this.#prevGlyph;
    const prevTransform = this.#prevTransform;
    const previousAccent = SpacingAccents.get(previous.unicode);
    const accent = previousAccent ?? SpacingAccents.get(unicode);
    if (!accent) {
      return false;
    }
    let letter = previousAccent ? unicode : previous.unicode;
    if (!ACCENT_BASE.test(letter)) {
      return false;
    }

    // Both glyphs share the same axes. Measure their separation in text space
    // so rotation, reflection, and shear do not affect the overlap test.
    const origin = [transform[4], transform[5]];
    Util.applyInverseTransform(origin, prevTransform);
    const centerOffset = 1000 * origin[0] + (advance - previous.advance) / 2;
    const rise = (previousAccent ? -1000 : 1000) * origin[1];
    const letterAdvance = previousAccent ? advance : previous.advance;
    const tolerance = letterAdvance / 4 + Math.max(0, rise) * MAX_ACCENT_SLANT;
    if (!(Math.abs(rise) <= 500 && Math.abs(centerOffset) <= tolerance)) {
      return false;
    }
    if (previousAccent) {
      // Give the accent's glyph the letter's position and metrics.
      if (run.glyphs.length === 1) {
        if (run.leadingSpace) {
          run.leadingSpace.width = Math.max(0, run.leadingSpace.width + along);
        }
        run.transform.set(transform);
      } else {
        previous.offset += along / run.scale;
      }
      previous.advance = advance;
      previous.charSpacing = charSpacing;
      previous.isUnicodeVisual = isUnicodeVisual;
      prevTransform.set(transform);
      this.#prevTextRise = textRise;
    }
    // Positioning the accent doesn't start a tracking measurement.
    this.#trackingStart = false;
    const [marks, above] = accent;
    // An accent above a dotless i or j replaces the dot.
    if (above) {
      letter = letter.replace("\u0131", "i").replace("\u0237", "j");
    }
    previous.unicode = (letter + marks).normalize("NFC");
    this.#textExtraction.addReplacementGlyph(
      run.fontName,
      previous.unicode,
      previous.advance
    );
    return true;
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
      const { before } = pending;
      before.hasEOL = true;
      // The preceding run may already have been collected for layout, and
      // its line reordered.
      const entry = (before.lineEndPart ?? before).bidiRun;
      if (entry) {
        entry.hasEOL = true;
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
    const lineRuns = this.#lineRuns;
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
        if (this.#overprinted?.run === run) {
          this.#overprinted.index = glyphs.length - 1 - this.#overprinted.index;
        }
      }
      if (run.spaceWidth === null) {
        // Runs in the same font on a line share their word gap.
        const previous = lineRuns.at(-1);
        run.wordGap = normalizeType3Spacing(
          run.glyphs,
          previous?.fontName === run.fontName ? previous.wordGap : 0
        );
      }
      if (run.checkRightGap) {
        run.leadingSpace = getSpaceOnRight(run, lineRuns);
      }
      run.hasEOL = hasEOL;
      this.#emit(run);
      if (!hasEOL && !run.vertical) {
        if (lineRuns.length === MAX_LINE_RUNS) {
          lineRuns.shift();
        }
        lineRuns.push(run);
      }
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
    if (hasEOL) {
      lineRuns.length = 0;
    }
  }

  reset() {
    this.settlePendingBreak();
    this.flush();
    this.#prevRun = this.#prevGlyph = this.#overprinted = null;
    this.#lineRuns.length = 0;
    this.#space = null;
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

// Some Type 3 producers encode word spaces with Tc and cancel it with TJ
// inside words (bug 1874852). A short run may only contain a word gap, so Tc
// is also matched against the last word gap in the same font on the line.
function normalizeType3Spacing(glyphs, wordGap) {
  let i = 0;
  while (i < glyphs.length) {
    const left = glyphs[i],
      right = glyphs[i + 1];
    const { charSpacing } = left;
    // At the end of a run only the left advance is known. Tc can still
    // match a word gap measured earlier on this line.
    const threshold = getSpaceThreshold(
      null,
      left.advance,
      right?.advance ?? 0
    );
    if (charSpacing <= threshold) {
      const gap = right ? getGap(left, right) : 0;
      if (!charSpacing && gap > threshold) {
        wordGap = gap;
      }
      i++;
      continue;
    }
    const start = i;
    // Require a close match even for wide glyphs.
    const tolerance = Math.min(threshold, charSpacing / 4);
    let isWordGap = Math.abs(charSpacing - wordGap) < tolerance;
    do {
      isWordGap ||=
        i + 1 < glyphs.length &&
        Math.abs(getGap(glyphs[i], glyphs[i + 1])) < tolerance;
      i++;
    } while (i < glyphs.length && glyphs[i].charSpacing === charSpacing);
    if (isWordGap) {
      for (let j = start; j < i; j++) {
        glyphs[j].charSpacing = 0;
      }
    }
  }
  return wordGap;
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
      right.space = isSpaceGap(
        gap,
        left.charSpacing,
        right.space,
        spaceWidth,
        left.advance,
        right.advance,
        pairTracking
      );
      if (!fonts) {
        continue;
      }
      const adjustedGap = gap - left.charSpacing - pairTracking;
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

// Whether the text can be fitted with the advances of a generated font.
function isSimpleText(str, rtl) {
  return rtl
    ? SIMPLE_RTL_TEXT.test(str)
    : SIMPLE_ASCII.test(str) || SIMPLE_TEXT.test(str);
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
    // The advances of the letters depend on their contextual forms.
    !CURSIVE_REGEXP.test(visualText) &&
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
  { glyphs, first, last, tolerance, endDelta },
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
  return Math.abs(error + endDelta) <= tolerance;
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

// The glyphs are in visual order and the browser shapes them in logical order.
function getVisualJoinedAdvances(glyphs, first, last, font) {
  const parts = [];
  for (let i = last; i >= first; i--) {
    parts.push(glyphs[i]);
    if (i > first && glyphs[i].space) {
      parts.push(" ");
    }
  }
  return getJoinedAdvances(parts, font)
    .filter((_, i) => parts[i] !== " ")
    .reverse();
}

// Compute the spacing the browser needs on top of the generated font's
// advances to reach each glyph's position in the PDF.
function measureGlyphGaps(
  glyphs,
  first,
  last,
  font,
  tolerance,
  joinedWidths,
  rule
) {
  const { kerning } = font;
  const codePoints = [];
  let previousWidth, previousLastCodePoint, previousLength;
  for (let i = first; i <= last; i++) {
    const glyph = glyphs[i];
    const { space, unicode } = glyph;
    // Joined forms and ligatures have their own advances. Leave codePoints
    // empty to skip kerning on both sides of those glyphs.
    codePoints.length = 0;
    let width;
    if (joinedWidths) {
      width = joinedWidths[i - first];
    } else if (rule && glyph.ligature) {
      width = rule.advance * 1000;
    } else {
      width = getTextAdvance(unicode, font, codePoints);
      if (!codePoints.length) {
        return false;
      }
    }
    if (!Number.isFinite(width) || unicode.includes(" ")) {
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
    if (i > first) {
      const kern =
        space || !previousLength || !codePoints.length
          ? 0
          : (kerning.get(getKerningKey(previousLastCodePoint, codePoints[0])) ??
            0);
      glyph.delta = glyph.offset - glyphs[i - 1].offset - previousWidth - kern;
      // Letter spacing would break cursive joining.
      glyph.letterCount = joinedWidths ? 0 : previousLength + Number(space);
    }
    previousWidth = width;
    previousLastCodePoint = codePoints.at(-1);
    previousLength = codePoints.length;
  }
  return true;
}

// Split only where the line assigns different levels within one font run.
// Keep each glyph at its original offset, including on a reflected baseline.
function splitBidiRun(
  run,
  parts,
  unmirrored,
  fonts,
  font,
  levels,
  start,
  append
) {
  for (let i = 0; i < parts.length;) {
    const level = levels[start + i];
    if (parts[i] === " ") {
      const left = parts[i + (unmirrored ? 1 : -1)];
      const right = parts[i + (unmirrored ? -1 : 1)];
      const item = makeSpaceItem(
        run.transform,
        left.offset + left.advance,
        getGap(left, right) * run.scale,
        run.fontName,
        "ltr"
      );
      if (unmirrored) {
        unmirrorTransform(item.transform, item.width);
      }
      append({ item }, level);
      i++;
      continue;
    }
    const first = i++;
    // Keep the spaces between glyphs at the same level in the slice.
    while (
      i < parts.length &&
      levels[start + i] === level &&
      (parts[i] !== " " ||
        (i + 1 < parts.length && levels[start + i + 1] === level))
    ) {
      i++;
    }
    const slice = parts.slice(first, i).filter(part => part !== " ");
    if (unmirrored) {
      slice.reverse();
    }
    // Any preceding gap has its own item.
    if (slice[0].space) {
      slice[0] = { ...slice[0], space: false };
    }
    append(
      getBidiRun({ ...run, glyphs: slice }, unmirrored, fonts, font),
      level
    );
  }
}

function getBidiRun(run, unmirrored, fonts, font) {
  const { glyphs, vertical, rtlOverride } = run;
  const item = makeTextItem(run, 0, glyphs.length - 1, "");
  if (unmirrored) {
    unmirrorTransform(item.transform, item.width);
  }
  let type = rtlOverride ? "R" : undefined;
  let types, split, reverse, bidiContext, bidiParts;
  if (run.isActualText) {
    // The replacement is already in logical order.
    item.str = glyphs[0].unicode;
    if (!vertical) {
      item.dir = rtlOverride ? "rtl" : getLogicalDirection(item.str);
    }
    type ??= getRunBidiType(item);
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
    const { str, dir, mixed } = bidi(parts, -1, vertical, {
      onMirror,
      returnMixedTypes: parts.length > 1,
      rtlOverride,
    });
    item.str = str;
    item.dir = dir;
    if (
      fonts &&
      dir === "rtl" &&
      CURSIVE_REGEXP.test(str) &&
      isReversedText(str, parts)
    ) {
      fonts.addJoiningForms(font, parts.toReversed());
    }
    types = mixed?.types;
    bidiContext = mixed?.bidiContext;
    type ??= getRunBidiType(item, !vertical && parts.length > 1);
    if (type === null) {
      types ??= parts.map(part =>
        getRunBidiType({ str: part.unicode ?? part, dir: "ltr" })
      );
    } else if (
      !types &&
      !rtlOverride &&
      !vertical &&
      parts.length > 1 &&
      isStrongBidiType(type) &&
      hasBidiBoundaryTypes(parts, type)
    ) {
      // Classify the glyphs only if this run is later reordered with a line.
      bidiParts = parts;
    }
    if (types || bidiParts) {
      split = (levels, start, append) =>
        splitBidiRun(
          run,
          parts,
          unmirrored,
          fonts,
          font,
          levels,
          start,
          append
        );
    }
    if (
      !vertical &&
      !isStrongBidiType(type) &&
      type !== "EN" &&
      type !== "AN" &&
      (parts.length > 1 || /\p{Bidi_Mirrored}/u.test(item.str))
    ) {
      // An odd line level reverses neutral glyphs even when none is mirrored.
      reverse = () => {
        item.str = bidi(parts, 1, false, { onMirror }).str;
      };
    }
  }
  // Only the fitter needs the original run.
  return {
    item,
    leadingSpace: run.leadingSpace,
    hasEOL: run.hasEOL,
    run: fonts ? run : null,
    unmirrored,
    type,
    types,
    bidiContext,
    bidiParts,
    split,
    reverse,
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

  if (run.isActualText) {
    // Keep the individual advances when they fit with the PDF's character
    // spacing. A span-wide ligature would split selection evenly.
    const { advance, charSpacing } = glyphs[0];
    const codePoints = [];
    const width =
      getTextAdvance(item.str, font, codePoints) +
      (codePoints.length - 1) * charSpacing;
    if (Math.abs(width - advance) <= POSITION_TOLERANCE / run.scale) {
      item.letterSpacing = charSpacing / 1000;
      items.push(item);
      return;
    }
  }

  let first = 0;
  for (let i = 0; i <= last; i++) {
    const { ligature, unicode, advance } = glyphs[i];
    if (!ligature) {
      continue;
    }
    const rule = addLigature(font, unicode, advance);
    // Enable the feature across the run only if it matches this glyph alone.
    const canInline =
      first === 0 &&
      last > 0 &&
      rule &&
      SIMPLE_ASCII.test(item.str) &&
      glyphs.findLastIndex(glyph => glyph.ligature) === i &&
      item.str.indexOf(unicode) === item.str.lastIndexOf(unicode);
    if (canInline && fitSpan(run, item, font, items, 0, last, { rule })) {
      return;
    }
    if (first < i) {
      layoutPlainSpan(first, i - 1);
    }
    const span = last === 0 ? item : makeTextItem(run, i, i, unicode);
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

// In cursive text, keep neighboring words with letters together. Parts without
// letters can use letter spacing and fit each glyph independently.
function* getCursiveParts(glyphs, start, last) {
  let partStart = start,
    cursive;
  for (let first = start, end; first <= last; first = end) {
    let wordCursive = false;
    end = first;
    do {
      wordCursive ||= /\p{L}/u.test(glyphs[end].unicode);
      end++;
    } while (end <= last && !glyphs[end].space);
    if (first > start && cursive !== wordCursive) {
      yield [partStart, first - 1, cursive];
      partStart = first;
    }
    cursive = wordCursive;
  }
  yield [partStart, last, cursive];
}

function layoutSpan(
  { run, item: fullItem, unmirrored },
  font,
  items,
  start,
  last,
  visualText
) {
  const { glyphs, vertical } = run;
  const { str, dir } = fullItem;
  const rtl = dir === "rtl";
  // Use browser measurement for mixed bidi and other kinds of shaping.
  const simpleOrder =
    isSimpleText(str, rtl) &&
    str === (rtl ? getSpanText(glyphs, start, last, !unmirrored) : visualText);
  if (!simpleOrder) {
    appendTextItem(run, start, fullItem, items);
    return;
  }
  if (unmirrored || (vertical && !fullItem.width)) {
    appendTextItem(
      run,
      start,
      widthFittedItem(fullItem, font, visualText),
      items
    );
    return;
  }
  const firstItem = items.length;
  const parts =
    rtl && CURSIVE_REGEXP.test(str)
      ? getCursiveParts(glyphs, start, last)
      : [[start, last, false]];
  for (const [first, end, cursive] of parts) {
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
    fitSpan(run, item, font, items, first, end, { cursive });
  }
  if (rtl) {
    reverseRange(items, firstItem);
  }
}

function fitSpan(run, fullItem, font, items, start, last, { cursive, rule }) {
  const { glyphs, scale, vertical } = run;
  const { dir } = fullItem;
  const rtl = dir === "rtl";
  const fontSize = vertical ? fullItem.width : fullItem.height;
  const tolerance = POSITION_TOLERANCE / scale;
  const minSpacing = (1000 * MIN_CSS_SPACING) / fontSize;
  const joinedWidths =
    cursive && getVisualJoinedAdvances(glyphs, start, last, font);
  // If a glyph cannot be measured, only split at the wide gaps.
  const fit = measureGlyphGaps(
    glyphs,
    start,
    last,
    font,
    tolerance,
    joinedWidths,
    rule
  );

  const getSpacing = (first, end) => {
    // The last glyph has no following origin to constrain its width.
    const endDelta = cursive
      ? joinedWidths[end - start] - glyphs[end].advance
      : 0;
    return fitSpacing(
      { glyphs, first, last: end, tolerance, endDelta },
      minSpacing,
      font
    );
  };

  // Find a fitting prefix of what remains, preferably ending at a word
  // boundary. Galloping and a loop keep many short spans cheap and shallow.
  function appendFitted(startGlyph, end) {
    const ends = [];
    for (let i = startGlyph; i < end; i++) {
      // Keep each cursive word together to preserve its contextual forms.
      if (!cursive || glyphs[i + 1].space) {
        ends.push(i);
      }
    }
    ends.push(end);
    let fails = ends.length - 1;
    for (let startIndex = 0; startIndex < ends.length;) {
      const first = startIndex ? ends[startIndex - 1] + 1 : startGlyph;
      let fits = startIndex;
      for (let step = 1; fits + step < fails; step *= 2) {
        if (!getSpacing(first, ends[fits + step])) {
          fails = fits + step;
          break;
        }
        fits += step;
      }
      while (fails - fits > 1) {
        const middle = (fits + fails) >> 1;
        if (getSpacing(first, ends[middle])) {
          fits = middle;
        } else {
          fails = middle;
        }
      }
      let split = fits;
      if (!cursive && ends[fits] < end) {
        for (let i = fits; i >= startIndex; i--) {
          if (glyphs[ends[i] + 1].space) {
            if (i === fits || getSpacing(first, ends[i])) {
              split = i;
            }
            break;
          }
        }
      }
      emit(first, ends[split], getSpacing(first, ends[split]));
      startIndex = split + 1;
      fails = ends.length;
    }
  }

  function append(first, end) {
    const advance = fit && first === end && glyphs[first].textLayerAdvance;
    const spacing = fit && !advance ? getSpacing(first, end) : undefined;
    if (rule) {
      // Letter spacing inside a ligature depends on the shaping engine.
      if (spacing?.letterSpacing !== 0) {
        return false;
      }
      fullItem.textLayerLigature = rule.feature;
    }
    if (spacing === null) {
      appendFitted(first, end);
    } else {
      emit(first, end, spacing, advance);
    }
    return true;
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
      widthFittedItem(item, font, getSpanText(glyphs, first, end, false));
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
      if (rule) {
        return false;
      }
      append(first, i - 1);
      first = i;
    }
  }
  return append(first, last);
}

// Intersect glyphs in line order using their original positions.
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

// Both origins are at the left edge of a horizontal span, including when
// its baseline is rotated. Allow neighboring font sizes to shift it slightly.
function followsOnBaseline(left, right, allowOverlap) {
  const height = Math.max(left.height, right.height);
  // A smaller run can be raised, e.g. a footnote call.
  const distance = getBaselineDistance(
    left.transform,
    right.transform,
    height / 2
  );
  if (!(distance > 0)) {
    return false;
  }
  const gap = distance - left.width;
  // Joining RTL letters can overlap across a font change.
  const overlap = allowOverlap
    ? Math.max(
        POSITION_TOLERANCE,
        Math.min(left.width, right.width, left.height, right.height) / 2
      )
    : POSITION_TOLERANCE;
  return gap >= -overlap && gap <= MAX_LINE_GAP * height;
}

function getLineOrder(previous, entry, space) {
  const { item } = entry;
  const allowOverlap = previous.type === "R" && entry.type === "R";
  if (followsOnBaseline(space ?? previous.item, item, allowOverlap)) {
    return 1;
  }
  return followsOnBaseline(item, previous.item, allowOverlap) ? -1 : 0;
}

function hasRtlRun(entry) {
  return entry.type === "R" || entry.hasRTL || entry.bidiContext?.hasRTL;
}

// Within a directional sequence the drawing order doesn't matter. On an
// RTL line each run of a new sequence must start to the left of all the
// runs of the previous ones. Ignore weak and neutral runs until bidi
// resolves them.
function hasRtlSequenceOrder(runs, position) {
  let previousType,
    leftmost = Infinity,
    previousLeft = Infinity;
  for (const run of runs) {
    if (!isStrongBidiType(run.type)) {
      continue;
    }
    if (run.type !== previousType) {
      previousLeft = leftmost;
      previousType = run.type;
    }
    const x = position(run);
    if (x >= previousLeft) {
      return false;
    }
    leftmost = Math.min(leftmost, x);
  }
  // We need at least one change of direction.
  return previousLeft < Infinity;
}

function sortRunsOnBaseline(runs) {
  const [a, b] = runs[0].item.transform;
  function position({ item }) {
    const t = item.transform;
    return t[4] * a + t[5] * b;
  }
  // Infer the base from drawing order before sorting into visual order.
  const rtlBase = hasRtlSequenceOrder(runs, position);
  runs.sort(
    (left, right) =>
      // A space whose advance was cancelled precedes the run at its origin.
      position(left) - position(right) ||
      (right.type === "WS") - (left.type === "WS")
  );
  return rtlBase;
}

// Whether two runs meet on their baseline, possibly in different fonts.
function isNextTo(left, right) {
  return (
    Math.abs(
      getBaselineDistance(
        left.transform,
        right.transform,
        Math.min(left.height, right.height) / 2
      ) - left.width
    ) <= POSITION_TOLERANCE
  );
}

function touchesEnd(left, right) {
  const { transform } = left;
  const next = right.transform;
  if (!hasSameAxes(transform, next)) {
    return false;
  }
  const a = transform[0],
    b = transform[1];
  const width = left.width / (b === 0 ? Math.abs(a) : Math.hypot(a, b));
  // The positions are single precision floats.
  return (
    Math.hypot(
      next[4] - transform[4] - a * width,
      next[5] - transform[5] - b * width
    ) <= EDGE_TOLERANCE
  );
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

function beginsMarkedContent(entry) {
  return entry.type?.startsWith("beginMarkedContent");
}

// A wide gap on the left of a run drawn after the one on its right can be
// filled by text drawn later, e.g. the start of a line drawn after its end:
// the space then ends up between two touching items.
function dropFilledSpaces(items) {
  let j = 0;
  for (let i = 0; i < items.length; i++) {
    const space = items[i];
    const prev = items[j - 1],
      next = items[i + 1];
    if (
      space.str === " " &&
      space.dir !== "ttb" &&
      !space.hasEOL &&
      space.width > MAX_LINE_GAP * space.height &&
      prev?.str &&
      next?.str &&
      prev.dir !== "ttb" &&
      next.dir !== "ttb" &&
      (isNextTo(next, prev) || isNextTo(prev, next))
    ) {
      continue;
    }
    items[j++] = space;
  }
  items.length = j;
  return items;
}

// Keep the last drawn run at the end of the line. For backward runs the
// baseline sort will put the gap on its right.
function appendLineEntry(line, entry, space) {
  if (space) {
    line.push({ item: space, type: "WS" });
  }
  line.push(entry);
}

function getLeadingSpace(entry, previous) {
  const { leadingSpace } = entry;
  return leadingSpace && previous && (previous.group || entry.group)
    ? trimSpaceToGroupGap(leadingSpace, previous.item, entry.item)
    : leadingSpace;
}

// The marked content drawn as a part of a line, e.g. a footnote call, as one
// entry reordered with the line.
function getLineGroup(entries, start, depth = 0) {
  if (depth > MAX_LINE_GROUP_DEPTH) {
    return null;
  }
  // The end of the previous line, found at the first glyph of this one.
  let i = start + 1;
  const next = entries[i];
  const lineEnd = next?.str === "" && next.hasEOL ? entries[i++] : null;
  const group = [];
  let outOfOrder = false;
  for (const ii = entries.length; i < ii; i++) {
    let entry = entries[i];
    if (beginsMarkedContent(entry)) {
      const nested = getLineGroup(entries, i, depth + 1);
      if (!nested || nested.lineEnd) {
        return null;
      }
      entry = nested.entry;
      i = nested.endIndex;
    }
    const previous = group.at(-1);
    const { item } = entry;
    if (!item) {
      if (entry.type !== "endMarkedContent" || !previous) {
        return null;
      }
      return {
        entry: makeLineGroup(
          entries[start],
          group,
          entry,
          outOfOrder,
          previous.hasEOL
        ),
        lineEnd,
        endIndex: i,
      };
    }
    if (item.dir === "ttb" || previous?.hasEOL) {
      return null;
    }
    if (previous) {
      const order = getLineOrder(previous, entry);
      if (!order) {
        return null;
      }
      outOfOrder ||= order < 0;
      appendLineEntry(group, entry, getLeadingSpace(entry, previous));
    } else {
      group.push(entry);
    }
  }
  return null;
}

function makeLineGroup(begin, group, end, outOfOrder, hasEOL) {
  const first = group[0];
  // An LTR group can contain RTL runs that need visual ordering.
  const hasRTL = group.some(hasRtlRun);
  const rtlBase = outOfOrder && hasRTL && sortRunsOnBaseline(group);
  // Weak runs get their direction from the surrounding line.
  const sortOnBaseline =
    outOfOrder && !hasRTL ? () => sortRunsOnBaseline(group) : null;
  const bidiContext = getBidiRunContext(group);
  let { item, type } = first;
  if (group.length > 1) {
    const { firstStrong, lastStrong } = bidiContext;
    type = firstStrong === lastStrong ? (firstStrong ?? "ON") : "L";
    item = getLineGroupBounds(group, type === "R" ? "rtl" : "ltr");
  }
  return {
    item,
    type,
    begin,
    group,
    end,
    rtlBase,
    sortOnBaseline,
    bidiContext,
    hasRTL,
    leadingSpace: first.leadingSpace,
    hasEOL,
  };
}

function getLineGroupBounds(group, dir) {
  const t = group[0].item.transform;
  const length = Math.hypot(t[0], t[1]);
  let height = 0,
    left = 0,
    right = 0,
    transform = t;
  for (const { item } of group) {
    const r = item.transform;
    const along = ((r[4] - t[4]) * t[0] + (r[5] - t[5]) * t[1]) / length;
    if (along < left) {
      left = along;
      transform = r;
    }
    right = Math.max(right, along + item.width);
    height = Math.max(height, item.height);
  }
  return {
    dir,
    transform,
    width: right - left,
    height,
  };
}

// A space measured between the glyphs in painting order can extend into the
// groups on either side. Keep the portion between their visual bounds.
function trimSpaceToGroupGap(space, left, right) {
  const { transform, width } = space;
  const tolerance = Math.max(left.height, right.height) / 2;
  const scale = Math.hypot(transform[0], transform[1]);
  let leftStart = getBaselineDistance(
    transform,
    left.transform,
    tolerance,
    scale
  );
  let rightStart = getBaselineDistance(
    transform,
    right.transform,
    tolerance,
    scale
  );
  if (leftStart > rightStart) {
    [leftStart, rightStart] = [rightStart, leftStart];
    [left, right] = [right, left];
  }
  const leftEnd = leftStart + left.width;
  const spansGap =
    leftStart <= EDGE_TOLERANCE &&
    leftEnd >= -EDGE_TOLERANCE &&
    rightStart <= width + EDGE_TOLERANCE &&
    rightStart + right.width >= width - EDGE_TOLERANCE;
  if (!spansGap) {
    return space;
  }
  const start = Math.max(0, leftEnd);
  const gap = Math.min(width, rightStart) - start;
  if (gap <= EDGE_TOLERANCE) {
    return null;
  }
  if (gap >= width - EDGE_TOLERANCE) {
    return space;
  }
  return makeSpaceItem(
    transform,
    (1000 * start) / scale,
    gap,
    space.fontName,
    space.dir
  );
}

function markLineEnd(items) {
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].str !== undefined) {
      items[i].hasEOL = true;
      return;
    }
  }
}

// Whether a run can be fitted, with its text being its glyphs in visual order.
function canFitRun({ run, item, unmirrored }) {
  const { str, dir } = item;
  const rtl = dir === "rtl";
  return (
    !run.vertical &&
    !run.isActualText &&
    !unmirrored &&
    isSimpleText(str, rtl) &&
    str === getSpanText(run.glyphs, 0, run.glyphs.length - 1, rtl)
  );
}

// Join two consecutive entries in reading order.
function mergeEntries(previous, next, space, getMetrics) {
  const previousRun = previous.run,
    nextRun = next?.run;
  const { dir } = previous.item;
  if (
    !nextRun ||
    dir !== next.item.dir ||
    !hasSameAxes(previousRun.transform, nextRun.transform) ||
    !canFitRun(previous) ||
    !canFitRun(next)
  ) {
    return null;
  }
  // The glyphs are in visual order.
  const [first, second] =
    dir === "rtl" ? [nextRun, previousRun] : [previousRun, nextRun];
  const { transform, scale } = first;
  const shift =
    getBaselineDistance(
      transform,
      second.transform,
      POSITION_TOLERANCE,
      1000 * scale
    ) / scale;
  const left = first.glyphs.at(-1),
    right = second.glyphs[0];
  const gap = shift + getGap(left, right);
  if (
    !(gap >= -left.advance) ||
    gap > MAX_INLINE_SPACE ||
    (space && Math.abs(gap * scale - space.width) > POSITION_TOLERANCE)
  ) {
    return null;
  }
  const previousMetrics = getMetrics(previousRun.fontName),
    nextMetrics = getMetrics(nextRun.fontName);
  if (!previousMetrics || !nextMetrics) {
    return null;
  }
  // Keep the original ascents so repeated merges can't move glyphs farther
  // from their original span boxes.
  const minAscent = Math.min(
    previousRun.minAscent ?? previousMetrics.ascent,
    nextRun.minAscent ?? nextMetrics.ascent
  );
  const maxAscent = Math.max(
    previousRun.maxAscent ?? previousMetrics.ascent,
    nextRun.maxAscent ?? nextMetrics.ascent
  );
  let pair;
  if (!space) {
    const last = getAdvanceCodePoints(left.unicode).at(-1);
    const start = getAdvanceCodePoints(right.unicode)[0];
    if (last !== undefined && start !== undefined) {
      pair = getKerningKey(last, start);
    }
  }
  // Either font can draw the join, provided the other run fits into it. Try
  // the longer run's font first.
  const candidates = [
    [previousRun, previousMetrics, nextRun, nextMetrics],
    [nextRun, nextMetrics, previousRun, previousMetrics],
  ];
  if (nextRun.glyphs.length > previousRun.glyphs.length) {
    candidates.reverse();
  }
  let fontName;
  for (const [target, targetMetrics, source, sourceMetrics] of candidates) {
    const { ascent, kerning } = targetMetrics;
    if (
      maxAscent - ascent > MAX_ASCENT_SHIFT ||
      ascent - minAscent > MAX_ASCENT_SHIFT
    ) {
      continue;
    }
    const kern = kerning.get(pair) ?? 0;
    const tolerance = kern ? POSITION_TOLERANCE / scale : MIN_SPACE_THRESHOLD;
    if (
      (space || Math.abs(gap - left.charSpacing - kern) <= tolerance) &&
      mergeTextAdvances(targetMetrics, sourceMetrics, source.glyphs)
    ) {
      fontName = target.fontName;
      break;
    }
  }
  if (!fontName) {
    return null;
  }
  const glyphs = first.glyphs.concat(
    second.glyphs.map((glyph, i) => ({
      ...glyph,
      offset: glyph.offset + shift,
      space: i === 0 ? !!space : glyph.space,
    }))
  );
  const run = {
    ...first,
    fontName,
    glyphs,
    minAscent,
    maxAscent,
    hasLigatures: first.hasLigatures || second.hasLigatures,
    hasEOL: next.hasEOL,
  };
  const str = previous.item.str + (space ? " " : "") + next.item.str;
  return {
    item: makeTextItem(run, 0, glyphs.length - 1, str, dir),
    run,
    leadingSpace: previous.leadingSpace,
    hasEOL: next.hasEOL,
  };
}

function mergeRuns(entries, getMetrics, reordered = false) {
  const merged = [];
  for (let i = 0, ii = entries.length; i < ii; i++) {
    const entry = entries[i];
    const previous = merged.at(-1);
    // Reordered spaces and line breaks are separate entries, and `hasEOL` is
    // from the drawing order.
    const spaceItem = entry.item ?? entry;
    const separateSpace = reordered && !entry.run && spaceItem.str === " ";
    const next = separateSpace ? entries[i + 1] : entry;
    const space = reordered ? separateSpace && spaceItem : entry.leadingSpace;
    const joined =
      previous?.run &&
      (reordered || !previous.hasEOL) &&
      mergeEntries(previous, next, space, getMetrics);
    if (joined) {
      merged[merged.length - 1] = joined;
      if (separateSpace) {
        i++;
      }
    } else {
      merged.push(entry);
    }
  }
  return merged;
}

function layoutBidiLines(entries, getMetrics) {
  const items = [];
  // Mirroring can add glyphs to the fonts, so order all lines before fitting.
  const ordered = getMetrics ? [] : null;
  const emit = ordered ? entry => ordered.push(entry) : emitItem;
  const line = [];
  let lastType,
    outOfOrder = false;

  function emitItem(entry) {
    if (entry === LINE_END) {
      markLineEnd(items);
    } else if (entry.item?.dir === "ttb") {
      appendUnorderedItem(entry, getMetrics, items);
    } else {
      appendItem(entry, getMetrics, items);
    }
  }

  function appendEntry(entry) {
    if (!entry.group) {
      emit(entry);
      return;
    }
    emit(entry.begin);
    for (const inner of entry.group) {
      appendEntry(inner);
    }
    emit(entry.end);
  }

  function flushLine(hasEOL = false) {
    const rtlBase =
      outOfOrder && line.some(hasRtlRun) && sortRunsOnBaseline(line);
    for (const entry of reorderBidiRuns(line, rtlBase, !!getMetrics)) {
      appendEntry(entry);
    }
    line.length = 0;
    outOfOrder = false;
    if (hasEOL) {
      emit(LINE_END);
      lastType = null;
    }
  }

  for (let i = 0, ii = entries.length; i < ii; i++) {
    let entry = entries[i];
    const lineGroup = beginsMarkedContent(entry) && getLineGroup(entries, i);
    if (lineGroup) {
      if (lineGroup.lineEnd) {
        flushLine();
        emit(lineGroup.lineEnd);
        lastType = null;
      }
      entry = lineGroup.entry;
      i = lineGroup.endIndex;
    }
    const { item } = entry;
    if (!item || item.dir === "ttb") {
      flushLine();
      emit(entry);
      if (item || entry.hasEOL) {
        lastType = null;
      }
      continue;
    }

    const { type } = entry;
    const previous = line.at(-1);
    let space = getLeadingSpace(entry, previous);
    if (previous) {
      const atPrevious = space && touchesEnd(previous.item, space);
      // Allow a gap to connect a label to a number or other weak run.
      // Between strong runs, the endpoints must be close enough on their own.
      const gap =
        atPrevious &&
        !(isStrongBidiType(previous.type) && isStrongBidiType(type))
          ? space
          : null;
      const order = getLineOrder(previous, entry, gap);
      if (order) {
        outOfOrder ||= order < 0;
      } else {
        if (atPrevious && previous.item.dir === item.dir) {
          line.push({ item: space, type: "WS" });
          space = null;
        }
        flushLine();
      }
    }

    if (space && !line.length) {
      // A space across a line or marked-content boundary still has context.
      space.dir = getSpaceBidiDir(lastType, type);
      emit(space);
      space = null;
    }
    appendLineEntry(line, entry, space);
    lastType = type;
    if (entry.hasEOL) {
      flushLine(true);
    }
  }
  flushLine();

  if (ordered) {
    for (const entry of mergeRuns(ordered, getMetrics, true)) {
      emitItem(entry);
    }
  }
  return dropFilledSpaces(items);
}

// Extend a fitted span with the gap at its left or right edge. In the reading
// order, the space is a suffix on the span's end side and a prefix otherwise.
function attachSpace(space, span, getMetrics) {
  if (
    span?.dir !== space.dir ||
    span.letterSpacing === undefined ||
    space.dir === "ttb" ||
    space.hasEOL
  ) {
    return false;
  }
  const atRight = touchesEnd(span, space);
  if (!atRight && !touchesEnd(space, span)) {
    return false;
  }
  const suffix = atRight !== (space.dir === "rtl");
  if (suffix && span.hasEOL) {
    return false;
  }
  const scale = Math.hypot(span.transform[0], span.transform[1]);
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

function attachSpaceToNeighbor(space, before, after, getMetrics) {
  const rtl = space.dir === "rtl";
  return (
    attachSpace(space, rtl ? after : before, getMetrics) ||
    attachSpace(space, rtl ? before : after, getMetrics)
  );
}

// Merge each lone space into an adjacent fitted span of the same direction,
// preferably in the same marked content as the space.
function compactSpaces(items, getMetrics) {
  let previous, previousText;
  let write = 0;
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
      if (attachSpaceToNeighbor(item, previous, items[i + 1], getMetrics)) {
        continue;
      }
      // Marked-content boundaries can fall between a span and its space.
      let j = i + 1;
      while (j < items.length && items[j].str === undefined) {
        j++;
      }
      if (
        (previous !== previousText || j !== i + 1) &&
        attachSpaceToNeighbor(
          item,
          previous === previousText ? null : previousText,
          j === i + 1 ? null : items[j],
          getMetrics
        )
      ) {
        continue;
      }
    }
    items[write++] = item;
    previous = item;
    if (str !== undefined) {
      previousText = item;
    }
  }
  items.length = write;
}

/**
 * Buffers runs until send, inferring word spaces and reading order. With the
 * text layer fonts, also infers kerning and fits spans to the generated fonts.
 */
class TextExtraction {
  #content = null;

  #fonts = new Map();

  #actualTextStates = null;

  #intersector;

  #hasRTL = false;

  // A line can span several chunks when the evaluator yields.
  #line = [];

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
    if (/^\p{Cf}+$/u.test(text)) {
      return FORMAT_ONLY_ACTUAL_TEXT;
    }
    return new ActualText(
      enableNormalization ? normalizeUnicode(text) : text,
      level,
      !!this.#intersector,
      state,
      text && this.fonts
        ? new TextRuns(run => this.#prepareRun(run), this)
        : null
    );
  }

  #prepareRun(run, intersector = null) {
    if (!run.glyphs) {
      if (run.hasEOL) {
        intersector?.addExtraChar("\n");
      }
      return null;
    }
    const { fonts } = this;
    const font = this.#fonts.get(run.fontName);
    const unmirrored = hasReflectedBaseline(run);
    inferSpaces(run, fonts, font, unmirrored);
    if (intersector) {
      intersectRun(intersector, run);
      return null;
    }
    return getBidiRun(run, unmirrored, fonts, font);
  }

  #appendRun(run) {
    const intersector = this.#intersector;
    const entry = this.#prepareRun(run, intersector);
    if (intersector) {
      return;
    }
    if (entry) {
      run.bidiRun = entry;
      this.#hasRTL ||= entry.item.dir === "rtl" || entry.bidiContext?.hasRTL;
    }
    this.#content.items.push(entry ?? run);
  }

  #flushLine() {
    const line = this.#line;
    for (const run of orderLtrLine(line)) {
      this.#appendRun(run);
    }
    line.length = 0;
  }

  collect(chunk) {
    this.chunkCount++;
    const { items, styles, lang } = chunk;
    // The text under highlights is intersected in reading order too.
    if (!this.#intersector) {
      if (!this.#content) {
        this.#content = { items: [], styles, lang };
      } else {
        Object.assign(this.#content.styles, styles);
      }
    }
    const line = this.#line;
    for (const run of items) {
      if (!run.glyphs || run.vertical) {
        // Never move text across marked-content boundaries.
        this.#flushLine();
        this.#appendRun(run);
        continue;
      }
      // Check the previous run since a break can be settled between chunks.
      if (line.at(-1)?.hasEOL) {
        this.#flushLine();
      }
      line.push(run);
    }
  }

  attachMark(run, glyph, unicode, charSpacing) {
    // Once the intersector has consumed the line, it needs the mark separately.
    if (this.#intersector && !this.#line.includes(run)) {
      return false;
    }
    glyph.unicode += unicode;
    glyph.charSpacing += charSpacing;
    // A reordered line replaces the run with parts sharing its glyphs.
    const part = run.tailPart ?? run;
    const entry = part.bidiRun;
    if (entry) {
      // The evaluator may have yielded after emitting the base. Refresh its
      // bidi text while keeping the spacing measurements and glyph positions.
      const font = this.#fonts.get(run.fontName);
      Object.assign(
        entry,
        getBidiRun(part, entry.unmirrored, this.fonts, font)
      );
    }
    return true;
  }

  #layoutItems(entries, getMetrics) {
    if (this.#hasRTL) {
      return layoutBidiLines(entries, getMetrics);
    }
    const items = [];
    for (const entry of getMetrics ? mergeRuns(entries, getMetrics) : entries) {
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

  addReplacementGlyph(fontName, unicode, advance) {
    this.fonts?.addGlyph(this.#fonts.get(fontName), unicode, advance);
  }

  send() {
    if (this.#sink?.isCancelled) {
      return;
    }
    // With an intersector, this only intersects the last line.
    this.#flushLine();
    const content = this.#content;
    if (!content) {
      return;
    }
    this.#content = null;
    content.items = this.fonts
      ? this.#fitItems(content.items, content.styles)
      : this.#layoutItems(content.items);
    this.#hasRTL = false;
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
    // A merged run may leave its original font without any visible items.
    for (const { str, fontName } of items) {
      if (!str || styles[fontName].textLayerFont) {
        continue;
      }
      const textLayerFont = textLayerFonts.getOrInsertComputed(
        this.#fonts.get(fontName),
        build
      );
      if (textLayerFont) {
        styles[fontName].textLayerFont = textLayerFont;
      }
    }
    return items;
  }
}

export { FORMAT_ONLY_ACTUAL_TEXT, TextExtraction, TextRuns };
