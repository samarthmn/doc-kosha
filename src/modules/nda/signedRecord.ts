import { z } from "zod";
import { showInfo } from "@/lib/toast";
import {
  getNdaAgreementText,
  type NdaRecordedDates,
} from "@/modules/nda/agreementText";

/**
 * `signed_record` in the answer of `POST /api/public/links/nda/sign`: the
 * recorded signing time and the two dates exactly as the signed PDF prints
 * them (see `formatNdaRecordedDates`).
 */
const SignedRecordSchema = z.object({
  signed_at: z.string().min(1),
  effective_date: z.string().min(1),
  signed_date_time: z.string().min(1),
});

/** The signed record from a sign answer, or null when it carries none. */
export const readNdaSignedRecord = (body: unknown): NdaRecordedDates | null => {
  if (!body || typeof body !== "object") return null;
  const parsed = SignedRecordSchema.safeParse(
    (body as { signed_record?: unknown }).signed_record,
  );
  if (!parsed.success) return null;
  return {
    signedAt: parsed.data.signed_at,
    effectiveDate: parsed.data.effective_date,
    signedDateTime: parsed.data.signed_date_time,
  };
};

/**
 * Tells the signer, once the signature is recorded, the time and date the
 * signed PDF carries: the label, then Date Signed and Effective Date with
 * the agreement's own labels and the server's strings as they came (never
 * formatted again here). It stays until the signer closes it.
 */
export const showNdaSignedRecord = (
  record: NdaRecordedDates,
  language: unknown,
  recordedTimeLabel: string,
): void => {
  const text = getNdaAgreementText(language);
  showInfo(
    [
      recordedTimeLabel,
      `${text.dateSigned}${text.colon} ${record.signedDateTime}`,
      `${text.effectiveDate}${text.colon} ${record.effectiveDate}`,
    ].join("\n"),
    { autoClose: false, bodyClassName: "text-sm whitespace-pre-line" },
  );
};
