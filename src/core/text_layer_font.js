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

import { BBOX_INIT, makeMap, stringToBytes, Util } from "../shared/util.js";
import { createCmapTable, createNameTable, createPostTable } from "./fonts.js";
import {
  getJoiningForms,
  isRtlCodePoint,
  isStrongLtrCodePoint,
  JoiningForm,
} from "./bidi.js";
import { DataBuilder } from "./data_builder.js";
import { getUnicodeRangeFor } from "./unicode.js";
import { OpenTypeFileBuilder } from "./opentype_file_builder.js";

const UNITS_PER_EM = 2048;
const KERNING_KEY_FACTOR = 0x110000;
// The length of a version 0 kern subtable is a uint16.
const MAX_KERNING_PAIRS = Math.floor((0xffff - 14) / 6);
const GAP_STEP = 5; // thousandths of an em
const MIN_KERNING_SHARE = 0.8;
const MAX_KERNING_VALUES_PER_PAIR = 8;
// A single small negative adjustment can be kerning in a sparsely used font.
const MAX_SINGLE_KERNING = 200;
// GSUB uses 16-bit offsets to its lists and lookups.
const LAYOUT_HEADER_SIZE = 32;
// One feature index, record, table and lookup offset per substitution.
const LAYOUT_FEATURE_SIZE = 16;

// The advances are in 1/1000 em.
const DEFAULT_ASCENT = 0.8;
const DEFAULT_SPACE_ADVANCE = 250;
// The largest advance fitting in the hmtx table.
const MAX_ADVANCE = (0xffff * 1000) / UNITS_PER_EM;
// These spaces do not take CSS word spacing or decompose under NFC.
const FIRST_FIXED_SPACE = 0x2002;
const LAST_FIXED_SPACE = 0x200a;
// The browsers give no advance to nonspacing marks or default ignorables.
const ZERO_WIDTH_REGEXP = /^[\p{Mn}\p{Default_Ignorable_Code_Point}]+$/u;
// The browser shapes Thai and Lao SARA AM as a mark followed by SARA AA.
// https://searchfox.org/firefox-main/rev/bb52b0d2720259aa4babab6a376836bce6dde70e/gfx/harfbuzz/src/hb-ot-shaper-thai.cc#335
const SARA_AM_DECOMPOSITIONS = new Map([
  [0x0e33, [0x0e4d, 0x0e32]],
  [0x0eb3, [0x0ecd, 0x0eb2]],
]);
// The features of the contextual forms, by `JoiningForm`.
const FORM_FEATURES = [null, "isol", "init", "medi", "fina"];
const LAM = 0x0644;
// The mandatory ligatures of a lam with an alef.
const LAM_ALEFS = new Set([
  "\u0644\u0622",
  "\u0644\u0623",
  "\u0644\u0625",
  "\u0644\u0627",
]);
// For debugging, the glyphs can be their boxes, in font units.
const DEBUG_STROKE_WIDTH = 80;

let nameTable;
let postTable;

function toFontUnits(advance) {
  return Math.round((advance * UNITS_PER_EM) / 1000);
}

// The PDF advance the font encodes with `advanceScale`.
function quantizeAdvance(advance, advanceScale) {
  return (
    (toFontUnits(advance / advanceScale) * 1000 * advanceScale) / UNITS_PER_EM
  );
}

function roundTextGap(gap) {
  return Math.round(gap / GAP_STEP) * GAP_STEP;
}

// Reserve a space without changing the advances of existing glyphs. A caller
// trying several spaces can stage new advances until the entire fit succeeds.
function reserveFixedSpace(
  gap,
  { advances, advanceScale },
  tolerance,
  pending = advances
) {
  const advance = quantizeAdvance(roundTextGap(gap), advanceScale);
  if (
    !(advance > 0 && advance <= MAX_ADVANCE * advanceScale) ||
    Math.abs(advance - gap) > tolerance
  ) {
    return null;
  }
  let free;
  for (let cp = FIRST_FIXED_SPACE; cp <= LAST_FIXED_SPACE; cp++) {
    const width = pending.get(cp) ?? advances.get(cp);
    if (width === advance) {
      return { char: String.fromCharCode(cp), advance };
    }
    if (width === undefined) {
      free ??= cp;
    }
  }
  if (free === undefined) {
    return null;
  }
  pending.set(free, advance);
  return { char: String.fromCharCode(free), advance };
}

function isZeroWidth(text) {
  // No such character is below U+00AD (soft hyphen).
  return text.charCodeAt(0) >= 0xad && ZERO_WIDTH_REGEXP.test(text);
}

function getKerningKey(left, right) {
  return left * KERNING_KEY_FACTOR + right;
}

// A code point in a `JoiningForm`.
function getFormKey(codePoint, form) {
  return codePoint * FORM_FEATURES.length + form;
}

function parseFormKey(key) {
  const form = key % FORM_FEATURES.length;
  return [(key - form) / FORM_FEATURES.length, form];
}

function getAdvanceCodePoint(char) {
  const codePoint = char.codePointAt(0);
  return SARA_AM_DECOMPOSITIONS.get(codePoint)?.[1] ?? codePoint;
}

function getAdvanceCodePoints(text) {
  const codePoints = [];
  for (const char of text) {
    if (!isZeroWidth(char) && char.isWellFormed()) {
      codePoints.push(getAdvanceCodePoint(char));
    }
  }
  return codePoints;
}

/**
 * @param {string} text
 * @param {object} metrics - See `TextLayerFonts.getMetrics`.
 * @param {number[]} [codePoints] - Receives the code points that advance.
 * @returns {number} The advance of the text shaped by the browser, in 1/1000
 *   em, or NaN if a character is missing.
 */
