import { z } from "zod";
import { PublicSubmissionKind } from "@/lib/analytics/publicSubmissions";
import {
  TrackerEvent,
  TrackerResourceType,
} from "@/lib/analytics/publicTracker";
import { publicFeedbackSubmissionSchema } from "@/lib/validators/publicSubmissions";

export const ResourceType = z.enum(["document", "folder", "data_room"]);

const PublicEventSchema = z
  .object({
    kind: z.literal(PublicSubmissionKind.Event),
    linkId: z.string().uuid(),
    resourceId: z.string().uuid(),
    resourceType: ResourceType.default(TrackerResourceType.Document),
    workspaceId: z.string().uuid().optional(),
    documentId: z.string().uuid().optional().nullable(),
    event: z.enum([
      TrackerEvent.View,
      TrackerEvent.Download,
      TrackerEvent.PageView,
      TrackerEvent.SectionTime,
    ]),
    sessionId: z.string().optional().nullable(),
    pageNumber: z.number().optional().nullable(),
    sectionOffset: z.number().optional().nullable(),
    durationMs: z.number().optional().nullable(),
  })
  .superRefine((value, ctx) => {
    const ensureInt = (input: unknown): number | null => {
      if (typeof input !== "number") return null;
      if (!Number.isFinite(input)) return null;
      if (!Number.isInteger(input)) return null;
      return input;
    };

    if (value.event === TrackerEvent.PageView) {
      const pageNumber = ensureInt(value.pageNumber);
      if (pageNumber === null || pageNumber < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pageNumber"],
          message: "pageNumber must be an integer >= 1 for page_view events",
        });
      }
      const durationMs = ensureInt(value.durationMs);
      if (durationMs === null || durationMs < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["durationMs"],
          message: "durationMs must be an integer >= 0 for page_view events",
        });
      }
    }

    if (value.event === TrackerEvent.SectionTime) {
      const sectionOffset = ensureInt(value.sectionOffset);
      if (sectionOffset === null || sectionOffset < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sectionOffset"],
          message:
            "sectionOffset must be an integer >= 0 for section_time events",
        });
      }
      const durationMs = ensureInt(value.durationMs);
      if (durationMs === null || durationMs < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["durationMs"],
          message: "durationMs must be an integer >= 0 for section_time events",
        });
      }
    }
  });

const PublicFeedbackSchema = z.object({
  kind: z.literal(PublicSubmissionKind.Feedback),
  linkId: z.string().uuid(),
  resourceId: z.string().uuid(),
  resourceType: ResourceType.default(TrackerResourceType.Document),
  workspaceId: z.string().uuid().optional(),
  submission: publicFeedbackSubmissionSchema,
});

/**
 * What the public events route accepts: a tracker event or viewer feedback.
 * Any other kind (the retired "qa" included) is refused with 400.
 */
export const PublicEventsRequestSchema = z.discriminatedUnion("kind", [
  PublicEventSchema,
  PublicFeedbackSchema,
]);

export type PublicEventsRequest = z.infer<typeof PublicEventsRequestSchema>;
