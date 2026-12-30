/* Copyright 2021 Mozilla Foundation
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

/** @typedef {import("../src/display/api").PDFPageProxy} PDFPageProxy */
/** @typedef {import("../src/display/api").StructTreeNode} StructTreeNode */
/** @typedef {import("../src/display/api").TextContent} TextContent */

import { FeatureTest, getUuid, makeMap, shadow } from "pdfjs-lib";
import { removeNullCharacters } from "./ui_utils.js";

const PDF_ROLE_TO_HTML_ROLE = {
  // Document level structure types
  Document: null, // There's a "document" role, but it doesn't make sense here.
  DocumentFragment: null,
  // Grouping level structure types
  Part: "group",
  Art: "article",
  Sect: "group", // XXX: There's a "section" role, but it's abstract.
  Div: "group",
  BlockQuote: "blockquote",
  Aside: "note",
  NonStruct: "none",
  // Block level structure types
  P: "paragraph",
  // H<n>,
  H: "heading",
  Title: null,
  FENote: "note",
  // Sub-block level structure type
  Sub: "group",
  // General inline level structure types
  Lbl: null,
  Span: null,
  Em: "emphasis",
  Strong: "strong",
  Note: "note",
  Code: "code",
  Link: "link",
  Annot: "note",
  Form: "form",
  // Ruby and Warichu structure types
  Ruby: null,
  RB: null,
  RT: null,
  RP: null,
  Warichu: null,
  WT: null,
  WP: null,
  // List standard structure types
  L: "list",
  LI: "listitem",
  LBody: null,
  // Table standard structure types
  Table: "table",
  TR: "row",
  TH: "columnheader",
  TD: "cell",
  THead: "rowgroup",
  TBody: "rowgroup",
  TFoot: "rowgroup",
  // Standard structure type Caption
  Caption: "caption",
  // Standard structure type Figure
  Figure: "figure",
  // Standard structure type Formula
  Formula: null,
  // standard structure type Artifact
  Artifact: null,
};

// WAI-ARIA prohibits accessible names on these roles:
// https://www.w3.org/TR/wai-aria-1.2/#namefromprohibited
const ARIA_ROLES_WITH_PROHIBITED_NAMES = new Set([
  "caption",
  "code",
  "emphasis",
  "generic",
  "none",
  "paragraph",
  "strong",
]);

const MathMLElements = new Set([
  "math",
  "merror",
  "mfrac",
  "mi",
  "mmultiscripts",
  "mn",
  "mo",
  "mover",
  "mpadded",
  "mprescripts",
  "mroot",
  "mrow",
  "ms",
  "mspace",
  "msqrt",
  "mstyle",
  "msub",
  "msubsup",
  "msup",
  "mtable",
  "mtd",
  "mtext",
  "mtr",
  "munder",
  "munderover",
  "semantics",
]);
const MathMLNamespace = "http://www.w3.org/1998/Math/MathML";

class MathMLSanitizer {
  static get sanitizer() {
    // From https://w3c.github.io/mathml-docs/mathml-safe-list.

    return shadow(
      this,
      "sanitizer",
      FeatureTest.isSanitizerSupported
        ? new Sanitizer({
            elements: Array.from(MathMLElements.keys(), name => ({
              name,
              namespace: MathMLNamespace,
            })),
            replaceWithChildrenElements: [
              {
                name: "maction",
                namespace: MathMLNamespace,
              },
            ],
            attributes: [
              "dir",
              "displaystyle",
              "mathbackground",
              "mathcolor",
              "mathsize",
              "scriptlevel",
              "encoding",
              "display",
              "linethickness",
              "intent",
              "arg",
              "form",
              "fence",
              "separator",
              "lspace",
              "rspace",
              "stretchy",
              "symmetric",
              "maxsize",
              "minsize",
              "largeop",
              "movablelimits",
              "width",
              "height",
              "depth",
              "voffset",
              "accent",
              "accentunder",
              "columnspan",
              "rowspan",
            ],
            comments: false,
          })
        : null
    );
  }
}