function getTextAdvance(text, metrics, codePoints) {
  const { advances, kerning } = metrics;
  let width = 0,
    prev = -1;
  for (const char of text) {
    if (isZeroWidth(char)) {
      if (!advances.has(char.codePointAt(0))) {
        return NaN;
      }
      continue;
    }
    const codePoint = getAdvanceCodePoint(char);
    codePoints?.push(codePoint);
    width += advances.get(codePoint);
    if (prev >= 0) {
      width += kerning.get(getKerningKey(prev, codePoint)) ?? 0;
    }
    prev = codePoint;
  }
  return width;
}

/**
 * Add to the metrics of a generated font the advances of some text drawn with
 * another one, unless a character or a kerning pair would get another advance.
 * @param {object} target - See `TextLayerFonts.getMetrics`.
 * @param {object} source - The metrics of the font drawing the text.
 * @param {Array<object>} glyphs - The glyphs drawn with the source font.
 * @returns {boolean} Whether the target font can draw the text.
 */
function mergeTextAdvances(target, source, glyphs) {
  if (target === source) {
    return true;
  }
  const { advances, pdfAdvances, advanceScale } = target;
  // Allow one PDF unit plus the rounding of two unscaled kerning values.
  const tolerance = 1 + 1000 / UNITS_PER_EM;
  const added = new Map();
  let previous;
  for (const { unicode, space } of glyphs) {
    if (space) {
      previous = undefined;
    }
    for (const char of unicode) {
      const codePoint = getAdvanceCodePoint(char);
      if (!isZeroWidth(char)) {
        if (previous !== undefined) {
          const pair = getKerningKey(previous, codePoint);
          if (
            Math.abs(
              (target.kerning.get(pair) ?? 0) - (source.kerning.get(pair) ?? 0)
            ) > tolerance
          ) {
            return false;
          }
        }
        previous = codePoint;
      }
      if (added.has(codePoint)) {
        continue;
      }
      const advance = source.pdfAdvances.get(codePoint);
      // The contextual forms have their own advances.
      if (
        advance === undefined ||
        source.joining?.codePoints.has(codePoint) ||
        target.joining?.codePoints.has(codePoint)
      ) {
        return false;
      }
      const current = advances.get(codePoint);
      const width = current ?? quantizeAdvance(advance, advanceScale);
      // The subsets of a font can round a width differently, and a font
      // matrix can make it inexact.
      if (
        width > MAX_ADVANCE * advanceScale ||
        (!width && advance > 0) ||
        Math.abs((pdfAdvances.get(codePoint) ?? advance) - advance) > 1 + 1e-6
      ) {
        return false;
      }
      if (current === undefined) {
        added.set(codePoint, width);
      }
    }
  }
  for (const [codePoint, width] of added) {
    advances.set(codePoint, width);
    pdfAdvances.set(codePoint, source.pdfAdvances.get(codePoint));
  }
  return true;
}

function getJoiningData(parts) {
  const codePoints = [],
    starts = [];
  for (const part of parts) {
    starts.push(codePoints.length);
    for (const char of part.unicode ?? part) {
      codePoints.push(char.codePointAt(0));
    }
  }
  starts.push(codePoints.length);
  return { codePoints, starts, forms: getJoiningForms(codePoints) };
}

/**
 * @param {Array<object|string>} parts - Glyphs and spaces in logical RTL order.
 * @param {object} metrics - See `TextLayerFonts.getMetrics`.
 * @returns {number[]} The contextual advance of each part, including visual
 *   kerning, or NaN if a character is missing.
 */
function getJoinedAdvances(parts, metrics) {
  const { advances, kerning, joining } = metrics;
  const { codePoints, starts, forms } = getJoiningData(parts);
  const widths = [];
  let right = -1;
  for (let i = 0, j = 0; i < parts.length; i++) {
    let width = 0;
    for (; j < starts[i + 1]; j++) {
      const codePoint = codePoints[j];
      const char = String.fromCodePoint(codePoint);
      if (isZeroWidth(char)) {
        if (!advances.has(codePoint)) {
          width = NaN;
        }
        continue;
      }
      const form = forms[j];
      const ligature =
        codePoint === LAM && forms[j + 1] === JoiningForm.FINAL
          ? joining?.lamAlefs.get(getFormKey(codePoints[j + 1], form))
          : undefined;
      if (ligature !== undefined) {
        width += ligature;
        j++;
        right = -1;
        continue;
      }
      const left = getAdvanceCodePoint(char);
      width +=
        joining?.forms.get(getFormKey(codePoint, form)) ??
        advances.get(left) ??
        NaN;
      // The generated RTL font's kerning pairs are in visual order.
      if (right >= 0 && left !== 0x20) {
        width += kerning.get(getKerningKey(left, right)) ?? 0;
      }
      right = left === 0x20 ? -1 : left;
    }
    widths.push(width);
  }
  return widths;
}

function createStats() {
  return {
    advances: new Map(),
    ligatures: new Map(),
    kerning: new Map(),
    spaceGaps: [],
    joining: null,
  };
}

/**
 * @param {Font} font
 * @returns {number} The fraction of the em above the baseline.
 */
function getAscentRatio(
  { ascent, descent, bbox, glyphBBox, fontMatrix, isType3Font },
  heightScaled = false
) {
  const isValid = ratio => ratio > 0.5 && ratio < 0.95;
  // The descent sometimes has the wrong sign.
  const ratio = ascent / (ascent + Math.abs(descent));
  if (isValid(ratio)) {
    return ratio;
  }
  if (!bbox) {
    return DEFAULT_ASCENT;
  }
  if (isType3Font && fontMatrix && !heightScaled) {
    // The glyph space of Type3 fonts may be flipped, unless the item height
    // already carries that flip. The d1 bounds are more reliable than the
    // FontBBox (bug 1245391).
    const bounds = BBOX_INIT.slice();
    const [x0, y0, x1, y1] = glyphBBox ?? bbox;
    Util.transformedRectBoundingBox(x0, y0, x1, y1, fontMatrix, bounds);
    bbox = bounds;
  }
  const [, yMin, , yMax] = bbox;
  const height = yMax - yMin;
  if (!(height > 0 && Number.isFinite(height))) {
    return DEFAULT_ASCENT;
  }
  const bboxRatio = yMax / height;
  // Type 3 glyphs can be arbitrary drawings, with the baseline at either
  // edge of their box. Keep that baseline when it lies within the bounds.
  if (isType3Font && yMin <= 0 && yMax >= 0) {
    return bboxRatio;
  }
  return isValid(bboxRatio) ? bboxRatio : DEFAULT_ASCENT;
}

