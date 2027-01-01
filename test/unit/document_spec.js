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
  assemblePdf,
  BoundedXRefMock,
  createIdFactory,
  streamObject,
  XRefMock,
} from "./test_utils.js";
import { bytesToString, stringToBytes } from "../../src/shared/util.js";
import { Dict, Name, Ref } from "../../src/core/primitives.js";
import { Stream, StringStream } from "../../src/core/stream.js";
import { PDFDocument } from "../../src/core/document.js";
import { XRef } from "../../src/core/xref.js";

describe("document", function () {
  describe("Page", function () {
    it("should create correct objId/fontId using the idFactory", function () {
      const idFactory1 = createIdFactory(/* pageIndex = */ 0);
      const idFactory2 = createIdFactory(/* pageIndex = */ 1);

      expect(idFactory1.createObjId()).toEqual("p0_1");
      expect(idFactory1.createObjId()).toEqual("p0_2");
      expect(idFactory1.createFontId()).toEqual("f1");
      expect(idFactory1.createFontId()).toEqual("f2");
      expect(idFactory1.getDocId()).toEqual("g_d0");

      expect(idFactory2.createObjId()).toEqual("p1_1");
      expect(idFactory2.createObjId()).toEqual("p1_2");
      expect(idFactory2.createFontId()).toEqual("f1");
      expect(idFactory2.createFontId()).toEqual("f2");
      expect(idFactory2.getDocId()).toEqual("g_d0");

      expect(idFactory1.createObjId()).toEqual("p0_3");
      expect(idFactory1.createObjId()).toEqual("p0_4");
      expect(idFactory1.createFontId()).toEqual("f3");
      expect(idFactory1.createFontId()).toEqual("f4");
      expect(idFactory1.getDocId()).toEqual("g_d0");
    });
  });

  describe("XRef", function () {
    const table = "xref\n0 1\n0000000000 65535 f \ntrailer\n";

    it("compares xref sections with absolute file offsets", function () {
      const stream = new StringStream(`\n${table}<</Size 1>>`);
      stream.pos = 1;
      stream.moveStart();

      const xref = new XRef(stream, {});
      xref.setStartXRef(0);
      xref.readXRef();

      expect(xref.countUpdatesAfter(stream.end - 1)).toEqual(1);
      expect(xref.countUpdatesAfter(stream.end)).toEqual(0);
    });

    it("counts updates whose declared offset is in the previous revision", function () {
      const signed = bytesToString(
        assemblePdf([`1 0 obj\n${streamObject("")}\nendobj\n`])
      );
      const entries = `/Size 2/Prev ${signed.indexOf("xref")}`;
      const tableUpdate = `${table}<<${entries}>>\n`;
      const eofPos = signed.indexOf("%%EOF");
      const startXRefPos = signed.indexOf("startxref");

      // Keep the stream position fixed when filling in the negative /Length
      // that points back to "endstream" in the signed revision.
      function streamTrailer(length) {
        return `${table}<<${entries}/Length ${String(length).padStart(10)}>>\nstream\n`;
      }
      const length =
        signed.indexOf("endstream") - signed.length - streamTrailer(0).length;

      for (const [context, update, startXRef] of [
        ["start of the update", tableUpdate, signed.length],
        ["trailing whitespace", tableUpdate, signed.length - 1],
        ["%%EOF comment", tableUpdate, eofPos],
        [
          "xref suffix of startxref",
          `0\ntrailer\n<<${entries}>>\n`,
          startXRefPos + "start".length,
        ],
        [
          "number following startxref",
          `0 obj\n<</Type/XRef/W[1 1 1]/Index[0 0]${entries}/Length 0>>\n` +
            "stream\n\nendstream\nendobj\n",
          startXRefPos + "startxref\n".length,
        ],
        [
          "negative trailer stream /Length",
          streamTrailer(length) + "endstream\n",
          eofPos,
        ],
      ]) {
        const xref = new XRef(new StringStream(signed + update), {});
        xref.setStartXRef(startXRef);
        xref.readXRef();

        expect(xref.countUpdatesAfter(0)).withContext(context).toEqual(2);
        expect(xref.countUpdatesAfter(signed.length))
          .withContext(context)
          .toEqual(1);
      }
    });

    it("returns an unknown update count for an incomplete xref chain", function () {
      const stream = new StringStream(`${table}<< /Size 1 /Prev 999 >>\n`);
      const xref = new XRef(stream, {});
      xref.setStartXRef(0);

      expect(xref.readXRef()).toBeInstanceOf(Dict);
      expect(xref.countUpdatesAfter(0)).toBeNull();
    });

    it("skips an xref stream whose entries have zero width", function () {
      const previousXRef =
        "xref\n" +
        "0 2\n" +
        "0000000000 65535 f \n" +
        "0000000123 00000 n \n" +
        "trailer\n" +
        "<</Size 2>>\n";
      const stream = new StringStream(
        previousXRef +
          "3 0 obj\n" +
          "<</Type/XRef/W[0 0 0]/Size 10000000/Prev 0/Length 0>>\n" +
          "stream\nendstream\nendobj\n"
      );
      const xref = new XRef(stream, {});
      xref.setStartXRef(previousXRef.length);
      xref.readXRef();

      expect(xref.getEntry(1).offset).toEqual(123);
      expect(xref.countUpdatesAfter(0)).toEqual(2);
    });

    it("parses xref stream offsets that don't fit in 32 bits", function () {
      const stream = new StringStream(
        "%PDF-1.5\n" +
          "3 0 obj\n" +
          "<</Type/XRef/W[1 5 2]/Index[0 3]/Size 4" +
          "/Root 1 0 R/Length 24>>\n" +
          "stream\n" +
          "\x00\x00\x00\x00\x00\x00\xff\xff" + // free
          "\x01\x00\x80\x00\x00\x00\x00\x00" + // 2^31
          "\x01\x01\x00\x00\x00\x0a\x00\x00" + // 2^32 + 10
          "\nendstream\nendobj\n" +
          "startxref\n9\n%%EOF\n"
      );
      const xref = new XRef(stream, {});
      xref.setStartXRef(9);
      xref.readXRef();

      expect(xref.getEntry(1).offset).toEqual(2 ** 31);
      expect(xref.getEntry(2).offset).toEqual(2 ** 32 + 10);
    });

    it("decrypts an object that's also used in the encrypt dictionary", async function () {
      // R=3 parameters from crypto_spec.js (dict1, fileId1).
      const fileId = "<f6c6af17f372528d524d9a80d1efdf18>";
      const ownerPassword =
        "80c30496916f20736c3ae61b135491f20d5612e3ff5ebbe9564fd86b9aca7c5d";
      const data = assemblePdf(
        [
          "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
          "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n",
          "3 0 obj\n<< /Filter /Standard /V 2 /Length 128 /R 3 /P -1028 /O 4 0 R " +
            "/U <6a0c8d3e591900bc6a647d91bdaa001800000000000000000000000000000000> >>\nendobj\n",
          `4 0 obj\n<${ownerPassword}>\nendobj\n`,
        ],
        `/Encrypt 3 0 R /ID [${fileId} ${fileId}]`
      );
      const doc = new PDFDocument({ password: "123456" }, new Stream(data));
      doc.parseStartXRef();
      const { xref } = doc;
      await xref.parse();

      const encryptDict = xref.trailer.get("Encrypt");
      const rawString = encryptDict.get("O");
      expect(stringToBytes(rawString).toHex()).toEqual(ownerPassword);
      const transform = xref.encrypt.createCipherTransform(4, 0);
      expect(xref.fetch(Ref.get(4, 0))).toEqual(
        transform.decryptString(rawString)
      );
      expect(encryptDict.get("O")).toEqual(rawString);
    });
  });

  describe("PDFDocument", function () {
    // Padded to 1024 bytes so signature ByteRange tests using offsets
    // like `[0, 100, 200, 800]` stay within `stream.end` (the new
    // `#parseSignatureDict` validation rejects ByteRanges that exceed
    // the file length).
    const stream = new StringStream("Dummy_PDF_data".padEnd(1024, " "));

    function getDocument(
      acroForm,
      xref = new XRefMock(),
      documentStream = stream
    ) {
      const catalog = { acroForm };
      const pdfManager = {
        get docId() {
          return "d0";
        },
        ensureDoc: (prop, args) => pdfManager.ensure(pdfDocument, prop, args),
        ensureCatalog: (prop, args) => pdfManager.ensure(catalog, prop, args),
        async ensure(obj, prop, args) {
          const value = obj[prop];
          return typeof value === "function" ? value.apply(obj, args) : value;
        },
        get evaluatorOptions() {
          return { isOffscreenCanvasSupported: false };
        },
      };
      const pdfDocument = new PDFDocument(pdfManager, documentStream);
      pdfDocument.xref = xref;
      pdfDocument.catalog = catalog;

      pdfManager.pdfDocument = pdfDocument;
      return pdfDocument;
    }

    it("should get form info when no form data is present", function () {
      const pdfDocument = getDocument(null);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: false,
        hasFields: false,
      });
    });

    it("should get form info when XFA is present", function () {
      const acroForm = new Dict();

      // The `XFA` entry can only be a non-empty array or stream.
      acroForm.set("XFA", []);
      let pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: false,
        hasFields: false,
      });

      acroForm.set("XFA", ["foo", "bar"]);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: true,
        hasFields: false,
      });

      acroForm.set("XFA", new StringStream(""));
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: false,
        hasFields: false,
      });

      acroForm.set("XFA", new StringStream("non-empty"));
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: true,
        hasFields: false,
      });
    });

    it("should get form info when AcroForm is present", function () {
      const acroForm = new Dict();

      // The `Fields` entry can only be a non-empty array.
      acroForm.set("Fields", []);
      let pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: false,
        hasXfa: false,
        hasFields: false,
      });

      acroForm.set("Fields", ["foo", "bar"]);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: true,
        hasSignatures: false,
        hasXfa: false,
        hasFields: true,
      });

      // If the first bit of the `SigFlags` entry is set and the `Fields` array
      // only contains document signatures, then there is no AcroForm data.
      acroForm.set("Fields", ["foo", "bar"]);
      acroForm.set("SigFlags", 2);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: true,
        hasSignatures: false,
        hasXfa: false,
        hasFields: true,
      });

      const annotationDict = new Dict();
      annotationDict.set("FT", Name.get("Sig"));
      annotationDict.set("Rect", [0, 0, 0, 0]);
      const annotationRef = Ref.get(11, 0);

      const kidsDict = new Dict();
      kidsDict.set("Kids", [annotationRef]);
      const kidsRef = Ref.get(10, 0);

      const xref = new XRefMock([
        { ref: annotationRef, data: annotationDict },
        { ref: kidsRef, data: kidsDict },
      ]);

      acroForm.set("Fields", [kidsRef]);
      acroForm.set("SigFlags", 3);
      pdfDocument = getDocument(acroForm, xref);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: true,
        hasXfa: false,
        hasFields: true,
      });
    });

    it("should get form info when the signature field type is inherited", function () {
      const acroForm = new Dict();
      acroForm.set("SigFlags", 3);

      const widgetRef = Ref.get(11, 0);
      const parentRef = Ref.get(10, 0);

      const widgetDict = new Dict();
      widgetDict.set("Rect", [0, 0, 0, 0]);
      widgetDict.set("Parent", parentRef);

      const parentDict = new Dict();
      parentDict.set("FT", Name.get("Sig"));
      parentDict.set("Kids", [widgetRef]);

      const xref = new XRefMock([
        { ref: widgetRef, data: widgetDict },
        { ref: parentRef, data: parentDict },
      ]);
      widgetDict.assignXref(xref);
      parentDict.assignXref(xref);

      acroForm.set("Fields", [parentRef]);
      const pdfDocument = getDocument(acroForm, xref);
      expect(pdfDocument.formInfo).toEqual({
        hasAcroForm: false,
        hasSignatures: true,
        hasXfa: false,
        hasFields: true,
      });
    });

    describe("getSignatures", function () {
      function makeSigDict({
        byteRange,
        contents = "00".repeat(8),
        subFilter = "adbe.pkcs7.detached",
        name = null,
        reason = null,
        location = null,
        m = null,
      }) {
        const dict = new Dict();
        dict.set("Type", Name.get("Sig"));
        dict.set("Filter", Name.get("Adobe.PPKLite"));
        dict.set("SubFilter", Name.get(subFilter));
        dict.set("ByteRange", byteRange);
        dict.set("Contents", contents);
        if (name !== null) {
          dict.set("Name", name);
        }
        if (reason !== null) {
          dict.set("Reason", reason);
        }
        if (location !== null) {
          dict.set("Location", location);
        }
        if (m !== null) {
          dict.set("M", m);
        }
        return dict;
      }

      function makeSigField({ T, sigRef }) {
        const dict = new Dict();
        dict.set("FT", Name.get("Sig"));
        dict.set("T", T);
        dict.set("V", sigRef);
        return dict;
      }

      it("returns null when no signatures are present", async function () {
        const acroForm = new Dict();
        const pdfDocument = getDocument(acroForm);
        const signatures = await pdfDocument.signatures;
        expect(signatures).toBeNull();
      });

      it("extracts metadata for a single signature", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(20, 0);
        const fieldRef = Ref.get(21, 0);
        const sigDict = makeSigDict({
          byteRange: [0, 100, 200, 300],
          name: "Alice Becker",
          reason: "Approved for release",
          m: "D:20251014103200+00'00'",
        });
        const fieldDict = makeSigField({ T: "sig_alice", sigRef });

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: fieldRef, data: fieldDict },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        fieldDict.assignXref(xref);

        acroForm.set("Fields", [fieldRef]);

        const pdfDocument = getDocument(acroForm, xref);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(1);
        const [sig] = signatures;
        expect(sig.signerName).toEqual("Alice Becker");
        expect(sig.reason).toEqual("Approved for release");
        expect(sig.signingTime).toEqual("D:20251014103200+00'00'");
        expect(sig.fieldName).toEqual("sig_alice");
        expect(sig.subFilter).toEqual("adbe.pkcs7.detached");
        expect(sig.signatureType).toEqual(0);
        expect(sig.byteRange).toEqual([0, 100, 200, 300]);
        expect(sig.parentId).toBeNull();
        expect(sig.revisionIndex).toEqual(0);
        // The bytes (pkcs7 + signed-data spans) are no longer attached
        // to the metadata array — they're fetched on demand via
        // `getSignatureData(id)` so the worker→main message stays
        // small.
        expect(sig.pkcs7).toBeUndefined();
        expect(sig.data).toBeUndefined();
        const bytes = await pdfDocument.getSignatureData(sig.id);
        expect(bytes.pkcs7).toBeInstanceOf(Uint8Array);
        expect(Array.isArray(bytes.data)).toBeTrue();
        expect(bytes.data.length).toEqual(2);
      });

      it("reports whole-document coverage when only whitespace trails the signed range", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(40, 0);
        const fieldRef = Ref.get(41, 0);
        const sigDict = makeSigDict({ byteRange: [0, 20, 30, 20] });
        const fieldDict = makeSigField({ T: "sig_full", sigRef });

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: fieldRef, data: fieldDict },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        fieldDict.assignXref(xref);

        acroForm.set("Fields", [fieldRef]);

        const documentStream = new StringStream(
          "A".repeat(50) + " ".repeat(150)
        );
        const pdfDocument = getDocument(acroForm, xref, documentStream);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(1);
        expect(signatures[0].coversWholeDocument).toBeTrue();
      });

      it("clears whole-document coverage when non-whitespace trails the signed range", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(42, 0);
        const fieldRef = Ref.get(43, 0);
        const sigDict = makeSigDict({ byteRange: [0, 20, 30, 20] });
        const fieldDict = makeSigField({ T: "sig_partial", sigRef });

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: fieldRef, data: fieldDict },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        fieldDict.assignXref(xref);

        acroForm.set("Fields", [fieldRef]);

        const documentStream = new StringStream(
          "A".repeat(50) + "MODIFIED" + " ".repeat(142)
        );
        const pdfDocument = getDocument(acroForm, xref, documentStream);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(1);
        expect(signatures[0].coversWholeDocument).toBeFalse();
      });

      it("walks Kids recursively to find nested signature fields", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(30, 0);
        const sigFieldRef = Ref.get(31, 0);
        const containerRef = Ref.get(32, 0);

        const sigDict = makeSigDict({
          byteRange: [0, 50, 100, 150],
          name: "John Smith",
        });
        const sigField = makeSigField({ T: "sig_john", sigRef });
        const container = new Dict();
        container.set("Kids", [sigFieldRef]);

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: sigFieldRef, data: sigField },
          { ref: containerRef, data: container },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        sigField.assignXref(xref);
        container.assignXref(xref);

        acroForm.set("Fields", [containerRef]);

        const pdfDocument = getDocument(acroForm, xref);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(1);
        expect(signatures[0].signerName).toEqual("John Smith");
      });

      it("extracts signature fields with Widget children", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(33, 0);
        const sigFieldRef = Ref.get(34, 0);
        const widgetRef = Ref.get(35, 0);

        const sigDict = makeSigDict({
          byteRange: [0, 50, 100, 150],
          name: "Alice",
        });
        const sigField = makeSigField({ T: "sig_alice", sigRef });
        sigField.set("Kids", [widgetRef]);

        const widget = new Dict();
        widget.set("Subtype", Name.get("Widget"));
        widget.set("Parent", sigFieldRef);

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: sigFieldRef, data: sigField },
          { ref: widgetRef, data: widget },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        sigField.assignXref(xref);
        widget.assignXref(xref);

        acroForm.set("Fields", [sigFieldRef]);

        const pdfDocument = getDocument(acroForm, xref);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(1);
        expect(signatures[0].fieldName).toEqual("sig_alice");
        expect(signatures[0].signerName).toEqual("Alice");
      });

      it("skips signatures with malformed ByteRange", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        const sigRef = Ref.get(40, 0);
        const fieldRef = Ref.get(41, 0);
        const sigDict = makeSigDict({ byteRange: [0, 100] }); // wrong length
        const fieldDict = makeSigField({ T: "bad", sigRef });

        const xref = new XRefMock([
          { ref: sigRef, data: sigDict },
          { ref: fieldRef, data: fieldDict },
        ]);
        acroForm.assignXref(xref);
        sigDict.assignXref(xref);
        fieldDict.assignXref(xref);

        acroForm.set("Fields", [fieldRef]);

        const pdfDocument = getDocument(acroForm, xref);
        expect(await pdfDocument.signatures).toBeNull();
      });

      it("groups sub-signatures under the outer revision", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        // Outer covers more bytes (c+d larger) → parent.
        // Inner covers fewer bytes → sub-signature of outer.
        const outerSigRef = Ref.get(50, 0);
        const outerFieldRef = Ref.get(51, 0);
        const innerSigRef = Ref.get(52, 0);
        const innerFieldRef = Ref.get(53, 0);

        const outerSig = makeSigDict({
          byteRange: [0, 100, 200, 800],
          name: "Outer",
        });
        const innerSig = makeSigDict({
          byteRange: [0, 50, 100, 200],
          name: "Inner",
        });

        const outerField = makeSigField({ T: "outer", sigRef: outerSigRef });
        const innerField = makeSigField({ T: "inner", sigRef: innerSigRef });

        const xref = new XRefMock([
          { ref: outerSigRef, data: outerSig },
          { ref: outerFieldRef, data: outerField },
          { ref: innerSigRef, data: innerSig },
          { ref: innerFieldRef, data: innerField },
        ]);
        acroForm.assignXref(xref);
        outerSig.assignXref(xref);
        innerSig.assignXref(xref);
        outerField.assignXref(xref);
        innerField.assignXref(xref);

        acroForm.set("Fields", [outerFieldRef, innerFieldRef]);

        const pdfDocument = getDocument(acroForm, xref);
        const signatures = await pdfDocument.signatures;
        expect(signatures.length).toEqual(2);
        // Sorted descending by c+d, so outer comes first.
        expect(signatures[0].signerName).toEqual("Outer");
        expect(signatures[0].parentId).toBeNull();
        expect(signatures[0].revisionIndex).toEqual(0);
        expect(signatures[1].signerName).toEqual("Inner");
        expect(signatures[1].parentId).toEqual(signatures[0].id);
        expect(signatures[1].revisionIndex).toEqual(1);
      });

      it("maps SubFilter to the PDFSignatureAlgorithm enum", async function () {
        const acroForm = new Dict();
        acroForm.set("SigFlags", 3);

        async function signatureType(subFilter) {
          const sigRef = Ref.get(60, 0);
          const fieldRef = Ref.get(61, 0);
          const sigDict = makeSigDict({
            byteRange: [0, 10, 20, 30],
            subFilter,
          });
          const sigField = makeSigField({ T: "sig", sigRef });

          const xref = new XRefMock([
            { ref: sigRef, data: sigDict },
            { ref: fieldRef, data: sigField },
          ]);
          acroForm.assignXref(xref);
          sigDict.assignXref(xref);
          sigField.assignXref(xref);

          acroForm.set("Fields", [fieldRef]);

          const pdfDocument = getDocument(acroForm, xref);
          const [sig] = await pdfDocument.signatures;
          return sig.signatureType;
        }

        expect(await signatureType("adbe.pkcs7.detached")).toEqual(0);
        expect(await signatureType("adbe.pkcs7.sha1")).toEqual(1);
        expect(await signatureType("ETSI.CAdES.detached")).toBeNull();
      });
    });

    it("should get calculation order array or null", function () {
      const acroForm = new Dict();

      let pdfDocument = getDocument(acroForm);
      expect(pdfDocument.calculationOrderIds).toBeNull();

      acroForm.set("CO", [Ref.get(1, 0), Ref.get(2, 0), Ref.get(3, 0)]);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.calculationOrderIds).toEqual(["1R", "2R", "3R"]);

      acroForm.set("CO", []);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.calculationOrderIds).toBeNull();

      acroForm.set("CO", ["1", "2"]);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.calculationOrderIds).toBeNull();

      acroForm.set("CO", ["1", Ref.get(1, 0), "2"]);
      pdfDocument = getDocument(acroForm);
      expect(pdfDocument.calculationOrderIds).toEqual(["1R"]);
    });

    it("should get field objects array or null", async function () {
      const acroForm = new Dict();

      let pdfDocument = getDocument(acroForm);
      let fields = await pdfDocument.fieldObjects;
      expect(fields).toBeNull();

      acroForm.set("Fields", []);
      pdfDocument = getDocument(acroForm);
      fields = await pdfDocument.fieldObjects;
      expect(fields).toBeNull();

      const kid1Ref = Ref.get(314, 0);
      const kid11Ref = Ref.get(159, 0);
      const kid2Ref = Ref.get(265, 0);
      const kid2BisRef = Ref.get(266, 0);
      const parentRef = Ref.get(358, 0);

      const allFieldsObj = Object.create(null);
      for (const name of ["parent", "kid1", "kid2", "kid11"]) {
        const buttonWidgetDict = new Dict();
        buttonWidgetDict.set("Type", Name.get("Annot"));
        buttonWidgetDict.set("Subtype", Name.get("Widget"));
        buttonWidgetDict.set("FT", Name.get("Btn"));
        buttonWidgetDict.set("T", name);
        allFieldsObj[name] = buttonWidgetDict;
      }

      allFieldsObj.kid1.set("Kids", [kid11Ref]);
      allFieldsObj.parent.set("Kids", [kid1Ref, kid2Ref, kid2BisRef]);

      const xref = new XRefMock([
        { ref: parentRef, data: allFieldsObj.parent },
        { ref: kid1Ref, data: allFieldsObj.kid1 },
        { ref: kid11Ref, data: allFieldsObj.kid11 },
        { ref: kid2Ref, data: allFieldsObj.kid2 },
        { ref: kid2BisRef, data: allFieldsObj.kid2 },
      ]);

      acroForm.set("Fields", [parentRef]);
      pdfDocument = getDocument(acroForm, xref);

      const { allFields, orphanFields } = await pdfDocument.fieldObjects;

      const objIds = Array.from(allFields.entries(), ([name, objs]) => [
        name,
        objs.map(obj => obj.id),
      ]);
      expect(objIds).toEqual([
        ["parent", ["358R"]],
        ["parent.kid1", ["314R"]],
        ["parent.kid1.kid11", ["159R"]],
        ["parent.kid2", ["265R", "266R"]],
      ]);
      expect(orphanFields.size).toEqual(3);
    });

    it("should get field objects with a circular `Parent` chain", async function () {
      // A field without a `T` entry inherits its name from the `Parent` chain,
      // which may be circular in corrupt/malicious documents.
      const widgetRef = Ref.get(1, 0);
      const parentRef = Ref.get(2, 0);
      const grandParentRef = Ref.get(3, 0);

      const widgetDict = new Dict();
      widgetDict.set("Type", Name.get("Annot"));
      widgetDict.set("Subtype", Name.get("Widget"));
      widgetDict.set("FT", Name.get("Btn"));
      widgetDict.set("Parent", parentRef);

      // Note that the cycle doesn't include the field itself, and that neither
      // ancestor provides a `T` entry.
      const parentDict = new Dict();
      parentDict.set("Parent", grandParentRef);
      const grandParentDict = new Dict();
      grandParentDict.set("Parent", parentRef);

      const xref = new BoundedXRefMock([
        { ref: widgetRef, data: widgetDict },
        { ref: parentRef, data: parentDict },
        { ref: grandParentRef, data: grandParentDict },
      ]);

      const acroForm = new Dict();
      acroForm.set("Fields", [widgetRef]);
      const pdfDocument = getDocument(acroForm, xref);

      const { allFields, orphanFields } = await pdfDocument.fieldObjects;

      const objIds = Array.from(allFields.entries(), ([name, objs]) => [
        name,
        objs.map(obj => obj.id),
      ]);
      expect(objIds).toEqual([["", ["1R"]]]);
      expect(orphanFields.size).toEqual(0);
    });

    it("should check if fields have any actions", async function () {
      const acroForm = new Dict();

      let pdfDocument = getDocument(acroForm);
      let hasJSActions = await pdfDocument.hasJSActions;
      expect(hasJSActions).toBeFalse();

      acroForm.set("Fields", []);
      pdfDocument = getDocument(acroForm);
      hasJSActions = await pdfDocument.hasJSActions;
      expect(hasJSActions).toBeFalse();

      const kid1Ref = Ref.get(314, 0);
      const kid11Ref = Ref.get(159, 0);
      const kid2Ref = Ref.get(265, 0);
      const parentRef = Ref.get(358, 0);

      const allFields = Object.create(null);
      for (const name of ["parent", "kid1", "kid2", "kid11"]) {
        const buttonWidgetDict = new Dict();
        buttonWidgetDict.set("Type", Name.get("Annot"));
        buttonWidgetDict.set("Subtype", Name.get("Widget"));
        buttonWidgetDict.set("FT", Name.get("Btn"));
        buttonWidgetDict.set("T", name);
        allFields[name] = buttonWidgetDict;
      }

      allFields.kid1.set("Kids", [kid11Ref]);
      allFields.parent.set("Kids", [kid1Ref, kid2Ref]);

      const xref = new XRefMock([
        { ref: parentRef, data: allFields.parent },
        { ref: kid1Ref, data: allFields.kid1 },
        { ref: kid11Ref, data: allFields.kid11 },
        { ref: kid2Ref, data: allFields.kid2 },
      ]);

      acroForm.set("Fields", [parentRef]);
      pdfDocument = getDocument(acroForm, xref);
      hasJSActions = await pdfDocument.hasJSActions;
      expect(hasJSActions).toBeFalse();

      const JS = Name.get("JavaScript");
      const additionalActionsDict = new Dict();
      const eDict = new Dict();
      eDict.set("JS", "hello()");
      eDict.set("S", JS);
      additionalActionsDict.set("E", eDict);
      allFields.kid2.set("AA", additionalActionsDict);

      pdfDocument = getDocument(acroForm, xref);
      hasJSActions = await pdfDocument.hasJSActions;
      expect(hasJSActions).toBeTrue();
    });
  });
});
