import {
  listedPaidFeatures,
  monthlyAiUse,
} from "@/components/billing/paidFeatureListing";
import { getPlanLimitLabels } from "@/modules/billing/entitlements";
import {
  featureRequiresPaidSubscription,
  planIncludesFeature,
  type PaidFeature,
} from "@/modules/billing/features";
import { PLAN_CATALOG, PLAN_LIMITS } from "@/modules/billing/plans";
import {
  PLAN_IDS,
  type PaidPlanId,
  type PlanId,
} from "@/modules/billing/types";

// Everything the plans include, for /pricing (short form) and
// /pricing/features (with descriptions). Limits come from the billing module.
// A Premium or AI feature is listed only when the server offers it, so the
// standalone app lists the Core group alone.

export type PlanValue = {
  included: boolean;
  /** Shown instead of a check mark, for example "5 GB". */
  text?: string;
  /** A second, smaller line. */
  detail?: string;
};

export type PlanFeature = {
  key: string;
  name: string;
  /** A few words for the short form. */
  short: string;
  /** One or two sentences for the detailed page. */
  description: string;
  docsHref?: string;
  values: Record<PlanId, PlanValue>;
};

export type PlanFeatureSection = {
  key: string;
  title: string;
  features: readonly PlanFeature[];
};

type PlanFeatureGroupId = "core" | "premium" | "ai";

export type PlanFeatureGroup = {
  id: PlanFeatureGroupId;
  title: string;
  /** Which plans include the group, in a few words. */
  availability: string;
  intro: string;
  sections: readonly PlanFeatureSection[];
};

/** A feature before its plans are filled in. */
type FeatureCopy = Omit<PlanFeature, "values" | "docsHref"> & {
  docs?: string;
};

const DOCS_URL = "https://docs.dockosha.com/docs";

const YES: PlanValue = { included: true };
const NO: PlanValue = { included: false };

const valuesFor = (
  valueOf: (planId: PlanId) => PlanValue,
): Record<PlanId, PlanValue> => ({
  free: valueOf("free"),
  essential: valueOf("essential"),
  plus: valueOf("plus"),
  max: valueOf("max"),
});

const toFeature = (
  { docs, ...copy }: FeatureCopy,
  values: Record<PlanId, PlanValue>,
): PlanFeature => ({
  ...copy,
  ...(docs ? { docsHref: `${DOCS_URL}/${docs}` } : {}),
  values,
});

const inEveryPlan = (copy: FeatureCopy): PlanFeature =>
  toFeature(
    copy,
    valuesFor(() => YES),
  );

// "5 GB", not "5.0 GB".
const tidySize = (label: string): string => label.replace(".0 ", " ");