/**
 * @param {Map} samples - Advance counts by character or ligature.
 * @param {number|string} key
 * @param {number} advance
 * @returns {Map<number, number>} Updated counts for the key.
 */
function addCount(samples, key, advance) {
  const counts = samples.getOrInsertComputed(key, makeMap);
  return counts.set(advance, (counts.get(advance) || 0) + 1);
}

/**
 * @param {Map<number, number>} counts - Count by value.
 * @returns {number} The most frequent value.
 */
function getMostFrequent(counts) {
  let best = NaN,
    bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

function addKerningSample(samples, key, advance) {
  if (samples.get(key) === null || !Number.isFinite(advance)) {
    return;
  }
  const counts = addCount(samples, key, roundTextGap(advance));
  if (counts.size > MAX_KERNING_VALUES_PER_PAIR) {
    samples.set(key, null);
  }
}

function isKerningCandidate(value, count, minCount) {
  const magnitude = Math.abs(value);
  return (
    // Values below half a step belong to the zero bin.
    magnitude >= GAP_STEP / 2 &&
    magnitude <= 1000 &&
    (count >= 2 || (value < 0 && value >= -MAX_SINGLE_KERNING)) &&
    count >= minCount
  );
}

function getKerningCandidate(counts) {
  const minCount = MIN_KERNING_SHARE * Math.sumPrecise(counts.values());
  const mode = getMostFrequent(counts);
  const modeCount = counts.get(mode);
  // Averaging would shift the value of a pair kerned consistently enough.
  if (isKerningCandidate(mode, modeCount, minCount)) {
    return { value: mode, count: modeCount };
  }

  // Noise in the glyph positions can split one kerning value between two
  // neighboring bins, so count each bin with the next one.
  let value = NaN,
    count = 0;
  for (const [bin, binCount] of counts) {
    const nextBin = bin + GAP_STEP;
    const nextCount = counts.get(nextBin) ?? 0;
    const total = binCount + nextCount;
    if (total > count) {
      value = (bin * binCount + nextBin * nextCount) / total;
      count = total;
    }
  }
  return isKerningCandidate(value, count, minCount) ? { value, count } : null;
}

function selectKerningPairs(samples) {
  const candidates = [];
  for (const [key, counts] of samples) {
    const candidate = counts && getKerningCandidate(counts);
    if (candidate) {
      candidates.push({ key, ...candidate });
    }
  }
  if (candidates.length > MAX_KERNING_PAIRS) {
    candidates.sort((a, b) => b.count - a.count);
    candidates.length = MAX_KERNING_PAIRS;
  }
  return new Map(candidates.map(({ key, value }) => [key, value]));
}

function getAdvances(stats) {
  const advances = new Map();
  for (const [codePoint, counts] of stats.advances) {
    let advance = getMostFrequent(counts);
    if (advance === 0 && counts.size > 1) {
      // A nonzero glyph can be scaled to either width.
      advance = counts.keys().find(width => width > 0) ?? 0;
    }
    advances.set(codePoint, advance);
  }
  // A character only drawn in ligatures gets what the others leave.
  for (const [unicode, counts] of stats.ligatures) {
    let known = 0;
    const missing = [];
    for (const char of unicode) {
      const codePoint = char.codePointAt(0);
      const advance = advances.get(codePoint);
      if (advance === undefined) {
        missing.push(codePoint);
      } else {
        known += advance;
      }
    }
    if (!missing.length) {
      continue;
    }
    const advance =
      Math.max(getMostFrequent(counts) - known, 0) / missing.length;
    for (const codePoint of missing) {
      advances.set(codePoint, advance);
    }
  }
  for (const [codePoint, [mark, base]] of SARA_AM_DECOMPOSITIONS) {
    const advance = advances.get(codePoint);
    if (advance !== undefined) {
      advances.getOrInsert(mark, 0);
      advances.getOrInsert(base, advance);
    }
  }
  // Without a space glyph, e.g. with TeX fonts, a space gets the median gap.
  if (!advances.has(0x20) && stats.spaceGaps.length > 0) {
    const gaps = stats.spaceGaps.sort((a, b) => a - b);
    advances.set(0x20, gaps[gaps.length >> 1]);
  }
  return advances;
}

function getMostFrequentValues(samples) {
  return new Map(
    samples.entries().map(([key, counts]) => [key, getMostFrequent(counts)])
  );
}

// The forms changing an advance, then the lam-alef ligatures, whose input
// starts with a lam form glyph to tell the isolated and joined ones apart.
function getJoiningSubstitutions(forms, lamAlefs, advances, advanceScale) {
  const lamForms = new Set(
    lamAlefs.keys().map(key => getFormKey(LAM, parseFormKey(key)[1]))
  );
  for (const key of lamForms) {
    forms.getOrInsert(key, advances.get(LAM));
  }
  const rules = [],
    codePoints = new Set();
  const addRule = (feature, input, advance) =>
    rules.push({ feature, input, units: toFontUnits(advance / advanceScale) });
  for (const [key, advance] of forms) {
    const [codePoint, form] = parseFormKey(key);
    if (advance !== advances.get(codePoint) || lamForms.has(key)) {
      codePoints.add(codePoint);
      addRule(FORM_FEATURES[form], [key], advance);
    }
  }
  for (const [key, advance] of lamAlefs) {
    const [alef, form] = parseFormKey(key);
    addRule(
      "rlig",
      [getFormKey(LAM, form), getFormKey(alef, JoiningForm.FINAL)],
      advance
    );
  }
  return rules.length
    ? {
        forms,
        lamAlefs,
        rules,
        codePoints,
        length: getSubstitutionLength(getLookups(rules)),
      }
    : null;
}

/**
 * @param {number} width
 * @param {number} yMin
 * @param {number} yMax
 * @returns {Uint8Array|null} A box outline, or null if too narrow.
 */
function createBoxGlyph(width, yMin, yMax) {
  const xMax = Math.min(width, 0x7fff);
  const s = Math.min(DEBUG_STROKE_WIDTH, Math.floor(xMax / 4));
  if (s === 0) {
    return null;
  }
  // Clockwise outer contour; counterclockwise inner contour.
  // prettier-ignore
  const points = [
    0, yMin, 0, yMax, xMax, yMax, xMax, yMin,
    s, yMin + s, xMax - s, yMin + s, xMax - s, yMax - s, s, yMax - s,
  ];
  const glyph = new Uint8Array(56);
  const view = new DataView(glyph.buffer);
  view.setInt16(0, 2); // numberOfContours
  view.setInt16(4, yMin);
  view.setInt16(6, xMax);
  view.setInt16(8, yMax);
  view.setUint16(10, 3); // endPtsOfContours
  view.setUint16(12, 7);
  // No instructions; on-curve points with 16-bit deltas.
  glyph.fill(0x01, 16, 24);
  for (let i = 0, x = 0, y = 0; i < 8; i++) {
    view.setInt16(24 + 2 * i, points[2 * i] - x);
    view.setInt16(40 + 2 * i, points[2 * i + 1] - y);
    x = points[2 * i];
    y = points[2 * i + 1];
  }
  return glyph;
}

// Includes the offset preceding each ligature record in its set.
function getLigatureSize(componentCount) {
  return 4 + 2 * componentCount;
}

// Lookup, subtable and coverage, the ligatures being in a set by first glyph.
function getLookupSize(rules) {
  if (rules[0].input.length === 1) {
    return 18 + 4 * rules.length;
  }
  let size = 18 + 6 * new Set(rules.map(({ input }) => input[0])).size;
  for (const { input } of rules) {
    size += getLigatureSize(input.length);
  }
  return size;
}

// The rules of a feature share its lookup.
function getLookups(rules) {
  return Map.groupBy(rules, ({ feature }) => feature);
}

function getSubstitutionLength(lookups) {
  let length = LAYOUT_HEADER_SIZE;
  for (const lookup of lookups.values()) {
    length += LAYOUT_FEATURE_SIZE + getLookupSize(lookup);
  }
  return length;
}

function getSubstitutionCodePoints(text) {
  // Controls and variation selectors can change the input to the lookup.
  if (!/^\p{L}[\p{L}\p{M}]*$/u.test(text)) {
    return null;
  }
  const codePoints = [];
  let range;
  for (const char of text.normalize("NFC")) {
    const codePoint = char.codePointAt(0);
    if (
      /\p{Default_Ignorable_Code_Point}/u.test(char) ||
      getAdvanceCodePoint(char) !== codePoint
    ) {
      return null;
    }
    if (!/\p{M}/u.test(char)) {
      if (!isStrongLtrCodePoint(codePoint)) {
        return null;
      }
      // A Unicode range is a conservative proxy for a shaping run. Latin
      // letters can share a run across several distinct ranges.
      const block = /\p{sc=Latin}/u.test(char)
        ? "Latin"
        : getUnicodeRangeFor(codePoint, typeof range === "number" ? range : -1);
      if (block === -1 || (range !== undefined && range !== block)) {
        return null;
      }
      range = block;
    }
    codePoints.push(codePoint);
  }
  return codePoints;
}

function addLigature(metrics, text, width) {
  const { advanceScale, advances, substitutions } = metrics;
  const units = toFontUnits(width / advanceScale);
  if (!(units >= 0 && units <= 0xffff) || (!units && width !== 0)) {
    return null;
  }
  const key = `${units} ${text}`;
  const existing = substitutions?.rules.get(key);
  if (existing) {
    return existing;
  }
  const codePoints = getSubstitutionCodePoints(text);
  if (!codePoints) {
    return null;
  }
  const length =
    (substitutions?.length ?? metrics.joining?.length ?? LAYOUT_HEADER_SIZE) +
    LAYOUT_FEATURE_SIZE +
    getLookupSize([{ input: codePoints }]);
  if (length > 0xffff) {
    return null;
  }
  for (const codePoint of codePoints) {
    advances.getOrInsert(codePoint, 0);
  }
  const table = (metrics.substitutions ??= { rules: new Map(), length });
  const rule = {
    // A private feature is enabled only on the span that needs this rule.
    feature: `P${table.rules.size.toString(36).toUpperCase().padStart(3, "0")}`,
    codePoints,
    units,
    advance: (units * advanceScale) / UNITS_PER_EM,
  };
  table.rules.set(key, rule);
  table.length = length;
  return rule;
}

// GPOS and GSUB use the same lists. Each feature here has one lookup in the
// default script, and the caller writes the lookup offsets and data.
function createLayoutTable(tags, length) {
  const count = tags.length;
  const scriptList = 10;
  const featureList = scriptList + 18 + 2 * count;
  const lookupList = featureList + 2 + 12 * count;
  const table = new DataBuilder({ exactLength: length });
  table.setInt32(0x00010000);
  table.setInt16(scriptList);
  table.setInt16(featureList);
  table.setInt16(lookupList);

  table.setInt16(1); // Script count
  table.setInt32(0x44464c54); // DFLT
  table.setInt16(8); // Script offset
  table.setInt16(4); // DefaultLangSys offset
  table.setInt16(0); // Language system count
  table.setInt16(0); // Reserved
  table.setInt16(0xffff); // No required feature
  table.setInt16(count);
  for (let i = 0; i < count; i++) {
    table.setInt16(i);
  }

  // The features are sorted by tag, the lookups keeping the given order.
  const lookups = tags
    .keys()
    .toArray()
    .sort((a, b) => (tags[a] < tags[b] ? -1 : 1));
  table.setInt16(count);
  let featureOffset = 2 + 6 * count;
  for (const lookup of lookups) {
    table.setArray(stringToBytes(tags[lookup]));
    table.setInt16(featureOffset);
    featureOffset += 6;
  }
  for (const lookup of lookups) {
    table.setInt16(0); // FeatureParams
    table.setInt16(1); // Lookup count
    table.setInt16(lookup);
  }
  table.setInt16(count); // LookupList count
  return table;
}

function writeLookupHeader(table, type, flags = 0) {
  table.setInt16(type);
  table.setInt16(flags);
  table.setInt16(1); // Subtable count
  table.setInt16(8); // Subtable offset
}

function writeCoverage(table, glyphIds) {
  table.setInt16(1); // Coverage format
  table.setInt16(glyphIds.length);
  for (const glyphId of glyphIds) {
    table.setInt16(glyphId);
  }
}

function writeSingleSubstitution(gsub, rules) {
  const count = rules.length;
  writeLookupHeader(gsub, 1);
  gsub.setInt16(2); // Substitution format
  gsub.setInt16(6 + 2 * count); // Coverage offset
  gsub.setInt16(count);
  for (const { glyphId } of rules) {
    gsub.setInt16(glyphId);
  }
  writeCoverage(
    gsub,
    rules.map(({ input }) => input[0])
  );
}

function writeLigatureSubstitution(gsub, rules) {
  const sets = Map.groupBy(rules, ({ input }) => input[0]);
  const count = sets.size;
  writeLookupHeader(gsub, 4);
  gsub.setInt16(1); // Substitution format
  gsub.setInt16(6 + 2 * count); // Coverage offset
  gsub.setInt16(count); // Ligature set count
  let offset = 10 + 4 * count;
  for (const set of sets.values()) {
    gsub.setInt16(offset);
    offset += 2;
    for (const { input } of set) {
      offset += getLigatureSize(input.length);
    }
  }
  writeCoverage(gsub, sets.keys().toArray());
  for (const set of sets.values()) {
    gsub.setInt16(set.length); // Ligature count
    let ligatureOffset = 2 + 2 * set.length;
    for (const { input } of set) {
      gsub.setInt16(ligatureOffset);
      ligatureOffset += getLigatureSize(input.length) - 2;
    }
    for (const { input, glyphId } of set) {
      gsub.setInt16(glyphId);
      gsub.setInt16(input.length);
      for (let i = 1; i < input.length; i++) {
        gsub.setInt16(input[i]);
      }
    }
  }
}

function createSubstitutionTable(rules) {
  const lookups = getLookups(rules);
  const length = getSubstitutionLength(lookups);
  if (length > 0xffff) {
    return null;
  }
  const gsub = createLayoutTable(lookups.keys().toArray(), length);
  let offset = 2 + 2 * lookups.size;
  for (const lookup of lookups.values()) {
    gsub.setInt16(offset);
    offset += getLookupSize(lookup);
  }
  for (const lookup of lookups.values()) {
    // The coverage glyphs are sorted.
    lookup.sort((a, b) => a.input[0] - b.input[0]);
    if (lookup[0].input.length === 1) {
      writeSingleSubstitution(gsub, lookup);
    } else {
      writeLigatureSubstitution(gsub, lookup);
    }
  }
  return gsub.data;
}

function createKerningPositioning(pairs) {
  const pairSets = Map.groupBy(pairs, ([left]) => left);
  const count = pairSets.size;
  const coverageOffset = 10 + 2 * count;
  const pairSetsOffset = coverageOffset + 4 + 2 * count;
  const pairPosLength = pairSetsOffset + 2 * count + 4 * pairs.length;
  if (pairPosLength > 0xffff) {
    return null;
  }

  const lookupHeaderLength = 8;
  const gpos = createLayoutTable(
    ["kern"],
    LAYOUT_HEADER_SIZE +
      LAYOUT_FEATURE_SIZE +
      lookupHeaderLength +
      pairPosLength
  );
  gpos.setInt16(4); // Lookup offset
  writeLookupHeader(gpos, 2, 0x0008); // Pair adjustment, ignoring marks.
  const pairPos = gpos.length;
  gpos.skip(pairPosLength);
  const data = gpos.data;
  const view = new DataView(data.buffer, pairPos);

  // Adjust the full advance of the first glyph. This keeps the selection
  // boundary at the start of the second glyph.
  view.setUint16(0, 1); // Pair positioning format 1
  view.setUint16(2, coverageOffset);
  view.setUint16(4, 4); // xAdvance
  view.setUint16(8, count);
  const coverage = coverageOffset;
  view.setUint16(coverage, 1); // Coverage format 1
  view.setUint16(coverage + 2, count);

  let index = 0,
    offset = pairSetsOffset;
  for (const [left, records] of pairSets) {
    view.setUint16(coverage + 4 + 2 * index, left);
    view.setUint16(10 + 2 * index++, offset);
    view.setUint16(offset, records.length);
    offset += 2;
    for (const [, right, units] of records) {
      view.setUint16(offset, right);
      view.setInt16(offset + 2, units);
      offset += 4;
    }
  }
  return data;
}

function addKerningTable(builder, codePointPairs, charCodeToGlyphId) {
  // The legacy kern table uses visual order. GPOS preserves caret positions,
  // but its pairs use reading order, which must match the PDF's visual order.
  const useGpos =
    !charCodeToGlyphId.keys().some(isRtlCodePoint) ||
    codePointPairs.every(
      ([left, right]) =>
        isStrongLtrCodePoint(left) && isStrongLtrCodePoint(right)
    );

  const pairs = codePointPairs.map(([left, right, units]) => [
    charCodeToGlyphId.get(left),
    charCodeToGlyphId.get(right),
    units,
  ]);
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (useGpos) {
    const gpos = createKerningPositioning(pairs);
    if (gpos) {
      builder.addTable("GPOS", gpos);
      return;
    }
  }
  const count = pairs.length;
  const data = new Uint8Array(18 + 6 * count);
  const kern = new DataView(data.buffer);
  kern.setUint16(2, 1); // nTables
  kern.setUint16(6, 14 + 6 * count); // subtable length
  kern.setUint16(8, 1); // format 0, horizontal
  kern.setUint16(10, count);
  const { range, entry, rangeShift } = OpenTypeFileBuilder.getSearchParams(
    count,
    6
  );
  kern.setUint16(12, range);
  kern.setUint16(14, entry);
  kern.setUint16(16, rangeShift);
  let offset = 18;
  for (const [left, right, units] of pairs) {
    kern.setUint16(offset, left);
    kern.setUint16(offset + 2, right);
    kern.setInt16(offset + 4, units);
    offset += 6;
  }
  builder.addTable("kern", data);
}

/**
 * Build a TrueType font, with empty glyphs, for the text layer.
 * @param {Map<number, number>} advances - Advance by code point.
 * @param {number} ascent - Fraction of the em; the descent is the rest.
 * @param {boolean} [drawBoxes] - Debug: draw glyph bounds.
 * @param {number} [advanceScale] - PDF advance per unit of encoded advance.
 * @param {Map<number, number>} [kerning] - Advances by Unicode pair key.
 * @param {object} [substitutions] - Span-local substitutions.
 * @param {object} [joining] - Contextual form substitutions.
 * @returns {Uint8Array|null} The font, or null if the advances don't fit.
 */
function buildTextLayerFont(
  advances,
  ascent,
  drawBoxes = false,
  advanceScale = 1,
  kerning,
  substitutions,
  joining
) {
  const ligatures = substitutions?.rules;
  const distinct = new Set();
  for (const { input } of joining?.rules ?? []) {
    for (const key of input) {
      distinct.add(parseFormKey(key)[0]);
    }
  }
  if (ligatures) {
    for (const { codePoints } of ligatures.values()) {
      for (const codePoint of codePoints) {
        distinct.add(codePoint);
      }
    }
  }
  const pairs = [];
  for (const [key, advance] of kerning || []) {
    const left = Math.floor(key / KERNING_KEY_FACTOR);
    const right = key % KERNING_KEY_FACTOR;
    const units = toFontUnits(advance / advanceScale);
    if (units && advances.has(left) && advances.has(right)) {
      distinct.add(left).add(right);
      pairs.push([left, right, units]);
    }
  }

  // Glyph 0 is .notdef. Characters can share a glyph by advance unless a
  // kerning pair or substitution needs to identify them by glyph ID.
  const hmtxAdvances = [0];
  const glyphIdByWidth = new Map();
  const charCodeToGlyphId = new Map();
  let advanceSum = 0,
    advanceMax = 0,
    firstChar = 0xffff,
    lastChar = 0;
  for (const [codePoint, advance] of advances) {
    const scaledAdvance = advance / advanceScale;
    const units = toFontUnits(scaledAdvance);
    // A positive advance rounded to zero would make the span impossible to fit.
    if (
      !(scaledAdvance >= 0 && scaledAdvance <= MAX_ADVANCE) ||
      (units === 0 && scaledAdvance > 0)
    ) {
      return null;
    }
    const needsGlyphId = distinct.has(codePoint);
    let glyphId = needsGlyphId ? undefined : glyphIdByWidth.get(units);
    if (glyphId === undefined) {
      glyphId = hmtxAdvances.push(units) - 1;
      if (!needsGlyphId) {
        glyphIdByWidth.set(units, glyphId);
      }
      advanceSum += units;
      advanceMax = Math.max(advanceMax, units);
    }
    charCodeToGlyphId.set(codePoint, glyphId);
    const char = Math.min(codePoint, 0xffff);
    firstChar = Math.min(firstChar, char);
    lastChar = Math.max(lastChar, char);
  }
  const rules = [];
  let maxContext = 1;
  function addRule(feature, input, units) {
    advanceSum += units;
    advanceMax = Math.max(advanceMax, units);
    maxContext = Math.max(maxContext, input.length);
    const glyphId = hmtxAdvances.push(units) - 1;
    rules.push({ feature, input, glyphId });
    return glyphId;
  }
  if (joining) {
    // The lam-alef ligatures take the form glyphs as input.
    const formGlyphIds = new Map();
    const getGlyphId = key =>
      formGlyphIds.get(key) ?? charCodeToGlyphId.get(parseFormKey(key)[0]);
    for (const { feature, input, units } of joining.rules) {
      const glyphId = addRule(feature, input.map(getGlyphId), units);
      if (input.length === 1) {
        formGlyphIds.set(input[0], glyphId);
      }
    }
  }
  for (const { feature, units, codePoints } of ligatures?.values() ?? []) {
    addRule(
      feature,
      codePoints.map(cp => charCodeToGlyphId.get(cp)),
      units
    );
  }
  const numGlyphs = hmtxAdvances.length;
  if (numGlyphs > 0xffff) {
    return null;
  }
  // The advances are unsigned, unlike xAvgCharWidth.
  const avgCharWidth = Math.round(advanceSum / (numGlyphs - 1));
  const ascender = Math.round(ascent * UNITS_PER_EM);
  const descender = ascender - UNITS_PER_EM;

  const builder = new OpenTypeFileBuilder("true");
  function createTable(tag, length) {
    const data = new Uint8Array(length);
    builder.addTable(tag, data);
    return new DataView(data.buffer);
  }

  const head = createTable("head", 54);
  head.setUint32(0, 0x00010000); // version
  head.setUint32(4, 0x00010000); // fontRevision
  head.setUint32(12, 0x5f0f3cf5); // magicNumber
  head.setUint16(16, 0x0003); // flags
  head.setUint16(18, UNITS_PER_EM);
  head.setInt16(38, descender); // yMin
  head.setInt16(42, ascender); // yMax
  head.setUint16(46, 8); // lowestRecPPEM
  head.setInt16(48, 2); // fontDirectionHint

  const hhea = createTable("hhea", 36);
  hhea.setUint32(0, 0x00010000); // version
  hhea.setInt16(4, ascender);
  hhea.setInt16(6, descender);
  hhea.setUint16(10, advanceMax);
  hhea.setInt16(18, 1); // caretSlopeRise
  hhea.setUint16(34, numGlyphs); // numberOfHMetrics

  const maxp = createTable("maxp", 32);
  maxp.setUint32(0, 0x00010000); // version
  maxp.setUint16(4, numGlyphs);
  maxp.setUint16(14, 2); // maxZones

  const os2 = createTable("OS/2", 96);
  os2.setUint16(0, 4); // version
  os2.setInt16(2, Math.min(avgCharWidth, 0x7fff)); // xAvgCharWidth
  os2.setUint16(4, 400); // usWeightClass
  os2.setUint16(6, 5); // usWidthClass
  os2.setUint32(58, 0x5044464a, /* littleEndian = */ false); // achVendID ("PDFJ")
  os2.setUint16(62, 0xc0); // fsSelection: REGULAR, USE_TYPO_METRICS
  os2.setUint16(64, firstChar);
  os2.setUint16(66, lastChar);
  os2.setInt16(68, ascender); // sTypoAscender
  os2.setInt16(70, descender); // sTypoDescender
  // Windows rejects a font with no usWinAscent.
  os2.setUint16(74, Math.max(ascender, 1)); // usWinAscent
  os2.setUint16(76, -descender); // usWinDescent
  os2.setUint16(92, 0x20); // usBreakChar
  os2.setUint16(94, maxContext); // usMaxContext

  const hmtx = createTable("hmtx", 4 * numGlyphs);
  for (let i = 0; i < numGlyphs; i++) {
    hmtx.setUint16(4 * i, hmtxAdvances[i]);
  }

  if (drawBoxes) {
    const loca = createTable("loca", 4 * (numGlyphs + 1));
    const glyf = new DataBuilder({ exactLength: 56 * numGlyphs });
    for (let i = 0; i < numGlyphs; i++) {
      const glyph = createBoxGlyph(hmtxAdvances[i], descender, ascender);
      if (glyph) {
        glyf.setArray(glyph);
      }
      loca.setUint32(4 * (i + 1), glyf.length);
    }
    if (!glyf.length) {
      glyf.skip(1);
    }
    const xMax = Math.min(advanceMax, 0x7fff);
    head.setInt16(40, xMax);
    head.setInt16(50, 1); // indexToLocFormat: long offsets
    hhea.setInt16(16, xMax); // xMaxExtent
    maxp.setUint16(6, 8); // maxPoints
    maxp.setUint16(8, 2); // maxContours
    builder.addTable("glyf", glyf.data);
  } else {
    // Empty glyphs use zero loca offsets and a nonempty glyf table.
    builder.addTable("loca", new Uint8Array(2 * (numGlyphs + 1)));
    builder.addTable("glyf", new Uint8Array(1));
  }
  builder.addTable("cmap", createCmapTable(charCodeToGlyphId, null, numGlyphs));
  builder.addTable("name", (nameTable ??= createNameTable("PDFJSTextLayer")));
  builder.addTable("post", (postTable ??= createPostTable({ italicAngle: 0 })));

  if (pairs.length) {
    addKerningTable(builder, pairs, charCodeToGlyphId);
  }
  if (rules.length) {
    const gsub = createSubstitutionTable(rules);
    if (!gsub) {
      return null;
    }
    builder.addTable("GSUB", gsub);
  }
  return builder.toArray();
}

/**
 * Collects PDF glyph advances and builds the fonts for the text layer.
 */
class TextLayerFonts {
  #drawBoxes;

  #heightScaled = new WeakSet();

  #idFactory;

  #advanceCodePoints = new Map();

  #stats = new Map();

  /**
   * @param {object} idFactory
   * @param {boolean} [drawBoxes] - Debug: draw glyph bounds.
   */
  constructor(idFactory, drawBoxes = false) {
    this.#idFactory = idFactory;
    this.#drawBoxes = drawBoxes;
  }

  /**
   * @param {Font} font
   * @returns {object} The samples collected for the font.
   */
  #getStats(font) {
    return this.#stats.getOrInsertComputed(font, createStats);
  }

  #getAdvanceCodePoints(text) {
    return this.#advanceCodePoints.getOrInsertComputed(
      text,
      getAdvanceCodePoints
    );
  }

  /**
   * @param {Font} font
   * @param {string} unicode - The text of the glyph.
   * @param {number} advance - In 1/1000 em.
   */
  addGlyph(font, unicode, advance) {
    // The font can't encode a negative advance.
    if (!unicode || advance < 0) {
      return;
    }
    const { advances, ligatures } = this.#getStats(font);
    // Most PDF glyphs map to one UTF-16 code unit.
    if (unicode.length === 1) {
      if (unicode.isWellFormed()) {
        addCount(
          advances,
          unicode.charCodeAt(0),
          isZeroWidth(unicode) ? 0 : advance
        );
      }
      return;
    }
    let text = "",
      length = 0;
    for (const char of unicode) {
      if (!char.isWellFormed()) {
        continue;
      }
      if (isZeroWidth(char)) {
        addCount(advances, char.codePointAt(0), 0);
      } else {
        text += char;
        length++;
      }
    }
    if (length === 1) {
      addCount(advances, text.codePointAt(0), advance);
    } else if (length > 1) {
      addCount(ligatures, text, advance);
    }
  }

  /**
   * @param {Font} font
   * @param {Array<object|string>} glyphs - The glyphs, and the spaces between
   *   them, in logical order.
   */
  addJoiningForms(font, glyphs) {
    const { codePoints, starts, forms } = getJoiningData(glyphs);
    // Advance counts by form key of the letters, and of the lam-alefs by the
    // form key of their alef with the lam form.
    const joining = (this.#getStats(font).joining ??= {
      forms: new Map(),
      lamAlefs: new Map(),
    });
    for (let i = 0, ii = glyphs.length; i < ii; i++) {
      const start = starts[i];
      const form = forms[start];
      if (!form) {
        continue;
      }
      const { unicode, advance } = glyphs[i];
      if (LAM_ALEFS.has(unicode)) {
        addCount(
          joining.lamAlefs,
          getFormKey(codePoints[start + 1], form),
          advance
        );
      } else if (
        unicode.length === 1 ||
        this.#getAdvanceCodePoints(unicode).length === 1
      ) {
        addCount(joining.forms, getFormKey(codePoints[start], form), advance);
      }
    }
  }

  /**
   * @param {Font} font
   * @param {number} gap - The gap replaced by a space, in 1/1000 em.
   */
  addSpaceGap(font, gap) {
    if (Number.isFinite(gap)) {
      this.#getStats(font).spaceGaps.push(gap);
    }
  }

  addKerning(font, leftText, rightText, advance) {
    const left = this.#getAdvanceCodePoints(leftText).at(-1);
    const right = this.#getAdvanceCodePoints(rightText)[0];
    if (left !== undefined && right !== undefined) {
      addKerningSample(
        this.#getStats(font).kerning,
        getKerningKey(left, right),
        advance
      );
    }
  }

  /**
   * @param {Font} font - A Type 3 font whose item height is its bbox height.
   */
  addHeightScaledFont(font) {
    this.#heightScaled.add(font);
  }

  /**
   * @param {Font} font
   * @returns {object|null} The font metrics for fitting the spans.
   */
  getMetrics(font) {
    const stats = this.#stats.get(font);
    if (!stats) {
      return null;
    }
    const advances = getAdvances(stats);
    const forms = stats.joining && getMostFrequentValues(stats.joining.forms);
    const lamAlefs =
      stats.joining && getMostFrequentValues(stats.joining.lamAlefs);
    const advanceMaps = forms ? [advances, forms, lamAlefs] : [advances];
    // Use the smallest power of two that fits every advance in hmtx.
    let advanceScale = 1;
    for (const widths of advanceMaps) {
      for (const advance of widths.values()) {
        if (!Number.isFinite(advance) || advance < 0) {
          return null;
        }
        while (advance > MAX_ADVANCE * advanceScale) {
          advanceScale *= 2;
        }
      }
    }
    // A default space must occupy at least one encoded unit.
    advances.getOrInsert(
      0x20,
      Math.max(DEFAULT_SPACE_ADVANCE, (advanceScale * 1000) / UNITS_PER_EM)
    );
    const pdfAdvances = new Map(advances);
    // Keep the fitter in PDF units, using the same advances as the font.
    for (const widths of advanceMaps) {
      for (const [key, value] of widths) {
        const advance = quantizeAdvance(value, advanceScale);
        if (advance === 0 && value > 0) {
          return null;
        }
        widths.set(key, advance);
      }
    }
    const joining =
      forms && getJoiningSubstitutions(forms, lamAlefs, advances, advanceScale);
    const kerning = selectKerningPairs(stats.kerning);
    for (const [key, value] of kerning) {
      // The pairs use the nominal glyphs, which the forms replace.
      if (
        joining?.codePoints.has(Math.floor(key / KERNING_KEY_FACTOR)) ||
        joining?.codePoints.has(key % KERNING_KEY_FACTOR)
      ) {
        kerning.delete(key);
      } else {
        kerning.set(key, quantizeAdvance(value, advanceScale));
      }
    }
    // Vertical glyphs are centered on their column.
    const ascent = font.vertical
      ? 0.5
      : getAscentRatio(font, this.#heightScaled.has(font));
    return {
      ascent,
      advances,
      pdfAdvances,
      kerning,
      advanceScale,
      spaceAdvance: advances.get(0x20),
      joining,
      substitutions: null,
    };
  }

  /**
   * @param {Font} font
   * @param {object|null} [metrics] - Metrics, with any fitted spaces added.
   * @returns {object|null} See `TextLayerFont` in the API.
   */
  build(font, metrics = this.getMetrics(font)) {
    if (!metrics) {
      return null;
    }
    const { ascent, advances, kerning, advanceScale, substitutions, joining } =
      metrics;
    const data = buildTextLayerFont(
      advances,
      ascent,
      this.#drawBoxes,
      advanceScale,
      kerning,
      substitutions,
      joining
    );
    if (!data) {
      return null;
    }
    return {
      name: `${this.#idFactory.getDocId()}_t${this.#idFactory.createFontId()}`,
      data,
      ascent,
      advanceScale,
    };
  }
}

export {
  addLigature,
  buildTextLayerFont,
  getAdvanceCodePoints,
  getJoinedAdvances,
  getKerningKey,
  getTextAdvance,
  isZeroWidth,
  mergeTextAdvances,
  reserveFixedSpace,
  roundTextGap,
  TextLayerFonts,
};
