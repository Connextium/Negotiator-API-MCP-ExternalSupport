import { Unzip, UnzipInflate } from "fflate";
import { AppError } from "./contracts.js";
export async function readDocumentText(response) {
  const reader = response.body.getReader();
  const input = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 6 * 1024 * 1024)
        throw new AppError(
          413,
          "document_limit",
          "This document is too large for Advisor.",
        );
      input.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return extractDocxText(input);
}
export function extractDocxText(chunks) {
  let text = "",
    size = 0,
    found = false,
    problem = null;
  const decoder = new TextDecoder();
  const zip = new Unzip((file) => {
    if (file.name !== "word/document.xml") return;
    found = true;
    file.ondata = (error, data, final) => {
      if (error) {
        problem = error;
        return;
      }
      size += data.length;
      if (size > 1024 * 1024) {
        file.terminate();
        problem = new Error("Expanded document limit exceeded.");
        return;
      }
      text += decoder.decode(data, { stream: !final });
    };
    file.start();
  });
  zip.register(UnzipInflate);
  try {
    for (let i = 0; i < chunks.length; i++) {
      zip.push(chunks[i], i === chunks.length - 1);
      if (problem) throw problem;
    }
  } catch {
    throw new AppError(
      422,
      "invalid_document",
      "The document could not be read safely.",
    );
  }
  if (!found || problem)
    throw new AppError(
      422,
      "invalid_document",
      "No readable document text was found.",
    );
  const plain = text
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<[^>]*>/g, "")
    .replace(
      /&(amp|lt|gt|quot|apos);/g,
      (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[e],
    )
    .replace(/&#(\d+);/g, (_, n) => {
      const v = Number(n);
      return v <= 0x10ffff ? String.fromCodePoint(v) : "";
    })
    .trim();
  return { text: plain.slice(0, 24000), truncated: plain.length > 24000 };
}