const limitFeatures: readonly PlanFeature[] = [
  toFeature(
    {
      key: "storage",
      name: "Storage",
      short: "For all files in the workspace",
      description:
        "Space for all files in the workspace. When it is full, new uploads are refused until you delete files or choose a bigger plan.",
      docs: "how-it-works/plans-and-limits",
    },
    valuesFor((planId) => ({
      included: true,
      text: tidySize(getPlanLimitLabels(planId).storage),
    })),
  ),
  toFeature(
    {
      key: "bandwidth",
      name: "Traffic from shared links",
      short: "Data your viewers load",
      description:
        "The data your viewers load through shared links. On Free, links stop opening when the monthly amount is used up. Paid plans have no cap, within fair use.",
      docs: "how-it-works/plans-and-limits",
    },
    valuesFor((planId) => ({
      included: true,
      text:
        PLAN_LIMITS[planId].maxBandwidthBytes === null
          ? "No cap"
          : `${tidySize(getPlanLimitLabels(planId).bandwidth)} a month`,
    })),
  ),
  toFeature(
    {
      key: "members",
      name: "Workspace members",
      short: "People on your team",
      description:
        "People on your team. For each teammate you choose which documents and data rooms they can view or edit. People who only open your links are not members.",
      docs: "guides/invites-and-member-levels",
    },
    valuesFor((planId) => ({
      included: true,
      text: getPlanLimitLabels(planId).members,
    })),
  ),
  toFeature(
    {
      key: "data-room-count",
      name: "Number of data rooms",
      short: "Create as many as you need",
      description:
        "Create as many data rooms as you need. The files in them count toward your storage.",
      docs: "guides/create-a-data-room",
    },
    valuesFor((planId) => ({
      included: true,
      text: getPlanLimitLabels(planId).dataRooms,
    })),
  ),
  toFeature(
    {
      key: "file-types",
      name: "File types",
      short: "What you can upload",
      description:
        "Free accepts PDF files. Paid plans also accept DOCX, PPTX, XLSX, XLSM, CSV and Markdown files, images, video and audio.",
      docs: "how-it-works/conversion-envelope",
    },
    valuesFor((planId) => ({
      included: true,
      text:
        PLAN_LIMITS[planId].allowedDocumentExtensions === null
          ? "All supported types"
          : "PDF only",
    })),
  ),
  toFeature(
    {
      key: "versions",
      name: "Earlier versions",
      short: "Preview and restore",
      description:
        "Replace a file and its links stay the same. Paid plans keep earlier versions that you can preview and restore. The workspace owner sets how many.",
      docs: "guides/document-versioning-and-restore",
    },
    valuesFor((planId) =>
      PLAN_LIMITS[planId].maxPreviousVersions === 0
        ? NO
        : { included: true, text: "1 to 20", detail: "You choose" },
    ),
  ),
  toFeature(
    {
      key: "custom-domain",
      name: "Your own domain and logo",
      short: "Links on your web address",
      description:
        "Share links from your own web address, and show your company name and logo to your viewers.",
      docs: "guides/branding-and-custom-domains",
    },
    valuesFor((planId) => (PLAN_LIMITS[planId].canUseCustomDomains ? YES : NO)),
  ),
  toFeature(
    {
      key: "branding",
      name: "Without DocKosha branding",
      short: "No “Powered by DocKosha”",
      description:
        "Your viewers do not see the line “Powered by DocKosha”. On Free, it stays.",
      docs: "guides/branding-and-custom-domains",
    },
    valuesFor((planId) => (PLAN_LIMITS[planId].canRemoveBranding ? YES : NO)),
  ),
];