const HEADING_PATTERN = /^H(\d+)$/;

function createMathElement(name) {
  return document.createElementNS(MathMLNamespace, name);
}

function hasTaggedMath(node) {
  return (
    node?.role === "Formula" &&
    node.children?.length === 1 &&
    node.children[0].role === "math"
  );
}

class StructTreeLayerBuilder {
  #structTreePromise;

  #treeDom = null;

  #renderPromise;

  #annotationIds = new Set();

  #elementAttributes = new Map();

  #pendingLinkOwnership = new Map();

  #linkTextId = 0;

  #structElementIdPrefix = `pdfjs_internal_struct_${getUuid()}_`;

  #structElementIds = new Map();

  #structElements = new Map();

  #rawDims;

  // The first structure element referencing each marked-content ID.
  #content = new Map();

  // Math elements with a candidate label or an image in their subtree.
  #formulas = new Map();

  /**
   * @param {PDFPageProxy} pdfPage
   * @param {object} rawDims
   */
  constructor(pdfPage, rawDims) {
    this.#structTreePromise = pdfPage.getStructTree();
    this.#rawDims = rawDims;
  }

  /**
   * Copy a page without constructing its DOM or loading its fonts.
   * @param {StructTreeNode|null} tree
   * @param {TextContent["items"]} items
   * @returns {string}
   */
  static getText(tree, items) {
    // Reserve a position for each MCID in reading order. Group the runs of
    // a formula in one position to preserve their content stream order.
    const positions = new Map();
    const parts = [""]; // Leading untagged text.
    function collect(node) {
      if (
        node.type === "content" ||
        node.role === "Formula" ||
        MathMLElements.has(node.role)
      ) {
        StructTreeLayerBuilder.#mapContentIds(node, positions, parts.length);
        parts.push("");
        return;
      }
      for (const child of node.children || []) {
        collect(child);
      }
    }
    if (tree) {
      collect(tree);
    }

    // After the first MCID, buffer untagged text at the end until the next
    // tagged run claims it. This leaves both ends outside the structure tree.
    const trailing = parts.length;
    parts.push("");
    const stack = [];
    let position = null,
      untagged = 0,
      last = 0;
    for (const item of items) {
      if (!item.type) {
        if (item.str) {
          last = position ?? untagged;
          parts[last] += item.str;
        }
        // Empty items terminate the preceding run, even across markers.
        if (item.hasEOL) {
          parts[last] += "\n";
        }
        continue;
      }
      if (item.type === "endMarkedContent") {
        position = stack.pop();
        continue;
      }
      stack.push(position);
      const next = positions.get(item.id);
      if (next === undefined) {
        continue;
      }
      // Only move the first occurrence of an ID, as in updateTextLayer.
      positions.delete(item.id);
      position = next;
      untagged = trailing;
      parts[position] += parts[trailing];
      parts[trailing] = "";
      if (last === trailing) {
        // Keep a pending line break with the text that was just moved.
        last = position;
      }
    }
    return parts.join("");
  }

  /**
   * @returns {Promise<HTMLElement|null>}
   */
  render() {
    return (this.#renderPromise ??= this.#render());
  }

  async #render() {
    let tree;
    try {
      tree = await this.#structTreePromise;
    } finally {
      this.#structTreePromise = null;
    }
    if (!tree) {
      return null;
    }
    this.#collectTreeIds(tree);
    this.#treeDom = this.#walk(tree);
    this.#treeDom.classList.add("structTree");
    return this.#treeDom;
  }

