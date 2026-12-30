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

import { FeatureTest, isNodeJS } from "../../src/shared/util.js";
import { buildMarkedContent } from "./test_utils.js";
import { StructTreeLayerBuilder } from "../../web/struct_tree_layer_builder.js";
import { TextAccessibilityManager } from "../../web/text_accessibility.js";

describe("StructTreeLayerBuilder", function () {
  function build(
    structTree,
    rawDims = { pageWidth: 100, pageHeight: 100, pageX: 0, pageY: 0 }
  ) {
    return new StructTreeLayerBuilder(
      { getStructTree: async () => structTree },
      rawDims
    );
  }

  function render(structTree) {
    return build(structTree).render();
  }

  function textRun(text, id) {
    const span = document.createElement("span");
    span.role = "presentation";
    span.dir = "ltr";
    span.textContent = text;
    if (id) {
      span.id = id;
    }
    return span;
  }

  function emptyContent(id = "p1R_mc0") {
    const span = document.createElement("span");
    span.className = "markedContent";
    span.id = id;
    return span;
  }

  function tag(role, ...children) {
    return {
      role,
      children: children.map(child =>
        child instanceof HTMLElement ? { type: "content", id: child.id } : child
      ),
    };
  }

  async function merge(children, runs) {
    const builder = build(tag("Root", ...children));
    const tree = await builder.render();
    const layer = document.createElement("div");
    layer.className = "textLayer";
    layer.append(...runs);
    builder.updateTextLayer(layer);
    return tree;
  }

  async function renderStandalone(node, run) {
    const builder = build(tag("Root", node));
    const tree = await builder.render();
    document.body.append(run);
    try {
      builder.updateTextLayer();
      expect(run.parentElement).toBe(document.body);
      expect(run.ariaHidden).toEqual("true");
      return tree;
    } finally {
      run.remove();
    }
  }

  function getSelectedText(tree) {
    const layer = tree.parentElement;
    const selection = document.getSelection();
    document.body.append(layer);
    try {
      selection.selectAllChildren(layer);
      // Firefox uses CRLF for the line breaks on Windows.
      return selection.toString().replaceAll("\r\n", "\n");
    } finally {
      selection.removeAllRanges();
      layer.remove();
    }
  }

  beforeEach(function () {
    if (isNodeJS) {
      pending("Document is not supported in Node.js.");
    }
  });

  it("collapses only attribute-free Document wrappers into the structure root", async function () {
    const heading = textRun("Title", "p1R_mc0");
    const body = textRun("Body", "p1R_mc1");
    const translation = textRun("Titre", "p1R_mc2");
    const tree = await merge(
      [
        tag("Document"),
        tag("Document", tag("H1", heading), tag("P", body)),
        { ...tag("Document", tag("P", translation)), lang: "fr" },
      ],
      [heading, body, translation]
    );
    expect(tree.className).toEqual("structTree");
    expect(tree.firstChild).toBe(heading);
    expect(heading.nextSibling).toBe(body);
    expect(tree.lastChild.lang).toEqual("fr");
    expect(tree.lastChild.firstChild).toBe(translation);
  });

  it("supports updating a standalone structure tree without moving text", async function () {
    const span = textRun("x", "p1R_mc0");
    const tree = await renderStandalone(tag("math", tag("mi", span)), span);
    expect(tree.querySelector("mi").textContent).toEqual("x");
  });

  it("keeps text runs beside MathML elements without a math ancestor", async function () {
    const x = textRun("x", "p1R_mc0");
    const equals = textRun("=", "p1R_mc1");
    const tree = await merge(
      [tag("Formula", tag("mi", x), tag("mo", equals))],
      [x, equals]
    );
    const formula = tree.firstChild;
    expect(formula.querySelector("math > mi").textContent).toEqual("x");
    expect(formula.querySelector("math > mo").textContent).toEqual("=");
    expect(x.parentElement).toBe(formula);
    expect(equals.parentElement).toBe(formula);
    expect(x.ariaHidden).toEqual("true");
    expect(equals.ariaHidden).toEqual("true");
    expect(getSelectedText(tree)).toEqual("x=");
  });

  it("keeps equation labels inside mtext selectable at their PDF position", async function () {
    const label = textRun("(2.1)", "p21R_mc94");
    const math = tag("math", tag("mtext", tag("Lbl", label)));
    const tree = await merge([tag("Formula", math)], [label]);
    const layer = tree.parentElement;
    document.body.append(layer);
    try {
      expect(tree.querySelector("math mtext").textContent).toEqual("(2.1)");
      expect(label.closest("math")).toBeNull();
      expect(label.ariaHidden).toEqual("true");
      expect(label.getBoundingClientRect().width).toBeGreaterThan(0);
    } finally {
      layer.remove();
    }
  });

  function makeFigure(span) {
    return { ...tag("Figure", span), alt: "Chart", bbox: [0, 0, 10, 10] };
  }

  function formulaWithFigure(span, attributes) {
    return { ...tag("Formula", makeFigure(span)), ...attributes };
  }

  it("labels the figure itself when the page dimensions are unknown", async function () {
    const image = emptyContent();
    const tree = await build(tag("Root", makeFigure(image)), null).render();
    const figure = tree.querySelector('[role="figure"]');
    expect(figure.ariaLabel).toEqual("Chart");
    expect(figure.getAttribute("aria-owns")).toEqual(image.id);
  });

  it("groups an image with a text run sharing its MCID", async function () {
    const text = textRun("Label", "p1R_mc0");
    const tree = await merge([makeFigure(text)], [text]);
    const group = tree.querySelector('[role="figure"] > #p1R_mc0');
    expect(group.className).toEqual("markedContent");
    expect(group.firstChild).toBe(text);
    expect(text.id).toEqual("");
    expect(group.lastChild.role).toEqual("img");
  });

  it("keeps the text of a figure inside a formula beside the math", async function () {
    const text = textRun("x", "p1R_mc0");
    const tree = await merge([formulaWithFigure(text)], [text]);
    const math = tree.querySelector("math");
    expect(math.textContent).toEqual("x");
    expect(math.childElementCount).toEqual(0);
    const group = math.nextSibling;
    expect(group.id).toEqual("p1R_mc0");
    expect(group.ariaHidden).toEqual("true");
    expect(group.firstChild).toBe(text);
    expect(group.lastChild.role).toEqual("img");
  });

  it("exposes the image label when a formula has no usable alt text", async function () {
    for (const alt of [undefined, "\x00", "  "]) {
      const image = emptyContent();
      const formula = formulaWithFigure(image, { alt, lang: "fr" });
      const tree = await merge([formula], [image]);

      expect(tree.querySelector("math")).toBeNull();
      expect(tree.querySelector('[role="img"]')).toBe(image);
      expect(image.ariaLabel).toEqual("Chart");
      expect(image.lang).toEqual("fr");
      expect(image.closest('[aria-hidden="true"]')).toBeNull();
    }
  });

  it("only hides the image belonging to the labeled formula", async function () {
    const first = emptyContent();
    const second = emptyContent("p1R_mc1");
    const formulas = tag(
      "Formula",
      formulaWithFigure(first, { alt: "E = mc2" }),
      formulaWithFigure(second)
    );
    await merge([formulas], [first, second]);

    expect(first.parentElement).toBe(second.parentElement);
    expect(first.ariaHidden).toEqual("true");
    expect(second.ariaHidden).toBeNull();
  });

  it("hides a labeled formula's image in a standalone text layer", async function () {
    const image = emptyContent();
    const formula = formulaWithFigure(image, { alt: "E = mc2" });
    const tree = await renderStandalone(formula, image);
    expect(tree.querySelector("math").ariaLabel).toEqual(formula.alt);
  });

  it("keeps the content of nested formulas beside the outermost math", async function () {
    const nested = textRun("x", "p1R_mc0");
    const inText = textRun("y", "p1R_mc1");
    const tree = await merge(
      [
        tag("Formula", tag("Formula", nested)),
        tag("Formula", tag("math", tag("mtext", tag("Formula", inText)))),
      ],
      [nested, inText]
    );
    for (const run of [nested, inText]) {
      expect(run.closest("math")).toBeNull();
      expect(run.ariaHidden).toEqual("true");
      expect(run.previousSibling.localName).toEqual("math");
      expect(run.previousSibling.textContent).toEqual(run.textContent);
    }
    expect(tree.textContent).toEqual("xxyy");
  });

  it("preserves embedded MathML inside a tagged formula", async function () {
    if (!FeatureTest.isSanitizerSupported) {
      pending("The HTML Sanitizer API is not supported.");
    }
    const base = textRun("x", "p1R_mc0");
    const exponent = textRun("2", "p1R_mc1");
    const inner = {
      ...tag("Formula", base, exponent),
      mathML: "<math><msup><mi>x</mi><mn>2</mn></msup></math>",
    };
    const tree = await merge([tag("Formula", inner)], [base, exponent]);
    const math = tree.querySelector("math");
    expect(math.querySelector("msup > mi").textContent).toEqual("x");
    expect(math.querySelector("msup > mn").textContent).toEqual("2");
    expect(math.nextSibling).toBe(base);
    expect(base.nextSibling).toBe(exponent);
    expect(getSelectedText(tree)).toEqual("x2");
  });

  it("removes empty nested formulas when only an image remains", async function () {
    const image = emptyContent();
    const outer = tag("Formula", formulaWithFigure(image));
    const tree = await merge([outer], [image]);
    expect(tree.querySelector("math")).toBeNull();
    expect(tree.querySelector('[role="img"]')).toBe(image);
    expect(image.ariaHidden).toBeNull();
  });

  it("keeps the operands of a fraction containing an image", async function () {
    const direct = emptyContent();
    const wrapped = emptyContent("p1R_mc1");
    const two = textRun("2", "p1R_mc2");
    const three = textRun("3", "p1R_mc3");
    const tree = await merge(
      [
        tag(
          "Formula",
          tag(
            "math",
            tag("mfrac", makeFigure(direct), tag("mn", two)),
            tag("mfrac", tag("mn", three), tag("mrow", makeFigure(wrapped)))
          )
        ),
      ],
      [direct, wrapped, two, three]
    );
    const operands = Array.from(tree.querySelectorAll("mfrac"), fraction =>
      Array.from(fraction.children, child => child.textContent)
    );
    expect(operands).toEqual([
      ["", "2"],
      ["3", ""],
    ]);
    for (const image of [direct, wrapped]) {
      expect(image.closest("math")).toBeNull();
      expect(image.ariaHidden).toBeNull();
    }
  });

  it("uses the outermost usable label for a formula image", async function () {
    const outer = "E = mc2";
    const inner = "Inner label";
    for (const [role, outerAlt, innerAlt, expected] of [
      ["Formula", outer, undefined, outer],
      ["Formula", undefined, inner, inner],
      ["Formula", outer, inner, outer],
      ["math", outer, undefined, outer],
      ["math", outer, inner, outer],
      ["math", "\x00", inner, inner],
      ["math", "  ", inner, inner],
      ["math", "\x00", undefined, null],
      ["math", "  ", undefined, null],
    ]) {
      const image = emptyContent();
      const content = innerAlt
        ? formulaWithFigure(image, { alt: innerAlt })
        : makeFigure(image);
      const isTagged = role === "math";
      const child = isTagged && innerAlt ? tag("mtext", content) : content;
      const node = { ...tag(role, child), alt: outerAlt };
      const formula = isTagged ? tag("Formula", node) : node;
      const tree = await merge([formula], [image]);
      const labels = Array.from(
        tree.querySelectorAll("math[aria-label]"),
        math => math.ariaLabel
      );
      const context = JSON.stringify([role, outerAlt, innerAlt]);
      expect(labels)
        .withContext(context)
        .toEqual(expected ? [expected] : []);
      expect(image.closest("math")).withContext(context).toBeNull();
      expect(image.ariaHidden)
        .withContext(context)
        .toEqual(expected ? "true" : null);
      if (!expected) {
        expect(tree.querySelector("math")).withContext(context).toBeNull();
        expect(image.ariaLabel).withContext(context).toEqual("Chart");
      }
    }
  });

  it("uses a Formula label as a fallback for its tagged math child", async function () {
    const image = emptyContent();
    const text = textRun("x", "p1R_mc1");
    const formulas = [makeFigure(image), tag("mi", text)].map(child => ({
      ...tag("Formula", { ...tag("math", child), alt: "Tagged" }),
      alt: "Fallback",
    }));
    const tree = await merge(formulas, [image, text]);
    expect(
      Array.from(tree.querySelectorAll("math"), math => math.ariaLabel)
    ).toEqual(["Fallback", "Tagged"]);
    expect(tree.querySelector("[aria-description]")).toBeNull();
    expect(image.ariaHidden).toEqual("true");
  });

  it("preserves a labeled fraction's operands when its image has its own label", async function () {
    const image = emptyContent();
    const two = textRun("2", "p1R_mc1");
    const numerator = formulaWithFigure(image, { alt: "Numerator" });
    const math = {
      ...tag("math", tag("mfrac", numerator, tag("mn", two))),
      alt: "One half",
    };
    const tree = await merge([tag("Formula", math)], [image, two]);
    const fraction = tree.querySelector("mfrac");
    expect(Array.from(fraction.children, el => el.localName)).toEqual([
      "mrow",
      "mn",
    ]);
    expect(fraction.lastChild.textContent).toEqual("2");
    expect(tree.querySelector("math").ariaLabel).toEqual("One half");
    expect(fraction.querySelector("[aria-label]")).toBeNull();
    expect(image.ariaHidden).toEqual("true");
    expect(getSelectedText(tree)).toEqual("2");
  });

  it("labels a formula with its alt text only when it has no text", async function () {
    const alt = "E = mc2";
    const paths = emptyContent();
    let tree = await merge([{ ...tag("Formula", paths), alt }], [paths]);
    expect(tree.querySelector("math").ariaLabel).toEqual(alt);

    const image = emptyContent();
    tree = await merge(
      [formulaWithFigure(image, { alt, lang: "fr" })],
      [image]
    );
    const math = tree.querySelector("math");
    expect(math.ariaLabel).toEqual(alt);
    expect(math.getAttribute("lang")).toEqual("fr");
    expect(math.nextSibling).toBe(image);
    expect(image.ariaHidden).toEqual("true");

    const text = textRun("E", "p1R_mc0");
    tree = await merge([{ ...tag("Formula", text), alt }], [text]);
    expect(tree.querySelector("math").textContent).toEqual("E");
    expect(tree.querySelector("math").ariaLabel).toBeNull();
  });

  it("merges marked content in structure order without cloning text", async function () {
    const paragraph = textRun("Text", "p1R_mc0");
    const heading = textRun("Title", "p1R_mc1");
    const annotation = { type: "annotation", id: "pdfjs_internal_id_1R" };
    const tree = await merge(
      [tag("H1", heading), tag("P", paragraph), annotation],
      [paragraph, heading]
    );
    expect(tree.parentElement.firstChild).toBe(tree);
    expect(tree.firstChild).toBe(heading);
    expect(heading.role).toEqual("heading");
    expect(heading.ariaLevel).toEqual("1");
    expect(heading.nextSibling).toBe(paragraph);
    expect(tree.lastChild.getAttribute("aria-owns")).toEqual(annotation.id);
  });

  it("keeps line breaks after untagged text when copying unrendered runs", function () {
    const tree = tag(
      "Root",
      tag("H1", { type: "content", id: "a" }),
      tag("P", { type: "content", id: "b" })
    );
    const lineBreak = { str: "", hasEOL: true };
    const items = [
      { str: "header" },
      ...buildMarkedContent("a", [lineBreak, { str: "title" }]),
      { str: " gap" },
      ...buildMarkedContent("b", [lineBreak, { str: "body" }]),
    ];
    expect(StructTreeLayerBuilder.getText(tree, items)).toEqual(
      "header\ntitle gap\nbody"
    );
  });

  it("copies unrendered runs in reading order and keeps gaps inside formulas", async function () {
    const title = textRun("Title\n", "title");
    const x = textRun("x", "x");
    const y = textRun("y", "y");
    const tree = tag(
      "Root",
      tag("H1", title),
      tag("Formula", tag("mi", x), tag("mi", y))
    );
    const items = [
      { str: "before " },
      ...buildMarkedContent(y.id, [{ str: "y" }]),
      ...buildMarkedContent(null, [{ str: "+" }]),
      ...buildMarkedContent(x.id, [{ str: "x" }]),
      ...buildMarkedContent(title.id, [{ str: "Title" }]),
      { str: "", hasEOL: true },
      { str: " after" },
    ];
    expect(StructTreeLayerBuilder.getText(null, items)).toEqual(
      "before y+xTitle\n after"
    );
    const text = StructTreeLayerBuilder.getText(tree, items);
    expect(text).toEqual("before Title\ny+x after");
    const merged = await merge(tree.children, [
      textRun("before "),
      y,
      textRun("+"),
      x,
      title,
      textRun(" after"),
    ]);
    expect(getSelectedText(merged)).toEqual(text);
  });

  it("keeps a single run's paragraph role when attaching annotations", async function () {
    const text = textRun("Text", "p1R_mc0");
    const tree = await merge([tag("P", tag("Span", text))], [text]);
    expect(tree.firstChild).toBe(text);
    expect(text.role).toEqual("paragraph");

    const manager = new TextAccessibilityManager();
    manager.setTextMapping([text]);
    manager.enable();
    const annotation = document.createElement("section");
    annotation.id = "pdfjs_internal_id_1R";
    expect(manager.addPointerInTextLayer(annotation, false)).toEqual(text.id);
    expect(text.role).toEqual("paragraph");
    manager.removePointerInTextLayer(annotation);
    expect(text.role).toEqual("paragraph");
    manager.disable();
  });

  it("removes plain structure spans but keeps their language when present", async function () {
    const title = textRun("PDF Reference", "p333280R_mc0");
    const translation = textRun("Référence PDF", "p333280R_mc1");
    const translated = { ...tag("Span", translation), lang: "fr" };
    const tree = await merge(
      [tag("P", tag("Span", title), translated)],
      [title, translation]
    );
    const paragraph = tree.querySelector('[role="paragraph"]');
    expect(paragraph.firstChild).toBe(title);
    expect(paragraph.lastChild.lang).toEqual("fr");
    expect(paragraph.lastChild.firstChild).toBe(translation);
  });

  it("keeps untagged text outside adjacent roles, including inside artifacts", async function () {
    for (const [start, count] of [
      [0, 0],
      [0, 5],
      [1, 2],
      [2, 2],
    ]) {
      const a = textRun("A", "p1R_mc0");
      const b = textRun("B", "p1R_mc1");
      const runs = [textRun("before"), a, textRun("X"), b, textRun("after")];
      const hidden = runs.slice(start, start + count);
      if (count) {
        const artifact = document.createElement("span");
        artifact.className = "markedContent";
        artifact.ariaHidden = "true";
        artifact.append(...hidden);
        runs.splice(start, count, artifact);
      }
      const tree = await merge([tag("H1", a), tag("P", b)], runs);
      expect(tree.parentElement.textContent).toEqual("beforeAXBafter");
      expect(tree.querySelector('[role="heading"]')).toBe(a);
      expect(tree.querySelector('[role="paragraph"]')).toBe(b);
      for (const run of [a, b]) {
        expect(run.ariaHidden).toEqual(hidden.includes(run) ? "true" : null);
      }
      expect(a.textContent).toEqual("A");
      expect(b.textContent).toEqual("B");
    }
  });

  it("exposes paragraph and text emphasis semantics (issue 21732)", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "P",
          children: [
            { type: "content", id: "p1R_mc0" },
            {
              role: "Strong",
              children: [{ type: "content", id: "p1R_mc1" }],
            },
            {
              role: "Em",
              children: [{ type: "content", id: "p1R_mc2" }],
            },
          ],
        },
        {
          role: "P",
          children: [
            {
              role: "Em",
              children: [{ type: "content", id: "p1R_mc3" }],
            },
          ],
        },
      ],
    });

    expect(tree.querySelectorAll('[role="paragraph"]').length).toEqual(2);
    expect(tree.querySelectorAll('[role="emphasis"]').length).toEqual(2);
    expect(tree.querySelectorAll('[role="strong"]').length).toEqual(1);
  });

  it("exposes additional document structure semantics", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Art",
          children: [
            {
              role: "BlockQuote",
              children: [
                {
                  role: "Note",
                  children: [{ type: "content", id: "p1R_mc4" }],
                },
                {
                  role: "Code",
                  children: [{ type: "content", id: "p1R_mc5" }],
                },
              ],
            },
          ],
        },
      ],
    });

    const article = tree.querySelector('[role="article"]');
    expect(article).not.toBeNull();
    const blockQuote = article.querySelector('[role="blockquote"]');
    expect(blockQuote).not.toBeNull();
    expect(blockQuote.querySelector('[role="note"]')).not.toBeNull();
    expect(blockQuote.querySelector('[role="code"]')).not.toBeNull();
  });

  it("describes, instead of naming, the roles prohibiting accessible names", async function () {
    const roles = [
      ["P", "paragraph"],
      ["Em", "emphasis"],
      ["Strong", "strong"],
      ["Code", "code"],
    ];
    const tree = await render({
      role: "Root",
      children: roles.map(([role], index) => ({
        role,
        alt: `Alternative text ${index}`,
        children: [{ type: "content", id: `p1R_mc${index}` }],
      })),
    });

    roles.forEach(([, role], index) => {
      const element = tree.querySelector(`[role="${role}"]`);

      expect(element.getAttribute("aria-label")).toBeNull();
      expect(element.getAttribute("aria-description")).toEqual(
        `Alternative text ${index}`
      );
    });
  });

  it("describes the implicit generic role of a roleless span", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Span",
          alt: "Alternative text",
          children: [{ type: "content", id: "p1R_mc0" }],
        },
      ],
    });
    const element = tree.firstElementChild;

    expect(element.getAttribute("role")).toBeNull();
    expect(element.getAttribute("aria-label")).toBeNull();
    expect(element.getAttribute("aria-description")).toEqual(
      "Alternative text"
    );
  });

  it("keeps NonStruct presentational when it has alternative text", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "NonStruct",
          alt: "Alternative text",
          children: [{ type: "content", id: "p1R_mc0" }],
        },
      ],
    });
    const element = tree.querySelector('[role="none"]');

    expect(element.getAttribute("aria-label")).toBeNull();
    expect(element.getAttribute("aria-description")).toBeNull();
    expect(element.getAttribute("aria-owns")).toBeNull();
    expect(element.firstElementChild.getAttribute("aria-owns")).toEqual(
      "p1R_mc0"
    );
  });

  it("keeps the caption role when the caption has an alternative text", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Table",
          children: [
            {
              role: "Caption",
              alt: "Life expectancy by country",
              children: [{ type: "content", id: "p1R_mc0" }],
            },
          ],
        },
      ],
    });
    const caption = tree.querySelector('[role="caption"]');

    expect(caption.getAttribute("aria-description")).toEqual(
      "Life expectancy by country"
    );
    expect(caption.getAttribute("aria-owns")).toEqual("p1R_mc0");
  });

  it("exposes table semantics", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Table",
          summary: "A summary of the table",
          children: [
            { role: "Caption", children: [] },
            {
              role: "THead",
              children: [
                {
                  role: "TR",
                  children: [
                    {
                      role: "TH",
                      structId: "parentHeader",
                      scope: "Column",
                      short: "Parent",
                      children: [],
                    },
                    {
                      role: "TH",
                      structId: "rowHeader",
                      scope: "Row",
                      rowSpan: 2,
                      children: [],
                    },
                  ],
                },
              ],
            },
            {
              role: "TBody",
              children: [
                {
                  role: "TR",
                  children: [
                    {
                      role: "TH",
                      structId: "columnHeader",
                      scope: "Column",
                      colSpan: 3,
                      headers: ["parentHeader"],
                      children: [],
                    },
                    {
                      role: "TD",
                      headers: ["columnHeader", "rowHeader"],
                      children: [],
                    },
                  ],
                },
              ],
            },
            { role: "TFoot", children: [] },
          ],
        },
      ],
    });
    const table = tree.querySelector('[role="table"]');

    expect(table.getAttribute("aria-description")).toEqual(
      "A summary of the table"
    );
    expect(
      Array.from(table.children, element => element.getAttribute("role"))
    ).toEqual(["caption", "rowgroup", "rowgroup", "rowgroup"]);

    const [parentHeader, columnHeader] = tree.querySelectorAll(
      '[role="columnheader"]'
    );
    const rowHeader = tree.querySelector('[role="rowheader"]');
    const cell = tree.querySelector('[role="cell"]');

    expect(rowHeader.getAttribute("aria-rowspan")).toEqual("2");
    expect(columnHeader.getAttribute("aria-colspan")).toEqual("3");

    // Use generated DOM identifiers rather than identifiers supplied by the
    // PDF.
    expect(parentHeader.id).not.toEqual("parentHeader");

    // Keep `Short` out of the header's own accessible name; referring cells
    // use it through the hidden `aria-describedby` target.
    expect(parentHeader.getAttribute("aria-label")).toBeNull();
    const abbreviation = parentHeader.firstElementChild;
    expect(abbreviation.textContent).toEqual("Parent");
    expect(abbreviation.getAttribute("aria-hidden")).toEqual("true");

    expect(columnHeader.getAttribute("aria-describedby")).toEqual(
      abbreviation.id
    );
    expect(cell.getAttribute("aria-describedby").split(" ")).toEqual([
      columnHeader.id,
      abbreviation.id,
      rowHeader.id,
    ]);
  });

  it("keeps the alt text of a header having a short form", async function () {
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Table",
          children: [
            {
              role: "TR",
              children: [
                {
                  role: "TH",
                  structId: "header",
                  scope: "Column",
                  alt: "Gross domestic product",
                  short: "GDP",
                  children: [{ type: "content", id: "p1R_mc0" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const header = tree.querySelector('[role="columnheader"]');

    expect(header.getAttribute("aria-label")).toEqual("Gross domestic product");
    expect(header.getAttribute("aria-owns")).toEqual("p1R_mc0");
    expect(header.firstElementChild.textContent).toEqual("GDP");
  });

  it("doesn't collapse a table cell into its row (issue 18090)", async function () {
    // Keep a single structural cell distinct from its row; otherwise the
    // cell's role and attributes would be applied to the row.
    const tree = await render({
      role: "Root",
      children: [
        {
          role: "Table",
          children: [
            {
              role: "TR",
              children: [
                {
                  role: "TH",
                  structId: "header",
                  colSpan: 3,
                  scope: "Column",
                  children: [{ type: "content", id: "p1R_mc0" }],
                },
              ],
            },
          ],
        },
      ],
    });
    const row = tree.querySelector('[role="row"]');
    const header = row.firstElementChild;

    expect(header.getAttribute("role")).toEqual("columnheader");
    expect(header.getAttribute("aria-colspan")).toEqual("3");
    expect(header.getAttribute("aria-owns")).toEqual("p1R_mc0");

    expect(row.getAttribute("aria-colspan")).toBeNull();
    expect(row.getAttribute("aria-owns")).toBeNull();
    expect(row.id).toEqual("");
  });

  it("only lets an eligible link annotation own its tagged text", async function () {
    const annotationId = "pdfjs_internal_id_1R";
    const builder = build({
      role: "Root",
      children: [
        {
          role: "Link",
          children: [
            { type: "content", id: "p1R_mc1" },
            {
              role: "Lbl",
              // BBox is layout-only.
              bbox: [0, 0, 10, 10],
              children: [{ type: "content", id: "p1R_mc2" }],
            },
            { type: "annotation", id: annotationId },
          ],
        },
      ],
    });
    const tree = await builder.render();
    const link = tree.firstElementChild;
    expect(link.getAttribute("role")).toEqual("link");
    const [text, label, annotation] = link.children;
    expect(await builder.getAnnotationIds()).toEqual(new Set([annotationId]));
    expect([text.id, label.id]).not.toContain("");
    expect(annotation.getAttribute("aria-owns")).toEqual(annotationId);

    // Merely asking for the annotation attributes keeps the fallback.
    expect(await builder.getAriaAttributes(annotationId)).toBeUndefined();
    expect(link.getAttribute("role")).toEqual("link");

    const attributes = await builder.getAriaAttributes(annotationId, {
      enableLinkOwnership: true,
    });

    expect(attributes).toEqual(
      new Map([["aria-owns", `${text.id} ${label.id}`]])
    );
    expect(link.getAttribute("role")).toBeNull();
    expect(link.childElementCount).toEqual(3);
  });

  it("keeps structured annotations in the structure tree", async function () {
    const builder = build({
      role: "Root",
      children: [
        {
          role: "P",
          children: [
            { type: "content", id: "p1R_mc0" },
            {
              role: "Link",
              children: [
                {
                  role: "Figure",
                  children: [{ type: "content", id: "p1R_mc1" }],
                },
                { type: "annotation", id: "pdfjs_internal_id_1R" },
              ],
            },
            {
              role: "Link",
              children: [
                { type: "content", id: "p1R_mc2" },
                { type: "annotation", id: "pdfjs_internal_id_2R" },
                { type: "content", id: "p1R_mc3" },
                { type: "annotation", id: "pdfjs_internal_id_3R" },
              ],
            },
            {
              role: "Link",
              children: [{ type: "annotation", id: "pdfjs_internal_id_4R" }],
            },
          ],
        },
      ],
    });
    const tree = await builder.render();

    expect(await builder.getAnnotationIds()).toEqual(
      new Set([
        "pdfjs_internal_id_1R",
        "pdfjs_internal_id_2R",
        "pdfjs_internal_id_3R",
        "pdfjs_internal_id_4R",
      ])
    );
    expect(
      [...tree.querySelectorAll("[aria-owns]")].map(e =>
        e.getAttribute("aria-owns")
      )
    ).toEqual([
      "p1R_mc0",
      "p1R_mc1",
      "pdfjs_internal_id_1R",
      "p1R_mc2",
      "pdfjs_internal_id_2R",
      "p1R_mc3",
      "pdfjs_internal_id_3R",
      "pdfjs_internal_id_4R",
    ]);
  });

  it("only uses the caption role inside a table or a figure", async function () {
    const tree = await render({
      role: "Root",
      children: [
        { role: "Table", children: [{ role: "Caption", children: [] }] },
        { role: "Figure", children: [{ role: "Caption", children: [] }] },
        { role: "Div", children: [{ role: "Caption", children: [] }] },
      ],
    });
    const [table, figure, div] = tree.children;

    expect(table.firstElementChild.getAttribute("role")).toEqual("caption");
    expect(figure.firstElementChild.getAttribute("role")).toEqual("caption");
    expect(div.firstElementChild.getAttribute("role")).toBeNull();
  });
});
