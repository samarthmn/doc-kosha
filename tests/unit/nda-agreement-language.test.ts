import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { generateSignedNdaPdf } from "@/modules/nda/server/pdf";
import { generateNdaTemplate } from "@/modules/nda/template";
import { ndaPdfText as pdfText } from "./helpers/ndaPdfText";

// DK-57: on fr, es and de links the agreement's own labels and date follow
// the link's language, in the preview and in the signed PDF alike. The
// owner's template body is never translated, and English stays as it was.

const ONE_PIXEL_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const BODY =
  "<h2>Owner clause</h2><p>The owner's own words stay as written.</p>";
const SIGNED_AT = "2026-12-13T12:00:00.000Z";

const ENGLISH_LABELS = [
  "Non-Disclosure Agreement",
  "Disclosing Party",
  "Receiving Party",
  "Covered Document",
  "Effective Date",
  "Receiving Party Acknowledgement",
  "Date Signed",
  "Signed electronically on",
];

const EXPECTED = {
  fr: {
    labels: [
      "Accord de confidentialité",
      "Partie divulgatrice",
      "Partie destinataire",
      "Document concerné",
      "Date d'entrée en vigueur",
      "Reconnaissance de la partie destinataire",
      "Signé électroniquement le",
    ],
    date: "13 décembre 2026",
    signHere: "Signez ici",
  },
  es: {
    labels: [
      "Acuerdo de confidencialidad",
      "Parte divulgadora",
      "Parte receptora",
      "Documento cubierto",
      "Fecha de entrada en vigor",
      "Reconocimiento de la parte receptora",
      "Firmado electrónicamente el",
    ],
    date: "13 de diciembre de 2026",
    signHere: "Firma aquí",
  },
  de: {
    labels: [
      "Vertraulichkeitsvereinbarung",
      "Offenlegende Partei",
      "Empfangende Partei",
      "Betroffenes Dokument",
      "Datum des Inkrafttretens",
      "Bestätigung der empfangenden Partei",
      "Elektronisch unterschrieben am",
    ],
    date: "13. Dezember 2026",
    signHere: "Hier unterschreiben",
  },
} as const;

const preview = (language?: "en" | "fr" | "es" | "de") =>
  generateNdaTemplate({
    workspaceName: "Acme",
    documentTitle: "Proposal.pdf",
    receivingPartyName: "Viewer",
    receivingPartyEmail: "viewer@example.com",
    effectiveDate: SIGNED_AT,
    signedDateTime: SIGNED_AT,
    showSignaturePlaceholder: true,
    bodyHtmlOverride: BODY,
    language,
  });

const decodeHtml = (html: string): string =>
  html
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

const signedPdf = (language?: "en" | "fr" | "es" | "de") =>
  generateSignedNdaPdf({
    workspaceName: "Acme",
    documentTitle: "Proposal.pdf",
    receivingPartyName: "Viewer",
    receivingPartyEmail: "viewer@example.com",
    effectiveDate: SIGNED_AT,
    signedDateTime: SIGNED_AT,
    signatureDataUrl: ONE_PIXEL_PNG,
    bodyHtml: BODY,
    language,
  });

test("an English preview is exactly as before", () => {
  const html = decodeHtml(preview().previewHtml);
  assert.equal(decodeHtml(preview("en").previewHtml), html);
  for (const label of ENGLISH_LABELS) assert.ok(html.includes(label), label);
  assert.ok(html.includes("December 13, 2026"));
  assert.ok(html.includes("Sign here"));
});

for (const [language, expected] of Object.entries(EXPECTED)) {
  const lang = language as keyof typeof EXPECTED;

  test(`the ${lang} preview shows its own labels and date, and the owner's body as written`, () => {
    const result = preview(lang);
    const html = decodeHtml(result.previewHtml);
    for (const label of expected.labels) assert.ok(html.includes(label), label);
    assert.ok(html.includes(expected.signHere));
    assert.equal(result.effectiveDateFormatted, expected.date);
    assert.ok(html.includes(BODY.replace("owner's", "owner's")));
    for (const label of ENGLISH_LABELS) {
      assert.ok(
        !html.includes(`${label}:`) && !html.includes(`>${label}<`),
        label,
      );
    }
    assert.ok(
      decodeHtml(result.fullHtml).includes(
        `<title>${expected.labels[0]}</title>`,
      ),
    );
  });

  test(`the ${lang} signed PDF shows the same labels and date as the preview`, async () => {
    const text = await pdfText(await signedPdf(lang));
    for (const label of expected.labels)
      assert.ok(text.includes(label), `${label} in ${text}`);
    assert.ok(text.includes(expected.date));
    assert.ok(text.includes("The owner's own words stay as written."));
    for (const label of ENGLISH_LABELS) assert.ok(!text.includes(label), label);
  });
}

test("an English signed PDF keeps the English labels and date", async () => {
  const text = await pdfText(await signedPdf());
  for (const label of ENGLISH_LABELS) assert.ok(text.includes(label), label);
  assert.ok(text.includes("December 13, 2026"));
});

test("French puts a no-break space before the colon, as the French viewer does", async () => {
  const html = decodeHtml(preview("fr").previewHtml);
  assert.ok(html.includes("Partie divulgatrice\u00a0:</strong>"));
  assert.ok(html.includes("Date de signature\u00a0:</strong>"));
  assert.ok(!html.includes("Partie divulgatrice:"));
  const text = await pdfText(await signedPdf("fr"));
  assert.ok(text.includes("Partie divulgatrice : Acme"), text);
  assert.ok(!text.includes("Partie divulgatrice:"));
  // English, Spanish and German keep the colon right after the label.
  for (const [lang, label] of [
    ["en", "Disclosing Party:</strong>"],
    ["es", "Parte divulgadora:</strong>"],
    ["de", "Offenlegende Partei:</strong>"],
  ] as const) {
    assert.ok(decodeHtml(preview(lang).previewHtml).includes(label), label);
  }
});

test("both viewers give the NDA preview the link's language", () => {
  // The preview must be in the language the sign route uses for the PDF.
  for (const file of [
    "src/components/pages/PublicDocumentViewerClient.tsx",
    "src/components/pages/PublicDataRoomViewerClient.tsx",
  ]) {
    const source = readFileSync(path.join(process.cwd(), file), "utf8");
    const call = source.slice(source.indexOf("generateNdaTemplate({"));
    const args = call.slice(0, call.indexOf("});"));
    assert.match(args, /language: publicLanguage,/, file);
    assert.match(source, /const publicLanguage = usePublicLanguage\(\);/, file);
  }
});