  /**
   * @param {string} annotationId
   * @param {object} [options]
   * @param {boolean} [options.enableLinkOwnership]
   * @returns {Promise<Map<string, string>|null|undefined>}
   */
  async getAriaAttributes(annotationId, { enableLinkOwnership = false } = {}) {
    try {
      await this.render();
      const ownership = this.#pendingLinkOwnership.get(annotationId);
      if (ownership && enableLinkOwnership) {
        const { element, ids } = ownership;
        element.removeAttribute("role");
        if (ids.length > 0) {
          this.#elementAttributes
            .getOrInsertComputed(annotationId, makeMap)
            .set("aria-owns", ids.join(" "));
        }
        this.#pendingLinkOwnership.delete(annotationId);
      }
      return this.#elementAttributes.get(annotationId);
    } catch {
      // If the structTree cannot be fetched, parsed, and/or rendered,
      // ensure that e.g. the AnnotationLayer won't break completely.
    }
    return null;
  }

  /**
   * Get the ids of annotations owned by the structure tree.
   * @returns {Promise<Set<string>|null>}
   */
  async getAnnotationIds() {
    try {
      await this.render();
      return this.#annotationIds;
    } catch {
      // See the comment in `getAriaAttributes`.
    }
    return null;
  }

  hide() {
    if (this.#treeDom) {
      this.#treeDom.hidden = true;
    }
  }

  show() {
    if (this.#treeDom) {
      this.#treeDom.hidden = false;
    }
  }

