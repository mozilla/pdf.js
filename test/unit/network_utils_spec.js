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
  createHeaders,
  createResponseError,
  extractFilenameFromHeader,
  trimHeadersEnd,
  validateRangeRequestCapabilities,
} from "../../src/display/network_utils.js";
import { ResponseException } from "../../src/shared/util.js";

describe("network_utils", function () {
  describe("createHeaders", function () {
    it("returns empty `Headers` for invalid input", function () {
      const headersArr = [
        createHeaders(
          /* isHttp = */ false,
          /* httpHeaders = */ { "Content-Length": 100 }
        ),
        createHeaders(/* isHttp = */ true, /* httpHeaders = */ undefined),
        createHeaders(/* isHttp = */ true, /* httpHeaders = */ null),
        createHeaders(/* isHttp = */ true, /* httpHeaders = */ "abc"),
        createHeaders(/* isHttp = */ true, /* httpHeaders = */ 123),
      ];
      const emptyObj = Object.create(null);

      for (const headers of headersArr) {
        expect(Object.fromEntries(headers)).toEqual(emptyObj);
      }
    });

    it("returns populated `Headers` for valid input", function () {
      const headers = createHeaders(
        /* isHttp = */ true,
        /* httpHeaders = */ {
          "Content-Length": 100,
          "Accept-Ranges": "bytes",
          "Dummy-null": null,
          "Dummy-undefined": undefined,
        }
      );

      expect(Object.fromEntries(headers)).toEqual({
        "content-length": "100",
        "accept-ranges": "bytes",
        "dummy-null": "null",
      });
    });
  });

  describe("validateRangeRequestCapabilities", function () {
    it("rejects invalid rangeChunkSize", function () {
      expect(function () {
        validateRangeRequestCapabilities({ rangeChunkSize: "abc" });
      }).toThrowError("rangeChunkSize must be an integer larger than zero.");

      expect(function () {
        validateRangeRequestCapabilities({ rangeChunkSize: 0 });
      }).toThrowError("rangeChunkSize must be an integer larger than zero.");
    });

    it("rejects disabled or non-HTTP range requests", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: true,
          isHttp: true,
          responseHeaders: new Headers({
            "Content-Length": 1024,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 1024,
      });

      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: false,
          responseHeaders: new Headers({
            "Content-Length": 1024,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 1024,
      });
    });

    it("rejects invalid Accept-Ranges header values", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: true,
          responseHeaders: new Headers({
            "Accept-Ranges": "none",
            "Content-Length": 1024,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 1024,
      });
    });

    it("rejects invalid Content-Encoding header values", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: true,
          responseHeaders: new Headers({
            "Accept-Ranges": "bytes",
            "Content-Encoding": "gzip",
            "Content-Length": 1024,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 1024,
      });
    });

    it("rejects invalid Content-Length header values", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: true,
          responseHeaders: new Headers({
            "Accept-Ranges": "bytes",
            "Content-Length": "one thousand and twenty four",
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 0,
      });
    });

    it("rejects file sizes that are too small for range requests", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: true,
          responseHeaders: new Headers({
            "Accept-Ranges": "bytes",
            "Content-Length": 128,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: false,
        contentLength: 128,
      });
    });

    it("accepts file sizes large enough for range requests", function () {
      expect(
        validateRangeRequestCapabilities({
          disableRange: false,
          isHttp: true,
          responseHeaders: new Headers({
            "Accept-Ranges": "bytes",
            "Content-Length": 1024,
          }),
          rangeChunkSize: 64,
        })
      ).toEqual({
        isRangeSupported: true,
        contentLength: 1024,
      });
    });
  });

  describe("extractFilenameFromHeader", function () {
    it("returns null when content disposition header is blank", function () {
      expect(
        extractFilenameFromHeader(
          new Headers({
            // Empty headers.
          })
        )
      ).toBeNull();

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "",
          })
        )
      ).toBeNull();
    });

    it("gets the filename from the response header", function () {
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "inline",
          })
        )
      ).toBeNull();

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "attachment",
          })
        )
      ).toBeNull();

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": 'attachment; filename="filename.pdf"',
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              'attachment; filename="filename.pdf and spaces.pdf"',
          })
        )
      ).toEqual("filename.pdf and spaces.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": 'attachment; filename="tl;dr.pdf"',
          })
        )
      ).toEqual("tl;dr.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "attachment; filename=filename.pdf",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename=filename.pdf someotherparam",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              'attachment; filename="%e4%b8%ad%e6%96%87.pdf"',
          })
        )
      ).toEqual("中文.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": 'attachment; filename="100%.pdf"',
          })
        )
      ).toEqual("100%.pdf");
    });

    it("gets the filename from the response header (RFC 6266)", function () {
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "attachment; filename*=filename.pdf",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "attachment; filename*=''filename.pdf",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": "attachment; filename*=utf-8''filename.pdf",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename=no.pdf; filename*=utf-8''filename.pdf",
          })
        )
      ).toEqual("filename.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*=utf-8''filename.pdf; filename=no.pdf",
          })
        )
      ).toEqual("filename.pdf");
    });

    it("gets the filename from the response header (RFC 2231)", function () {
      // Tests continuations (RFC 2231 section 3, via RFC 5987 section 3.1).
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0=filename; filename*1=.pdf",
          })
        )
      ).toEqual("filename.pdf");

      // The example from RFC 2231 section 4.1, with a ".pdf" extension.
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0*=us-ascii'en'This%20is%20even%20more%20; " +
              "filename*1*=%2A%2A%2Afun%2A%2A%2A%20; " +
              'filename*2="isn\'t it!.pdf"',
          })
        )
      ).toEqual("This is even more ***fun*** isn't it!.pdf");

      // The charset is only given in the first segment, but it applies to all
      // of the extended segments.
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0*=UTF-8''%D0%BE%D1%82; " +
              "filename*1*=%D1%87%D1%91%D1%82.pdf",
          })
        )
      ).toEqual("отчёт.pdf");

      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0*=windows-1251''%EE%F2; " +
              "filename*1*=%F7%B8%F2.pdf",
          })
        )
      ).toEqual("отчёт.pdf");

      // A multi-byte character can be split between two segments, so the
      // segments have to be joined before they are decoded.
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0*=UTF-8''%D0%BE%D1; filename*1*=%82.pdf",
          })
        )
      ).toEqual("от.pdf");

      // An unknown charset falls back to UTF-8.
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              "attachment; filename*0*=unknown''%D0%BE%D1%82; " +
              "filename*1*=%D1%87%D1%91%D1%82.pdf",
          })
        )
      ).toEqual("отчёт.pdf");
    });

    it("only extracts filename with pdf extension", function () {
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition": 'attachment; filename="filename.png"',
          })
        )
      ).toBeNull();
    });

    it("extension validation is case insensitive", function () {
      expect(
        extractFilenameFromHeader(
          new Headers({
            "Content-Disposition":
              'form-data; name="fieldName"; filename="file.PdF"',
          })
        )
      ).toEqual("file.PdF");
    });
  });

  describe("createResponseError", function () {
    function testCreateResponseError(url, status, missing) {
      const error = createResponseError(status, url);

      expect(error).toBeInstanceOf(ResponseException);
      expect(error.message).toEqual(
        `Unexpected server response (${status}) while retrieving PDF "${url.href}".`
      );
      expect(error.status).toEqual(status);
      expect(error.missing).toEqual(missing);
    }

    it("handles missing PDF file responses", function () {
      testCreateResponseError(new URL("https://foo.com/bar.pdf"), 404, true);

      testCreateResponseError(new URL("file://foo.pdf"), 0, true);
    });

    it("handles unexpected responses", function () {
      testCreateResponseError(new URL("https://foo.com/bar.pdf"), 302, false);

      testCreateResponseError(new URL("https://foo.com/bar.pdf"), 0, false);
    });
  });

  describe("trimHeadersEnd", function () {
    it("removes the trailing whitespace", function () {
      expect(trimHeadersEnd("a: 1\r\nb: 2\r\n")).toEqual("a: 1\r\nb: 2");
      expect(trimHeadersEnd("a: 1\n\n")).toEqual("a: 1");
      expect(trimHeadersEnd("a: 1\t\r\n")).toEqual("a: 1");
    });

    it("keeps the regular spaces", function () {
      expect(trimHeadersEnd("a:  1  ")).toEqual("a:  1  ");
      expect(trimHeadersEnd("a: 1\r\n  ")).toEqual("a: 1\r\n  ");
      expect(trimHeadersEnd("  ")).toEqual("  ");
    });

    it("handles strings without trailing whitespace", function () {
      expect(trimHeadersEnd("")).toEqual("");
      expect(trimHeadersEnd("a: 1")).toEqual("a: 1");
      expect(trimHeadersEnd("\r\na: 1")).toEqual("\r\na: 1");
    });

    it("handles a long run of whitespace efficiently", function () {
      // Removing the run with a `$`-anchored regex is quadratic in its length,
      // and a server controls how long the headers are.
      const run = "\t".repeat(100000);

      const startTime = performance.now();
      // The run is trailing, hence removed.
      expect(trimHeadersEnd(`a: 1${run}`)).toEqual("a: 1");
      // The run is followed by a non-whitespace, hence kept: this is the case
      // which a regex has to backtrack over.
      expect(trimHeadersEnd(`a: 1${run}b`)).toEqual(`a: 1${run}b`);
      expect(performance.now() - startTime).toBeLessThan(1000);
    });
  });
});