const coreSections: readonly PlanFeatureSection[] = [
  { key: "limits", title: "Plan limits", features: limitFeatures },
  {
    key: "files",
    title: "Files and data rooms",
    features: [
      {
        key: "data-rooms",
        name: "Data rooms with folders",
        short: "One link for many files",
        description:
          "Put the files of a deal or project in one room, sort them into folders and share the room with one link.",
        docs: "guides/create-a-data-room",
      },
      {
        key: "upload",
        name: "File and folder upload",
        short: "Many files at once",
        description:
          "Upload many files at once, or a whole folder with its structure. You can pause an upload and resume it.",
        docs: "guides/upload-and-manage-documents",
      },
      {
        key: "viewer",
        name: "Viewing in the browser",
        short: "Nothing to install",
        description:
          "People read your files in the browser. Files that are not PDF, such as DOCX or CSV, are turned into PDF for viewing on paid plans. If that fails, people get the original file.",
        docs: "how-it-works/conversion-envelope",
      },
      {
        key: "redaction",
        name: "Redaction",
        short: "Removes content from the file",
        description:
          "Remove sensitive content from the PDF itself instead of only covering it. Then replace the document or save a redacted copy.",
        docs: "guides/redaction",
      },
      {
        key: "zip",
        name: "ZIP downloads",
        short: "A whole room or one folder",
        description:
          "Download a data room or a folder as one ZIP file. Large ones are prepared in the background.",
        docs: "guides/download-a-large-data-room",
      },
    ].map(inEveryPlan),
  },
  {
    key: "sharing",
    title: "Sharing and protection",
    features: [
      {
        key: "links",
        name: "Sharing links",
        short: "Own rules for each link",
        description:
          "Create links to a document or a data room. Each link has its own rules and its own numbers.",
        docs: "guides/create-and-share-links",
      },
      {
        key: "password",
        name: "Password",
        short: "Asked before anything opens",
        description:
          "Ask for a password before anything opens. You can change or remove it later without sending a new link.",
        docs: "guides/gate-password",
      },
      {
        key: "expiry",
        name: "Expiry date",
        short: "Links that end by themselves",
        description:
          "Set the day and time when a link stops working. You can move the date later.",
        docs: "guides/gate-expiry",
      },
      {
        key: "email-check",
        name: "Email verification",
        short: "One-time code by email",
        description:
          "Viewers confirm their email address with a one-time code before the content opens.",
        docs: "guides/gate-email-otp",
      },
      {
        key: "allow-block",
        name: "Allow lists, block lists and groups",
        short: "Choose who may open a link",
        description:
          "Choose which email addresses may open a link and which may not. Save people as a user group to use the same list again.",
        docs: "guides/gate-allow-and-blocklists",
      },
      {
        key: "access-rules",
        name: "Access by folder and document",
        short: "Different views of one room",
        description:
          "Share one data room with several people and show each of them only the folders and documents meant for them.",
        docs: "guides/access-lists",
      },
      {
        key: "nda",
        name: "NDA before viewing",
        short: "Signed before anything opens",
        description:
          "Viewers read and sign your NDA before they see the content. The signed PDF goes to them and to the workspace owner.",
        docs: "guides/nda-gates",
      },
      {
        key: "watermark",
        name: "Watermarks",
        short: "In every downloaded PDF",
        description:
          "Mark pages with text or an image, and with the viewer’s email address, IP address or the time. The mark is part of the PDF a viewer downloads.",
        docs: "guides/watermarking",
      },
      {
        key: "download-control",
        name: "Download and screenshot controls",
        short: "Set for each link",
        description:
          "Allow or refuse downloads for each link. Screenshot protection discourages casual screenshots, but it cannot stop all of them.",
        docs: "guides/download-and-screenshot-controls",
      },
      {
        key: "presets",
        name: "Link presets and readable links",
        short: "Reuse your settings",
        description:
          "Save link settings as a preset and use them again. Give a link a readable address instead of a random one.",
        docs: "guides/link-presets-and-custom-slugs",
      },
    ].map(inEveryPlan),
  },
  {
    key: "follow-up",
    title: "Viewers and follow-up",
    features: [
      {
        key: "analytics",
        name: "Viewer analytics",
        short: "Views, time per page, countries",
        description:
          "See views, unique viewers, time per page and countries for documents and data rooms. IP addresses are not stored.",
        docs: "guides/analytics",
      },
      {
        key: "viewer-insights",
        name: "Viewer insights and CSV export",
        short: "What each viewer read",
        description:
          "See what each verified viewer read and for how long, on links that collect email addresses. Export the viewers of a document as a CSV file.",
        docs: "guides/analytics#viewer-insights",
      },
      {
        key: "comments",
        name: "Comments",
        short: "Shared or private",
        description:
          "Verified viewers comment on a passage of a document, and your team replies. You choose whether viewers see each other’s comments.",
        docs: "guides/qa-feedback-and-comments",
      },
      {
        key: "feedback",
        name: "Feedback and Q&A",
        short: "Next to the content",
        description:
          "Let viewers send feedback, and show questions with your answers next to the content.",
        docs: "guides/qa-feedback-and-comments",
      },
      {
        key: "notifications",
        name: "Visit emails",
        short: "Know when a link was opened",
        description:
          "Get an email after a visit. You turn this on for each link.",
        docs: "guides/notifications",
      },
      {
        key: "audit-log",
        name: "Audit log",
        short: "Who changed what",
        description:
          "The workspace owner sees who changed what in the workspace, and filters it by time, action and person.",
        docs: "guides/audit-log",
      },
    ].map(inEveryPlan),
  },
];

const API_REQUESTS_PER_MINUTE: Readonly<Record<PaidPlanId, number>> = {
  essential: 60,
  plus: 120,
  max: 300,
};

const paidValues = (
  feature: PaidFeature,
  offered: readonly PaidFeature[],
): Record<PlanId, PlanValue> =>
  valuesFor((planId) => {
    if (!planIncludesFeature(planId, feature)) return NO;
    const trialNote = listedPaidFeatures(planId, offered).find(
      (listed) => listed.key === feature,
    )?.trialNote;
    return trialNote ? { included: true, detail: trialNote } : YES;
  });

