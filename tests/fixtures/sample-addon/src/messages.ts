import type {
  ExtensionAuditAction,
  ExtensionViewerMessages,
} from "@dockosha/extension-api";

// Names of the sample's own audit entries, the same for both entry points.
export const auditActions: readonly ExtensionAuditAction[] = [
  {
    eventType: "sample_checked",
    label: "Checked the sample",
    resourceType: "sample_checks",
    resourceLabel: "Sample check",
  },
];

// Viewer text in all four languages; leaving one out is a type error.
export const viewerMessages: ExtensionViewerMessages<"sample.greeting"> = {
  en: { "sample.greeting": "Hello from the sample add-on." },
  fr: { "sample.greeting": "Bonjour de la part du module d'exemple." },
  es: { "sample.greeting": "Hola desde el complemento de ejemplo." },
  de: { "sample.greeting": "Hallo vom Beispiel-Add-on." },
};
