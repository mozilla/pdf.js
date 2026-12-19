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

import {
  getCharUnicodeCategory,
  getGlyphsUnicodeForText,
  getUnicodeForGlyph,
  getUnicodeForGlyphSequence,
  getUnicodeRangeFor,
  mapSpecialUnicodeValues,
} from "../../src/core/unicode.js";
import {
  getDingbatsGlyphsUnicode,
  getGlyphsUnicode,
} from "../../src/core/glyphlist.js";

describe("unicode", function () {
  describe("mapSpecialUnicodeValues", function () {
    it("should not re-map normal Unicode values", function () {
      // A
      expect(mapSpecialUnicodeValues(0x0041)).toEqual(0x0041);
      // fi
      expect(mapSpecialUnicodeValues(0xfb01)).toEqual(0xfb01);
    });

    it("should re-map special Unicode values", function () {
      // copyrightsans => copyright
      expect(mapSpecialUnicodeValues(0xf8e9)).toEqual(0x00a9);
      // braceex => curly bracket extension
      expect(mapSpecialUnicodeValues(0xf8f4)).toEqual(0x23aa);
      // Asmall => a
      expect(mapSpecialUnicodeValues(0xf761)).toEqual(0x0061);
      // Private Use Area characters
      expect(mapSpecialUnicodeValues(0xffff)).toEqual(0);
    });
  });

  describe("getCharUnicodeCategory", function () {
    it("should correctly determine the character category", function () {
      const tests = {
        // Whitespace
        " ": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: true,
        },
        "\t": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: true,
        },
        "\u2001": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: true,
        },
        "\uFEFF": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: true,
        },
        " \t": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: true,
        },

        // Diacritic
        "\u0302": {
          isZeroWidthDiacritic: true,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "\u0344": {
          isZeroWidthDiacritic: true,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "\u0361": {
          isZeroWidthDiacritic: true,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "\u094D": {
          isZeroWidthDiacritic: true,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "\u0651\u064E": {
          isZeroWidthDiacritic: true,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },

        // Invisible format mark
        "\u200B": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: true,
          isWhitespace: false,
        },
        "\u200D": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: true,
          isWhitespace: false,
        },
        "\u200B\u200D": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: true,
          isWhitespace: false,
        },

        // Several characters of different categories (issue 21890)
        "\u092A\u094D\u0930": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "a\u0301": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        " a": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        "a\u200B": {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },

        // No whitespace or diacritic or invisible format mark
        a: {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
        1: {
          isZeroWidthDiacritic: false,
          isInvisibleFormatMark: false,
          isWhitespace: false,
        },
      };
      for (const [character, expectation] of Object.entries(tests)) {
        expect(getCharUnicodeCategory(character)).toEqual(expectation);
      }
    });
  });

  describe("getUnicodeForGlyphSequence", function () {
    it("decodes complete sequences of BMP characters", function () {
      expect(getUnicodeForGlyphSequence("uni0041")).toBe("A");
      expect(getUnicodeForGlyphSequence("uni006600660069")).toBe("ffi");
      for (const name of ["uni", "uni0041004", "uni0041004g", "uni0041D800"]) {
        expect(getUnicodeForGlyphSequence(name))
          .withContext(name)
          .toBeUndefined();
      }
    });
  });

  describe("getUnicodeForGlyph", function () {
    let standardMap, dingbatsMap;

    beforeAll(function () {
      standardMap = getGlyphsUnicode();
      dingbatsMap = getDingbatsGlyphsUnicode();
    });

    afterAll(function () {
      standardMap = dingbatsMap = null;
    });

    it("should get Unicode values for valid glyph names", function () {
      expect(getUnicodeForGlyph("A", standardMap)).toEqual(0x0041);
      expect(getUnicodeForGlyph("a1", dingbatsMap)).toEqual(0x2701);
    });

    it("should recover Unicode values from uniXXXX/uXXXX{XX} glyph names", function () {
      expect(getUnicodeForGlyph("uni0041", standardMap)).toEqual(0x0041);
      expect(getUnicodeForGlyph("u0041", standardMap)).toEqual(0x0041);

      expect(getUnicodeForGlyph("uni2701", dingbatsMap)).toEqual(0x2701);
      expect(getUnicodeForGlyph("u2701", dingbatsMap)).toEqual(0x2701);
    });

    it("should not get Unicode values for invalid glyph names", function () {
      expect(getUnicodeForGlyph("Qwerty", standardMap)).toEqual(-1);
      expect(getUnicodeForGlyph("Qwerty", dingbatsMap)).toEqual(-1);
      expect(getUnicodeForGlyph("uniD800", standardMap)).toEqual(-1);
      expect(getUnicodeForGlyph("uDFFF", standardMap)).toEqual(-1);
      expect(getUnicodeForGlyph("u110000", standardMap)).toEqual(-1);
    });
  });

  describe("getGlyphsUnicodeForText", function () {
    it("uses the font-specific glyph names of the TeX fonts", function () {
      const standard = {
        kappa: 0x03ba,
        gimel: 0x05d2,
        diamond: 0x2666,
        heart: 0x2665,
      };
      const msbm = { ...standard, kappa: 0x03f0, gimel: 0x2137 };
      const msam = { ...standard, diamond: 0x2662 };
      const symbols = { ...standard, diamond: 0x2662, heart: 0x2661 };
      for (const [fontName, expected] of [
        ["MSBM10", msbm],
        ["ABCDEF+MSBM7", msbm],
        ["MSAM10", msam],
        ["txsya", msam],
        ["CMSY10", symbols],
        ["ABCDEF+LMMathSymbols10-Bold", symbols],
        ["Pxsy", symbols],
        ["CMMI10", standard],
        [undefined, standard],
      ]) {
        const { kappa, gimel, diamond, heart } =
          getGlyphsUnicodeForText(fontName);
        expect({ kappa, gimel, diamond, heart })
          .withContext(fontName ?? "no font name")
          .toEqual(expected);
      }
    });

    it("maps the expert glyph names to standard characters", function () {
      const map = getGlyphsUnicodeForText();
      expect(map.Asmall).toBe(0x0061);
      expect(map.zerooldstyle).toBe(0x0030);
      expect(map.Acute).toBe(0x00b4);
    });

    it("maps the glyph names made of several characters", function () {
      const map = getGlyphsUnicodeForText();
      expect(map.SS).toBe("SS");
      expect(map.Germandbls).toBe("SS");
      expect(map.longst).toBe("\u017ft");
      expect(map.dalethatafpatah).toBe("\u05d3\u05b2");
      // Only used for the extracted text.
      expect(getGlyphsUnicode().SS).toBeUndefined();
    });

    it("keeps the AMS glyph names out of the glyph lookup map", function () {
      // A glyph lookup in the cmap of another font must still fall back to its
      // ToUnicode entry for these names.
      expect(getGlyphsUnicodeForText().rightanglenw).toBe(0x231c);
      expect(getGlyphsUnicode().rightanglenw).toBeUndefined();
    });
  });

  describe("getUnicodeRangeFor", function () {
    it("should get correct Unicode range", function () {
      // A (Basic Latin)
      expect(getUnicodeRangeFor(0x0041)).toEqual(0);
      // fi (Alphabetic Presentation Forms)
      expect(getUnicodeRangeFor(0xfb01)).toEqual(62);
      // Combining diacritic (Cyrillic Extended-A)
      expect(getUnicodeRangeFor(0x2dff)).toEqual(9);
    });

    it("should not get a Unicode range", function () {
      expect(getUnicodeRangeFor(0xaa60)).toEqual(-1);
    });
  });
});