const premiumFeatures = (
  offered: readonly PaidFeature[],
): readonly PlanFeature[] => {
  const features: PlanFeature[] = [];
  if (offered.includes("audit_export")) {
    features.push(
      toFeature(
        {
          key: "audit-export",
          name: "Audit log export",
          short: "For reports and records",
          description:
            "The workspace owner downloads the audit log of a document or a data room, with all entries that match the chosen filters.",
          docs: "guides/audit-log#export-the-audit-log",
        },
        paidValues("audit_export", offered),
      ),
    );
  }
  if (offered.includes("rest_api")) {
    features.push(
      toFeature(
        {
          key: "rest-api",
          name: "REST API",
          short: "For your own tools",
          description:
            "Your own tools manage data rooms, documents and links, and read analytics, with an API key. The workspace owner chooses what each key may do and where.",
          docs: "api",
        },
        paidValues("rest_api", offered),
      ),
      toFeature(
        {
          key: "api-requests",
          name: "API requests per minute",
          short: "For all keys together",
          description:
            "Counted for the whole workspace, all API keys together. Some larger requests, such as uploads, have a smaller limit of their own.",
          docs: "api/rate-limits",
        },
        valuesFor((planId) =>
          planId !== "free" && planIncludesFeature(planId, "rest_api")
            ? { included: true, text: String(API_REQUESTS_PER_MINUTE[planId]) }
            : NO,
        ),
      ),
    );
  }
  if (offered.includes("mcp_access")) {
    features.push(
      toFeature(
        {
          key: "assistants",
          name: "Connected assistants (MCP)",
          short: "ChatGPT, Claude or Codex",
          description: [
            "Let ChatGPT, Claude or Codex work in the data rooms and with the rights you choose. It can start at once, changes included. A connection ends after 30 days, and you can renew or disconnect it at any time.",
            ...(offered.includes("ai_processing")
              ? [
                  "To read what is written in your files, it uses DocKosha AI and your AI credits.",
                ]
              : []),
          ].join(" "),
          docs: "mcp",
        },
        paidValues("mcp_access", offered),
      ),
    );
  }
  return features;
};

const aiFeatures = (
  offered: readonly PaidFeature[],
): readonly PlanFeature[] => {
  if (!offered.includes("ai_processing")) return [];
  // The group says once that trials have no AI, so the rows do not repeat it.
  const values = valuesFor((planId) =>
    planIncludesFeature(planId, "ai_processing") ? YES : NO,
  );
  const copies: readonly FeatureCopy[] = [
    {
      key: "ai-top-ups",
      name: "Credit top-ups",
      short: "They do not expire",
      description:
        "The workspace owner can buy more credits. Top-ups do not expire, and they are used only after the monthly credits.",
      docs: "guides/ai-credits#add-credits",
    },
    {
      key: "ai-ask",
      name: "Questions about your files",
      short: "Answers with page numbers",
      description:
        "Ask about a document, a folder, a data room or all your documents. Small numbers in the answer open the page behind each sentence.",
      docs: "guides/ai-scan-and-ask",
    },
    {
      key: "ai-search",
      name: "Search by meaning",
      short: "Finds the right passage",
      description:
        "Describe what you are looking for and find the passages about it, even when they use other words.",
      docs: "guides/ai-scan-and-ask",
    },
    {
      key: "ai-summaries",
      name: "Summaries",
      short: "The main points first",
      description:
        "Get the main points of your files before you read them in full.",
      docs: "guides/ai-scan-and-ask",
    },
    {
      key: "ai-organize",
      name: "Organize files and folders",
      short: "Clear names, right folders",
      description:
        "Get a suggested name and folder for each file. You accept or reject every line, and only accepted lines change.",
      docs: "guides/ai-organize-files",
    },
    {
      key: "ai-room",
      name: "Plan a data room",
      short: "From a short description",
      description:
        "Describe a deal or project and get a suggested room name with folders. You edit the plan and confirm it before the room is created.",
      docs: "guides/ai-room-builder",
    },
    {
      key: "ai-redaction",
      name: "Redaction suggestions",
      short: "You approve each one",
      description:
        "Get suggestions for details to remove, such as names or account numbers. Only what you approve is removed. It can miss details, so check the file yourself.",
      docs: "guides/ai-redaction",
    },
    {
      key: "ai-visits",
      name: "Visits explained",
      short: "Facts and guesses kept apart",
      description:
        "Read in plain sentences who came back, what they read and for how long. Facts and guesses are kept apart. It describes visitors whose email address your link collected. Others are only counted.",
      docs: "guides/ai-insights",
    },
    {
      key: "ai-activity",
      name: "AI activity",
      short: "What was done and its cost",
      description:
        "See which AI work was done, by whom and how many credits it used. Only you can read your own questions and answers.",
      docs: "guides/ai-credits#see-the-activity",
    },
  ];
  return [
    toFeature(
      {
        key: "ai-credits",
        name: "AI credits every month",
        short: "Shared by the workspace",
        description:
          "About how much a month covers if all of it goes to one thing, with documents of about 20 pages. A summary uses about as much as a question, and syncing normal text files hardly anything. Shared by the workspace. Unused credits do not carry over.",
        docs: "guides/ai-credits",
      },
      valuesFor((planId) => {
        const use = monthlyAiUse(planId, offered);
        return use
          ? {
              included: true,
              text: `About ${use.questions} questions`,
              detail: `or ${use.scannedPages} scanned pages (${use.credits} credits)`,
            }
          : NO;
      }),
    ),
    ...copies.map((copy) => toFeature(copy, values)),
  ];
};