  #collectTreeIds(node) {
    if (node.type === "annotation") {
      this.#annotationIds.add(node.id);
    }
    // Structure element IDs must be unique within the structure hierarchy;
    // keep the first element when a malformed document reuses an ID.
    if (node.structId) {
      this.#structElements.getOrInsert(node.structId, node);
    }
    for (const child of node.children || []) {
      this.#collectTreeIds(child);
    }
  }

  #getStructElementId(structId) {
    return this.#structElementIds.getOrInsertComputed(
      structId,
      () => `${this.#structElementIdPrefix}${this.#structElementIds.size}`
    );
  }

  #getHeaderIds(headers) {
    const result = [],
      visited = new Set(),
      pending = headers.toReversed();

    while (pending.length > 0) {
      const structId = pending.pop();
      if (visited.has(structId)) {
        continue;
      }
      visited.add(structId);

      // The core retains table structure elements from other pages but omits
      // their marked content. `Alt` or `Short` can still provide accessible
      // text.
      const header = this.#structElements.get(structId);
      if (header?.role !== "TH") {
        continue;
      }
      result.push(this.#getStructElementId(structId));

      // A header may itself refer to other headers. Include those
      // recursively, as required by ISO 32000-1, Table 349.
      if (header.headers) {
        for (let i = header.headers.length - 1; i >= 0; i--) {
          pending.push(header.headers[i]);
        }
      }
    }
    return result;
  }

  #setReference(element, { type, id }, inMath, figure = null) {
    // Standalone trees use aria-owns. When merging, replace content
    // references with the corresponding text runs, keeping the first MCID.
    element.setAttribute("aria-owns", id);
    if (type === "content") {
      this.#content.getOrInsert(id, { element, inMath, figure });
    }
    return element;
  }

  #setAttributes(structElement, htmlElement, inMath, parent) {
    const { alt, colSpan, headers, lang, rowSpan, short, structId, summary } =
      structElement;
    const isFormula = structElement.role === "Formula";
    if (htmlElement.localName === "math") {
      // A Formula and its sole tagged math child describe one expression.
      // Prefer the Formula's Alt only if the expression has no text.
      // See https://github.com/w3c/mathml-aam/issues/37.
      const formulaAlt = isFormula ? alt : hasTaggedMath(parent) && parent.alt;
      const fallback = formulaAlt && removeNullCharacters(formulaAlt).trim();
      const label = !isFormula && alt && removeNullCharacters(alt).trim();
      if (label || fallback) {
        this.#formulas.set(htmlElement, { label, fallback, images: [] });
      }
    } else if (
      alt !== undefined &&
      !(isFormula && inMath) &&
      !hasTaggedMath(structElement)
    ) {
      // Don't add the label in the struct tree layer but on the annotation
      // in the annotation layer.
      let added = false;
      const label = removeNullCharacters(alt);
      for (const child of structElement.children) {
        if (child.type === "annotation") {
          this.#elementAttributes
            .getOrInsertComputed(child.id, makeMap)
            .set("aria-label", label);
          added = true;
        }
      }
      const role =
        htmlElement.getAttribute("role") ||
        (htmlElement.localName === "span" ? "generic" : null);
      // Global ARIA attributes cause user agents to ignore `role="none"` and
      // expose the element's implicit role instead. Keep NonStruct elements
      // presentational so that only their descendants reach assistive
      // technologies.
      if (!added && role !== "none") {
        // A role which cannot be named can still be described, so expose the
        // alternative text that way instead of dropping it.
        htmlElement.setAttribute(
          ARIA_ROLES_WITH_PROHIBITED_NAMES.has(role)
            ? "aria-description"
            : "aria-label",
          label
        );
      }
    }
    if (
      structId !== undefined &&
      this.#structElements.get(structId) === structElement
    ) {
      const elementId = this.#getStructElementId(structId);
      if (short !== undefined) {
        // `Short` is the PDF 2.0 abbreviated form of a TH element's content
        // (see ISO 32000-2, Table 384). Keep the header's own accessible name
        // and expose the abbreviation through a hidden target used by
        // referring cells. `aria-describedby` includes directly referenced
        // hidden content, while an unreferenced hidden child does not
        // contribute to its parent's name.
        const abbreviation = document.createElement("span");
        abbreviation.setAttribute("id", elementId);
        abbreviation.setAttribute("aria-hidden", "true");
        abbreviation.hidden = true;
        abbreviation.textContent = removeNullCharacters(short);
        htmlElement.append(abbreviation);
      } else {
        htmlElement.setAttribute("id", elementId);
      }
    }
    if (lang !== undefined) {
      htmlElement.setAttribute(
        "lang",
        removeNullCharacters(lang, /* replaceInvisible = */ true)
      );
    }
    if (rowSpan !== undefined) {
      htmlElement.setAttribute("aria-rowspan", rowSpan);
    }
    if (colSpan !== undefined) {
      htmlElement.setAttribute("aria-colspan", colSpan);
    }
    if (headers?.length > 0) {
      const headerIds = this.#getHeaderIds(headers);
      if (headerIds.length > 0) {
        htmlElement.setAttribute("aria-describedby", headerIds.join(" "));
      }
    }
    if (summary !== undefined) {
      htmlElement.setAttribute(
        "aria-description",
        removeNullCharacters(summary)
      );
    }
  }

  #insertImage(span, { alt, bbox }) {
    // Reuse an empty marked-content span for the image. If the MCID also
    // contains text, keep the image outside the run that search can rewrite.
    let img = span;
    if (span.hasChildNodes()) {
      if (!span.classList.contains("markedContent")) {
        const group = document.createElement("span");
        group.className = "markedContent";
        group.id = span.id;
        group.ariaHidden = span.ariaHidden;
        span.removeAttribute("id");
        span.replaceWith(group);
        group.append(span);
        span = group;
      }
      img = document.createElement("span");
      span.append(img);
    } else {
      img.classList.remove("markedContent");
    }
    img.role = "img";
    img.ariaLabel = removeNullCharacters(alt);

    const { pageWidth, pageHeight, pageX, pageY } = this.#rawDims;
    const [left, bottom, right, top] = bbox;
    const xPercent = 100 / pageWidth,
      yPercent = 100 / pageHeight;
    const { style } = img;
    style.width = `${(right - left) * xPercent}%`;
    style.height = `${(top - bottom) * yPercent}%`;
    style.left = `${(left - pageX) * xPercent}%`;
    style.top = `${(pageY + pageHeight - top) * yPercent}%`;

    return span;
  }

  /**
   * Replace content references with the original selectable text runs.
   * Annotations stay in a separate layer and still need aria-owns.
   * @param {HTMLElement} [textLayer] - If omitted, update images and math
   *   in the document without merging the standalone structure tree.
   */
  updateTextLayer(textLayer) {
    const tree = this.#treeDom;
    if (!tree || tree.parentNode === textLayer) {
      return;
    }
    // Visit the original runs in stream order, even as the merge moves them.
    const spans = textLayer
      ? textLayer.querySelectorAll("span[id]")
      : this.#content.keys().map(id => document.getElementById(id));
    let previous = null;
    for (let span of spans) {
      const content = span && this.#content.get(span.id);
      if (!content) {
        continue;
      }
      this.#content.delete(span.id);

      const { element, figure, inMath } = content;
      if (figure) {
        span = this.#insertImage(span, figure);
      }
      const target = inMath ? this.#fillMathToken(content, span) : element;
      if (!textLayer || !tree.contains(target)) {
        continue;
      }
      element.removeAttribute("aria-owns");
      // Figures have already claimed their MCIDs. Discard empty sequences
      // such as the placeholder before a tagged LaTeX formula, along with
      // their reference wrapper if it carries no other semantics.
      if (!span.hasChildNodes() && span.classList.contains("markedContent")) {
        span.remove();
        if (!target.hasAttributes() && !target.hasChildNodes()) {
          target.remove();
        }
        continue;
      }
      // An outer MCID may already have moved the run into the tree.
      if (span.parentElement !== textLayer) {
        if (span.parentElement.closest('[aria-hidden="true"]')) {
          span.ariaHidden = "true";
        }
        if (!tree.contains(span)) {
          this.#liftMarkedContent(span, textLayer);
        }
      }
      if (span.parentElement === textLayer) {
        if (!previous) {
          span.before(tree);
        } else if (tree.nextSibling !== span) {
          this.#insertUntaggedContent(tree, previous, span, target);
        }
        previous = span;
      }
      target.append(span);
      this.#collapseWrappers(span);
    }
    this.#content.clear();
    this.#updateFormulas();
    if (textLayer && !tree.parentNode) {
      textLayer.append(tree);
    }
  }

  #updateFormulas() {
    // All tokens are populated now. Labels were registered in structure
    // order, so an outer label takes precedence over any nested labels.
    for (const [math, { label, fallback, images }] of this.#formulas) {
      const name = fallback && !math.textContent.trim() ? fallback : label;
      if (!name || math.parentElement.closest("math[aria-label]")) {
        continue;
      }
      math.ariaLabel = name;
      for (const img of images) {
        img.ariaHidden = "true";
      }
    }

    // Only prune after resolving every label: a nested formula may supply
    // the only accessible name in an otherwise empty subtree.
    for (const math of this.#formulas.keys()) {
      if (
        math.ariaLabel ||
        math.textContent.trim() ||
        math.querySelector("[aria-label]")
      ) {
        continue;
      }
      if (math.parentElement.closest("math")) {
        this.#replaceMathOperand(math);
      } else {
        math.remove();
      }
    }
    this.#formulas.clear();
  }

  #replaceMathOperand(element) {
    // Removing an image or a redundant nested formula would shift the
    // operands of e.g. a fraction or a superscript.
    element.replaceWith(createMathElement("mrow"));
  }

  #fillMathToken({ element, embedded }, span) {
    const isImage = span.role === "img";
    // Formulas can be nested. Keep the run beside the outermost math, since
    // nothing inside it can be selected.
    let math = null;
    for (
      let ancestor = element.closest("math");
      ancestor;
      ancestor = ancestor.parentElement.closest("math")
    ) {
      math = ancestor;
      if (isImage) {
        // Formulas can share a container, and standalone images stay in the
        // text layer, hence remember the images each label can replace.
        this.#formulas.getOrInsert(math, { images: [] }).images.push(span);
      }
    }
    if (math && isImage) {
      const langElement = element.closest("[lang]");
      if (math.contains(langElement)) {
        span.lang = langElement.getAttribute("lang");
      }
      this.#replaceMathOperand(element);
      return math.parentElement;
    }
    // Keep the selectable run beside the math without reading it twice.
    span.ariaHidden = "true";
    if (!math || embedded) {
      // Embedded MathML already supplies the tokens, even inside tagged math.
      return math?.parentElement ?? element;
    }
    const text = span.textContent.trim();
    if (element.namespaceURI === MathMLNamespace) {
      element.textContent = text;
    } else {
      // A PDF Lbl or Span inside e.g. mtext is a placeholder.
      element.replaceWith(text);
    }
    return math.parentElement;
  }

  #liftMarkedContent(span, textLayer) {
    // Split enclosing untagged sequences at the run, leaving their prefix
    // and suffix in reading order for #insertUntaggedContent. Only move the
    // prefix, since the suffix may contain many more tagged runs.
    while (span.parentElement !== textLayer) {
      const parent = span.parentElement;
      if (span.previousSibling) {
        const prefix = parent.cloneNode(false);
        prefix.removeAttribute("id");
        while (parent.firstChild !== span) {
          prefix.append(parent.firstChild);
        }
        parent.before(prefix);
      }
      parent.before(span);
      if (!parent.hasChildNodes() && !parent.id) {
        parent.remove();
      }
    }
  }

  #collapseWrappers(span) {
    // Fold a chain of plain spans and at most one semantic role into the
    // run. Keep shared wrappers and attributes such as IDs and languages.
    let parent = span.parentElement;
    while (parent.localName === "span" && parent.childNodes.length === 1) {
      if (parent.hasAttributes()) {
        const { role, ariaLevel } = parent;
        if (
          !role ||
          span.role !== "presentation" ||
          parent.attributes.length !== (ariaLevel ? 2 : 1)
        ) {
          break;
        }
        if (role !== "none") {
          span.role = role;
          span.ariaLevel = ariaLevel;
        }
      }
      parent.replaceWith(span);
      parent = span.parentElement;
    }
  }

  #insertUntaggedContent(tree, previous, span, target) {
    // The tree occupies the position of the first tagged run. Anything
    // between it and the next run is untagged. Preserve those runs between
    // their neighbours without making them part of e.g. a heading's name.
    const gap = document.createDocumentFragment();
    while (tree.nextSibling && tree.nextSibling !== span) {
      const node = tree.nextSibling;
      // Empty artifacts (e.g. table rules) have no text position. Leave
      // them outside the tree so they don't interrupt rows or row groups.
      if (node.ariaHidden === "true" && !node.hasChildNodes()) {
        tree.before(node);
      } else {
        gap.append(node);
      }
    }
    if (!gap.hasChildNodes()) {
      return;
    }
    if (target.contains(previous)) {
      target.append(gap);
      return;
    }
    while (!target.parentElement.contains(previous)) {
      target = target.parentElement;
    }
    target.before(gap);
  }

  // Keep the first association when a document reuses an MCID.
  static #mapContentIds(node, map, value) {
    if (node.type === "content") {
      map.getOrInsert(node.id, value);
      return;
    }
    for (const child of node.children || []) {
      this.#mapContentIds(child, map, value);
    }
  }

  #appendChildren(element, parentNodes, inMath) {
    const { children, role } = parentNodes.at(-1);
    let tokens = null;
    for (const kid of children) {
      const child = this.#walk(kid, parentNodes, inMath);
      if (inMath || child.namespaceURI !== MathMLNamespace) {
        tokens = null;
        element.append(child);
        continue;
      }

      // Group consecutive orphan tokens under one math root.
      if (child.localName === "math") {
        tokens = null;
      } else if (tokens) {
        tokens.append(child);
        continue;
      } else {
        tokens = createMathElement("math");
        tokens.append(child);
      }
      // Leave room beside the math for its selectable text runs.
      let container = element;
      if (role !== "Formula") {
        container = document.createElement("span");
        element.append(container);
      }
      container.append(tokens || child);
    }
  }

  #createElement(node, parentNodes) {
    const { role, children } = node;
    if (MathMLElements.has(role)) {
      return createMathElement(role);
    }
    if (
      role === "Formula" &&
      !node.mathML &&
      children?.length === 1 &&
      children[0].role !== "math"
    ) {
      return createMathElement("math");
    }

    const element = document.createElement("span");
    const match = role?.match(HEADING_PATTERN);
    if (match) {
      element.setAttribute("role", "heading");
      element.setAttribute("aria-level", match[1]);
      return element;
    }

    let htmlRole = PDF_ROLE_TO_HTML_ROLE[role];
    if (role === "TH") {
      if (node.scope === "Row") {
        htmlRole = "rowheader";
      } else if (node.scope === "Column") {
        htmlRole = "columnheader";
      } else if (
        parentNodes.at(-1)?.role === "TR" &&
        parentNodes.at(-2)?.role === "TBody"
      ) {
        // ARIA has no role for a header applying to both axes. Use the
        // existing positional fallback for Both and for an omitted Scope.
        htmlRole = "rowheader";
      }
    } else if (role === "Caption") {
      // ARIA's caption role requires a table, grid, treegrid, or figure
      // context and SHOULD be a direct child. This builder only produces
      // table and figure among those roles.
      const parentRole = parentNodes.at(-1)?.role;
      if (parentRole !== "Table" && parentRole !== "Figure") {
        htmlRole = null;
      }
    }
    if (htmlRole) {
      element.setAttribute("role", htmlRole);
    }
    return element;
  }

  #walk(node, parentNodes = [], inMath = false) {
    if (node.type) {
      return this.#setReference(document.createElement("span"), node, inMath);
    }
    const { role, children, mathML } = node;
    const sanitizer = role === "Formula" && mathML && MathMLSanitizer.sanitizer;
    let element =
      inMath && sanitizer
        ? createMathElement("mrow")
        : this.#createElement(node, parentNodes);
    const first = children?.[0];
    if (
      role === "Figure" &&
      this.#rawDims &&
      node.alt &&
      node.bbox &&
      first?.type === "content"
    ) {
      return this.#setReference(element, first, inMath, node);
    }

    inMath ||= element.namespaceURI === MathMLNamespace || !!sanitizer;
    if (sanitizer) {
      element.setHTML(mathML, { sanitizer });
      StructTreeLayerBuilder.#mapContentIds(node, this.#content, {
        element,
        inMath,
        embedded: true,
      });
    }
    const parent = parentNodes.at(-1);
    this.#setAttributes(node, element, inMath, parent);

    // Reuse the parent for a single reference. A presentational parent
    // needs a separate child since aria-owns would override role="none".
    if (children?.length === 1 && first.type && element.role !== "none") {
      this.#setReference(element, first, inMath);
    } else if (children && !sanitizer) {
      // The root already groups the document's children. Only keep a
      // separate wrapper for attributes such as lang or aria-label.
      if (
        role === "Document" &&
        parent?.role === "Root" &&
        !element.hasAttributes()
      ) {
        element = document.createDocumentFragment();
      }
      parentNodes.push(node);
      this.#appendChildren(element, parentNodes, inMath);
      parentNodes.pop();
    }
    if (role === "Link") {
      const annotations = children?.filter(
        child => child.type === "annotation"
      );
      if (annotations?.length === 1) {
        const annotation = annotations[0];
        const ids = [];
        for (const child of element.children) {
          if (child.getAttribute("aria-owns") === annotation.id) {
            continue;
          }
          child.id ||= `${this.#structElementIdPrefix}link_${this.#linkTextId++}`;
          ids.push(child.id);
        }
        // Keep the structure-tree Link as a fallback until a stable, visible
        // link annotation explicitly takes ownership of these children.
        this.#pendingLinkOwnership.set(annotation.id, { element, ids });
      }
    }
    return element;
  }
}

export { StructTreeLayerBuilder };
