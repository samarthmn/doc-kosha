import {
  normalizePublicLanguage,
  type PublicLanguage,
} from "@/modules/public-links/types";

/**
 * The fixed wording around the owner's NDA body: the title, the party
 * labels, the signature block and the date. The browser preview and the
 * signed PDF both read it from here, so a viewer signs exactly what they saw.
 * The owner's own template body is never translated.
 */
export type NdaAgreementText = {
  /**
   * What follows a label before its value: ":" in English, Spanish and
   * German, " :" with a no-break space in French, as the rest of the French
   * viewer writes it.
   */
  colon: string;
  title: string;
  disclosingParty: string;
  receivingParty: string;
  receivingPartyEmail: string;
  coveredDocument: string;
  effectiveDate: string;
  acknowledgement: string;
  name: string;
  email: string;
  dateSigned: string;
  signedElectronicallyOn: string;
  signHere: string;
  signatureAlt: string;
};

const AGREEMENT_TEXT: Record<PublicLanguage, NdaAgreementText> = {
  en: {
    colon: ":",
    title: "Non-Disclosure Agreement",
    disclosingParty: "Disclosing Party",
    receivingParty: "Receiving Party",
    receivingPartyEmail: "Receiving Party Email",
    coveredDocument: "Covered Document",
    effectiveDate: "Effective Date",
    acknowledgement: "Receiving Party Acknowledgement",
    name: "Name",
    email: "Email",
    dateSigned: "Date Signed",
    signedElectronicallyOn: "Signed electronically on",
    signHere: "Sign here",
    signatureAlt: "Receiving party signature",
  },
  fr: {
    colon: "\u00a0:",
    title: "Accord de confidentialité",
    disclosingParty: "Partie divulgatrice",
    receivingParty: "Partie destinataire",
    receivingPartyEmail: "E-mail de la partie destinataire",
    coveredDocument: "Document concerné",
    effectiveDate: "Date d'entrée en vigueur",
    acknowledgement: "Reconnaissance de la partie destinataire",
    name: "Nom",
    email: "E-mail",
    dateSigned: "Date de signature",
    signedElectronicallyOn: "Signé électroniquement le",
    signHere: "Signez ici",
    signatureAlt: "Signature de la partie destinataire",
  },
  es: {
    colon: ":",
    title: "Acuerdo de confidencialidad",
    disclosingParty: "Parte divulgadora",
    receivingParty: "Parte receptora",
    receivingPartyEmail: "Correo electrónico de la parte receptora",
    coveredDocument: "Documento cubierto",
    effectiveDate: "Fecha de entrada en vigor",
    acknowledgement: "Reconocimiento de la parte receptora",
    name: "Nombre",
    email: "Correo electrónico",
    dateSigned: "Fecha de firma",
    signedElectronicallyOn: "Firmado electrónicamente el",
    signHere: "Firma aquí",
    signatureAlt: "Firma de la parte receptora",
  },
  de: {
    colon: ":",
    title: "Vertraulichkeitsvereinbarung",
    disclosingParty: "Offenlegende Partei",
    receivingParty: "Empfangende Partei",
    receivingPartyEmail: "E-Mail der empfangenden Partei",
    coveredDocument: "Betroffenes Dokument",
    effectiveDate: "Datum des Inkrafttretens",
    acknowledgement: "Bestätigung der empfangenden Partei",
    name: "Name",
    email: "E-Mail",
    dateSigned: "Unterschrieben am",
    signedElectronicallyOn: "Elektronisch unterschrieben am",
    signHere: "Hier unterschreiben",
    signatureAlt: "Unterschrift der empfangenden Partei",
  },
};

/** English keeps its `en-US` dates; the others use their own country form. */
const DATE_LOCALE: Record<PublicLanguage, string> = {
  en: "en-US",
  fr: "fr-FR",
  es: "es-ES",
  de: "de-DE",
};

export const getNdaAgreementText = (language: unknown): NdaAgreementText =>
  AGREEMENT_TEXT[normalizePublicLanguage(language)];

export const formatNdaDate = (date: Date, language: unknown): string =>
  new Intl.DateTimeFormat(DATE_LOCALE[normalizePublicLanguage(language)], {
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);

export const formatNdaDateTime = (
  date: Date,
  language: unknown,
  timeZone?: string,
): string =>
  new Intl.DateTimeFormat(DATE_LOCALE[normalizePublicLanguage(language)], {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
    timeZoneName: "short",
  }).format(date);

/**
 * The two dates of a signed NDA exactly as the signed PDF prints them: the
 * Effective Date through `formatNdaDate` with no fixed zone (the server's
 * own time zone) and the signing time through `formatNdaDateTime` in UTC.
 * These are the calls `server/pdf.ts` makes with the recorded `signed_at`.
 * Build it on the server, from the same `signedAt` and language the PDF was
 * generated with, and show the strings as they come: the browser never
 * formats them again, so its own time zone and date library cannot change
 * what the signer reads.
 */
export type NdaRecordedDates = {
  /** The recorded `signed_at`, ISO 8601 in UTC. */
  signedAt: string;
  effectiveDate: string;
  signedDateTime: string;
};

export const formatNdaRecordedDates = (
  signedAt: Date,
  language: unknown,
): NdaRecordedDates => ({
  signedAt: signedAt.toISOString(),
  effectiveDate: formatNdaDate(signedAt, language),
  signedDateTime: formatNdaDateTime(signedAt, language, "UTC"),
});