const PAID_PLANS = "Essential, Plus and Max";

/** The groups to show, without the ones this server does not offer. */
export const getPlanFeatureGroups = (
  offered: readonly PaidFeature[],
): readonly PlanFeatureGroup[] => {
  const groups: PlanFeatureGroup[] = [
    {
      id: "core",
      title: "Core features",
      availability: "Every plan, Free included",
      intro:
        "Every plan has the tools to share files safely and see what happened to them. The plans differ in the limits below.",
      sections: coreSections,
    },
  ];
  const premium = premiumFeatures(offered);
  if (premium.length > 0) {
    groups.push({
      id: "premium",
      title: "Premium features",
      availability: PAID_PLANS,
      intro:
        "For teams that keep records or connect DocKosha to other tools. Included in every paid plan.",
      sections: [{ key: "premium", title: "Premium", features: premium }],
    });
  }
  const ai = aiFeatures(offered);
  if (ai.length > 0) {
    groups.push({
      id: "ai",
      title: "AI features",
      availability: PAID_PLANS,
      intro:
        "DocKosha AI works beside your files once the workspace owner has turned it on. It needs an active, paid subscription. Free and trials do not include it.",
      sections: [{ key: "ai", title: "DocKosha AI", features: ai }],
    });
  }
  return groups;
};

/** What differs between the plans in numbers: the limits and the AI credits. */
export const getPlanDifferences = (
  groups: readonly PlanFeatureGroup[],
): readonly PlanFeature[] =>
  groups.flatMap((group) =>
    group.sections.flatMap((section) =>
      section.features.filter(
        (feature) => section.key === "limits" || feature.key === "ai-credits",
      ),
    ),
  );

/** True when every plan simply includes the feature. */
export const isInEveryPlan = (feature: PlanFeature): boolean =>
  PLAN_IDS.every((planId) => {
    const value = feature.values[planId];
    return value.included && !value.text && !value.detail;
  });

/** What the trial includes, in short sentences. */
export const getTrialNotes = (
  offered: readonly PaidFeature[],
): readonly string[] => {
  const listed = listedPaidFeatures("essential", offered);
  const names = (inTrial: boolean): string =>
    new Intl.ListFormat("en", { type: "conjunction" }).format(
      listed
        .filter(
          (feature) => featureRequiresPaidSubscription(feature.key) !== inTrial,
        )
        .map((feature) => feature.name),
    );
  const included = names(true);
  const excluded = names(false);
  return [
    `${PLAN_CATALOG.essential.name} starts with a free 14-day trial. You do not need a credit card.`,
    "The trial has all Core features with the limits of Essential.",
    ...(included ? [`The trial also includes: ${included}.`] : []),
    ...(excluded
      ? [
          `Not in the trial: ${excluded}. They start with an active, paid subscription.`,
        ]
      : []),
  ];
};
