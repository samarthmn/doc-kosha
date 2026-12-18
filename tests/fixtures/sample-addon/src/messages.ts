import type { ExtensionViewerMessages } from "@dockosha/extension-api";

// Viewer text in all four languages; leaving one out is a type error.
export const viewerMessages: ExtensionViewerMessages<"sample.greeting"> = {
  en: { "sample.greeting": "Hello from the sample add-on." },
  fr: { "sample.greeting": "Bonjour de la part du module d'exemple." },
  es: { "sample.greeting": "Hola desde el complemento de ejemplo." },
  de: { "sample.greeting": "Hallo vom Beispiel-Add-on." },
};
