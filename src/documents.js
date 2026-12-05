import { HttpError } from "./errors.js";

export const DOCX_MEDIA_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const MAX_DOCUMENT_BYTES = 6 * 1024 * 1024;

const BUCKET = "negotiations";

export function createDocuments({ supabaseUrl, supabaseServiceKey }) {
  const headers = { apikey: supabaseServiceKey };
  if (!supabaseServiceKey.startsWith("sb_secret_")) {
    headers.authorization = `Bearer ${supabaseServiceKey}`;
  }

  async function request(path, method, body) {
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const route = method === "GET" ? "object/authenticated" : "object";
    const url = new URL(`/storage/v1/${route}/${BUCKET}/${encodedPath}`, supabaseUrl);

    let response;
    try {
      response = await fetch(url, {
        method,
        headers: body ? {
          ...headers,
          "content-type": DOCX_MEDIA_TYPE,
          "cache-control": "max-age=0",
          "x-upsert": "true",
        } : headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new HttpError(502, "storage_unavailable", "Document storage is unavailable");
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new HttpError(502, "storage_unavailable", "Document storage is unavailable");
    }
    return response;
  }

  return {
    async upload(path, bytes) {
      const response = await request(path, "POST", bytes);
      await response.body?.cancel();
    },
    download(path) {
      return request(path, "GET");
    },
  };
}
