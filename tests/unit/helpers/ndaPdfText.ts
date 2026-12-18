import { inflateSync } from "node:zlib";

import { PDFArray, PDFDocument, PDFName, PDFRawStream } from "pdf-lib";

/**
 * The text drawn on every page of a signed NDA, from pdf-lib's hex-encoded
 * WinAnsi runs, with runs of whitespace (no-break spaces included) as one
 * space.
 */
export const ndaPdfText = async (bytes: Uint8Array): Promise<string> => {
  const document = await PDFDocument.load(bytes);
  const parts: string[] = [];
  for (const page of document.getPages()) {
    const contents = page.node.get(PDFName.of("Contents"));
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    for (const ref of refs) {
      const stream = document.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) continue;
      const raw = Buffer.from(stream.contents);
      const filter = stream.dict.get(PDFName.of("Filter"));
      const data = filter ? inflateSync(raw) : raw;
      for (const match of data
        .toString("latin1")
        .matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)) {
        parts.push(Buffer.from(match[1] ?? "", "hex").toString("latin1"));
      }
    }
  }
  return parts.join(" ").replace(/\s+/g, " ");
};
