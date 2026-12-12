import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, strToU8 } from "fflate";
import { extractDocxText, readDocumentText } from "../server/docx.js";

test("Advisor extracts document text and entities without rendering embedded markup", () => {
  const zip = zipSync({
    "word/document.xml": strToU8(
      "<w:document><w:p><w:t>Buyer &amp; supplier 买家</w:t></w:p><w:p><w:t>&lt;script&gt;</w:t></w:p></w:document>",
    ),
  });
  const chunks = [];
  for (let i = 0; i < zip.length; i += 7) chunks.push(zip.slice(i, i + 7));
  assert.deepEqual(extractDocxText(chunks), {
    text: "Buyer & supplier 买家\n<script>",
    truncated: false,
  });
});

test("malformed and oversized expanded document text is rejected", () => {
  assert.throws(
    () => extractDocxText([strToU8("not a zip")]),
    (e) => e.status === 422,
  );
  const zip = zipSync({
    "word/document.xml": strToU8("x".repeat(1024 * 1024 + 1)),
  });
  assert.throws(
    () => extractDocxText([zip]),
    (e) => e.status === 422,
  );
});

test("compressed download limit is applied before document processing", async () => {
  await assert.rejects(
    readDocumentText(new Response(new Uint8Array(6 * 1024 * 1024 + 1))),
    (e) => e.status === 413,
  );
});
