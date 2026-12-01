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

import { $text, $uid } from "../../src/core/xfa/symbol_utils.js";
import { DataHandler } from "../../src/core/xfa/data.js";
import { searchNode } from "../../src/core/xfa/som.js";
import { stringToUTF8String } from "../../src/shared/util.js";
import { XFAFactory } from "../../src/core/xfa/factory.js";
import { XFAParser } from "../../src/core/xfa/parser.js";

describe("Data serializer", function () {
  it("should serialize data with an annotationStorage", function () {
    const xml = `
<?xml version="1.0"?>
<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">
  <xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/">
    <foo>bar</foo>
    <xfa:data>
      <Receipt>
        <Page>1</Page>
        <Detail PartNo="GS001">
          <Description>Giant Slingshot</Description>
          <Units>1</Units>
          <Unit_Price>250.00</Unit_Price>
          <Total_Price>250.00</Total_Price>
          <àé></àé>
        </Detail>
        <Page>2</Page>
        <Detail PartNo="RRB-LB">
          <Description>Road Runner Bait, large bag</Description>
          <Units>5</Units>
          <Unit_Price>12.00</Unit_Price>
          <Total_Price>60.00</Total_Price>
        </Detail>
        <Sub_Total>310.00</Sub_Total>
        <Tax>24.80</Tax>
        <Total_Price>334.80</Total_Price>
      </Receipt>
    </xfa:data>
    <bar>foo</bar>
  </xfa:datasets>
</xdp:xdp>
    `;
    const root = new XFAParser().parse(xml);
    const data = root.datasets.data;
    const dataHandler = new DataHandler(root, data);

    const storage = new Map();
    for (const [path, value] of [
      ["Receipt.Detail[0].Units", "12&3"],
      ["Receipt.Detail[0].Unit_Price", "456>"],
      ["Receipt.Detail[0].Total_Price", "789"],
      ["Receipt.Detail[0].àé", "1011"],
      ["Receipt.Detail[1].PartNo", "foo-bar😀"],
      ["Receipt.Detail[1].Description", "hello world"],
    ]) {
      storage.set(searchNode(root, data, path)[0][$uid], { value });
    }

    const serialized = dataHandler.serialize(storage);
    const expected = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><foo>bar</foo><bar>foo</bar><xfa:data><Receipt><Page>1</Page><Detail PartNo="GS001"><Description>Giant Slingshot</Description><Units>12&amp;3</Units><Unit_Price>456&gt;</Unit_Price><Total_Price>789</Total_Price><\xC3\xA0\xC3\xA9>1011</\xC3\xA0\xC3\xA9></Detail><Page>2</Page><Detail PartNo="foo-bar&#x1F600;"><Description>hello world</Description><Units>5</Units><Unit_Price>12.00</Unit_Price><Total_Price>60.00</Total_Price></Detail><Sub_Total>310.00</Sub_Total><Tax>24.80</Tax><Total_Price>334.80</Total_Price></Receipt></xfa:data></xfa:datasets>`;

    expect(serialized).toEqual(expected);
  });
});

describe("Saved XFA form values", function () {
  const template = `<template xmlns="http://www.xfa.org/schema/xfa-template/3.3/"><subform name="root" restoreState="auto"><field name="note"><bind match="none"/><value><text>default</text></value></field><field name="note"><bind match="none"/></field><field name="item"/></subform></template>`;
  const datasets = `<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"><xfa:data><root><item>bound</item><résumé/></root></xfa:data></xfa:datasets>`;
  const saved = `<form xmlns="http://www.xfa.org/schema/xfa-form/2.8/" checksum="1Pb0fqb8x0A1WFyWyecKXfife4M=">
<subform name="root"><field name="item"><value><text>ignored</text></value></field>
<field name="note"><value><text>first</text></value></field>
<field name="note"><value><text/></value></field><?other keep this?> <!--保留-->
</subform></form>`;

  function packets(form = saved) {
    return new Map([
      ["xdp:xdp", '<xdp:xdp xmlns:xdp="http://ns.adobe.com/xdp/">'],
      ["template", template],
      ["datasets", datasets],
      ["form", form],
      ["/xdp:xdp", "</xdp:xdp>"],
    ]);
  }

  it("restores unbound values by instance and preserves them when saving", async () => {
    const data = packets();
    const factory = new XFAFactory(data);
    await factory.restoreFormState(data);
    const [first, second, bound] =
      factory.form.subform.children[0].field.children;
    expect(first.value[$text]()).toBe("first");
    expect(second.value.text[$text]()).toBe("");
    expect(bound.value[$text]()).toBe("bound");

    const storage = new Map([[second[$uid], { value: "é<&" }]]);
    const updated = await factory.serializeData(storage);
    expect(updated.form).toContain("<?other keep this?> <!--保留-->");
    data.set("datasets", stringToUTF8String(updated.datasets));
    data.set("form", updated.form);
    const reopened = new XFAFactory(data);
    await reopened.restoreFormState(data);
    const fields = reopened.form.subform.children[0].field.children;
    expect(fields.map(field => field.value[$text]())).toEqual([
      "first",
      "é<&",
      "bound",
    ]);
  });

  it("does not assign an ambiguous saved value to a repeated field", async () => {
    const data = packets(
      saved.replace(
        '<field name="note"><value><text>first</text></value></field>',
        ""
      )
    );
    const factory = new XFAFactory(data);
    await factory.restoreFormState(data);
    const [first, second] = factory.form.subform.children[0].field.children;
    expect(first.value[$text]()).toBe("default");
    expect(second.value).toBeNull();
  });

  it("restores prefixed form elements", async () => {
    const prefixed = saved
      .replace("xmlns=", "xmlns:f=")
      .replaceAll(/<(\/?)(form|subform|field|value|text)\b/g, "<$1f:$2");
    const data = packets(prefixed.replace("first", "namespaced"));
    const factory = new XFAFactory(data);
    await factory.restoreFormState(data);
    expect(
      factory.form.subform.children[0].field.children[0].value[$text]()
    ).toBe("namespaced");
  });

  it("ignores stale form values after the datasets change", async () => {
    const data = packets();
    data.set("datasets", datasets.replace("bound", "new"));
    const factory = new XFAFactory(data);
    await factory.restoreFormState(data);
    const [first, , bound] = factory.form.subform.children[0].field.children;
    expect(first.value[$text]()).toBe("default");
    expect(bound.value[$text]()).toBe("new");
  });
});
