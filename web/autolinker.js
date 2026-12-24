/* Copyright 2025 Mozilla Foundation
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

import { AnnotationType, createValidAbsoluteUrl, Util } from "pdfjs-lib";
import { getOriginalIndex, normalize } from "./pdf_find_controller.js";

function DOMRectToPDF({ width, height, left, top }, pdfPageView, pageBox) {
  const x = left - pageBox.left;
  const y = top - pageBox.top;
  return Util.normalizeRect([
    ...pdfPageView.getPagePoint(x, y),
    ...pdfPageView.getPagePoint(x + width, y + height),
  ]);
}

function calculateLinkPosition(rects) {
  if (rects.length === 1) {
    return { rect: rects[0] };
  }
  const rect = [Infinity, Infinity, -Infinity, -Infinity];
  const quadPoints = [];
  for (const [x1, y1, x2, y2] of rects) {
    quadPoints.push(x1, y2, x2, y2, x1, y1, x2, y1);
    Util.rectBoundingBox(x1, y1, x2, y2, rect);
  }
  return { quadPoints, rect };
}

// Search highlights may split a run across several text nodes. Locate both
// endpoints in one pass, keeping the range inside this run.
function getRunRects(range, container, start, end) {
  if (start === end) {
    return [];
  }
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let offset = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = offset + node.length;
    if (offset <= start && start < next) {
      range.setStart(node, start - offset);
    }
    if (end <= next) {
      range.setEnd(node, end - offset);
      return range.getClientRects();
    }
    offset = next;
  }
  throw new Error("Link extends beyond the text run.");
}

class Autolinker {
  static #index = 0;

  static #regex;

  static #numericTLDRegex;

  static findLinks(text) {
    // Regex can be tested and verified at https://regex101.com/r/riHjvK/1.
    // The email parts are bounded to keep the scan linear: a local part can't
    // exceed 64 characters (RFC 5321, section 4.5.3.1.1) and a domain label
    // can't exceed 63 (RFC 1035, section 2.3.4).
    this.#regex ??=
      // eslint-disable-next-line regexp/no-super-linear-backtracking
      /\b(?:https?:\/\/|mailto:|www\.)(?:[\S--[\p{P}<>]]|\/|[\S--[\[\]]]+[\S--[\p{P}<>]])+|(?=\p{L})[\S--[@\p{Ps}\p{Pe}<>]]{1,64}@([\S--[[\p{P}--\-]<>]]{1,63}(?:\.[\S--[[\p{P}--\-]<>]]{1,63})+)/gv;

    const [normalizedText, diffs] = normalize(text, { ignoreDashEOL: true });
    const matches = normalizedText.matchAll(this.#regex);
    const links = [];
    for (const match of matches) {
      const [url, emailDomain] = match;
      let raw;
      if (
        url.startsWith("www.") ||
        url.startsWith("http://") ||
        url.startsWith("https://")
      ) {
        raw = url;
      } else if (emailDomain) {
        const hostname = URL.parse(`http://${emailDomain}`)?.hostname;
        if (!hostname) {
          continue;
        }
        this.#numericTLDRegex ??= /\.\d+$/;
        if (this.#numericTLDRegex.test(hostname)) {
          // Skip emails with a numeric TLD as domain.
          continue;
        }
      }
      raw ??= url.startsWith("mailto:") ? url : `mailto:${url}`;

      const absoluteURL = createValidAbsoluteUrl(raw, null, {
        addDefaultProtocol: true,
      });
      if (absoluteURL) {
        const [index, length] = getOriginalIndex(
          diffs,
          match.index,
          url.length
        );
        links.push({ url: absoluteURL.href, index, length });
      }
    }
    return links;
  }

  static processLinks(pdfPageView) {
    const highlighter = pdfPageView._textHighlighter;
    const { textDivs, textContentItemsStr } = highlighter;
    const textContent = textContentItemsStr.join("\n");
    if (!textContent) {
      return []; // The page has no text content.
    }
    const links = this.findLinks(textContent);
    if (!links.length) {
      return []; // The page has no inferred links.
    }
    const matches = highlighter._convertMatches(
      links.map(({ index }) => index),
      links.map(({ length }) => length)
    );
    const pageBox = pdfPageView.textLayer.div.getBoundingClientRect();
    const range = new Range();
    const annotations = [];
    for (const [i, { url }] of links.entries()) {
      const { begin, end } = matches[i];
      // DOM order isn't guaranteed to match extraction order, so a single range
      // could include unrelated text or collapse.
      const rects = [];
      for (let j = begin.divIdx; j <= end.divIdx; j++) {
        const runRects = getRunRects(
          range,
          textDivs[j],
          j === begin.divIdx ? begin.offset : 0,
          j === end.divIdx ? end.offset : textContentItemsStr[j].length
        );
        for (const rect of runRects) {
          if (rect.width && rect.height) {
            rects.push(DOMRectToPDF(rect, pdfPageView, pageBox));
          }
        }
      }
      if (!rects.length) {
        continue;
      }

      annotations.push({
        id: `inferred_link_${this.#index++}`,
        unsafeUrl: url,
        url,
        annotationType: AnnotationType.LINK,
        rotation: 0,
        ...calculateLinkPosition(rects),
        // Populated in the annotationLayer to avoid unnecessary object
        // creation, since most inferred links overlap existing
        // LinkAnnotations:
        borderStyle: null,
      });
    }
    return annotations;
  }
}

export { Autolinker };
